import { concatInt16Arrays, encodePcm16ToWavBlob } from '@/core/utils/wav';
import { createAsrProvider } from '@/providers/asr';
import { isAbortLike, ProviderError } from '@/providers/errors';
import type { VadRuntimeConfig } from '@/shared/messages';
import type {
  AsrProfile,
  AsrProvider,
  AsrResult,
  AsrStreamSession,
  ErrorCode,
  TimelineSyncEvent,
} from '@/shared/types';

const SAMPLE_RATE = 16000;
const PRE_ROLL_MS = 300;
const MAX_HTTP_CONCURRENCY = 2;
const KEEPALIVE_INTERVAL_MS = 5000;
const AUDIO_LEVEL_THROTTLE_MS = 140;

const NOISE_FLOOR_MIN_RMS = 0.004;
const NOISE_FLOOR_MAX_RMS = 0.08;
const BREATH_DIP_MULTIPLIER = 1.42;
const FIRST_CHUNK_CAP_MS = 3800;
const ROLLING_CHUNK_CAP_MS = 6500;
const MICRO_DIP_WINDOW_START_MS = 4500;

function clampNoiseFloor(value: number): number {
  if (!Number.isFinite(value)) return NOISE_FLOOR_MIN_RMS;
  return Math.min(NOISE_FLOOR_MAX_RMS, Math.max(NOISE_FLOOR_MIN_RMS, value));
}

export interface AudioCaptureCallbacks {
  onResult: (result: AsrResult) => void;
  onUtteranceEnd: (videoTimeMs: number) => void;
  onAudioLevel: (rms: number) => void;
  onError: (code: ErrorCode, detail: string, retryable: boolean) => void;
  onAsrUsage?: (durationSeconds: number, latencyMs: number, isError?: boolean) => void;
}

export interface AudioCaptureConfig {
  tabId: number;
  videoKey: string;
  asrProfile: AsrProfile;
  sourceLang: string;
  vad: VadRuntimeConfig;
  initialTimeline: TimelineSyncEvent;
}

interface PendingHttpJob {
  seq: number;
  epochId: number;
  audio: Blob | Uint8Array;
  startVideoMs: number;
  durationMs: number;
}

function samplesToMs(samples: number): number {
  return Math.round((samples / SAMPLE_RATE) * 1000);
}

function msToSamples(ms: number): number {
  return Math.round((ms / 1000) * SAMPLE_RATE);
}

function takeTailSamplesWithRms(
  frames: ReadonlyArray<Int16Array>,
  frameRms: ReadonlyArray<number>,
  targetSamples: number,
): { frames: Int16Array[]; rms: number[] } {
  if (targetSamples <= 0 || frames.length === 0) return { frames: [], rms: [] };
  const outFrames: Int16Array[] = [];
  const outRms: number[] = [];
  let remaining = targetSamples;
  for (let i = frames.length - 1; i >= 0 && remaining > 0; i--) {
    const frame = frames[i];
    const r = frameRms[i] ?? 0;
    if (frame.length <= remaining) {
      outFrames.unshift(frame.slice());
      outRms.unshift(r);
      remaining -= frame.length;
    } else {
      outFrames.unshift(frame.slice(frame.length - remaining));
      outRms.unshift(r);
      remaining = 0;
    }
  }
  return { frames: outFrames, rms: outRms };
}

/**
 * 统一音频捕获与识别控制器（运行于 Offscreen Document，也可在 SW 中复用处理 getDisplayMedia 兜底流）。
 * - 模式 A：Deepgram WebSocket 实时流式（直推 PCM16 + 5s KeepAlive + Finalize）
 * - 模式 B：HTTP 分段 ASR（Groq / OpenAI 兼容 / 硅基流动，双阈值 RMS VAD + hangover 切分 + WAV 封装 + 并发 ≤ 2）
 */
export class AudioCaptureController {
  private readonly config: AudioCaptureConfig;
  private readonly callbacks: AudioCaptureCallbacks;
  private readonly provider: AsrProvider;
  private readonly abortController = new AbortController();

  private vad: VadRuntimeConfig;
  private timeline: TimelineSyncEvent;
  private lastTimelineWallMs: number;
  private started = false;
  private stopped = false;

  // Mode A: Streaming WS
  private wsSession: AsrStreamSession | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private streamedSamplesSinceFlush = 0;
  private streamConnectWallMs = 0;

  // Mode B: HTTP Chunked VAD (with Adaptive Music/Singing Noise-Floor & Fast First-Chunk Cap)
  private preRollFrames: Int16Array[] = [];
  private preRollFrameRms: number[] = [];
  private preRollSamples = 0;
  private activeFrames: Int16Array[] = [];
  private activeFrameRms: number[] = [];
  private activeSamples = 0;
  private isSpeaking = false;
  private silenceAccumMs = 0;
  private chunkStartVideoMs = 0;
  private chunkSeq = 0;
  private chunksFlushedInEpoch = 0;
  private noiseFloorRms = 0.008;
  private httpQueue: PendingHttpJob[] = [];
  private activeHttpCount = 0;

  private lastLevelEmitMs = 0;

  constructor(config: AudioCaptureConfig, callbacks: AudioCaptureCallbacks) {
    this.config = config;
    this.callbacks = callbacks;
    this.vad = { ...config.vad };
    this.noiseFloorRms = clampNoiseFloor((config.vad.energyThreshold || 0.015) * 0.55);
    this.timeline = { ...config.initialTimeline };
    this.lastTimelineWallMs = Date.now();
    this.provider = createAsrProvider(config.asrProfile);
  }

  public getNoiseFloorRms(): number {
    return this.noiseFloorRms;
  }

  public getChunksFlushedInEpoch(): number {
    return this.chunksFlushedInEpoch;
  }

  public get isStreamingMode(): boolean {
    return Boolean(
      this.config.asrProfile.streaming &&
        this.provider.capabilities.streaming &&
        this.provider.openStream,
    );
  }

  public estimateVideoTimeMs(): number {
    if (this.timeline.paused) return Math.max(0, Math.round(this.timeline.videoTimeMs));
    const elapsed = Math.max(0, Date.now() - this.lastTimelineWallMs);
    const rate = this.timeline.playbackRate > 0 ? this.timeline.playbackRate : 1;
    return Math.max(0, Math.round(this.timeline.videoTimeMs + elapsed * rate));
  }

  public async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;

    if (this.isStreamingMode && this.provider.openStream) {
      this.streamConnectWallMs = Date.now();
      try {
        const lang =
          this.config.sourceLang && this.config.sourceLang !== 'auto'
            ? this.config.sourceLang
            : (this.config.asrProfile.language ?? 'multi');

        this.wsSession = await this.provider.openStream({
          model: this.config.asrProfile.model,
          language: lang,
          sampleRate: SAMPLE_RATE,
          interimResults: true,
          smartFormat: true,
          utteranceEndMs: Math.max(800, this.vad.silenceMs || 1000),
          endpointingMs: Math.min(800, Math.max(300, Math.round((this.vad.silenceMs || 650) * 0.7))),
          diarize: this.config.asrProfile.diarize,
          initialTimeline: { ...this.timeline },
          onResult: (result) => {
            if (this.stopped) return;
            this.callbacks.onResult({
              ...result,
              epochId: result.epochId ?? this.timeline.epochId,
            });
          },
          onUtteranceEnd: (videoTimeMs) => {
            if (this.stopped) return;
            this.callbacks.onUtteranceEnd(
              Number.isFinite(videoTimeMs) ? videoTimeMs : this.estimateVideoTimeMs(),
            );
          },
          onError: (err) => {
            if (this.stopped) return;
            this.callbacks.onError(err.code, err.detail || err.message, err.retryable);
          },
          onClose: () => {
            this.wsSession = null;
            this.clearKeepAlive();
          },
        });

        this.keepAliveTimer = setInterval(() => {
          if (this.stopped || !this.wsSession) return;
          try {
            this.wsSession.keepAlive();
          } catch {
            // ignore transient close race
          }
        }, KEEPALIVE_INTERVAL_MS);
      } catch (err) {
        if (err instanceof ProviderError) {
          this.callbacks.onError(err.code, err.detail || err.message, err.retryable);
        } else {
          this.callbacks.onError(
            'ASR_ERROR',
            err instanceof Error ? err.message : 'Failed to open ASR stream.',
            true,
          );
        }
        throw err;
      }
    }
  }

  public updateTimeline(event: TimelineSyncEvent): void {
    if (this.stopped) return;
    const epochChanged = event.epochId !== this.timeline.epochId;
    const wasPaused = this.timeline.paused;
    this.timeline = { ...event };
    this.lastTimelineWallMs = Date.now();

    if (epochChanged) {
      this.chunksFlushedInEpoch = 0;
      this.resetVadBuffer();
      if (this.wsSession) {
        try {
          this.wsSession.finalize();
          this.wsSession.updateTimeline?.({ ...event });
        } catch {
          // ignore
        }
      }
      return;
    }

    if (!wasPaused && event.paused) {
      if (this.isStreamingMode) {
        try {
          this.wsSession?.finalize();
        } catch {
          // ignore
        }
      } else {
        this.flushVadChunk(true);
      }
    }

    if (this.wsSession) {
      try {
        this.wsSession.updateTimeline?.({ ...event });
      } catch {
        // ignore
      }
    }
  }

  public updateVad(vad: VadRuntimeConfig): void {
    this.vad = { ...vad };
  }

  public pushPcmFrame(pcm: Int16Array, rms: number, startVideoMsOverride?: number): void {
    if (this.stopped || !this.started || pcm.length === 0) return;

    const now = Date.now();
    if (now - this.lastLevelEmitMs >= AUDIO_LEVEL_THROTTLE_MS) {
      this.lastLevelEmitMs = now;
      this.callbacks.onAudioLevel(Math.min(1, Math.max(0, rms)));
    }

    if (this.isStreamingMode) {
      if (!this.wsSession) return;
      // 暂停时不发送音频帧，避免空耗流式计费（KeepAlive 保活连接）
      if (this.timeline.paused) return;
      try {
        this.streamedSamplesSinceFlush += pcm.length;
        this.wsSession.send(pcm);
        if (this.streamedSamplesSinceFlush >= SAMPLE_RATE * 5) {
          const secs = this.streamedSamplesSinceFlush / SAMPLE_RATE;
          this.streamedSamplesSinceFlush = 0;
          this.callbacks.onAsrUsage?.(secs, Math.max(20, Date.now() - this.streamConnectWallMs), false);
          this.streamConnectWallMs = Date.now();
        }
      } catch (err) {
        this.callbacks.onError(
          'ASR_ERROR',
          err instanceof Error ? err.message : 'Failed to send audio frame.',
          true,
        );
      }
      return;
    }

    this.processHttpVadFrame(pcm, rms, startVideoMsOverride);
  }

  public pushPreEncodedWav(
    wavBytes: Uint8Array,
    startVideoMs: number,
    durationMs: number,
    epochId: number,
  ): void {
    if (this.stopped || !this.started || wavBytes.byteLength === 0) return;
    this.enqueueHttpJob({
      seq: ++this.chunkSeq,
      epochId,
      audio: wavBytes,
      startVideoMs,
      durationMs,
    });
  }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearKeepAlive();

    if (this.wsSession) {
      if (this.streamedSamplesSinceFlush > 0) {
        const secs = this.streamedSamplesSinceFlush / SAMPLE_RATE;
        this.streamedSamplesSinceFlush = 0;
        this.callbacks.onAsrUsage?.(secs, 50, false);
      }
      const session = this.wsSession;
      this.wsSession = null;
      try {
        session.finalize();
      } catch {
        // ignore
      }
      try {
        await session.close();
      } catch {
        // ignore
      }
    }

    this.abortController.abort();
    this.resetVadBuffer();
    this.httpQueue = [];
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private resetVadBuffer(): void {
    this.preRollFrames = [];
    this.preRollFrameRms = [];
    this.preRollSamples = 0;
    this.activeFrames = [];
    this.activeFrameRms = [];
    this.activeSamples = 0;
    this.isSpeaking = false;
    this.silenceAccumMs = 0;
  }

  private updateNoiseFloor(rms: number, frameMs: number): void {
    const safeRms = Number.isFinite(rms) && rms >= 0 ? rms : 0;
    const scale = Math.max(0.2, Math.min(3, frameMs / 100));
    if (safeRms < this.noiseFloorRms) {
      const downAlpha = Math.min(0.65, 0.16 * scale);
      this.noiseFloorRms = clampNoiseFloor(
        this.noiseFloorRms + (safeRms - this.noiseFloorRms) * downAlpha,
      );
      return;
    }
    // Slow upward EMA toward lower background envelope (~0.62x foreground energy)
    // so background accompaniment lifts noiseFloorRms while steady speech never triggers self-silence.
    const target = Math.min(NOISE_FLOOR_MAX_RMS, safeRms * 0.62);
    if (target > this.noiseFloorRms) {
      const upAlpha = Math.min(0.35, 0.08 * scale);
      this.noiseFloorRms = clampNoiseFloor(
        this.noiseFloorRms + (target - this.noiseFloorRms) * upAlpha,
      );
    }
  }

  private processHttpVadFrame(
    pcm: Int16Array,
    rms: number,
    startVideoMsOverride?: number,
  ): void {
    const frameMs = samplesToMs(pcm.length);
    const baseEnergy = Math.max(NOISE_FLOOR_MIN_RMS, this.vad.energyThreshold || 0.015);
    const speechOn = Math.max(baseEnergy, this.noiseFloorRms * 1.25);
    const breathDipThreshold = Math.max(baseEnergy, this.noiseFloorRms * BREATH_DIP_MULTIPLIER);
    const hangoverMs = Math.max(300, Math.min(1800, this.vad.silenceMs || 650));

    const rawMaxChunkMs = Math.max(1500, Math.min(18000, this.vad.maxChunkMs || 15000));
    const firstChunkMaxMs = Math.min(rawMaxChunkMs, FIRST_CHUNK_CAP_MS);
    const isFirstChunk = this.chunksFlushedInEpoch === 0;
    const effectiveMaxChunkMs = isFirstChunk
      ? firstChunkMaxMs
      : Math.min(rawMaxChunkMs, ROLLING_CHUNK_CAP_MS);
    const effectiveMinChunkMs = Math.max(
      800,
      Math.min(
        effectiveMaxChunkMs - 400,
        this.vad.minChunkMs || 1200,
        isFirstChunk ? 1600 : 2400,
      ),
    );

    if (!this.isSpeaking) {
      if (rms >= speechOn && !this.timeline.paused) {
        this.isSpeaking = true;
        this.silenceAccumMs = 0;
        const preRollMs = samplesToMs(this.preRollSamples);
        const nowVideoMs =
          startVideoMsOverride !== undefined ? startVideoMsOverride : this.estimateVideoTimeMs();
        this.chunkStartVideoMs = Math.max(0, nowVideoMs - preRollMs);
        this.activeFrames = [...this.preRollFrames, pcm.slice()];
        this.activeFrameRms = [...this.preRollFrameRms, rms];
        this.activeSamples = this.preRollSamples + pcm.length;
        this.preRollFrames = [];
        this.preRollFrameRms = [];
        this.preRollSamples = 0;
        this.updateNoiseFloor(rms, frameMs);
      } else {
        this.appendPreRoll(pcm, rms);
        this.updateNoiseFloor(rms, frameMs);
      }
      return;
    }

    this.activeFrames.push(pcm.slice());
    this.activeFrameRms.push(rms);
    this.activeSamples += pcm.length;
    const accumMs = samplesToMs(this.activeSamples);

    if (rms >= breathDipThreshold) {
      this.silenceAccumMs = 0;
    } else {
      this.silenceAccumMs += frameMs;
    }
    this.updateNoiseFloor(rms, frameMs);

    if (this.silenceAccumMs >= hangoverMs && accumMs >= effectiveMinChunkMs) {
      this.flushVadChunk(true, false);
      return;
    }

    // 较短有效语段在持续静音 2.2x hangover 后也切出，避免一直卡住不出字
    if (this.silenceAccumMs >= hangoverMs * 2.2) {
      if (accumMs >= 500) {
        this.flushVadChunk(true, false);
      } else {
        this.resetVadBuffer();
      }
      return;
    }

    // 后续连续歌唱/语流在 [4500ms..6500ms] 窗口内优先在局部能量极小值（换气微谷）处平滑切分
    if (
      !isFirstChunk &&
      effectiveMaxChunkMs > MICRO_DIP_WINDOW_START_MS &&
      accumMs >= MICRO_DIP_WINDOW_START_MS + frameMs &&
      accumMs < effectiveMaxChunkMs &&
      this.activeFrameRms.length >= 3
    ) {
      const n = this.activeFrameRms.length;
      const prevPrev = this.activeFrameRms[n - 3];
      const prev = this.activeFrameRms[n - 2];
      const curr = this.activeFrameRms[n - 1];
      const meanRms =
        this.activeFrameRms.reduce((sum, val) => sum + val, 0) / Math.max(1, n);
      const prevAccumMs = accumMs - frameMs;
      if (
        prevAccumMs >= MICRO_DIP_WINDOW_START_MS &&
        prev < prevPrev &&
        prev < curr &&
        prev <= meanRms * 0.78
      ) {
        this.flushVadChunkAtFrame(n - 2, false, true);
        return;
      }
    }

    if (accumMs >= effectiveMaxChunkMs) {
      if (!isFirstChunk && effectiveMaxChunkMs > MICRO_DIP_WINDOW_START_MS) {
        const valleyIdx = this.findMicroDipSplitIndex(MICRO_DIP_WINDOW_START_MS);
        this.flushVadChunkAtFrame(valleyIdx, false, true);
      } else {
        this.flushVadChunk(false, true);
      }
    }
  }

  private findMicroDipSplitIndex(windowStartMs: number): number {
    const count = this.activeFrames.length;
    if (count <= 1) return Math.max(0, count - 1);

    let cumSamples = 0;
    let bestIdx = count - 1;
    let minRms = Number.POSITIVE_INFINITY;
    let maxRms = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < count; i++) {
      cumSamples += this.activeFrames[i].length;
      const atMs = samplesToMs(cumSamples);
      if (atMs < windowStartMs) continue;
      const r = this.activeFrameRms[i] ?? 0;
      if (r < minRms) {
        minRms = r;
        bestIdx = i;
      }
      if (r > maxRms) {
        maxRms = r;
      }
    }

    // 若窗口内为纯恒定幅值（无微谷波动），直接在当前末尾切分
    if (!Number.isFinite(minRms) || maxRms <= 0 || minRms >= maxRms * 0.96) {
      return count - 1;
    }
    return bestIdx;
  }

  private appendPreRoll(pcm: Int16Array, rms: number): void {
    const maxSamples = msToSamples(PRE_ROLL_MS);
    this.preRollFrames.push(pcm.slice());
    this.preRollFrameRms.push(rms);
    this.preRollSamples += pcm.length;
    while (this.preRollSamples > maxSamples && this.preRollFrames.length > 1) {
      const removed = this.preRollFrames.shift();
      this.preRollFrameRms.shift();
      if (removed) this.preRollSamples -= removed.length;
    }
  }

  private flushVadChunk(endOfUtterance: boolean, keepOverlap = false): void {
    this.flushVadChunkAtFrame(this.activeFrames.length - 1, endOfUtterance, keepOverlap);
  }

  private flushVadChunkAtFrame(
    splitEndIdx: number,
    endOfUtterance: boolean,
    keepOverlap = false,
  ): void {
    if (this.activeSamples === 0 || this.activeFrames.length === 0) {
      this.isSpeaking = false;
      this.silenceAccumMs = 0;
      return;
    }

    const clampedIdx = Math.max(0, Math.min(this.activeFrames.length - 1, splitEndIdx));
    const emitFrames = this.activeFrames.slice(0, clampedIdx + 1);
    const emitRms = this.activeFrameRms.slice(0, clampedIdx + 1);
    const carryFrames = this.activeFrames.slice(clampedIdx + 1);
    const carryRms = this.activeFrameRms.slice(clampedIdx + 1);

    const emitSamples = emitFrames.reduce((sum, f) => sum + f.length, 0);
    const durationMs = samplesToMs(emitSamples);
    const startVideoMs = this.chunkStartVideoMs;
    const epochId = this.timeline.epochId;

    if (keepOverlap || carryFrames.length > 0) {
      const maxOverlapMs = Math.min(1200, Math.max(320, Math.round(durationMs * 0.25)));
      const overlapMs = keepOverlap
        ? Math.min(maxOverlapMs, Math.max(320, this.vad.overlapMs || 800))
        : 0;
      const tail =
        overlapMs > 0
          ? takeTailSamplesWithRms(emitFrames, emitRms, msToSamples(overlapMs))
          : { frames: [], rms: [] };
      const tailSamples = tail.frames.reduce((sum, f) => sum + f.length, 0);
      const carrySamples = carryFrames.reduce((sum, f) => sum + f.length, 0);

      this.activeFrames = [...tail.frames, ...carryFrames];
      this.activeFrameRms = [...tail.rms, ...carryRms];
      this.activeSamples = tailSamples + carrySamples;
      this.chunkStartVideoMs = startVideoMs + Math.max(0, durationMs - samplesToMs(tailSamples));
      this.silenceAccumMs = 0;
      this.isSpeaking = !endOfUtterance && !this.timeline.paused && this.activeSamples > 0;
    } else {
      this.activeFrames = [];
      this.activeFrameRms = [];
      this.activeSamples = 0;
      this.silenceAccumMs = 0;
      this.isSpeaking = false;
    }

    if (durationMs < 350) return;

    this.chunksFlushedInEpoch += 1;
    const merged = concatInt16Arrays(emitFrames);
    const wavBlob = encodePcm16ToWavBlob(merged, SAMPLE_RATE, 1);
    this.enqueueHttpJob({
      seq: ++this.chunkSeq,
      epochId,
      audio: wavBlob,
      startVideoMs,
      durationMs,
    });
  }

  private enqueueHttpJob(job: PendingHttpJob): void {
    // 防止网络阻塞时队列无限堆积，最多保留最新 12 段
    if (this.httpQueue.length >= 12) {
      this.httpQueue.shift();
    }
    this.httpQueue.push(job);
    this.drainHttpQueue();
  }

  private drainHttpQueue(): void {
    if (this.stopped) return;
    while (this.activeHttpCount < MAX_HTTP_CONCURRENCY && this.httpQueue.length > 0) {
      const job = this.httpQueue.shift();
      if (!job) break;
      if (job.epochId !== this.timeline.epochId) continue;
      this.activeHttpCount++;
      void this.runHttpJob(job).finally(() => {
        this.activeHttpCount--;
        this.drainHttpQueue();
      });
    }
  }

  private async runHttpJob(job: PendingHttpJob): Promise<void> {
    if (!this.provider.transcribeBatch) {
      this.callbacks.onError('ASR_ERROR', 'Active ASR provider does not support batch HTTP mode.', false);
      return;
    }
    const lang =
      this.config.sourceLang &&
      this.config.sourceLang !== 'auto' &&
      this.config.sourceLang !== 'multi'
        ? this.config.sourceLang
        : 'auto';
    const chunkEndMs = job.startVideoMs + job.durationMs;

    const startedAt = Date.now();
    try {
      const result = await this.provider.transcribeBatch(job.audio, {
        model: this.config.asrProfile.model,
        language: lang,
        wordTimestamps: this.config.asrProfile.wordTimestamps,
        chunkStartMs: job.startVideoMs,
        chunkEndMs,
        filename: `chunk-${job.seq}.wav`,
        signal: this.abortController.signal,
      });

      this.callbacks.onAsrUsage?.(job.durationMs / 1000, Date.now() - startedAt, false);

      if (this.stopped || job.epochId !== this.timeline.epochId) return;
      if (!result.text.trim() && (!result.words || result.words.length === 0)) return;

      this.callbacks.onResult({
        ...result,
        isFinal: true,
        speechFinal: true,
        epochId: job.epochId,
        chunkStartMs: result.chunkStartMs ?? job.startVideoMs,
        chunkEndMs: result.chunkEndMs ?? chunkEndMs,
      });
    } catch (err) {
      if (this.stopped || isAbortLike(err)) return;
      this.callbacks.onAsrUsage?.(0, Date.now() - startedAt, true);
      if (err instanceof ProviderError) {
        this.callbacks.onError(err.code, err.detail || err.message, err.retryable);
      } else {
        this.callbacks.onError(
          'ASR_ERROR',
          err instanceof Error ? err.message : 'Chunk ASR request failed.',
          true,
        );
      }
    }
  }
}
