// ============================================================
// SubFlow AI 字幕 v1.0 — AssemblyAI Universal-2 ASR 适配器
// 1. 批处理：POST {baseUrl}/upload -> POST {baseUrl}/transcript -> GET 轮询完成（词级 ms 时间戳 + 说话人）
// 2. 实时流式：POST {baseUrl}/realtime/token 换临时 token 开 WS（兼容本地 ws://127.0.0.1 stub）
// ============================================================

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

export interface AssemblyAiAsrDeps {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WebSocketLikeConstructor;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface AssemblyAiWord {
  text?: string;
  start?: number; // milliseconds!
  end?: number; // milliseconds!
  confidence?: number;
  speaker?: string | number | null;
}

interface AssemblyAiTranscriptResponse {
  id?: string;
  status?: 'queued' | 'processing' | 'completed' | 'error' | string;
  text?: string | null;
  language_code?: string;
  words?: AssemblyAiWord[] | null;
  error?: string;
}

interface AssemblyAiRealtimeMessage {
  message_type?: string;
  text?: string;
  words?: AssemblyAiWord[];
  error?: string;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function mapAssemblyWords(
  rawWords: ReadonlyArray<AssemblyAiWord>,
  mapMs: (rawMs: number) => number,
): WordToken[] {
  const words: WordToken[] = [];
  for (const w of rawWords) {
    const text = (w.text ?? '').trim();
    if (!text) continue;
    if (typeof w.start !== 'number' || !Number.isFinite(w.start)) continue;
    const startMs = mapMs(w.start);
    const endMs = Math.max(
      startMs + 40,
      mapMs(typeof w.end === 'number' && Number.isFinite(w.end) ? w.end : w.start + 120),
    );
    const speaker =
      w.speaker !== undefined && w.speaker !== null && String(w.speaker).trim()
        ? `S${String(w.speaker).trim()}`
        : undefined;

    words.push({
      text,
      startMs,
      endMs,
      hasLeadingSpace: words.length > 0,
      ...(typeof w.confidence === 'number' ? { confidence: w.confidence } : {}),
      ...(speaker ? { speaker } : {}),
    });
  }
  return words;
}

export class AssemblyAiAsrProvider implements AsrProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'assemblyai' as const;
  public readonly capabilities: AsrCapabilities;
  private readonly profile: AsrProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: WebSocketLikeConstructor;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(profile: AsrProfile, deps: AssemblyAiAsrDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.WebSocketImpl = deps.WebSocketImpl ?? globalThis.WebSocket;
    this.pollIntervalMs = deps.pollIntervalMs ?? 600;
    this.maxPollAttempts = deps.maxPollAttempts ?? 200;
    this.sleepFn = deps.sleep ?? defaultSleep;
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
    const raw = trimTrailingSlash(this.profile.baseUrl) || 'https://api.assemblyai.com/v2';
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
    if (!apiKey && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'AssemblyAI API key is required.',
      });
    }

    const blob = toBlob(audio, 'audio/wav');
    const maxBytes = this.capabilities.maxFileBytes;
    if (maxBytes && blob.size > maxBytes) {
      throw new ProviderError({
        code: 'ASR_FILE_TOO_LARGE',
        message: `Audio size (${blob.size} bytes) exceeds AssemblyAI limit.`,
      });
    }

    const authHeaders: Record<string, string> = {};
    if (apiKey) authHeaders.Authorization = apiKey;

    // 1. 上传音频
    let uploadRes: Response;
    try {
      uploadRes = await this.fetchImpl(`${base}/upload`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
        },
        body: blob,
        signal: options.signal,
      });
    } catch (err) {
      if (isAbortLike(err)) throw err;
      throw new ProviderError({
        code: 'NETWORK_ERROR',
        message: 'Network error while uploading audio to AssemblyAI.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!uploadRes.ok) {
      const detail = await safeReadErrorBody(uploadRes);
      throw mapAsrHttpError(uploadRes, detail);
    }

    const uploadData = (await uploadRes.json()) as { upload_url?: string };
    const uploadUrl = (uploadData.upload_url ?? '').trim();
    if (!uploadUrl) {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: 'AssemblyAI /upload did not return an upload_url.',
      });
    }

    // 2. 创建转写任务
    const rawModel = (options.model ?? this.profile.model ?? 'universal-2').trim().toLowerCase();
    const lang = (options.language ?? this.profile.language ?? '').trim();
    const createBody: Record<string, unknown> = {
      audio_url: uploadUrl,
      speech_model: rawModel === 'nano' ? 'nano' : 'best',
      speaker_labels: Boolean(options.diarize ?? this.profile.diarize),
    };
    if (lang && lang !== 'auto' && lang !== 'multi') {
      createBody.language_code = lang.split('-')[0].toLowerCase();
    } else {
      createBody.language_detection = true;
    }

    let createRes: Response;
    try {
      createRes = await this.fetchImpl(`${base}/transcript`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(createBody),
        signal: options.signal,
      });
    } catch (err) {
      if (isAbortLike(err)) throw err;
      throw new ProviderError({
        code: 'NETWORK_ERROR',
        message: 'Network error while submitting AssemblyAI transcript.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!createRes.ok) {
      const detail = await safeReadErrorBody(createRes);
      throw mapAsrHttpError(createRes, detail);
    }

    let transcript = (await createRes.json()) as AssemblyAiTranscriptResponse;
    const transcriptId = (transcript.id ?? '').trim();

    // 3. 轮询直到 completed / error
    let attempts = 0;
    while (
      transcript.status !== 'completed' &&
      transcript.status !== 'error' &&
      transcriptId &&
      attempts < this.maxPollAttempts
    ) {
      attempts++;
      await this.sleepFn(this.pollIntervalMs, options.signal);

      let pollRes: Response;
      try {
        pollRes = await this.fetchImpl(`${base}/transcript/${encodeURIComponent(transcriptId)}`, {
          method: 'GET',
          headers: authHeaders,
          signal: options.signal,
        });
      } catch (err) {
        if (isAbortLike(err)) throw err;
        throw new ProviderError({
          code: 'NETWORK_ERROR',
          message: 'Network error while polling AssemblyAI transcript.',
          retryable: true,
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      if (!pollRes.ok) {
        const detail = await safeReadErrorBody(pollRes);
        throw mapAsrHttpError(pollRes, detail);
      }

      transcript = (await pollRes.json()) as AssemblyAiTranscriptResponse;
    }

    if (transcript.status === 'error') {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: transcript.error || 'AssemblyAI transcription job failed.',
      });
    }
    if (transcript.status !== 'completed') {
      throw new ProviderError({
        code: 'ASR_ERROR',
        message: 'AssemblyAI transcription polling timed out.',
        retryable: true,
      });
    }

    const offsetMs = Math.max(0, Math.round(options.chunkStartMs ?? 0));
    const rawWords = Array.isArray(transcript.words) ? transcript.words : [];
    const words = mapAssemblyWords(rawWords, (ms) => offsetMs + Math.max(0, Math.round(ms)));
    const text = (transcript.text ?? '').trim() || words.map((w) => w.text).join(' ');

    return {
      text,
      language: transcript.language_code,
      ...(words.length > 0 ? { words } : {}),
      isFinal: true,
      speechFinal: true,
      chunkStartMs: offsetMs,
      ...(options.chunkEndMs !== undefined ? { chunkEndMs: options.chunkEndMs } : {}),
      timingPrecision: words.length > 0 ? 'word' : 'vad-chunk',
    };
  }

  private async resolveRealtimeWsUrl(options: AsrStreamOptions): Promise<string> {
    const rawBase = trimTrailingSlash(this.profile.baseUrl) || 'https://api.assemblyai.com/v2';
    const sampleRate = options.sampleRate ?? 16000;

    if (rawBase.startsWith('ws://') || rawBase.startsWith('wss://')) {
      const wsUrl = new URL(rawBase);
      if (!wsUrl.searchParams.has('sample_rate')) {
        wsUrl.searchParams.set('sample_rate', String(sampleRate));
      }
      return wsUrl.toString();
    }

    const apiKey = this.profile.apiKey.trim();
    if (!apiKey && !isLocalEndpoint(rawBase)) {
      throw new ProviderError({
        code: 'ASR_NOT_CONFIGURED',
        message: 'AssemblyAI API key is required for realtime streaming.',
      });
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = apiKey;

    let res: Response;
    try {
      res = await this.fetchImpl(`${rawBase}/realtime/token`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expires_in: 3600 }),
      });
    } catch (err) {
      throw new ProviderError({
        code: 'NETWORK_ERROR',
        message: 'Failed to request AssemblyAI realtime token.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!res.ok) {
      const detail = await safeReadErrorBody(res);
      throw mapAsrHttpError(res, detail);
    }

    const data = (await res.json()) as { token?: string };
    const token = (data.token ?? '').trim();
    if (!token) {
      throw new ProviderError({
        code: 'ASR_AUTH_FAILED',
        message: 'AssemblyAI did not return a valid realtime token.',
      });
    }

    const wsBase = rawBase.startsWith('http://')
      ? `ws://${rawBase.slice('http://'.length)}`
      : `wss://${rawBase.slice('https://'.length)}`;
    const wsUrl = new URL(`${wsBase}/realtime/ws`);
    wsUrl.searchParams.set('sample_rate', String(sampleRate));
    wsUrl.searchParams.set('token', token);
    return wsUrl.toString();
  }

  public async openStream(options: AsrStreamOptions): Promise<AsrStreamSession> {
    const wsUrl = await this.resolveRealtimeWsUrl(options);
    const sampleRate = options.sampleRate ?? 16000;

    return new Promise<AsrStreamSession>((resolve, reject) => {
      let settled = false;
      let closed = false;
      const ws = new this.WebSocketImpl(wsUrl);
      ws.binaryType = 'arraybuffer';

      let sentAudioMs = 0;
      let anchorAudioMs = 0;
      let anchorVideoMs = options.initialTimeline?.videoTimeMs ?? 0;
      let playbackRate = options.initialTimeline?.playbackRate ?? 1;
      let epochId = options.initialTimeline?.epochId ?? 0;

      const mapStreamMsToVideoMs = (rawMs: number): number => {
        const delta = Math.max(0, rawMs - anchorAudioMs);
        return Math.max(0, Math.round(anchorVideoMs + delta * playbackRate));
      };

      const session: AsrStreamSession = {
        send(chunk: Int16Array | ArrayBuffer | Uint8Array): void {
          if (closed || ws.readyState !== 1) return;
          sentAudioMs += (chunk.byteLength / 2 / sampleRate) * 1000;
          ws.send(chunk as ArrayBuffer);
        },
        updateTimeline(event: TimelineSyncEvent): void {
          epochId = event.epochId;
          anchorAudioMs = sentAudioMs;
          anchorVideoMs = event.videoTimeMs;
          playbackRate = event.playbackRate > 0 ? event.playbackRate : 1;
        },
        keepAlive(): void {
          // AssemblyAI realtime accepts empty ping/noop or audio frames
        },
        finalize(): void {
          if (!closed && ws.readyState === 1) {
            ws.send(JSON.stringify({ force_end_utterance: true }));
          }
        },
        close(): Promise<void> {
          if (closed) return Promise.resolve();
          closed = true;
          try {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ terminate_session: true }));
            }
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
          message: 'AssemblyAI Realtime WebSocket error.',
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
              message: `AssemblyAI WebSocket closed before open (code ${ev.code})`,
              retryable: ev.code !== 1008,
            }),
          );
          return;
        }
        options.onClose(ev.code, ev.reason);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let msg: AssemblyAiRealtimeMessage;
        try {
          msg = JSON.parse(ev.data) as AssemblyAiRealtimeMessage;
        } catch {
          return;
        }

        if (msg.error) {
          options.onError({
            code: 'ASR_ERROR',
            message: msg.error,
            retryable: true,
          });
          return;
        }

        const isFinal = msg.message_type === 'FinalTranscript';
        const isPartial = msg.message_type === 'PartialTranscript';
        if (!isFinal && !isPartial) return;

        const rawWords = Array.isArray(msg.words) ? msg.words : [];
        const words = mapAssemblyWords(rawWords, mapStreamMsToVideoMs);
        const text = (msg.text ?? '').trim() || words.map((w) => w.text).join(' ');
        if (!text && words.length === 0) return;

        options.onResult({
          text,
          ...(words.length > 0 ? { words } : {}),
          isFinal,
          speechFinal: isFinal,
          epochId,
          timingPrecision: words.length > 0 ? 'word' : 'vad-chunk',
        });
      };
    });
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    const base = this.getHttpBase();
    const apiKey = this.profile.apiKey.trim();

    if (!apiKey && !isLocalEndpoint(base)) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: 'ASR_NOT_CONFIGURED',
        error: 'AssemblyAI API key is required.',
      };
    }

    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = apiKey;

    try {
      const res = await this.fetchImpl(`${base}/transcript?limit=1`, {
        method: 'GET',
        headers,
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_AUTH_FAILED',
          error: `AssemblyAI authentication failed (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: res.status === 429 ? 'ASR_RATE_LIMITED' : 'ASR_ERROR',
          error: `AssemblyAI check failed (HTTP ${res.status}).`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: 'AssemblyAI API key verified.',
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
