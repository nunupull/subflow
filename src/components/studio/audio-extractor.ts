// ============================================================
// SubFlow Studio — 浏览器端本地音视频高速解码、重采样与双阈值 RMS VAD 切片器
// 严格遵循：零外部直连 fetch、零不安全 DOM sink、纯 Web Audio API + TypedArray
// ============================================================

import { buildVideoKey } from '@/shared/constants';
import { bytesToBase64, encodeInt16Base64 } from '@/shared/messages';
import type { AisubJsonDocument, AsrResult, RawCue, TimingPrecision, WordToken } from '@/shared/types';
import { parseSrt, parseSubtitleText, parseWebVtt } from '@/core/parsers';
import { hashFnv1aSync } from '@/core/utils/hash';
import { encodePcm16ToWavBytes } from '@/core/utils/wav';

export const STUDIO_SAMPLE_RATE = 16000 as const;

const HASH_FULL_FILE_LIMIT_BYTES = 8 * 1024 * 1024; // <= 8MB 全量哈希
const HASH_SLICE_BYTES = 2 * 1024 * 1024; // > 8MB 头/中/尾各采样 2MB

export interface DecodedLocalAudio {
  pcm16: Int16Array;
  sampleRate: typeof STUDIO_SAMPLE_RATE;
  durationMs: number;
  originalSampleRate: number;
  originalChannels: number;
  /** 归一化波形包络峰值（0..1，固定桶数供工作台画布与进度条渲染） */
  waveformPeaks: number[];
}

export interface VadChunkSlice {
  index: number;
  /** 含前后保护垫的切片起点（ms） */
  startMs: number;
  /** 含前后保护垫的切片终点（ms） */
  endMs: number;
  /** 核心语音起点（不含保护垫，ms） */
  speechStartMs: number;
  /** 核心语音终点（不含保护垫，ms） */
  speechEndMs: number;
  durationMs: number;
  rms: number;
  pcm16: Int16Array;
  wavBytes: Uint8Array;
  wavBase64: string;
  pcmBase64: string;
}

export interface VadSlicerOptions {
  /** 进入语音态的较高 RMS 阈值（默认 0.014） */
  onsetThreshold?: number;
  /** 维持语音态的较低 RMS 阈值（默认 0.008） */
  sustainThreshold?: number;
  /** 目标最短自然语音段时长（默认 8000ms；短文件或独立短句仍完整保留） */
  targetMinChunkMs?: number;
  /** 目标最长自然语音段时长（默认 20000ms） */
  targetMaxChunkMs?: number;
  /** 前后保护垫（默认 300ms） */
  padMs?: number;
  /** 帧内短停顿桥接时长（默认 420ms） */
  bridgePauseMs?: number;
  /** 合并相邻语音岛允许跨越的最大静音间隙（默认 1500ms，更长静音直接跳过省费防幻觉） */
  maxMergeSilenceMs?: number;
}

export interface VadSliceSummary {
  chunks: VadChunkSlice[];
  totalDurationMs: number;
  speechDurationMs: number;
  skippedSilenceMs: number;
}

export interface ParallelTranscribeProgress {
  completedChunks: number;
  totalChunks: number;
  activeChunkIndices: number[];
  latestChunkIndex?: number;
  accumulatedWords: number;
  accumulatedCues: number;
}

export interface AggregatedAsrTranscript {
  words: WordToken[];
  cues: RawCue[];
  language?: string;
  timingPrecision: TimingPrecision;
  durationMs: number;
}

export type LocalMediaKind = 'video' | 'audio' | 'subtitle' | 'aisub';

export function detectLocalFileKind(file: File): LocalMediaKind {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.aisub.json') || lower.endsWith('.json')) {
    return 'aisub';
  }
  if (lower.endsWith('.srt') || lower.endsWith('.vtt') || lower.endsWith('.webvtt')) {
    return 'subtitle';
  }
  const mime = (file.type || '').toLowerCase();
  if (
    mime.startsWith('audio/') ||
    /\.(mp3|wav|m4a|aac|flac|ogg|opus|wma)$/i.test(lower)
  ) {
    return 'audio';
  }
  return 'video';
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function fnv1aBytesHex(bytes: Uint8Array): string {
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const step = bytes.length > 1_000_000 ? Math.max(1, Math.floor(bytes.length / 500_000)) : 1;
  for (let i = 0; i < bytes.length; i += step) {
    h1 ^= BigInt(bytes[i]);
    h1 = (h1 * prime) & mask;
  }
  const tail = hashFnv1aSync(`len:${bytes.byteLength}`);
  return `${h1.toString(16).padStart(16, '0').slice(0, 10)}${tail.slice(0, 6)}`;
}

/**
 * 为任意本地文件生成稳定的 16 位内容哈希（<=8MB 全量 SHA-256；大文件头/中/尾采样 SHA-256）
 * 确保相同本地文件再次拖入时命中 `local:{hash}:main` IndexedDB 缓存，<50ms 即刻恢复。
 */
export async function computeLocalFileHash(file: File): Promise<string> {
  let sampleBytes: Uint8Array;

  if (file.size <= HASH_FULL_FILE_LIMIT_BYTES) {
    const buf = await file.arrayBuffer();
    sampleBytes = new Uint8Array(buf);
  } else {
    const midStart = Math.max(0, Math.floor(file.size / 2 - HASH_SLICE_BYTES / 2));
    const tailStart = Math.max(0, file.size - HASH_SLICE_BYTES);
    const [headBuf, midBuf, tailBuf] = await Promise.all([
      file.slice(0, HASH_SLICE_BYTES).arrayBuffer(),
      file.slice(midStart, midStart + HASH_SLICE_BYTES).arrayBuffer(),
      file.slice(tailStart, file.size).arrayBuffer(),
    ]);

    const sizeHeader = new Uint8Array(8);
    const sizeView = new DataView(sizeHeader.buffer);
    sizeView.setBigUint64(0, BigInt(file.size), true);

    const totalLen =
      sizeHeader.byteLength + headBuf.byteLength + midBuf.byteLength + tailBuf.byteLength;
    sampleBytes = new Uint8Array(totalLen);
    let offset = 0;
    sampleBytes.set(sizeHeader, offset);
    offset += sizeHeader.byteLength;
    sampleBytes.set(new Uint8Array(headBuf), offset);
    offset += headBuf.byteLength;
    sampleBytes.set(new Uint8Array(midBuf), offset);
    offset += midBuf.byteLength;
    sampleBytes.set(new Uint8Array(tailBuf), offset);
  }

  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
  if (subtle) {
    const ab = sampleBytes.buffer.slice(
      sampleBytes.byteOffset,
      sampleBytes.byteOffset + sampleBytes.byteLength,
    ) as ArrayBuffer;
    const digest = await subtle.digest('SHA-256', ab);
    return bytesToHex(new Uint8Array(digest)).slice(0, 16);
  }
  return fnv1aBytesHex(sampleBytes).slice(0, 16);
}

export async function buildLocalFileVideoKey(file: File): Promise<{
  hash: string;
  videoKey: string;
}> {
  const hash = await computeLocalFileHash(file);
  return {
    hash,
    videoKey: buildVideoKey('local', hash, 'main'),
  };
}

export function float32ToInt16Pcm(floatSamples: Float32Array): Int16Array {
  const out = new Int16Array(floatSamples.length);
  for (let i = 0; i < floatSamples.length; i++) {
    const s = floatSamples[i];
    const clamped = s <= -1 ? -1 : s >= 1 ? 1 : Number.isFinite(s) ? s : 0;
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

export function computeWaveformPeaks(pcm16: Int16Array, bucketCount = 180): number[] {
  const buckets = Math.max(16, bucketCount);
  if (pcm16.length === 0) {
    return new Array<number>(buckets).fill(0.06);
  }
  const samplesPerBucket = Math.max(1, Math.floor(pcm16.length / buckets));
  const rawPeaks = new Array<number>(buckets).fill(0);
  let globalMax = 0.001;

  for (let b = 0; b < buckets; b++) {
    const start = b * samplesPerBucket;
    const end = b === buckets - 1 ? pcm16.length : Math.min(pcm16.length, start + samplesPerBucket);
    const stride = Math.max(1, Math.floor((end - start) / 256));
    let sumSq = 0;
    let count = 0;
    let peak = 0;
    for (let i = start; i < end; i += stride) {
      const v = Math.abs(pcm16[i]) / 32768;
      if (v > peak) peak = v;
      sumSq += v * v;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    const blended = peak * 0.45 + rms * 0.55;
    rawPeaks[b] = blended;
    if (blended > globalMax) globalMax = blended;
  }

  return rawPeaks.map((v) => Math.max(0.05, Math.min(1, Number((v / globalMax).toFixed(3)))));
}

/**
 * 纯 JS 标准 RIFF WAV 兜底解析与线性重采样（兼容任意无声卡受限测试环境）
 */
export function decodeRiffWavFallback(arrayBuffer: ArrayBuffer): DecodedLocalAudio | null {
  if (arrayBuffer.byteLength < 44) return null;
  const view = new DataView(arrayBuffer);
  const readFourCc = (offset: number): string =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );

  if (readFourCc(0) !== 'RIFF' || readFourCc(8) !== 'WAVE') {
    return null;
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let cursor = 12;
  while (cursor + 8 <= arrayBuffer.byteLength) {
    const chunkId = readFourCc(cursor);
    const chunkSize = view.getUint32(cursor + 4, true);
    const payloadOffset = cursor + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16 && payloadOffset + 16 <= arrayBuffer.byteLength) {
      audioFormat = view.getUint16(payloadOffset, true);
      numChannels = view.getUint16(payloadOffset + 2, true);
      sampleRate = view.getUint32(payloadOffset + 4, true);
      bitsPerSample = view.getUint16(payloadOffset + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = payloadOffset;
      dataLength = Math.min(chunkSize, arrayBuffer.byteLength - payloadOffset);
      break;
    }
    cursor = payloadOffset + chunkSize + (chunkSize % 2);
  }

  if (
    dataOffset < 0 ||
    dataLength <= 0 ||
    numChannels < 1 ||
    sampleRate < 4000 ||
    (audioFormat !== 1 && audioFormat !== 3)
  ) {
    return null;
  }

  const bytesPerSample = bitsPerSample / 8;
  if (![1, 2, 3, 4].includes(bytesPerSample)) return null;
  const frameBytes = bytesPerSample * numChannels;
  const totalFrames = Math.floor(dataLength / frameBytes);
  if (totalFrames <= 0) return null;

  const monoFloat = new Float32Array(totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    let sum = 0;
    const frameBase = dataOffset + f * frameBytes;
    for (let ch = 0; ch < numChannels; ch++) {
      const off = frameBase + ch * bytesPerSample;
      let sample = 0;
      if (audioFormat === 3 && bytesPerSample === 4) {
        sample = view.getFloat32(off, true);
      } else if (bytesPerSample === 2) {
        sample = view.getInt16(off, true) / 32768;
      } else if (bytesPerSample === 1) {
        sample = (view.getUint8(off) - 128) / 128;
      } else if (bytesPerSample === 3) {
        const b0 = view.getUint8(off);
        const b1 = view.getUint8(off + 1);
        const b2 = view.getUint8(off + 2);
        const signed = ((b2 << 24) | (b1 << 16) | (b0 << 8)) >> 8;
        sample = signed / 8388608;
      } else if (bytesPerSample === 4) {
        sample = view.getInt32(off, true) / 2147483648;
      }
      sum += Number.isFinite(sample) ? sample : 0;
    }
    monoFloat[f] = sum / numChannels;
  }

  let resampledFloat: Float32Array;
  if (sampleRate === STUDIO_SAMPLE_RATE) {
    resampledFloat = monoFloat;
  } else {
    const targetLen = Math.max(1, Math.round((totalFrames * STUDIO_SAMPLE_RATE) / sampleRate));
    resampledFloat = new Float32Array(targetLen);
    const ratio = sampleRate / STUDIO_SAMPLE_RATE;
    for (let i = 0; i < targetLen; i++) {
      const srcPos = i * ratio;
      const i0 = Math.min(totalFrames - 1, Math.floor(srcPos));
      const i1 = Math.min(totalFrames - 1, i0 + 1);
      const frac = srcPos - i0;
      resampledFloat[i] = monoFloat[i0] * (1 - frac) + monoFloat[i1] * frac;
    }
  }

  const pcm16 = float32ToInt16Pcm(resampledFloat);
  const durationMs = Math.round((pcm16.length / STUDIO_SAMPLE_RATE) * 1000);
  return {
    pcm16,
    sampleRate: STUDIO_SAMPLE_RATE,
    durationMs,
    originalSampleRate: sampleRate,
    originalChannels: numChannels,
    waveformPeaks: computeWaveformPeaks(pcm16),
  };
}

/**
 * 使用 Web Audio API (`OfflineAudioContext`) 超实时解码本地音视频文件并重采样为 16kHz 单声道 Int16Array。
 */
export async function decodeLocalFileToMono16kPcm(file: File): Promise<DecodedLocalAudio> {
  const rawBuffer = await file.arrayBuffer();
  if (rawBuffer.byteLength === 0) {
    throw new Error('所选文件为空（0 字节），无法提取音轨。');
  }

  const OfflineCtx =
    typeof globalThis !== 'undefined'
      ? globalThis.OfflineAudioContext ||
        (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
          .webkitOfflineAudioContext
      : undefined;

  if (OfflineCtx) {
    try {
      const probeCtx = new OfflineCtx(1, 1, STUDIO_SAMPLE_RATE);
      const decoded = await probeCtx.decodeAudioData(rawBuffer.slice(0));
      const originalSampleRate = decoded.sampleRate;
      const originalChannels = decoded.numberOfChannels;

      let mono16kFloat: Float32Array;
      if (originalSampleRate === STUDIO_SAMPLE_RATE && originalChannels === 1) {
        mono16kFloat = decoded.getChannelData(0);
      } else {
        const targetFrames = Math.max(1, Math.ceil(decoded.duration * STUDIO_SAMPLE_RATE));
        const renderCtx = new OfflineCtx(1, targetFrames, STUDIO_SAMPLE_RATE);
        const source = renderCtx.createBufferSource();
        source.buffer = decoded;
        source.connect(renderCtx.destination);
        source.start(0);
        const rendered = await renderCtx.startRendering();
        mono16kFloat = rendered.getChannelData(0);
      }

      const pcm16 = float32ToInt16Pcm(mono16kFloat);
      const durationMs = Math.round((pcm16.length / STUDIO_SAMPLE_RATE) * 1000);
      return {
        pcm16,
        sampleRate: STUDIO_SAMPLE_RATE,
        durationMs,
        originalSampleRate,
        originalChannels,
        waveformPeaks: computeWaveformPeaks(pcm16),
      };
    } catch (webAudioErr) {
      const wavFallback = decodeRiffWavFallback(rawBuffer);
      if (wavFallback) return wavFallback;
      const detail = webAudioErr instanceof Error ? webAudioErr.message : String(webAudioErr);
      throw new Error(`浏览器无法解码该音视频容器或文件不含音轨（${detail}）。`);
    }
  }

  const wavFallback = decodeRiffWavFallback(rawBuffer);
  if (wavFallback) return wavFallback;
  throw new Error('当前运行环境不支持 Web Audio API 解码。');
}

interface SpeechIsland {
  startMs: number;
  endMs: number;
}

/**
 * 双阈值迟滞 RMS VAD 切片器：
 * - 将 16kHz mono PCM16 切分为 8–20s 的自然语音段（短音频/独立短段完整保留）
 * - 自动跳过长静音段（省去无谓 ASR 费用并消除 Whisper 静音幻觉）
 * - 为每个分片附加 300ms 前后保护垫（相邻近距分片取中点防重叠重复出词）
 */
export function slicePcmWithDualThresholdVad(
  pcm16: Int16Array,
  options: VadSlicerOptions = {},
): VadSliceSummary {
  const sampleRate = STUDIO_SAMPLE_RATE;
  const totalDurationMs = Math.round((pcm16.length / sampleRate) * 1000);
  if (pcm16.length === 0 || totalDurationMs <= 0) {
    return { chunks: [], totalDurationMs: 0, speechDurationMs: 0, skippedSilenceMs: 0 };
  }

  const frameMs = 20;
  const frameSamples = Math.round((sampleRate * frameMs) / 1000); // 320 samples
  const totalFrames = Math.ceil(pcm16.length / frameSamples);
  const frameRms = new Float32Array(totalFrames);

  let maxRms = 0;
  for (let f = 0; f < totalFrames; f++) {
    const start = f * frameSamples;
    const end = Math.min(pcm16.length, start + frameSamples);
    let sumSq = 0;
    const len = end - start;
    for (let i = start; i < end; i++) {
      const norm = pcm16[i] / 32768;
      sumSq += norm * norm;
    }
    const rms = len > 0 ? Math.sqrt(sumSq / len) : 0;
    frameRms[f] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  // 完全静音文件直接返回空切片
  if (maxRms < 0.00008) {
    return {
      chunks: [],
      totalDurationMs,
      speechDurationMs: 0,
      skippedSilenceMs: totalDurationMs,
    };
  }

  const baseOnset = options.onsetThreshold ?? 0.014;
  const baseSustain = options.sustainThreshold ?? Math.max(0.004, baseOnset * 0.57);
  // 自适应兜底：若用户录音整体音量极低（峰值低于默认阈值），按峰值比例降低门限防止漏检
  const onset = maxRms < baseOnset ? Math.max(0.00025, maxRms * 0.36) : baseOnset;
  const sustain = maxRms < baseOnset ? Math.max(0.00015, onset * 0.6) : Math.min(onset, baseSustain);

  const targetMinMs = Math.max(1000, options.targetMinChunkMs ?? 8000);
  const targetMaxMs = Math.max(targetMinMs + 2000, options.targetMaxChunkMs ?? 20000);
  const padMs = Math.max(0, options.padMs ?? 300);
  const bridgeFrames = Math.max(1, Math.round((options.bridgePauseMs ?? 420) / frameMs));
  const maxMergeSilenceMs = Math.max(400, options.maxMergeSilenceMs ?? 1500);
  const minIslandMs = totalDurationMs < 1500 ? 60 : 160;

  // Pass 1: 双阈值迟滞状态机提取基础语音岛
  const rawIslands: SpeechIsland[] = [];
  let inSpeech = false;
  let islandStartFrame = 0;
  let lastActiveFrame = 0;
  let hangover = 0;

  for (let f = 0; f < totalFrames; f++) {
    const rms = frameRms[f];
    if (!inSpeech) {
      if (rms >= onset) {
        inSpeech = true;
        islandStartFrame = f;
        lastActiveFrame = f;
        hangover = bridgeFrames;
      }
    } else if (rms >= sustain) {
      lastActiveFrame = f;
      hangover = bridgeFrames;
    } else {
      hangover -= 1;
      if (hangover <= 0) {
        const startMs = islandStartFrame * frameMs;
        const endMs = Math.min(totalDurationMs, (lastActiveFrame + 1) * frameMs);
        if (endMs - startMs >= minIslandMs) {
          rawIslands.push({ startMs, endMs });
        }
        inSpeech = false;
      }
    }
  }

  if (inSpeech) {
    const startMs = islandStartFrame * frameMs;
    const endMs = Math.min(totalDurationMs, (lastActiveFrame + 1) * frameMs);
    if (endMs - startMs >= minIslandMs) {
      rawIslands.push({ startMs, endMs });
    }
  }

  if (rawIslands.length === 0) {
    rawIslands.push({ startMs: 0, endMs: totalDurationMs });
  }

  // Pass 2: 超长连续语音岛（> targetMaxMs）在局部最低能量点柔和切开
  const boundedIslands: SpeechIsland[] = [];
  const findLocalMinCutMs = (windowStartMs: number, windowEndMs: number): number => {
    const fStart = Math.max(0, Math.floor(windowStartMs / frameMs));
    const fEnd = Math.min(totalFrames - 1, Math.ceil(windowEndMs / frameMs));
    if (fEnd <= fStart + 4) return Math.round((windowStartMs + windowEndMs) / 2);

    let bestFrame = Math.floor((fStart + fEnd) / 2);
    let bestScore = Number.POSITIVE_INFINITY;
    const winRadius = 2; // 5 帧 = 100ms 滑动平均局部最低能量
    for (let f = fStart + winRadius; f <= fEnd - winRadius; f++) {
      let sum = 0;
      for (let k = -winRadius; k <= winRadius; k++) {
        sum += frameRms[f + k];
      }
      if (sum < bestScore) {
        bestScore = sum;
        bestFrame = f;
      }
    }
    return Math.min(totalDurationMs, bestFrame * frameMs);
  };

  for (const island of rawIslands) {
    let cursorMs = island.startMs;
    while (island.endMs - cursorMs > targetMaxMs) {
      const searchFrom = cursorMs + Math.max(targetMinMs, Math.round(targetMaxMs * 0.62));
      const searchTo = cursorMs + targetMaxMs;
      const cutMs = findLocalMinCutMs(searchFrom, searchTo);
      if (cutMs <= cursorMs + 500) {
        boundedIslands.push({ startMs: cursorMs, endMs: cursorMs + targetMaxMs });
        cursorMs += targetMaxMs;
      } else {
        boundedIslands.push({ startMs: cursorMs, endMs: cutMs });
        cursorMs = cutMs;
      }
    }
    if (island.endMs > cursorMs) {
      boundedIslands.push({ startMs: cursorMs, endMs: island.endMs });
    }
  }

  // Pass 3: 将短语音岛聚合为 8–20s 自然语音段，跳过长静音区间
  const mergedIslands: SpeechIsland[] = [];
  for (const island of boundedIslands) {
    const prev = mergedIslands[mergedIslands.length - 1];
    if (!prev) {
      mergedIslands.push({ ...island });
      continue;
    }
    const gapMs = island.startMs - prev.endMs;
    const combinedMs = island.endMs - prev.startMs;
    const prevDurMs = prev.endMs - prev.startMs;

    const shouldMerge =
      gapMs <= maxMergeSilenceMs &&
      combinedMs <= targetMaxMs &&
      (prevDurMs < targetMinMs || (gapMs <= 600 && combinedMs <= Math.round(targetMaxMs * 0.8)));

    if (shouldMerge) {
      prev.endMs = island.endMs;
    } else {
      mergedIslands.push({ ...island });
    }
  }

  // Pass 4: 附加 300ms 前后保护垫并编码为 16kHz 单声道 WAV + Base64
  const chunks: VadChunkSlice[] = [];
  let speechDurationMs = 0;

  for (let i = 0; i < mergedIslands.length; i++) {
    const cur = mergedIslands[i];
    const prev = mergedIslands[i - 1];
    const next = mergedIslands[i + 1];

    let paddedStartMs = Math.max(0, cur.startMs - padMs);
    let paddedEndMs = Math.min(totalDurationMs, cur.endMs + padMs);

    if (prev && paddedStartMs < prev.endMs + padMs) {
      const mid = Math.round((prev.endMs + cur.startMs) / 2);
      paddedStartMs = Math.max(prev.endMs, Math.min(cur.startMs, mid));
    }
    if (next && paddedEndMs > next.startMs - padMs) {
      const mid = Math.round((cur.endMs + next.startMs) / 2);
      paddedEndMs = Math.min(next.startMs, Math.max(cur.endMs, mid));
    }

    const startSample = Math.max(0, Math.min(pcm16.length - 1, Math.floor((paddedStartMs * sampleRate) / 1000)));
    const endSample = Math.max(startSample + 1, Math.min(pcm16.length, Math.ceil((paddedEndMs * sampleRate) / 1000)));
    const slicePcm = pcm16.subarray(startSample, endSample);

    let sumSq = 0;
    const stride = Math.max(1, Math.floor(slicePcm.length / 2000));
    let count = 0;
    for (let s = 0; s < slicePcm.length; s += stride) {
      const norm = slicePcm[s] / 32768;
      sumSq += norm * norm;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;

    const wavBytes = encodePcm16ToWavBytes(slicePcm, sampleRate, 1);
    const wavBase64 = bytesToBase64(wavBytes);
    const pcmBase64 = encodeInt16Base64(slicePcm);

    speechDurationMs += Math.max(0, cur.endMs - cur.startMs);

    chunks.push({
      index: i,
      startMs: paddedStartMs,
      endMs: paddedEndMs,
      speechStartMs: cur.startMs,
      speechEndMs: cur.endMs,
      durationMs: Math.max(1, paddedEndMs - paddedStartMs),
      rms,
      pcm16: slicePcm,
      wavBytes,
      wavBase64,
      pcmBase64,
    });
  }

  return {
    chunks,
    totalDurationMs,
    speechDurationMs,
    skippedSilenceMs: Math.max(0, totalDurationMs - speechDurationMs),
  };
}

/**
 * 并行调度 VAD 切片转写（默认并发度 2），带实时分片进度回调与时间戳严格单调归一化
 */
export async function transcribeVadChunksInParallel(params: {
  chunks: ReadonlyArray<VadChunkSlice>;
  totalDurationMs: number;
  concurrency?: number;
  signal?: AbortSignal;
  transcribeChunk: (chunk: VadChunkSlice, signal?: AbortSignal) => Promise<AsrResult>;
  onProgress?: (progress: ParallelTranscribeProgress) => void;
}): Promise<AggregatedAsrTranscript> {
  const { chunks, totalDurationMs, signal, transcribeChunk, onProgress } = params;
  const concurrency = Math.max(1, Math.min(4, params.concurrency ?? 2));

  if (chunks.length === 0) {
    return {
      words: [],
      cues: [],
      timingPrecision: 'vad-chunk',
      durationMs: totalDurationMs,
    };
  }

  const results = new Array<AsrResult | undefined>(chunks.length);
  const activeSet = new Set<number>();
  let nextIdx = 0;
  let completedChunks = 0;
  let accumulatedWords = 0;
  let accumulatedCues = 0;

  const emitProgress = (latestChunkIndex?: number) => {
    onProgress?.({
      completedChunks,
      totalChunks: chunks.length,
      activeChunkIndices: [...activeSet].sort((a, b) => a - b),
      latestChunkIndex,
      accumulatedWords,
      accumulatedCues,
    });
  };

  emitProgress();

  const worker = async (): Promise<void> => {
    while (nextIdx < chunks.length) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const idx = nextIdx++;
      const chunk = chunks[idx];
      activeSet.add(idx);
      emitProgress();

      try {
        const res = await transcribeChunk(chunk, signal);
        results[idx] = res;
        completedChunks += 1;
        accumulatedWords += res.words?.length ?? 0;
        accumulatedCues += res.cues?.length ?? (res.text.trim() ? 1 : 0);
      } finally {
        activeSet.delete(idx);
      }
      emitProgress(idx);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker());
  await Promise.all(workers);

  const allWords: WordToken[] = [];
  const allCues: RawCue[] = [];
  let detectedLang: string | undefined;
  let hasWords = false;
  let hasSegmentCues = false;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const res = results[i];
    if (!res) continue;

    if (!detectedLang && res.language) {
      detectedLang = res.language;
    }

    // 判断后台 ASR Provider 是否已经将 chunk.startMs 累加到返回时间戳中
    const providerAlreadyOffset =
      chunk.startMs === 0 ||
      (typeof res.chunkStartMs === 'number' && Math.abs(res.chunkStartMs - chunk.startMs) <= 5);

    if (res.words && res.words.length > 0) {
      hasWords = true;
      const firstStart = res.words[0].startMs;
      const offset = providerAlreadyOffset || firstStart >= chunk.startMs ? 0 : chunk.startMs;
      for (const w of res.words) {
        const text = w.text.trim();
        if (!text) continue;
        const startMs = Math.max(0, Math.round(w.startMs + offset));
        const endMs = Math.max(startMs + 40, Math.round(w.endMs + offset));
        allWords.push({
          ...w,
          text,
          startMs,
          endMs,
        });
      }
    }

    if (res.cues && res.cues.length > 0) {
      if (res.timingPrecision !== 'vad-chunk') {
        hasSegmentCues = true;
      }
      const firstStart = res.cues[0].startMs;
      const offset = providerAlreadyOffset || firstStart >= chunk.startMs ? 0 : chunk.startMs;
      for (let cIdx = 0; cIdx < res.cues.length; cIdx++) {
        const c = res.cues[cIdx];
        const text = c.text.trim();
        if (!text) continue;
        const startMs = Math.max(0, Math.round(c.startMs + offset));
        const endMs = Math.max(startMs + 80, Math.round(c.endMs + offset));
        allCues.push({
          ...c,
          id: `studio-cue-${i}-${cIdx}-${startMs}`,
          text,
          startMs,
          endMs,
        });
      }
    } else if (res.text.trim()) {
      const text = res.text.trim();
      allCues.push({
        id: `studio-vad-${i}-${chunk.speechStartMs}`,
        startMs: chunk.speechStartMs,
        endMs: Math.max(chunk.speechStartMs + 250, chunk.speechEndMs),
        text,
      });
    }
  }

  allWords.sort((a, b) => a.startMs - b.startMs);
  allCues.sort((a, b) => a.startMs - b.startMs);

  // 若仅有 words 而无 cues，按相邻词生成基础原始对照轨供「原始字幕」Tab 展示
  if (allCues.length === 0 && allWords.length > 0) {
    const groupSize = 8;
    for (let i = 0; i < allWords.length; i += groupSize) {
      const slice = allWords.slice(i, i + groupSize);
      allCues.push({
        id: `studio-raw-${i}`,
        startMs: slice[0].startMs,
        endMs: slice[slice.length - 1].endMs,
        text: slice.map((w) => w.text).join(' '),
        words: slice,
      });
    }
  }

  const timingPrecision: TimingPrecision = hasWords
    ? 'word'
    : hasSegmentCues
      ? 'cue'
      : 'vad-chunk';

  return {
    words: allWords,
    cues: allCues,
    language: detectedLang,
    timingPrecision,
    durationMs: totalDurationMs,
  };
}

export interface ParsedLocalSubtitleFile {
  kind: 'subtitle' | 'aisub';
  videoKey: string;
  title: string;
  language: string;
  cues: RawCue[];
  words: WordToken[];
  timingPrecision: TimingPrecision;
  aisubDoc?: AisubJsonDocument;
}

/**
 * 解析拖入工作台的本地 `.srt` / `.vtt` / `.aisub.json` 文件
 */
export async function parseLocalSubtitleFile(file: File): Promise<ParsedLocalSubtitleFile> {
  const rawText = await file.text();
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('字幕文件内容为空。');
  }

  const baseTitle = file.name.replace(/\.(aisub\.json|json|srt|vtt|webvtt)$/i, '') || file.name;
  const contentHash = hashFnv1aSync(trimmed).slice(0, 16);
  const videoKey = buildVideoKey('local', `sub_${contentHash}`, 'main');
  const lower = file.name.toLowerCase();

  if (lower.endsWith('.json')) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      throw new Error('JSON 字幕文件格式无效，无法解析。');
    }
    if (
      typeof parsedJson === 'object' &&
      parsedJson !== null &&
      (parsedJson as { format?: unknown }).format === 'subflow-aisub' &&
      typeof (parsedJson as { track?: unknown }).track === 'object'
    ) {
      const doc = parsedJson as AisubJsonDocument;
      const rawCues: RawCue[] = doc.track.cues.map((c) => ({
        id: c.id,
        startMs: c.startMs,
        endMs: c.endMs,
        text: c.rawText || c.text,
        words: c.words,
        speaker: c.speaker,
      }));
      const words = rawCues.flatMap((c) => c.words ?? []);
      return {
        kind: 'aisub',
        videoKey: doc.track.videoKey || videoKey,
        title: doc.track.title || baseTitle,
        language: doc.track.sourceLang || 'auto',
        cues: rawCues,
        words,
        timingPrecision: doc.track.timingPrecision,
        aisubDoc: doc,
      };
    }
    throw new Error('未识别的 JSON 字幕结构，请导入 SubFlow .aisub.json 或标准 .srt / .vtt 文件。');
  }

  const parsed = lower.endsWith('.srt')
    ? parseSrt(trimmed)
    : lower.endsWith('.vtt') || lower.endsWith('.webvtt')
      ? parseWebVtt(trimmed)
      : parseSubtitleText(trimmed, file.name);

  if (parsed.cues.length === 0) {
    throw new Error('未在字幕文件中解析到有效的时间轴条目，请检查 SRT / WebVTT 格式。');
  }

  return {
    kind: 'subtitle',
    videoKey,
    title: baseTitle,
    language: 'auto',
    cues: parsed.cues,
    words: parsed.words,
    timingPrecision: parsed.timingPrecision,
  };
}
