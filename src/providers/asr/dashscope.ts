// ============================================================
// SubFlow AI 字幕 v1.0 — 阿里云百炼 DashScope ASR 适配器（Paraformer-v2 / Qwen-Audio）
// 兼容百炼 OpenAI-compatible 音频转写端点与 Paraformer 原生句子/词级时间戳结构
// ============================================================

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

export interface DashScopeAsrDeps {
  fetchImpl?: typeof fetch;
}

interface DashScopeParaformerWord {
  begin_time?: number; // ms
  end_time?: number; // ms
  text?: string;
  punctuation?: string;
}

interface DashScopeParaformerSentence {
  sentence_id?: number;
  begin_time?: number; // ms
  end_time?: number; // ms
  text?: string;
  speaker_id?: number | string;
  words?: DashScopeParaformerWord[];
}

interface DashScopeWhisperWord {
  word?: string;
  text?: string;
  start?: number; // seconds
  end?: number; // seconds
}

interface DashScopeWhisperSegment {
  id?: number;
  start?: number;
  end?: number;
  text?: string;
  words?: DashScopeWhisperWord[];
}

interface DashScopeResponse {
  text?: string;
  language?: string;
  words?: DashScopeWhisperWord[];
  segments?: DashScopeWhisperSegment[];
  output?: {
    text?: string;
    sentence?: DashScopeParaformerSentence | DashScopeParaformerSentence[];
    sentences?: DashScopeParaformerSentence[];
    choices?: Array<{
      message?: {
        content?: string | Array<{ text?: string }>;
      };
    }>;
  };
  choices?: Array<{
    message?: {
      content?: string | Array<{ text?: string }>;
    };
  }>;
}

export class DashScopeAsrProvider implements AsrProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'dashscope' as const;
  public readonly capabilities: AsrCapabilities;
  private readonly profile: AsrProfile;
  private readonly fetchImpl: typeof fetch;

  constructor(profile: AsrProfile, deps: DashScopeAsrDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.capabilities = {
      streaming: false,
      batch: true,
      wordTimestamps: profile.wordTimestamps,
      diarization: true,
      requiresProxyForBrowserWs: false,
      billingMode: isLocalEndpoint(profile.baseUrl) ? 'local' : 'per-audio-second',
      maxFileBytes: profile.maxFileBytes ?? 100 * 1024 * 1024,
    };
  }

  private getBaseUrl(): string {
    return (
      trimTrailingSlash(this.profile.baseUrl) ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1'
    );
  }

  public async transcribeBatch(
    audio: Blob | Uint8Array,
    options: AsrBatchOptions = {},
  ): Promise<AsrResult> {
    const base = this.getBaseUrl();
    const apiKey = this.profile.apiKey.trim();
    const model = (options.model ?? this.profile.model ?? 'paraformer-v2').trim() || 'paraformer-v2';

    if (!apiKey && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'DashScope API key is required.',
      });
    }

    const blob = toBlob(audio, 'audio/wav');
    const maxBytes = this.capabilities.maxFileBytes;
    if (maxBytes && blob.size > maxBytes) {
      throw new ProviderError({
        code: 'ASR_FILE_TOO_LARGE',
        message: `Audio size (${blob.size} bytes) exceeds DashScope limit.`,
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

    const lang = (options.language ?? this.profile.language ?? '').trim();
    if (lang && lang !== 'auto' && lang !== 'multi') {
      form.append('language', lang.split('-')[0].toLowerCase());
    }
    if (options.prompt?.trim()) {
      form.append('prompt', options.prompt.trim().slice(0, 500));
    }

    const headers: Record<string, string> = {};
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const endpoint = base.endsWith('/audio/transcriptions')
      ? base
      : `${base}/audio/transcriptions`;

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal: options.signal,
      });
    } catch (err) {
      if (isAbortLike(err)) throw err;
      throw new ProviderError({
        code: 'NETWORK_ERROR',
        message: 'Network error while calling DashScope ASR.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!response.ok) {
      const detail = await safeReadErrorBody(response);
      throw mapAsrHttpError(response, detail);
    }

    let data: DashScopeResponse;
    try {
      data = (await response.json()) as DashScopeResponse;
    } catch (err) {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: 'DashScope ASR returned invalid JSON.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const offsetMs = Math.max(0, Math.round(options.chunkStartMs ?? 0));
    const words: WordToken[] = [];
    const cues: RawCue[] = [];

    // 1. 解析 Paraformer 毫秒级句子与词结构（output.sentences / output.sentence）
    const paraSentences: DashScopeParaformerSentence[] = Array.isArray(data.output?.sentences)
      ? data.output!.sentences!
      : Array.isArray(data.output?.sentence)
        ? data.output!.sentence
        : data.output?.sentence
          ? [data.output.sentence]
          : [];

    for (let si = 0; si < paraSentences.length; si++) {
      const sent = paraSentences[si];
      const speaker =
        sent.speaker_id !== undefined && sent.speaker_id !== null
          ? `S${sent.speaker_id}`
          : undefined;
      const sText = (sent.text ?? '').trim();
      if (sText && typeof sent.begin_time === 'number') {
        const startMs = offsetMs + Math.max(0, Math.round(sent.begin_time));
        const endMs = Math.max(
          startMs + 100,
          offsetMs + Math.round(sent.end_time ?? sent.begin_time + 1000),
        );
        cues.push({
          id: `ds-${offsetMs}-${si}`,
          startMs,
          endMs,
          text: sText,
          ...(speaker ? { speaker } : {}),
        });
      }
      if (Array.isArray(sent.words)) {
        for (const pw of sent.words) {
          const rawWord = `${pw.text ?? ''}${pw.punctuation ?? ''}`.trim();
          if (!rawWord || typeof pw.begin_time !== 'number') continue;
          const startMs = offsetMs + Math.max(0, Math.round(pw.begin_time));
          const endMs = Math.max(
            startMs + 40,
            offsetMs + Math.round(pw.end_time ?? pw.begin_time + 100),
          );
          words.push({
            text: rawWord,
            startMs,
            endMs,
            hasLeadingSpace: words.length > 0 && /^[A-Za-z0-9]/.test(rawWord),
            ...(speaker ? { speaker } : {}),
          });
        }
      }
    }

    // 2. 解析 OpenAI 兼容 verbose_json 秒级词/段结构
    if (words.length === 0) {
      const whisperWords: DashScopeWhisperWord[] =
        Array.isArray(data.words) && data.words.length > 0
          ? data.words
          : (data.segments ?? []).flatMap((s) => (Array.isArray(s.words) ? s.words : []));

      for (const ww of whisperWords) {
        const raw = typeof ww.word === 'string' ? ww.word : typeof ww.text === 'string' ? ww.text : '';
        const text = raw.trim();
        if (!text || typeof ww.start !== 'number') continue;
        const startMs = offsetMs + Math.max(0, Math.round(ww.start * 1000));
        const endMs = Math.max(
          startMs + 40,
          offsetMs + Math.round((typeof ww.end === 'number' ? ww.end : ww.start + 0.12) * 1000),
        );
        words.push({
          text,
          startMs,
          endMs,
          hasLeadingSpace: /^\s/.test(raw) || (words.length > 0 && /^[A-Za-z0-9]/.test(text)),
        });
      }
    }

    if (cues.length === 0 && Array.isArray(data.segments)) {
      for (let i = 0; i < data.segments.length; i++) {
        const seg = data.segments[i];
        const sText = (seg.text ?? '').trim();
        if (!sText) continue;
        const startMs = offsetMs + Math.max(0, Math.round((seg.start ?? 0) * 1000));
        const endMs = Math.max(
          startMs + 100,
          offsetMs + Math.round((seg.end ?? (seg.start ?? 0) + 1) * 1000),
        );
        cues.push({ id: `ds-${offsetMs}-${i}`, startMs, endMs, text: sText });
      }
    }

    // 3. 提取总文本（兼容 Qwen-Audio choices/output.text）
    let text = (data.text ?? data.output?.text ?? '').trim();
    if (!text) {
      const choiceContent =
        data.choices?.[0]?.message?.content ?? data.output?.choices?.[0]?.message?.content;
      if (typeof choiceContent === 'string') {
        text = choiceContent.trim();
      } else if (Array.isArray(choiceContent)) {
        text = choiceContent
          .map((item) => (typeof item.text === 'string' ? item.text : ''))
          .join('')
          .trim();
      }
    }
    if (!text && cues.length > 0) {
      text = cues.map((c) => c.text).join(' ');
    }
    if (!text && words.length > 0) {
      text = words.map((w) => w.text).join(' ');
    }

    const chunkEndMs =
      options.chunkEndMs ??
      (words.length > 0
        ? words[words.length - 1].endMs
        : cues.length > 0
          ? cues[cues.length - 1].endMs
          : offsetMs + 3000);

    if (text && words.length === 0 && cues.length === 0) {
      cues.push({
        id: `ds-${offsetMs}-${chunkEndMs}`,
        startMs: offsetMs,
        endMs: Math.max(offsetMs + 400, chunkEndMs),
        text,
      });
    }

    return {
      text,
      language: data.language,
      ...(words.length > 0 ? { words } : {}),
      ...(cues.length > 0 ? { cues } : {}),
      isFinal: true,
      speechFinal: true,
      chunkStartMs: offsetMs,
      chunkEndMs,
      timingPrecision: words.length > 0 ? 'word' : cues.length > 0 && paraSentences.length > 0 ? 'cue' : 'vad-chunk',
    };
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    const base = this.getBaseUrl();
    const apiKey = this.profile.apiKey.trim();

    if (!apiKey && !isLocalEndpoint(base)) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: 'ASR_NOT_CONFIGURED',
        error: 'DashScope API key is required.',
      };
    }

    const rootBase = base.replace(/\/audio\/transcriptions$/, '');
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    try {
      const res = await this.fetchImpl(`${rootBase}/models`, {
        method: 'GET',
        headers,
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_AUTH_FAILED',
          error: `DashScope authentication failed (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: res.status === 429 ? 'ASR_RATE_LIMITED' : 'ASR_ERROR',
          error: `DashScope check failed (HTTP ${res.status}).`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: 'DashScope ASR API key verified.',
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
