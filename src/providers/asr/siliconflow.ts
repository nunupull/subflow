// 硅基流动 SiliconFlow ASR 适配器（FunAudioLLM/SenseVoiceSmall / TeleAI/TeleSpeechASR）
// 注意：该接口仅返回 { "text": "<|zh|><|NEUTRAL|><|Speech|>..." }，不含词级时间戳，
// 需剥离富文本特殊标签并按 VAD 分片区间 [chunkStartMs, chunkEndMs] 做 vad-chunk 粗对齐。

import { normalizeLanguageCode } from '../../shared/constants';
import type {
  AsrBatchOptions,
  AsrCapabilities,
  AsrProfile,
  AsrProvider,
  AsrResult,
  HealthCheckResult,
  RawCue,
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

export interface SiliconFlowAsrDeps {
  fetchImpl?: typeof fetch;
}

const SENSEVOICE_TAG_RE = /<\|([^|>]+)\|>/g;
const KNOWN_LANG_TAGS = new Set(['zh', 'en', 'yue', 'ja', 'ko', 'nospeech']);
const NON_SPEECH_EVENTS = new Set(['bgm', 'laughter', 'applause', 'cry', 'sneeze', 'breath', 'cough']);

export interface CleanedSenseVoiceText {
  text: string;
  language?: string;
  events: string[];
  isNoSpeech: boolean;
}

/** 清洗 SenseVoiceSmall 输出的 <|zh|><|EMO_UNKNOWN|><|Speech|><|withitn|> 等富文本标签 */
export function cleanSenseVoiceOutput(raw: string): CleanedSenseVoiceText {
  let language: string | undefined;
  let isNoSpeech = false;
  const events: string[] = [];

  SENSEVOICE_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SENSEVOICE_TAG_RE.exec(raw)) !== null) {
    const tag = m[1].trim().toLowerCase();
    if (tag === 'nospeech') {
      isNoSpeech = true;
    } else if (KNOWN_LANG_TAGS.has(tag)) {
      language = tag === 'yue' ? 'zh-HK' : normalizeLanguageCode(tag);
    } else if (NON_SPEECH_EVENTS.has(tag)) {
      events.push(tag);
    }
  }

  const text = raw.replace(SENSEVOICE_TAG_RE, '').replace(/\s+/g, ' ').trim();
  return {
    text: isNoSpeech && !text ? '' : text,
    language,
    events,
    isNoSpeech: isNoSpeech || text.length === 0,
  };
}

export class SiliconFlowAsrProvider implements AsrProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'siliconflow' as const;
  public readonly capabilities: AsrCapabilities = {
    streaming: false,
    batch: true,
    wordTimestamps: false,
    diarization: false,
    requiresProxyForBrowserWs: false,
    billingMode: 'free',
    maxFileBytes: 50 * 1024 * 1024,
    maxDurationSeconds: 3600,
  };

  private readonly profile: AsrProfile;
  private readonly fetchImpl: typeof fetch;

  constructor(profile: AsrProfile, deps: SiliconFlowAsrDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  private getBaseUrl(): string {
    return trimTrailingSlash(this.profile.baseUrl) || 'https://api.siliconflow.cn/v1';
  }

  public async transcribeBatch(
    audio: Blob | Uint8Array,
    options: AsrBatchOptions = {},
  ): Promise<AsrResult> {
    const base = this.getBaseUrl();
    const apiKey = this.profile.apiKey.trim();
    const model = (options.model ?? this.profile.model).trim() || 'FunAudioLLM/SenseVoiceSmall';

    if (!apiKey && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'SiliconFlow API key is required.',
      });
    }

    const blob = toBlob(audio, 'audio/wav');
    const maxBytes = this.profile.maxFileBytes ?? 50 * 1024 * 1024;
    if (blob.size > maxBytes) {
      throw new ProviderError({
        code: 'ASR_FILE_TOO_LARGE',
        message: `Audio size (${blob.size} bytes) exceeds 50MB limit.`,
      });
    }

    const form = new FormData();
    form.append('file', blob, options.filename ?? 'chunk.wav');
    form.append('model', model);

    const headers: Record<string, string> = { accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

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
        message: 'Network error while calling SiliconFlow ASR.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!response.ok) {
      const detail = await safeReadErrorBody(response);
      throw mapAsrHttpError(response, detail);
    }

    let data: { text?: string };
    try {
      data = (await response.json()) as { text?: string };
    } catch (err) {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: 'SiliconFlow returned invalid JSON.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const cleaned = cleanSenseVoiceOutput(typeof data.text === 'string' ? data.text : '');
    const startMs = Math.max(0, Math.round(options.chunkStartMs ?? 0));
    const endMs = Math.max(startMs + 400, Math.round(options.chunkEndMs ?? startMs + 3000));

    const cues: RawCue[] = cleaned.text
      ? [{ id: `sf-${startMs}-${endMs}`, startMs, endMs, text: cleaned.text }]
      : [];

    return {
      text: cleaned.text,
      language: cleaned.language,
      cues,
      isFinal: true,
      speechFinal: true,
      chunkStartMs: startMs,
      chunkEndMs: endMs,
      timingPrecision: 'vad-chunk',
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
        error: 'SiliconFlow API key is required.',
      };
    }

    const rootBase = base.replace(/\/audio\/transcriptions$/, '');
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    try {
      const res = await this.fetchImpl(`${rootBase}/user/info`, {
        method: 'GET',
        headers,
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_AUTH_FAILED',
          error: `SiliconFlow authentication failed (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_ERROR',
          error: `SiliconFlow check failed (HTTP ${res.status}).`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: 'SiliconFlow API key verified.',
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
