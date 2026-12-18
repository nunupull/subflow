// ============================================================
// SubFlow AI 字幕 v1.0 — ElevenLabs Scribe ASR 适配器
// 1. 批处理：POST {baseUrl}/speech-to-text（词级时间戳 + 说话人分离）
// 2. 实时流式：POST {baseUrl}/single-use-token/realtime_scribe 换临时 token 开 WS
//    并原生兼容直接传入 ws://127.0.0.1 测试端点
// ============================================================

import { bytesToBase64 } from '../../shared/messages';
import type {
  AsrBatchOptions,
  AsrCapabilities,
  AsrProfile,
  AsrProvider,
  AsrResult,
  AsrStreamOptions,
  AsrStreamSession,
  HealthCheckResult,
  TimelineSyncEvent,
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
import type { WebSocketLikeConstructor } from './deepgram';

export interface ElevenLabsAsrDeps {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WebSocketLikeConstructor;
}

interface ElevenLabsWord {
  text?: string;
  word?: string;
  start?: number;
  end?: number;
  type?: 'word' | 'spacing' | 'audio_event' | string;
  speaker_id?: string | number;
  logprob?: number;
}

interface ElevenLabsBatchResponse {
  language_code?: string;
  language_probability?: number;
  text?: string;
  words?: ElevenLabsWord[];
}

interface ElevenLabsRealtimeMessage {
  message_type?: string;
  type?: string;
  text?: string;
  transcript?: string;
  language_code?: string;
  is_final?: boolean;
  words?: ElevenLabsWord[];
  error?: string;
  code?: string;
}

function toUint8View(chunk: Int16Array | ArrayBuffer | Uint8Array): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof Int16Array) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return new Uint8Array(chunk);
}

function parseElevenLabsWords(
  rawWords: ReadonlyArray<ElevenLabsWord>,
  mapSecToMs: (sec: number) => number,
): WordToken[] {
  const words: WordToken[] = [];
  let nextLeadingSpace = false;

  for (const w of rawWords) {
    if (w.type === 'spacing') {
      nextLeadingSpace = true;
      continue;
    }
    if (w.type === 'audio_event') continue;

    const raw = typeof w.text === 'string' ? w.text : typeof w.word === 'string' ? w.word : '';
    const hasLeading = nextLeadingSpace || /^\s/.test(raw) || words.length > 0;
    nextLeadingSpace = false;
    const text = raw.trim();
    if (!text) continue;
    if (typeof w.start !== 'number' || !Number.isFinite(w.start)) continue;

    const startMs = mapSecToMs(w.start);
    const endMs = Math.max(
      startMs + 40,
      mapSecToMs(typeof w.end === 'number' && Number.isFinite(w.end) ? w.end : w.start + 0.12),
    );
    const confidence =
      typeof w.logprob === 'number' && Number.isFinite(w.logprob)
        ? Math.max(0, Math.min(1, Math.exp(w.logprob)))
        : undefined;
    const speaker =
      w.speaker_id !== undefined && w.speaker_id !== null && String(w.speaker_id).trim()
        ? String(w.speaker_id).startsWith('S') || String(w.speaker_id).startsWith('speaker')
          ? String(w.speaker_id)
          : `S${w.speaker_id}`
        : undefined;

    words.push({
      text,
      startMs,
      endMs,
      hasLeadingSpace: words.length > 0 ? hasLeading : false,
      ...(confidence !== undefined ? { confidence } : {}),
      ...(speaker ? { speaker } : {}),
    });
  }
  return words;
}

export class ElevenLabsAsrProvider implements AsrProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'elevenlabs-scribe' as const;
  public readonly capabilities: AsrCapabilities;
  private readonly profile: AsrProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: WebSocketLikeConstructor;

  constructor(profile: AsrProfile, deps: ElevenLabsAsrDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.WebSocketImpl = deps.WebSocketImpl ?? globalThis.WebSocket;
    this.capabilities = {
      streaming: true,
      batch: true,
      wordTimestamps: true,
      diarization: true,
      requiresProxyForBrowserWs: false,
      billingMode: isLocalEndpoint(profile.baseUrl) ? 'local' : 'per-audio-second',
      maxFileBytes: profile.maxFileBytes ?? 100 * 1024 * 1024,
    };
  }

  private getHttpBase(): string {
    const raw = trimTrailingSlash(this.profile.baseUrl) || 'https://api.elevenlabs.io/v1';
    if (raw.startsWith('ws://')) return `http://${raw.slice('ws://'.length)}`;
    if (raw.startsWith('wss://')) return `https://${raw.slice('wss://'.length)}`;
    return raw;
  }

  public async transcribeBatch(
    audio: Blob | Uint8Array,
    options: AsrBatchOptions = {},
  ): Promise<AsrResult> {
    const base = this.getHttpBase();
    const apiKey = this.profile.apiKey.trim();
    const model = (options.model ?? this.profile.model ?? 'scribe_v1').trim() || 'scribe_v1';

    if (!apiKey && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'ElevenLabs API key is required.',
      });
    }

    const blob = toBlob(audio, 'audio/wav');
    const maxBytes = this.capabilities.maxFileBytes;
    if (maxBytes && blob.size > maxBytes) {
      throw new ProviderError({
        code: 'ASR_FILE_TOO_LARGE',
        message: `Audio size (${blob.size} bytes) exceeds ElevenLabs limit.`,
      });
    }

    const form = new FormData();
    form.append('file', blob, options.filename ?? 'chunk.wav');
    form.append('model_id', model);
    form.append('timestamps_granularity', (options.wordTimestamps ?? true) ? 'word' : 'none');
    if (options.diarize ?? this.profile.diarize) {
      form.append('diarize', 'true');
    }

    const lang = (options.language ?? this.profile.language ?? '').trim();
    if (lang && lang !== 'auto' && lang !== 'multi') {
      form.append('language_code', lang.split('-')[0].toLowerCase());
    }

    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['xi-api-key'] = apiKey;
    }

    const endpoint = base.endsWith('/speech-to-text') ? base : `${base}/speech-to-text`;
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
        message: 'Network error while calling ElevenLabs Scribe.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!response.ok) {
      const detail = await safeReadErrorBody(response);
      throw mapAsrHttpError(response, detail);
    }

    let data: ElevenLabsBatchResponse;
    try {
      data = (await response.json()) as ElevenLabsBatchResponse;
    } catch (err) {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: 'ElevenLabs Scribe returned invalid JSON.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const offsetMs = Math.max(0, Math.round(options.chunkStartMs ?? 0));
    const rawWords = Array.isArray(data.words) ? data.words : [];
    const words = parseElevenLabsWords(rawWords, (sec) => offsetMs + Math.max(0, Math.round(sec * 1000)));
    const text = (data.text ?? '').trim() || words.map((w) => w.text).join(' ');

    return {
      text,
      language: data.language_code,
      ...(words.length > 0 ? { words } : {}),
      isFinal: true,
      speechFinal: true,
      chunkStartMs: offsetMs,
      ...(options.chunkEndMs !== undefined ? { chunkEndMs: options.chunkEndMs } : {}),
      timingPrecision: words.length > 0 ? 'word' : 'vad-chunk',
    };
  }

  private async resolveRealtimeWsUrl(options: AsrStreamOptions): Promise<string> {
    const rawBase = trimTrailingSlash(this.profile.baseUrl) || 'https://api.elevenlabs.io/v1';
    const sampleRate = options.sampleRate ?? 16000;
    const model = (options.model ?? this.profile.model ?? 'scribe_v1').trim() || 'scribe_v1';

    // 直接传入 ws://127.0.0.1... 或 wss://... 测试端点时免换 token 直连
    if (rawBase.startsWith('ws://') || rawBase.startsWith('wss://')) {
      const wsUrl = new URL(rawBase);
      if (!wsUrl.searchParams.has('model_id')) wsUrl.searchParams.set('model_id', model);
      if (!wsUrl.searchParams.has('audio_format')) {
        wsUrl.searchParams.set('audio_format', `pcm_${sampleRate}`);
      }
      return wsUrl.toString();
    }

    const apiKey = this.profile.apiKey.trim();
    if (!apiKey && !isLocalEndpoint(rawBase)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'ElevenLabs API key is required for realtime streaming.',
      });
    }

    const tokenUrl = `${rawBase}/single-use-token/realtime_scribe`;
    const headers: Record<string, string> = {};
    if (apiKey) headers['xi-api-key'] = apiKey;

    let res: Response;
    try {
      res = await this.fetchImpl(tokenUrl, { method: 'POST', headers });
    } catch (err) {
      throw new ProviderError({
        code: 'NETWORK_ERROR',
        message: 'Failed to request ElevenLabs single-use realtime token.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!res.ok) {
      const detail = await safeReadErrorBody(res);
      throw mapAsrHttpError(res, detail);
    }

    const tokenData = (await res.json()) as { token?: string };
    const singleUseToken = (tokenData.token ?? '').trim();
    if (!singleUseToken) {
      throw new ProviderError({
        code: 'ASR_AUTH_FAILED',
        message: 'ElevenLabs did not return a valid single-use realtime token.',
      });
    }

    const wsBase = rawBase.startsWith('http://')
      ? `ws://${rawBase.slice('http://'.length)}`
      : `wss://${rawBase.slice('https://'.length)}`;
    const wsUrl = new URL(`${wsBase}/speech-to-text/realtime`);
    wsUrl.searchParams.set('model_id', model);
    wsUrl.searchParams.set('token', singleUseToken);
    wsUrl.searchParams.set('audio_format', `pcm_${sampleRate}`);
    const lang = (options.language ?? this.profile.language ?? '').trim();
    if (lang && lang !== 'auto' && lang !== 'multi') {
      wsUrl.searchParams.set('language_code', lang.split('-')[0].toLowerCase());
    }
    return wsUrl.toString();
  }

  public async openStream(options: AsrStreamOptions): Promise<AsrStreamSession> {
    const wsUrl = await this.resolveRealtimeWsUrl(options);
    const sampleRate = options.sampleRate ?? 16000;

    return new Promise<AsrStreamSession>((resolve, reject) => {
      let settled = false;
      let closed = false;
      const ws = new this.WebSocketImpl(wsUrl);

      let sentAudioMs = 0;
      let anchorAudioMs = 0;
      let anchorVideoMs = options.initialTimeline?.videoTimeMs ?? 0;
      let playbackRate = options.initialTimeline?.playbackRate ?? 1;
      let epochId = options.initialTimeline?.epochId ?? 0;

      const mapAudioSecToVideoMs = (sec: number): number => {
        const delta = Math.max(0, sec * 1000 - anchorAudioMs);
        return Math.max(0, Math.round(anchorVideoMs + delta * playbackRate));
      };

      const sendJson = (payload: Record<string, unknown>): void => {
        if (closed || ws.readyState !== 1) return;
        ws.send(JSON.stringify(payload));
      };

      const session: AsrStreamSession = {
        send(chunk: Int16Array | ArrayBuffer | Uint8Array): void {
          if (closed || ws.readyState !== 1) return;
          const bytes = toUint8View(chunk);
          sentAudioMs += (bytes.byteLength / 2 / sampleRate) * 1000;
          sendJson({
            message_type: 'input_audio_chunk',
            audio_base_64: bytesToBase64(bytes),
            commit: false,
            sample_rate: sampleRate,
          });
        },
        updateTimeline(event: TimelineSyncEvent): void {
          epochId = event.epochId;
          anchorAudioMs = sentAudioMs;
          anchorVideoMs = event.videoTimeMs;
          playbackRate = event.playbackRate > 0 ? event.playbackRate : 1;
        },
        keepAlive(): void {
          sendJson({ message_type: 'ping' });
        },
        finalize(): void {
          sendJson({
            message_type: 'input_audio_chunk',
            audio_base_64: '',
            commit: true,
            sample_rate: sampleRate,
          });
        },
        close(): Promise<void> {
          if (closed) return Promise.resolve();
          closed = true;
          try {
            ws.close(1000, 'Client closed');
          } catch {
            // ignore
          }
          return Promise.resolve();
        },
      };

      ws.onopen = () => {
        if (!settled) {
          settled = true;
          resolve(session);
        }
      };

      ws.onerror = () => {
        const err = new ProviderError({
          code: settled ? 'NETWORK_ERROR' : 'ASR_AUTH_FAILED',
          message: 'ElevenLabs Realtime Scribe WebSocket error.',
          retryable: settled,
        });
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          options.onError(err.toJobError());
        }
      };

      ws.onclose = (ev) => {
        closed = true;
        if (!settled) {
          settled = true;
          reject(
            new ProviderError({
              code: ev.code === 1008 ? 'ASR_AUTH_FAILED' : 'NETWORK_ERROR',
              message: `ElevenLabs WebSocket closed before open (code ${ev.code})`,
              retryable: ev.code !== 1008,
            }),
          );
          return;
        }
        options.onClose(ev.code, ev.reason);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let msg: ElevenLabsRealtimeMessage;
        try {
          msg = JSON.parse(ev.data) as ElevenLabsRealtimeMessage;
        } catch {
          return;
        }

        const msgType = msg.message_type ?? msg.type ?? '';
        if (msgType === 'error' || msgType === 'auth_error') {
          options.onError({
            code: msgType === 'auth_error' ? 'ASR_AUTH_FAILED' : 'ASR_ERROR',
            message: msg.error || 'ElevenLabs realtime error',
            retryable: msgType !== 'auth_error',
          });
          return;
        }

        const isPartial = msgType === 'partial_transcript';
        const isCommitted =
          msgType === 'committed_transcript' ||
          msgType === 'committed_transcript_with_timestamps' ||
          Boolean(msg.is_final);

        if (!isPartial && !isCommitted) return;

        const rawWords = Array.isArray(msg.words) ? msg.words : [];
        const words = parseElevenLabsWords(rawWords, mapAudioSecToVideoMs);
        const text = (msg.text ?? msg.transcript ?? '').trim() || words.map((w) => w.text).join(' ');
        if (!text && words.length === 0) return;

        options.onResult({
          text,
          language: msg.language_code,
          ...(words.length > 0 ? { words } : {}),
          isFinal: isCommitted,
          speechFinal: isCommitted,
          epochId,
          timingPrecision: words.length > 0 ? 'word' : 'vad-chunk',
        });
      };
    });
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    const rawBase = trimTrailingSlash(this.profile.baseUrl) || 'https://api.elevenlabs.io/v1';
    const apiKey = this.profile.apiKey.trim();

    if (!apiKey && !isLocalEndpoint(rawBase)) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: 'ASR_NOT_CONFIGURED',
        error: 'ElevenLabs API key is required.',
      };
    }

    if (rawBase.startsWith('ws://') && isLocalEndpoint(rawBase)) {
      try {
        const session = await this.openStream({
          onResult: () => {},
          onError: () => {},
          onClose: () => {},
        });
        await session.close();
        return {
          ok: true,
          latencyMs: Date.now() - start,
          message: 'Connected to local ElevenLabs WebSocket stub.',
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: err instanceof ProviderError ? err.code : 'NETWORK_ERROR',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const base = this.getHttpBase().replace(/\/speech-to-text$/, '');
    const headers: Record<string, string> = {};
    if (apiKey) headers['xi-api-key'] = apiKey;

    try {
      const res = await this.fetchImpl(`${base}/models`, {
        method: 'GET',
        headers,
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_AUTH_FAILED',
          error: `ElevenLabs authentication failed (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: res.status === 429 ? 'ASR_RATE_LIMITED' : 'ASR_ERROR',
          error: `ElevenLabs check failed (HTTP ${res.status}).`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: 'ElevenLabs Scribe API key verified.',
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
