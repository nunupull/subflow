// OpenAI 兼容 HTTP ASR 适配器（Groq whisper-large-v3-turbo / speaches / whisper.cpp / 自定义）
// 发送 multipart/form-data POST /audio/transcriptions，支持 verbose_json + word/segment 时间戳

import type {
  AsrBatchOptions,
  AsrCapabilities,
  AsrProfile,
  AsrProvider,
  AsrResult,
  HealthCheckResult,
  RawCue,
  WordToken,
} from '../../shared/types';
import {
  ProviderError,
  isAbortLike,
  isLocalEndpoint,
  mapAsrHttpError,
  safeReadErrorBody,
  toBlob,
  trimTrailingSlash,
} from '../errors';

export interface OpenAiCompatAsrDeps {
  fetchImpl?: typeof fetch;
}

interface WhisperWord {
  word?: string;
  start?: number;
  end?: number;
}

interface WhisperSegment {
  id?: number;
  start?: number;
  end?: number;
  text?: string;
  no_speech_prob?: number;
  avg_logprob?: number;
  compression_ratio?: number;
  words?: WhisperWord[];
}

interface WhisperVerboseResponse {
  text?: string;
  language?: string;
  duration?: number;
  words?: WhisperWord[];
  segments?: WhisperSegment[];
}

const WHISPER_ISO_ALIASES: Record<string, string> = {
  fil: 'tl',
  tag: 'tl',
  iw: 'he',
  heb: 'he',
  in: 'id',
  ind: 'id',
  nb: 'no',
  nn: 'no',
  nob: 'no',
  nno: 'no',
  nor: 'no',
  yue: 'zh',
  cmn: 'zh',
  zho: 'zh',
  chi: 'zh',
  jpn: 'ja',
  kor: 'ko',
  rus: 'ru',
  tha: 'th',
  ara: 'ar',
  vie: 'vi',
};

/**
 * 归一化 Whisper / OpenAI 兼容 HTTP ASR 的 `language` 参数：
 * `'auto'` / `'multi'` 时返回 `undefined` 以完全省略 `language` 字段，释放 Whisper 原生 99 语种自动检测；
 * 明确语种或脚本提示则归一化为 ISO-639-1 二字母代码（如 ko / ja / zh / en / ru / th）。
 */
export function normalizeWhisperLanguage(
  optionLang?: string,
  profileLang?: string,
): string | undefined {
  if (optionLang !== undefined) {
    const optTrimmed = optionLang.trim().toLowerCase();
    if (optTrimmed === 'auto' || optTrimmed === 'multi') {
      return undefined;
    }
  }

  const raw = (optionLang && optionLang.trim() ? optionLang : profileLang ?? '').trim();
  if (!raw) return undefined;

  let lower = raw.replace(/_/g, '-').toLowerCase();
  if (/^a\.[a-z]/.test(lower)) lower = lower.slice(2);
  if (lower.startsWith('ai-')) lower = lower.slice(3);
  if (!lower || lower === 'auto' || lower === 'multi' || lower === 'und') {
    return undefined;
  }

  const parts = lower.split('-').filter(Boolean);
  const primary = parts[0] ?? '';
  if (!primary) return undefined;
  if (primary === 'yue' || parts.includes('yue')) {
    return 'zh';
  }
  return WHISPER_ISO_ALIASES[primary] ?? primary;
}

function isLikelyHallucinationSegment(seg: WhisperSegment): boolean {
  if (typeof seg.compression_ratio === 'number' && seg.compression_ratio > 2.6) {
    return true;
  }
  if (
    typeof seg.no_speech_prob === 'number' &&
    seg.no_speech_prob > 0.8 &&
    typeof seg.avg_logprob === 'number' &&
    seg.avg_logprob < -1.0
  ) {
    return true;
  }
  return false;
}

export class OpenAiCompatAsrProvider implements AsrProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'openai-compatible' as const;
  public readonly capabilities: AsrCapabilities;
  private readonly profile: AsrProfile;
  private readonly fetchImpl: typeof fetch;

  constructor(profile: AsrProfile, deps: OpenAiCompatAsrDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    const local = isLocalEndpoint(profile.baseUrl);
    this.capabilities = {
      streaming: false,
      batch: true,
      wordTimestamps: profile.wordTimestamps,
      diarization: false,
      requiresProxyForBrowserWs: false,
      billingMode: local ? 'local' : 'per-audio-second',
      minBillableSeconds: profile.minBillableSeconds,
      maxFileBytes: profile.maxFileBytes ?? 25 * 1024 * 1024,
    };
  }

  private getBaseUrl(): string {
    return trimTrailingSlash(this.profile.baseUrl);
  }

  private getEndpoint(): string {
    const base = this.getBaseUrl();
    if (!base) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'ASR base URL is empty.',
      });
    }
    if (base.endsWith('/audio/transcriptions') || base.endsWith('/inference')) {
      return base;
    }
    return `${base}/audio/transcriptions`;
  }

  public async transcribeBatch(
    audio: Blob | Uint8Array,
    options: AsrBatchOptions = {},
  ): Promise<AsrResult> {
    const base = this.getBaseUrl();
    const model = (options.model ?? this.profile.model).trim();
    if (!base || !model) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'ASR base URL or model is missing.',
      });
    }
    const apiKey = this.profile.apiKey.trim();
    if (!apiKey && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'ASR API key is required.',
      });
    }

    const blob = toBlob(audio, 'audio/wav');
    const maxBytes = this.capabilities.maxFileBytes;
    if (maxBytes && blob.size > maxBytes) {
      throw new ProviderError({
        code: 'ASR_FILE_TOO_LARGE',
        message: `Audio size (${blob.size} bytes) exceeds limit (${maxBytes} bytes).`,
      });
    }

    const form = new FormData();
    form.append('file', blob, options.filename ?? 'chunk.wav');
    form.append('model', model);

    const wantWords = options.wordTimestamps ?? this.profile.wordTimestamps;
    form.append('response_format', wantWords ? 'verbose_json' : 'json');
    if (wantWords) {
      form.append('timestamp_granularities[]', 'word');
      form.append('timestamp_granularities[]', 'segment');
    }

    const whisperLang = normalizeWhisperLanguage(options.language, this.profile.language);
    if (whisperLang) {
      // Whisper API 接受 ISO-639-1（如 en / zh / ja / ko）；'auto' 或 'multi' 时完全省略以激活 99 语种自动检测
      form.append('language', whisperLang);
    }
    if (options.prompt?.trim()) {
      form.append('prompt', options.prompt.trim().slice(0, 500));
    }

    const headers: Record<string, string> = {};
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.getEndpoint(), {
        method: 'POST',
        headers,
        body: form,
        signal: options.signal,
      });
    } catch (err) {
      if (isAbortLike(err)) throw err;
      throw new ProviderError({
        code: 'NETWORK_ERROR',
        message: 'Network error while calling ASR endpoint.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!response.ok) {
      const detail = await safeReadErrorBody(response);
      throw mapAsrHttpError(response, detail);
    }

    let data: WhisperVerboseResponse;
    try {
      data = (await response.json()) as WhisperVerboseResponse;
    } catch (err) {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: 'ASR endpoint returned invalid JSON.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const offsetMs = Math.max(0, Math.round(options.chunkStartMs ?? 0));
    const segments = Array.isArray(data.segments)
      ? data.segments.filter((s) => !isLikelyHallucinationSegment(s))
      : [];

    // 优先取顶层 words（Groq / OpenAI / Speaches），其次汇总 segment.words（whisper.cpp）
    const rawWords: WhisperWord[] =
      Array.isArray(data.words) && data.words.length > 0
        ? data.words
        : segments.flatMap((s) => (Array.isArray(s.words) ? s.words : []));

    const words: WordToken[] = [];
    for (const w of rawWords) {
      const raw = typeof w.word === 'string' ? w.word : '';
      const hasLeadingSpace = /^\s/.test(raw);
      const text = raw.trim();
      if (!text) continue;
      if (typeof w.start !== 'number' || !Number.isFinite(w.start)) continue;
      const startMs = offsetMs + Math.max(0, Math.round(w.start * 1000));
      const endMs =
        typeof w.end === 'number' && Number.isFinite(w.end)
          ? Math.max(startMs + 40, offsetMs + Math.round(w.end * 1000))
          : startMs + 150;
      words.push({ text, startMs, endMs, hasLeadingSpace });
    }

    const cues: RawCue[] = [];
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const text = (s.text ?? '').trim();
      if (!text) continue;
      const startMs = offsetMs + Math.max(0, Math.round((s.start ?? 0) * 1000));
      const endMs = Math.max(startMs + 100, offsetMs + Math.round((s.end ?? (s.start ?? 0) + 1) * 1000));
      cues.push({
        id: `asr-${offsetMs}-${i}`,
        startMs,
        endMs,
        text,
      });
    }

    const durationMs =
      typeof data.duration === 'number' && Number.isFinite(data.duration)
        ? Math.round(data.duration * 1000)
        : undefined;
    const chunkEndMs =
      options.chunkEndMs ??
      (durationMs !== undefined ? offsetMs + durationMs : undefined);

    const filteredText =
      Array.isArray(data.segments) && data.segments.length > 0 && segments.length === 0
        ? ''
        : (data.text ?? '').trim();

    return {
      text: filteredText,
      language: data.language,
      ...(words.length > 0 ? { words } : {}),
      ...(cues.length > 0 ? { cues } : {}),
      isFinal: true,
      speechFinal: true,
      chunkStartMs: offsetMs,
      ...(chunkEndMs !== undefined ? { chunkEndMs } : {}),
      timingPrecision: words.length > 0 ? 'word' : cues.length > 0 ? 'cue' : 'vad-chunk',
    };
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    const base = this.getBaseUrl();
    const apiKey = this.profile.apiKey.trim();
    if (!base) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: 'ASR_NOT_CONFIGURED',
        error: 'ASR base URL is missing.',
      };
    }
    if (!apiKey && !isLocalEndpoint(base)) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: 'ASR_NOT_CONFIGURED',
        error: 'ASR API key is required.',
      };
    }

    const rootBase = base.replace(/\/(audio\/transcriptions|inference)$/, '');
    const modelsUrl = `${rootBase}/models`;
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    try {
      const res = await this.fetchImpl(modelsUrl, { method: 'GET', headers, signal });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_AUTH_FAILED',
          error: `Authentication failed (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        // 部分 whisper.cpp server 不实现 /models，返回 404 时尝试 /health
        if (res.status === 404 && isLocalEndpoint(base)) {
          const healthRes = await this.fetchImpl(`${rootBase.replace(/\/v1$/, '')}/health`, {
            method: 'GET',
            signal,
          }).catch(() => null);
          if (healthRes?.ok) {
            return { ok: true, latencyMs: Date.now() - start, message: 'Local ASR server is healthy.' };
          }
        }
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_ERROR',
          error: `ASR endpoint returned HTTP ${res.status}.`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `Connected to ${this.profile.name}.`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        errorCode: 'NETWORK_ERROR',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
