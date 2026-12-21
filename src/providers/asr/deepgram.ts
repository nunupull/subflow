// Deepgram Nova-3 实时 WebSocket ASR 适配器
// 使用浏览器子协议 ['token', apiKey]，支持 KeepAlive / Finalize / CloseStream 与词级时间戳映射
// 兼容 wss://api.deepgram.com/v1/listen 及本地 ws://127.0.0.1 测试 stub

import type {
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
import { ProviderError, isLocalEndpoint } from '../errors';

export type WebSocketLikeConstructor = new (
  url: string,
  protocols?: string | string[],
) => WebSocket;

export interface DeepgramAsrDeps {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WebSocketLikeConstructor;
}

interface DeepgramWord {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  confidence?: number;
  speaker?: number | string;
}

interface DeepgramMessage {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  start?: number;
  duration?: number;
  last_word_end?: number;
  channel?: {
    detected_language?: string;
    alternatives?: Array<{
      transcript?: string;
      confidence?: number;
      words?: DeepgramWord[];
    }>;
  };
  err_code?: string;
  err_msg?: string;
}

const DEEPGRAM_ISO_ALIASES: Record<string, string> = {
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
  fra: 'fr',
  fre: 'fr',
  deu: 'de',
  ger: 'de',
  spa: 'es',
  por: 'pt',
  ita: 'it',
  nld: 'nl',
  pol: 'pl',
  ukr: 'uk',
  tur: 'tr',
  hin: 'hi',
  ell: 'el',
  gre: 'el',
};

/**
 * 归一化 Deepgram 流式语言代码：
 * Deepgram `language=multi` 不支持韩语(ko)、中文(zh)、泰语(th)、阿语(ar)、越南语(vi)等。
 * 当传入明确语言或高置信脚本提示（如 ko / ja / zh-CN / ru / th）时，归一化为标准 ISO 语言代码。
 */
export function normalizeDeepgramLanguage(optionLang?: string, profileLang?: string): string {
  const candidate =
    optionLang && optionLang.trim() && optionLang.trim().toLowerCase() !== 'auto'
      ? optionLang.trim()
      : profileLang && profileLang.trim() && profileLang.trim().toLowerCase() !== 'auto'
        ? profileLang.trim()
        : 'multi';

  let lower = candidate.replace(/_/g, '-').toLowerCase();
  if (/^a\.[a-z]/.test(lower)) lower = lower.slice(2);
  if (lower.startsWith('ai-')) lower = lower.slice(3);
  if (!lower || lower === 'auto' || lower === 'multi' || lower === 'und') {
    return 'multi';
  }

  const parts = lower.split('-').filter(Boolean);
  const primary = parts[0] ?? '';
  if (!primary) return 'multi';
  if (primary === 'yue' || parts.includes('yue')) {
    return 'zh';
  }
  return DEEPGRAM_ISO_ALIASES[primary] ?? primary;
}

export function buildDeepgramWsUrl(profile: AsrProfile, options: AsrStreamOptions): string {
  const rawBase = profile.baseUrl.trim() || 'wss://api.deepgram.com/v1/listen';
  const normalizedBase = rawBase.startsWith('http://')
    ? `ws://${rawBase.slice('http://'.length)}`
    : rawBase.startsWith('https://')
      ? `wss://${rawBase.slice('https://'.length)}`
      : rawBase;

  const url = new URL(normalizedBase);
  const model = (options.model ?? profile.model ?? 'nova-3').trim();
  const sampleRate = options.sampleRate ?? 16000;
  const resolvedLang = normalizeDeepgramLanguage(options.language, profile.language);

  url.searchParams.set('model', model);
  url.searchParams.set('encoding', 'linear16');
  url.searchParams.set('sample_rate', String(sampleRate));
  url.searchParams.set('channels', '1');
  url.searchParams.set('interim_results', String(options.interimResults ?? true));
  url.searchParams.set('smart_format', String(options.smartFormat ?? true));
  url.searchParams.set('utterance_end_ms', String(options.utteranceEndMs ?? 1000));
  url.searchParams.set('endpointing', String(options.endpointingMs ?? 300));
  url.searchParams.set('language', resolvedLang);

  if (options.diarize ?? profile.diarize) {
    // 2026 Deepgram Nova-3 流式说话人分离需使用 diarize_model=latest（非旧版 diarize=true / batch v2）
    url.searchParams.set('diarize_model', 'latest');
  }

  if (options.keywords && options.keywords.length > 0) {
    for (const kw of options.keywords.slice(0, 20)) {
      const cleaned = kw.trim();
      if (cleaned) url.searchParams.append('keyterm', cleaned);
    }
  }

  return url.toString();
}

export class DeepgramAsrProvider implements AsrProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'deepgram' as const;
  public readonly capabilities: AsrCapabilities = {
    streaming: true,
    batch: false,
    wordTimestamps: true,
    diarization: true,
    requiresProxyForBrowserWs: false,
    billingMode: 'per-audio-second',
  };

  private readonly profile: AsrProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: WebSocketLikeConstructor;

  constructor(profile: AsrProfile, deps: DeepgramAsrDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.WebSocketImpl = deps.WebSocketImpl ?? globalThis.WebSocket;
  }

  public openStream(options: AsrStreamOptions): Promise<AsrStreamSession> {
    const rawBase = this.profile.baseUrl.trim() || 'wss://api.deepgram.com/v1/listen';
    const apiKey = this.profile.apiKey.trim();
    if (!apiKey && !isLocalEndpoint(rawBase)) {
      return Promise.reject(
        new ProviderError({
          code: 'ASR_NOT_CONFIGURED',
          message: 'Deepgram API key is required.',
        }),
      );
    }

    const wsUrl = buildDeepgramWsUrl(this.profile, options);
    const protocols = apiKey ? ['token', apiKey] : undefined;
    const sampleRate = options.sampleRate ?? 16000;

    return new Promise<AsrStreamSession>((resolve, reject) => {
      let settled = false;
      let closed = false;
      const ws = protocols ? new this.WebSocketImpl(wsUrl, protocols) : new this.WebSocketImpl(wsUrl);
      ws.binaryType = 'arraybuffer';

      // 维护流式音频累计时长 -> 视频时间轴的映射锚点（区分真实 Seek 起点 epochStartAudioMs 与倍速/卡顿校准锚点）
      let sentAudioMs = 0;
      let epochStartAudioMs = 0;
      let anchorAudioMs = 0;
      let anchorVideoMs = options.initialTimeline?.videoTimeMs ?? 0;
      let playbackRate =
        options.initialTimeline?.playbackRate && options.initialTimeline.playbackRate > 0
          ? options.initialTimeline.playbackRate
          : 1;
      let epochId = options.initialTimeline?.epochId ?? 0;

      const mapAudioSecToVideoMs = (sec: number): number => {
        const audioMs = Math.max(epochStartAudioMs, sec * 1000);
        const delta = audioMs - anchorAudioMs;
        return Math.max(0, Math.round(anchorVideoMs + delta * playbackRate));
      };

      const sendJson = (payload: Record<string, unknown>): void => {
        if (closed || ws.readyState !== 1) return;
        ws.send(JSON.stringify(payload));
      };

      const session: AsrStreamSession = {
        send(chunk: Int16Array | ArrayBuffer | Uint8Array): void {
          if (closed || ws.readyState !== 1) return;
          const byteLength = chunk.byteLength;
          sentAudioMs += (byteLength / 2 / sampleRate) * 1000;
          ws.send(chunk as ArrayBuffer);
        },
        updateTimeline(event: TimelineSyncEvent): void {
          const nextRate = event.playbackRate > 0 ? event.playbackRate : 1;
          if (event.epochId !== epochId) {
            epochId = event.epochId;
            epochStartAudioMs = sentAudioMs;
            anchorAudioMs = sentAudioMs;
            anchorVideoMs = event.videoTimeMs;
            playbackRate = nextRate;
          } else {
            // 同 epoch 常规 1s 心跳绝不无条件前推锚点，仅在真实倍速变更或缓冲漂移 > 650ms 时重锚（且保留有符号 delta 映射在途词）
            const predictedVideoMs = anchorVideoMs + (sentAudioMs - anchorAudioMs) * playbackRate;
            const rateChanged = Math.abs(nextRate - playbackRate) > 0.01;
            const clockDrifted = Math.abs(event.videoTimeMs - predictedVideoMs) > 650;
            if (rateChanged || clockDrifted) {
              anchorAudioMs = sentAudioMs;
              anchorVideoMs = event.videoTimeMs;
            }
            playbackRate = nextRate;
          }
        },
        keepAlive(): void {
          sendJson({ type: 'KeepAlive' });
        },
        finalize(): void {
          sendJson({ type: 'Finalize' });
        },
        close(): Promise<void> {
          if (closed) return Promise.resolve();
          closed = true;
          try {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'CloseStream' }));
            }
            ws.close(1000, 'Client closed');
          } catch {
            // ignore close error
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
          message: settled
            ? 'Deepgram WebSocket connection error.'
            : 'Failed to connect to Deepgram WebSocket (check API key or endpoint).',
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
              message: `Deepgram WebSocket closed before open (code ${ev.code})`,
              detail: ev.reason,
              retryable: ev.code !== 1008,
            }),
          );
          return;
        }
        options.onClose(ev.code, ev.reason);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let msg: DeepgramMessage;
        try {
          msg = JSON.parse(ev.data) as DeepgramMessage;
        } catch {
          return;
        }

        if (msg.type === 'Error') {
          options.onError({
            code: msg.err_code === 'INVALID_AUTH' ? 'ASR_AUTH_FAILED' : 'ASR_ERROR',
            message: msg.err_msg || 'Deepgram streaming error',
            detail: msg.err_code,
            retryable: msg.err_code !== 'INVALID_AUTH',
          });
          return;
        }

        if (msg.type === 'UtteranceEnd') {
          const endMs =
            typeof msg.last_word_end === 'number'
              ? mapAudioSecToVideoMs(msg.last_word_end)
              : mapAudioSecToVideoMs(sentAudioMs / 1000);
          options.onUtteranceEnd?.(endMs);
          return;
        }

        if (msg.type !== 'Results') return;
        const alt = msg.channel?.alternatives?.[0];
        if (!alt) return;
        const transcript = (alt.transcript ?? '').trim();
        const rawWords = Array.isArray(alt.words) ? alt.words : [];

        // 若结果完全早于真实 Seek 起点（跨 epoch 过期回调），丢弃；绝不误丢同 epoch 内稍晚到达的正常识别分句
        if (rawWords.length > 0) {
          const lastWordSec = rawWords[rawWords.length - 1].end ?? 0;
          if (lastWordSec * 1000 < epochStartAudioMs - 200) {
            return;
          }
        }

        const words: WordToken[] = [];
        for (const w of rawWords) {
          const text = (w.punctuated_word ?? w.word ?? '').trim();
          if (!text) continue;
          const wsMs = mapAudioSecToVideoMs(typeof w.start === 'number' ? w.start : 0);
          const weMs = Math.max(
            wsMs + 40,
            mapAudioSecToVideoMs(typeof w.end === 'number' ? w.end : (w.start ?? 0) + 0.1),
          );
          words.push({
            text,
            startMs: wsMs,
            endMs: weMs,
            ...(typeof w.confidence === 'number' ? { confidence: w.confidence } : {}),
            ...(w.speaker !== undefined ? { speaker: `S${w.speaker}` } : {}),
          });
        }

        if (!transcript && words.length === 0 && !msg.speech_final) return;

        const result: AsrResult = {
          text: transcript || words.map((w) => w.text).join(' '),
          language: msg.channel?.detected_language,
          ...(words.length > 0 ? { words } : {}),
          isFinal: Boolean(msg.is_final),
          speechFinal: Boolean(msg.speech_final),
          epochId,
          timingPrecision: words.length > 0 ? 'word' : 'vad-chunk',
        };
        options.onResult(result);
      };
    });
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    const rawBase = this.profile.baseUrl.trim() || 'wss://api.deepgram.com/v1/listen';
    const apiKey = this.profile.apiKey.trim();

    if (!apiKey && !isLocalEndpoint(rawBase)) {
      return {
        ok: false,
        latencyMs: 0,
        errorCode: 'ASR_NOT_CONFIGURED',
        error: 'Deepgram API key is required.',
      };
    }

    // 本地 ws:// stub 直接尝试轻量握手后关闭
    if (isLocalEndpoint(rawBase)) {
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
          message: 'Connected to local Deepgram-compatible WebSocket.',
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

    // 官方 Deepgram 通过 /v1/projects 轻量鉴权检查（不消耗识别时长）
    try {
      const parsed = new URL(rawBase);
      const protocol = parsed.protocol === 'ws:' ? 'http:' : 'https:';
      const checkUrl = `${protocol}//${parsed.host}/v1/projects`;
      const res = await this.fetchImpl(checkUrl, {
        method: 'GET',
        headers: { Authorization: `Token ${apiKey}` },
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_AUTH_FAILED',
          error: `Deepgram authentication failed (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'ASR_ERROR',
          error: `Deepgram check failed (HTTP ${res.status}).`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: 'Deepgram API key verified.',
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
