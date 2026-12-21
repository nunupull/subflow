// ============================================================
// SubFlow AI 字幕 — 播放点优先分片流式交错管线（Playhead-First Interleaved Chunk Pipeline）
// 零 DOM / 零 chrome.* 依赖：
//   Step 1 (< 15ms)：全片确定性规则断句瞬时基线 onInitialBaseline
//   Step 2：声学停顿智能分片（首屏冲刺分片 ~25-30s / 55-80 词 + 常规分片 ~75-95s / 160-220 词）
//           播放点优先排序 + reprioritize(newPlayheadMs) 动态插队抢占
//   Step 3：分片内「快速断句（14s 硬超时、0 重试、1ms 规则无缝降级）+ 立即翻译」交错并发池
// ============================================================

import { GRANULARITY_PRESETS, READABILITY_DEFAULTS } from '../../shared/constants';
import type {
  AiExpertId,
  CustomAiExpert,
  GlossaryEntry,
  GlossaryItem,
  LlmProvider,
  LlmUsage,
  RawCue,
  SegmentMode,
  SegmentedCue,
  SegmentationGranularity,
  SemanticDigest,
  SubtitleCue,
  TimeRangeMs,
  TimingPrecision,
  TranscriptInput,
  TranslationEntry,
  TranslationStyle,
  VideoGlossary,
  WordToken,
} from '../../shared/types';
import { mergeCuesWithTranslations } from '../exporters/shared';
import { mergeGlossaries } from '../intelligence/auto-glossary';
import {
  buildHeuristicSemanticDigest,
  buildVideoSemanticSkeleton,
  runSemanticPreFlight,
} from '../refine/preflight';
import {
  rawCuesToNativeSegmented,
  resolveHybridWordTokens,
} from '../segmentation/cue-fallback';
import { alignSegmentedTextToWords } from '../segmentation/diff-align';
import { buildPauseHintedText, buildSegmentationMessages } from '../segmentation/llm-segmenter';
import { applyReadabilityPostProcess } from '../segmentation/readability';
import { segmentWordsByRules } from '../segmentation/rule-segmenter';
import {
  SYNTAX_CHUNK_SPLIT_PENALTY,
  isSyntaxLockedBoundary,
} from '../segmentation/syntax-guard';
import { translateCues } from '../translation/context-translator';
import { shortHashSync } from '../utils/hash';
import { mergeRanges } from '../utils/ranges';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  WEAK_PUNCT_END_RE,
  isCjkDominant,
  isCjkLanguage,
  joinTokensText,
  measureDisplayWidth,
  measureSpeechWeight,
  normalizeForAlignment,
} from '../utils/text';

export const DEFAULT_CHUNK_CONCURRENCY = 3;
export const DEFAULT_CHUNK_SEGMENT_TIMEOUT_MS = 14_000;

const NATURAL_PAUSE_SPLIT_MS = 700;

// 首屏冲刺分片（Sprint Chunk #0）：~25-30 秒 / 55-80 词（约 5-8 句，保障 < 1s TTFS）
const SPRINT_MIN_WORDS = 55;
const SPRINT_TARGET_WORDS = 68;
const SPRINT_MAX_WORDS = 80;
const SPRINT_MIN_DURATION_MS = 22_000;
const SPRINT_TARGET_DURATION_MS = 27_000;
const SPRINT_MAX_DURATION_MS = 32_000;
const SPRINT_LEAD_IN_MAX_WORDS = 14;
const SPRINT_LEAD_IN_MAX_MS = 4_500;

// 紧随冲刺分片之后的二号快速接力分片（Follow-Up Sprint Chunk #1）：~35-42 秒 / 70-95 词，彻底消灭首屏播完后的空窗饥饿卡顿
const FOLLOWUP_MIN_WORDS = 70;
const FOLLOWUP_TARGET_WORDS = 82;
const FOLLOWUP_MAX_WORDS = 95;
const FOLLOWUP_MIN_DURATION_MS = 32_000;
const FOLLOWUP_TARGET_DURATION_MS = 38_000;
const FOLLOWUP_MAX_DURATION_MS = 42_000;

// 常规后台分片（Regular Chunk）：~42-56 秒 / 95-130 词（硬上限 <= 64s，防止稀疏歌词 MV 把 2-4 分钟打包成巨无霸慢分片）
const REGULAR_MIN_WORDS = 95;
const REGULAR_TARGET_WORDS = 112;
const REGULAR_MAX_WORDS = 130;
const REGULAR_MIN_DURATION_MS = 42_000;
const REGULAR_TARGET_DURATION_MS = 49_000;
const REGULAR_MAX_DURATION_MS = 56_000;
const HARD_MAX_CHUNK_DURATION_MS = 64_000;

const EDGE_SNAP_THRESHOLD_MS = 650;

export interface InitialBaselineMeta {
  baseCues: SegmentedCue[];
  totalChunks: number;
  sprintChunkIndex: number;
  coveredRanges: TimeRangeMs[];
}

export interface ChunkCompletedEvent {
  chunkIndex: number;
  isSprint: boolean;
  completedChunks: number;
  totalChunks: number;
  /** 0..1 */
  progress: number;
  /** 预计剩余秒数（全部完成时为 0） */
  etaSeconds: number;
  /** 可直接用于 UI 展示的阶段文案 */
  stageMessage: string;
  /** 全片严格按 startMs 单调递增且接缝去重叠后的完整双语 SubtitleCue[] */
  allCues: SubtitleCue[];
  /** 全片纯净基底 SegmentedCue[]（可直接用于 putBaseTrack 落盘） */
  allBaseCues: SegmentedCue[];
  /** 当前刚完成分片的双语 SubtitleCue[] */
  patchCues: SubtitleCue[];
  /** 当前分片的基底 SegmentedCue[] */
  chunkBaseCues: SegmentedCue[];
  /** 当前分片新产出的译文条目 */
  chunkEntries: TranslationEntry[];
  /** 累计全部译文映射 */
  allEntries: Record<string, TranslationEntry>;
  /** 该分片内被 LLM 新断句替换掉的旧规则基线 cueId 列表 */
  replacedCueIds: string[];
  translatedCues: number;
  failedTranslations: number;
  usedLlmSegmentation: boolean;
  effectiveSegmentMode: SegmentMode;
  coveredRanges: TimeRangeMs[];
  usageDelta: LlmUsage;
}

export interface InterleavedPipelineController {
  /** 用户拖动进度条（Seek）或播放推进时动态重排待派发队列，并在常规并发槽全忙且紧邻播放点时拉起至多 1 个抢占槽 */
  reprioritize: (newPlayheadMs: number, isExplicitSeek?: boolean) => void;
  /** 查看当前待派发分片索引顺序（便于测试断言与调试） */
  peekPendingChunkIndices: () => number[];
}

export interface InterleavedPipelineOptions {
  segmentMode: SegmentMode;
  llmProvider?: LlmProvider;
  model?: string;
  translateEnabled?: boolean;
  sourceLang?: string;
  targetLang?: string;
  title?: string;
  description?: string;
  playheadMs?: number;
  /** 默认 3 */
  concurrency?: number;
  /** 单分片 LLM 断句硬超时毫秒，默认 14000（超时 1ms 无缝降级规则断句并继续翻译，0 重试） */
  chunkSegmentTimeoutMs?: number;
  granularity?: SegmentationGranularity;
  pauseSplitMs?: number;
  maxCharsLatin?: number;
  maxCharsCjk?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
  minGapMs?: number;
  targetCpsLatin?: number;
  targetCpsCjk?: number;
  enablePauseHints?: boolean;
  minSimilarityThreshold?: number;
  cleanDisfluencies?: boolean;
  homophoneCorrection?: boolean;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>;
  customPromptHint?: string;
  style?: TranslationStyle;
  /** v2.0 AI 专家路由 + AI 精翻（投机并行 Pre-Flight 零首屏阻塞 + 后续分片锁定语境与术语） */
  refine?: {
    enabled: boolean;
    expertId?: AiExpertId;
    customExperts?: ReadonlyArray<CustomAiExpert>;
    digest?: SemanticDigest;
    url?: string;
    channelName?: string;
    platform?: string;
    preflightTimeoutMs?: number;
  };
  onDigestReady?: (digest: SemanticDigest) => void;
  batchSize?: number;
  contextWindowSize?: number;
  supportsJsonMode?: boolean;
  maxRateLimitRetries?: number;
  baseBackoffMs?: number;
  /** IndexedDB 断点续传复用 */
  existingBaseCues?: ReadonlyArray<SegmentedCue>;
  existingEntries?: Record<string, TranslationEntry>;
  onController?: (controller: InterleavedPipelineController) => void;
  onInitialBaseline?: (initialCues: SubtitleCue[], meta: InitialBaselineMeta) => void;
  onChunkCompleted?: (event: ChunkCompletedEvent) => void;
  signal?: AbortSignal;
}

export interface InterleavedPipelineResult {
  cues: SubtitleCue[];
  baseCues: SegmentedCue[];
  entries: Record<string, TranslationEntry>;
  effectiveSegmentMode: SegmentMode;
  totalChunks: number;
  completedChunks: number;
  llmSegmentedChunks: number;
  fallbackChunks: number;
  translatedCues: number;
  failedTranslations: number;
  coveredRanges: TimeRangeMs[];
  /** 全片语义预读产物（若启用了 AI 精翻 / AI 专家路由） */
  digest?: SemanticDigest;
  usage: LlmUsage;
}

export type InterleavedPipelineTask = Promise<InterleavedPipelineResult> &
  InterleavedPipelineController;

interface ChunkSliceSpec {
  startIdx: number;
  endIdx: number;
  isSprint: boolean;
}

interface PipelineChunkSlot {
  chunkIndex: number;
  isSprint: boolean;
  startMs: number;
  endMs: number;
  tokens: WordToken[];
  rawCues?: RawCue[];
  rawBoundaries?: number[];
  baselineCues: SegmentedCue[];
  currentBaseCues: SegmentedCue[];
  dispatched: boolean;
  completed: boolean;
  usedLlmSegmentation: boolean;
}

function isAbortOnlyError(err: unknown): boolean {
  if (!err) return false;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'AbortError';
  }
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ABORTED') {
    return true;
  }
  return false;
}

function isFatalAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'LLM_AUTH_FAILED' || code === 'LLM_NOT_CONFIGURED';
}

function countTokenWordUnits(token: WordToken, cjkMode: boolean): number {
  const trimmed = token.text.trim();
  if (!trimmed) return 0;
  if (cjkMode) {
    // 中文每 ~1.7 字折算约 1 个英文词当量，确保冲刺分片 ~25-30s
    return Math.max(1, Math.round(measureSpeechWeight(trimmed) / 1.7));
  }
  let count = 1;
  let inSpace = false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    const isSpace = code <= 32;
    if (isSpace) {
      inSpace = true;
    } else if (inSpace) {
      count++;
      inSpace = false;
    }
  }
  return count;
}

/**
 * 评估在 tokens[idx] 与 tokens[idx + 1] 之间切分分片的自然度得分（越高越适合作为切点；紧耦合语法结构返回负分禁切）
 */
function scoreSplitBoundary(
  prev: WordToken,
  next: WordToken | undefined,
  prevPrev?: WordToken,
  cjkMode = false,
): number {
  if (!next) return 1000;
  let score = 0;
  const gap = next.startMs - prev.endMs;
  if (prev.speaker && next.speaker && prev.speaker !== next.speaker) {
    score += 120;
  }
  if (gap >= 1200) score += 100;
  else if (gap >= NATURAL_PAUSE_SPLIT_MS) score += 80;
  else if (gap >= 400) score += 40;
  else if (gap >= 220) score += 14;

  const text = prev.text.trim();
  if (STRONG_PUNCT_END_RE.test(text) && !LATIN_ABBREV_RE.test(text)) {
    score += 70;
  } else if (WEAK_PUNCT_END_RE.test(text)) {
    score += 25;
  }

  if (isSyntaxLockedBoundary(prev, next, prevPrev, cjkMode)) {
    score -= SYNTAX_CHUNK_SPLIT_PENALTY;
  }
  return score;
}

/**
 * 在 [rangeStart, rangeEnd) 内按照目标词数/时长切分为若干连续分片：
 * 搜索窗口放宽至 [0.7x min .. 1.3x max]，优先吸附到声学停顿/标点，严禁在语法禁切点（负分边界）劈开完整句
 */
function sliceRangeIntoChunks(
  tokens: ReadonlyArray<WordToken>,
  unitCounts: Int32Array,
  rangeStart: number,
  rangeEnd: number,
  limits: {
    minWords: number;
    targetWords: number;
    maxWords: number;
    minDurationMs: number;
    targetDurationMs: number;
    maxDurationMs: number;
  },
  isSprint: boolean,
  cjkMode = false,
  singleSlice = isSprint,
): ChunkSliceSpec[] {
  const specs: ChunkSliceSpec[] = [];
  let cursor = rangeStart;

  const softMinWords = Math.max(10, Math.floor(limits.minWords * 0.7));
  const hardMaxWords = Math.ceil(limits.maxWords * 1.3);
  const softMinDurationMs = Math.floor(limits.minDurationMs * 0.7);
  const hardMaxDurationMs = Math.min(
    HARD_MAX_CHUNK_DURATION_MS,
    Math.ceil(limits.maxDurationMs * 1.15),
  );

  while (cursor < rangeEnd) {
    const startMs = tokens[cursor].startMs;
    let words = 0;
    let bestBreakAfter = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestSafeBreakAfter = -1;
    let bestSafeScore = Number.NEGATIVE_INFINITY;
    let hardEnd = cursor;

    for (let i = cursor; i < rangeEnd; i++) {
      words += unitCounts[i];
      hardEnd = i + 1;
      const durMs = tokens[i].endMs - startMs;
      const isLastInRange = i === rangeEnd - 1;

      if (isLastInRange) {
        bestSafeBreakAfter = rangeEnd;
        bestBreakAfter = rangeEnd;
        break;
      }

      const reachedSoftMin = words >= softMinWords || durMs >= softMinDurationMs;
      const reachedNormalMax = words >= limits.maxWords || durMs >= limits.maxDurationMs;
      const reachedHardMax = words >= hardMaxWords || durMs >= hardMaxDurationMs;

      if (reachedSoftMin) {
        const prevPrev = i > cursor ? tokens[i - 1] : i > 0 ? tokens[i - 1] : undefined;
        const boundaryScore = scoreSplitBoundary(tokens[i], tokens[i + 1], prevPrev, cjkMode);
        const distPenalty =
          Math.abs(words - limits.targetWords) * 0.35 +
          Math.abs(durMs - limits.targetDurationMs) / 1800;
        const totalScore = boundaryScore - distPenalty;

        if (totalScore > bestScore) {
          bestScore = totalScore;
          bestBreakAfter = i + 1;
        }
        if (boundaryScore >= 0 && totalScore > bestSafeScore) {
          bestSafeScore = totalScore;
          bestSafeBreakAfter = i + 1;
        }

        // 一旦到达理想目标且命中强自然停顿（gap >= 700ms 或句号，且非语法锁），立即切分
        if (
          (words >= limits.targetWords || durMs >= limits.targetDurationMs) &&
          boundaryScore >= 70
        ) {
          bestSafeBreakAfter = i + 1;
          bestBreakAfter = i + 1;
          break;
        }
      }

      // 超过常规上限后，若已找到非负分安全语法边界则收口；否则继续在 1.3x 放宽窗口内寻找非禁切点
      if (reachedNormalMax && bestSafeBreakAfter > cursor) {
        break;
      }
      if (reachedHardMax) {
        if (bestBreakAfter <= cursor) {
          bestBreakAfter = i + 1;
        }
        break;
      }
    }

    const chosenBreak =
      bestSafeBreakAfter > cursor
        ? bestSafeBreakAfter
        : bestBreakAfter > cursor
          ? bestBreakAfter
          : Math.max(cursor + 1, hardEnd);

    specs.push({
      startIdx: cursor,
      endIdx: chosenBreak,
      isSprint,
    });
    cursor = chosenBreak;

    // 单段切取模式（首屏 Sprint #0 与二号接力 Follow-Up Sprint #1）只切出首段，调用方负责剩余区间
    if (singleSlice) break;
  }

  return specs;
}

/**
 * 以 playheadMs 命中位置为核心切出 1 个紧凑的首屏冲刺分片（~25-30s / 55-80 词），
 * 前后其余区间按常规分片（~75-95s / 160-220 词）切分
 */
function partitionTokensPlayheadAware(
  tokens: ReadonlyArray<WordToken>,
  cjkMode: boolean,
  playheadMs: number,
): { specs: ChunkSliceSpec[]; sprintChunkIndex: number } {
  const n = tokens.length;
  if (n === 0) return { specs: [], sprintChunkIndex: 0 };

  const unitCounts = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    unitCounts[i] = countTokenWordUnits(tokens[i], cjkMode);
  }

  const safePlayhead = Number.isFinite(playheadMs) && playheadMs > 0 ? playheadMs : 0;

  // 二分查找第一个 endMs >= safePlayhead 的 token
  let lo = 0;
  let hi = n - 1;
  let hitIdx = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (tokens[mid].endMs >= safePlayhead) {
      hitIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  // 向前回退至最近一个自然停顿/句首（不超过 14 词 / 4.5s），且绝不落在紧耦合语法禁切点上
  let sprintStart = hitIdx;
  let backWords = 0;
  const hitStartMs = tokens[hitIdx].startMs;
  for (let k = hitIdx; k > 0; k--) {
    const prev = tokens[k - 1];
    const curr = tokens[k];
    const prevPrev = k >= 2 ? tokens[k - 2] : undefined;
    if (hitStartMs - prev.startMs > SPRINT_LEAD_IN_MAX_MS) break;
    if (backWords + unitCounts[k - 1] > SPRINT_LEAD_IN_MAX_WORDS) break;
    if (scoreSplitBoundary(prev, curr, prevPrev, cjkMode) >= 70) {
      sprintStart = k;
      break;
    }
    backWords += unitCounts[k - 1];
    sprintStart = k - 1;
  }

  // 若回退落点恰好卡在紧耦合语法短语中间（负分边界），继续微调回退最多 10 个词逃离禁切点
  let guardSteps = 0;
  while (
    sprintStart > 0 &&
    guardSteps < 10 &&
    scoreSplitBoundary(
      tokens[sprintStart - 1],
      tokens[sprintStart],
      sprintStart >= 2 ? tokens[sprintStart - 2] : undefined,
      cjkMode,
    ) < 0
  ) {
    sprintStart--;
    guardSteps++;
  }

  const sprintSlices = sliceRangeIntoChunks(
    tokens,
    unitCounts,
    sprintStart,
    n,
    {
      minWords: SPRINT_MIN_WORDS,
      targetWords: SPRINT_TARGET_WORDS,
      maxWords: SPRINT_MAX_WORDS,
      minDurationMs: SPRINT_MIN_DURATION_MS,
      targetDurationMs: SPRINT_TARGET_DURATION_MS,
      maxDurationMs: SPRINT_MAX_DURATION_MS,
    },
    true,
    cjkMode,
  );

  const sprintSpec = sprintSlices[0] ?? { startIdx: sprintStart, endIdx: n, isSprint: true };

  // 确保冲刺分片末尾一定覆盖 hitIdx（极端高语速下向后微扩，同时避开负分语法禁切点）
  if (sprintSpec.endIdx <= hitIdx) {
    let extEnd = Math.min(n, hitIdx + 1);
    let extSteps = 0;
    while (
      extEnd < n &&
      extSteps < 10 &&
      scoreSplitBoundary(
        tokens[extEnd - 1],
        tokens[extEnd],
        extEnd >= 2 ? tokens[extEnd - 2] : undefined,
        cjkMode,
      ) < 0
    ) {
      extEnd++;
      extSteps++;
    }
    sprintSpec.endIdx = extEnd;
  }

  const regularLimits = {
    minWords: REGULAR_MIN_WORDS,
    targetWords: REGULAR_TARGET_WORDS,
    maxWords: REGULAR_MAX_WORDS,
    minDurationMs: REGULAR_MIN_DURATION_MS,
    targetDurationMs: REGULAR_TARGET_DURATION_MS,
    maxDurationMs: REGULAR_MAX_DURATION_MS,
  };

  const prefixSpecs =
    sprintSpec.startIdx > 0
      ? sliceRangeIntoChunks(
          tokens,
          unitCounts,
          0,
          sprintSpec.startIdx,
          regularLimits,
          false,
          cjkMode,
        )
      : [];

  // 紧随 Sprint Chunk #0 之后切出 1 个快速接力分片（Follow-Up Sprint Chunk ~35-42s / 70-95 词），消除首屏播完后的空窗饥饿
  const followUpSlices =
    sprintSpec.endIdx < n
      ? sliceRangeIntoChunks(
          tokens,
          unitCounts,
          sprintSpec.endIdx,
          n,
          {
            minWords: FOLLOWUP_MIN_WORDS,
            targetWords: FOLLOWUP_TARGET_WORDS,
            maxWords: FOLLOWUP_MAX_WORDS,
            minDurationMs: FOLLOWUP_MIN_DURATION_MS,
            targetDurationMs: FOLLOWUP_TARGET_DURATION_MS,
            maxDurationMs: FOLLOWUP_MAX_DURATION_MS,
          },
          false,
          cjkMode,
          true,
        )
      : [];
  const followUpSpec = followUpSlices[0];
  const regularSuffixStart = followUpSpec ? followUpSpec.endIdx : sprintSpec.endIdx;

  const suffixSpecs =
    regularSuffixStart < n
      ? sliceRangeIntoChunks(
          tokens,
          unitCounts,
          regularSuffixStart,
          n,
          regularLimits,
          false,
          cjkMode,
        )
      : [];

  const specs = followUpSpec
    ? [...prefixSpecs, sprintSpec, followUpSpec, ...suffixSpecs]
    : [...prefixSpecs, sprintSpec, ...suffixSpecs];
  return {
    specs,
    sprintChunkIndex: prefixSpecs.length,
  };
}

function mergeRawCuesByRulesLocal(
  rawCues: ReadonlyArray<RawCue>,
  cjkMode: boolean,
  maxChars: number,
  maxDurationMs: number,
  basePrecision: TimingPrecision,
  idPrefix: string,
): SegmentedCue[] {
  const merged: SegmentedCue[] = [];
  for (const cue of rawCues) {
    const text = cue.text.trim();
    if (!text) continue;
    const startMs = Math.max(0, Math.round(cue.startMs));
    const endMs = Math.max(startMs + 100, Math.round(cue.endMs));
    const prev = merged[merged.length - 1];

    if (prev) {
      const gap = startMs - prev.endMs;
      const sameSpeaker = !prev.speaker || !cue.speaker || prev.speaker === cue.speaker;
      const prevStrong =
        STRONG_PUNCT_END_RE.test(prev.text) && !LATIN_ABBREV_RE.test(prev.text);
      const combinedText = joinTokensText([{ text: prev.text }, { text }]);
      const combinedW = measureDisplayWidth(combinedText, cjkMode);
      const combinedDur = endMs - prev.startMs;

      if (
        sameSpeaker &&
        gap <= 550 &&
        !prevStrong &&
        combinedW <= maxChars &&
        combinedDur <= maxDurationMs
      ) {
        prev.text = combinedText;
        prev.rawText = combinedText;
        prev.endMs = Math.max(prev.endMs, endMs);
        continue;
      }
    }

    merged.push({
      id: `${idPrefix}-${merged.length}-${shortHashSync(`${startMs}:${text}`, 8)}`,
      index: merged.length,
      startMs,
      endMs,
      rawText: text,
      text,
      ...(cue.speaker ? { speaker: cue.speaker } : {}),
      timingPrecision: basePrecision,
      stability: 'finalized',
      segmentedBy: 'rule',
    });
  }
  return merged;
}

function snapInterpolatedToRawBoundaries(
  cues: SegmentedCue[],
  rawBoundaries: ReadonlyArray<number>,
  basePrecision: TimingPrecision,
): SegmentedCue[] {
  if (rawBoundaries.length === 0) return cues;
  const findNearest = (t: number): number | undefined => {
    let best: number | undefined;
    let bestDist = EDGE_SNAP_THRESHOLD_MS + 1;
    for (const b of rawBoundaries) {
      const d = Math.abs(b - t);
      if (d < bestDist) {
        bestDist = d;
        best = b;
      }
      if (b > t + EDGE_SNAP_THRESHOLD_MS) break;
    }
    return best;
  };

  return cues.map((cue) => {
    if (cue.timingPrecision !== 'interpolated') return cue;
    const snappedStart = findNearest(cue.startMs);
    const snappedEnd = findNearest(cue.endMs);
    const startMs = snappedStart ?? cue.startMs;
    const endMs = snappedEnd ?? cue.endMs;
    if (endMs - startMs >= 350 && snappedStart !== undefined && snappedEnd !== undefined) {
      return {
        ...cue,
        startMs,
        endMs,
        timingPrecision: basePrecision,
      };
    }
    return cue;
  });
}

/**
 * 将所有分片当前的 cues 拼接为全片时间轴：
 * 保证 startMs 严格单调递增、接缝处无重叠闪烁、index 连续重排，且绝不篡改各分片稳定 cue.id
 */
function assembleGlobalBaseCues(
  chunks: ReadonlyArray<PipelineChunkSlot>,
  minGapMs: number,
): SegmentedCue[] {
  const totalEst = chunks.reduce((acc, c) => acc + c.currentBaseCues.length, 0);
  if (totalEst === 0) return [];

  const out: SegmentedCue[] = new Array(totalEst);
  let k = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    const list = chunks[ci].currentBaseCues;
    for (let j = 0; j < list.length; j++) {
      out[k++] = { ...list[j] };
    }
  }

  out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  for (let i = 0; i < out.length; i++) {
    out[i].startMs = Math.max(0, Math.round(out[i].startMs));
    out[i].endMs = Math.max(out[i].startMs + 60, Math.round(out[i].endMs));

    if (i > 0) {
      const prev = out[i - 1];
      const curr = out[i];

      // 保证 startMs 严格递增（prev.startMs < curr.startMs）
      if (curr.startMs <= prev.startMs) {
        curr.startMs = prev.startMs + 40;
        if (curr.endMs <= curr.startMs) {
          curr.endMs = curr.startMs + 60;
        }
      }

      // 消除分片接缝或句间尾部延展造成的重叠/闪烁间隙不足
      const gap = curr.startMs - prev.endMs;
      if (gap < minGapMs) {
        const targetPrevEnd = curr.startMs - minGapMs;
        if (targetPrevEnd >= prev.startMs + 120) {
          prev.endMs = targetPrevEnd;
        } else if (prev.endMs > curr.startMs) {
          // 极端紧凑词：在两句之间无重叠对半分界
          const mid = Math.floor((prev.startMs + Math.max(curr.startMs, prev.endMs)) / 2);
          prev.endMs = Math.max(prev.startMs + 30, Math.min(curr.startMs, mid));
          if (curr.startMs < prev.endMs) {
            curr.startMs = prev.endMs;
          }
          if (curr.endMs <= curr.startMs) {
            curr.endMs = curr.startMs + 60;
          }
        }
      }
    }

    out[i].index = i;
  }

  return out;
}

/**
 * 为单分片执行带 14s 硬超时与 0 重试保护的快速 LLM 断句；
 * 任何超时、网关错误或对齐低于阈值均返回 null，由调用方 1ms 无缝采用预计算规则断句！
 */
async function tryFastLlmSegmentChunk(params: {
  slot: PipelineChunkSlot;
  llmProvider: LlmProvider;
  model?: string;
  cjkMode: boolean;
  maxChars: number;
  language: string;
  title?: string;
  granularity: SegmentationGranularity;
  maxCharsCjk?: number;
  maxCharsLatin?: number;
  minDurationMs?: number;
  maxDurationMs: number;
  minGapMs: number;
  targetCpsCjk?: number;
  targetCpsLatin?: number;
  enablePauseHints: boolean;
  minSimilarity: number;
  cleanDisfluencies: boolean;
  homophoneCorrection: boolean;
  glossaryTerms: ReadonlyArray<string>;
  basePrecision: TimingPrecision;
  previousContext: ReadonlyArray<string>;
  timeoutMs: number;
  callerSignal?: AbortSignal;
}): Promise<{ cues: SegmentedCue[]; usage?: LlmUsage } | null> {
  const { slot, callerSignal, timeoutMs } = params;
  if (callerSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const inputText = buildPauseHintedText(slot.tokens, params.enablePauseHints, 450);
  if (!inputText) return null;

  const messages = buildSegmentationMessages({
    inputText,
    cjkMode: params.cjkMode,
    maxChars: params.maxChars,
    enablePauseHints: params.enablePauseHints,
    cleanDisfluencies: params.cleanDisfluencies,
    homophoneCorrection: params.homophoneCorrection,
    glossaryTerms: params.glossaryTerms,
    title: params.title,
    previousContext: params.previousContext,
  });

  const segController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  const timeoutRace = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutErr = new DOMException('Chunk segmentation timeout', 'TimeoutError');
      segController.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);

    if (callerSignal) {
      onCallerAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        const abortErr = new DOMException('Aborted', 'AbortError');
        segController.abort(abortErr);
        reject(abortErr);
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  });

  try {
    const completeCall = (
      params.llmProvider.complete as (
        opts: Parameters<LlmProvider['complete']>[0] & { timeoutMs?: number },
      ) => ReturnType<LlmProvider['complete']>
    )({
      model: params.model,
      messages,
      temperature: 0.1,
      signal: segController.signal,
      timeoutMs,
    });

    const response = await Promise.race([completeCall, timeoutRace]);
    if (callerSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const alignment = alignSegmentedTextToWords(slot.tokens, response.text, {
      baseTimingPrecision: params.basePrecision,
      segmentedBy: 'llm',
      idPrefix: `c${slot.chunkIndex}l`,
      enableSoftMatch: true,
      cleanDisfluencies: params.cleanDisfluencies,
    });

    const effectiveThreshold =
      alignment.totalSourceAtoms < 20
        ? Math.max(0.55, params.minSimilarity - 0.18)
        : params.minSimilarity;

    // 仅当整个分片 >= 55 个词/字却只输出 1 行完全未断句时才判为未断句；绝不因单句自然偏长丢弃整个分片
    const isUnsegmentedBlob =
      alignment.cues.length <= 1 && alignment.totalSourceAtoms >= 55;

    if (
      alignment.exceededEditLimit ||
      alignment.cues.length === 0 ||
      alignment.similarity < effectiveThreshold ||
      isUnsegmentedBlob
    ) {
      return null;
    }

    let candidateCues = alignment.cues;
    if (slot.rawBoundaries && slot.rawBoundaries.length > 0) {
      candidateCues = snapInterpolatedToRawBoundaries(
        candidateCues,
        slot.rawBoundaries,
        params.basePrecision,
      );
    }

    const processed = applyReadabilityPostProcess(candidateCues, {
      language: params.language,
      granularity: params.granularity,
      maxCharsCjk: params.maxCharsCjk,
      maxCharsLatin: params.maxCharsLatin,
      minDurationMs: params.minDurationMs,
      maxDurationMs: params.maxDurationMs,
      minGapMs: params.minGapMs,
      targetCpsCjk: params.targetCpsCjk,
      targetCpsLatin: params.targetCpsLatin,
    });

    if (processed.length === 0) return null;
    return { cues: processed, usage: response.usage };
  } catch (err) {
    if (callerSignal?.aborted || isAbortOnlyError(err)) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (isFatalAuthError(err)) {
      throw err;
    }
    // 单分片超时或网络异常：不重试，立即返回 null 无缝回退至规则断句
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

class PlayheadPriorityChunkQueue {
  private readonly slots: PipelineChunkSlot[];
  private order: PipelineChunkSlot[];

  constructor(slots: PipelineChunkSlot[], initialPlayheadMs: number) {
    this.slots = slots;
    this.order = [...slots];
    this.reprioritize(initialPlayheadMs);
  }

  public get hasPending(): boolean {
    return this.order.some((s) => !s.dispatched);
  }

  public peekPendingIndices(): number[] {
    return this.order.filter((s) => !s.dispatched).map((s) => s.chunkIndex);
  }

  public peekFirstPendingSlot(): PipelineChunkSlot | undefined {
    return this.order.find((s) => !s.dispatched);
  }

  public reprioritize(playheadMs: number): void {
    const safeMs = Number.isFinite(playheadMs) && playheadMs >= 0 ? playheadMs : 0;
    const pending = this.slots
      .filter((s) => !s.dispatched)
      .sort((a, b) => a.startMs - b.startMs || a.chunkIndex - b.chunkIndex);

    if (pending.length <= 1) {
      const dispatched = this.slots.filter((s) => s.dispatched);
      this.order = [...dispatched, ...pending];
      return;
    }

    let pivot = pending.findIndex((s) => s.endMs >= safeMs);
    if (pivot < 0) pivot = pending.length - 1;

    // 播放点命中分片第 1 优先级 -> 向后连续分片 -> 播放点之前的分片
    const reordered = [...pending.slice(pivot), ...pending.slice(0, pivot)];
    const dispatched = this.slots.filter((s) => s.dispatched);
    this.order = [...dispatched, ...reordered];
  }

  public next(): PipelineChunkSlot | undefined {
    const nextSlot = this.order.find((s) => !s.dispatched);
    if (nextSlot) {
      nextSlot.dispatched = true;
    }
    return nextSlot;
  }
}

/**
 * 运行播放点优先分片流式交错管线
 */
export function runInterleavedSubtitlePipeline(
  input: TranscriptInput,
  options: InterleavedPipelineOptions,
): InterleavedPipelineTask {
  let activeQueue: PlayheadPriorityChunkQueue | null = null;
  let burstHook: (() => void) | null = null;
  let latestPlayheadMs = options.playheadMs ?? 0;

  const controller: InterleavedPipelineController = {
    reprioritize(newPlayheadMs: number, isExplicitSeek = true) {
      latestPlayheadMs = newPlayheadMs;
      if (!activeQueue) return;
      activeQueue.reprioritize(newPlayheadMs);
      if (isExplicitSeek) {
        burstHook?.();
      } else {
        const firstPending = activeQueue.peekFirstPendingSlot();
        if (
          firstPending &&
          firstPending.endMs >= newPlayheadMs - 2_000 &&
          firstPending.startMs <= newPlayheadMs + 14_000
        ) {
          burstHook?.();
        }
      }
    },
    peekPendingChunkIndices() {
      return activeQueue ? activeQueue.peekPendingIndices() : [];
    },
  };

  options.onController?.(controller);

  const runAsync = async (): Promise<InterleavedPipelineResult> => {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const hasRawCues = Boolean(
      input.cues &&
        input.cues.some(
          (c) =>
            c &&
            c.text.trim().length > 0 &&
            Number.isFinite(c.startMs) &&
            Number.isFinite(c.endMs),
        ),
    );
    const effectiveWords =
      options.segmentMode === 'native' && hasRawCues ? undefined : resolveHybridWordTokens(input);
    const hasWords = Boolean(effectiveWords && effectiveWords.length > 0);
    const sortedRawCues =
      !hasWords && input.cues && input.cues.length > 0
        ? input.cues
            .filter(
              (c) =>
                c &&
                c.text.trim().length > 0 &&
                Number.isFinite(c.startMs) &&
                Number.isFinite(c.endMs),
            )
            .slice()
            .sort((a, b) => a.startMs - b.startMs)
        : [];
    const hasCues = sortedRawCues.length > 0;

    if (!hasWords && !hasCues) {
      options.onInitialBaseline?.([], {
        baseCues: [],
        totalChunks: 0,
        sprintChunkIndex: 0,
        coveredRanges: [],
      });
      return {
        cues: [],
        baseCues: [],
        entries: {},
        effectiveSegmentMode: options.segmentMode,
        totalChunks: 0,
        completedChunks: 0,
        llmSegmentedChunks: 0,
        fallbackChunks: 0,
        translatedCues: 0,
        failedTranslations: 0,
        coveredRanges: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      };
    }

    const sourceLang = options.sourceLang || input.language || 'auto';
    const targetLang = options.targetLang || 'zh-CN';
    const granularity = options.granularity ?? 'standard';
    const preset = GRANULARITY_PRESETS[granularity];
    const minGapMs = options.minGapMs ?? READABILITY_DEFAULTS.minGapMs;
    const maxDurationMs = options.maxDurationMs ?? preset.maxDurationMs;
    const pauseSplitMs = options.pauseSplitMs ?? preset.pauseSplitMs;
    const enablePauseHints = options.enablePauseHints ?? true;
    const minSimilarity = options.minSimilarityThreshold ?? 0.8;
    const cleanDisfluencies = options.cleanDisfluencies ?? false;
    const homophoneCorrection = options.homophoneCorrection ?? false;
    const chunkSegmentTimeoutMs = Math.max(
      50,
      options.chunkSegmentTimeoutMs ?? DEFAULT_CHUNK_SEGMENT_TIMEOUT_MS,
    );
    const concurrency = Math.max(1, Math.min(8, options.concurrency ?? DEFAULT_CHUNK_CONCURRENCY));

    const mergedGlossary = mergeGlossaries(options.glossary, options.videoGlossary);
    const glossaryTerms = mergedGlossary.map((g) => g.source);

    const tokensForPartition: WordToken[] = hasWords
      ? effectiveWords!
      : sortedRawCues.map((c) => ({
          text: c.text.trim(),
          startMs: Math.max(0, Math.round(c.startMs)),
          endMs: Math.max(Math.round(c.startMs) + 100, Math.round(c.endMs)),
          ...(c.speaker ? { speaker: c.speaker } : {}),
        }));

    const sampleText = tokensForPartition
      .slice(0, 60)
      .map((t) => t.text)
      .join(' ');
    const cjkMode =
      sourceLang !== 'auto' && sourceLang !== 'multi'
        ? isCjkLanguage(sourceLang)
        : isCjkDominant(sampleText);
    const maxChars = cjkMode
      ? (options.maxCharsCjk ?? preset.maxCharsCjk)
      : (options.maxCharsLatin ?? preset.maxCharsLatin);

    // Step 1 + Step 2 (< 15ms)：智能时间分片 + 全片规则断句瞬时基线
    const { specs, sprintChunkIndex } = partitionTokensPlayheadAware(
      tokensForPartition,
      cjkMode,
      latestPlayheadMs,
    );

    const sharedEntries: Record<string, TranslationEntry> = {};
    if (options.existingEntries) {
      for (const [cid, entry] of Object.entries(options.existingEntries)) {
        sharedEntries[cid] = { ...entry };
      }
    }

    // 构建基于文本规范化的译文断点续传查找表，哪怕 cueId 跨会话重算也可零重复请求复用已译句
    const cachedTranslationByExactText = new Map<string, string>();
    const cachedTranslationByNormText = new Map<string, string>();
    if (options.existingBaseCues && options.existingEntries) {
      for (const oldCue of options.existingBaseCues) {
        const doneEntry = options.existingEntries[oldCue.id];
        if (doneEntry?.status === 'done' && doneEntry.text.trim()) {
          cachedTranslationByExactText.set(oldCue.text.trim(), doneEntry.text);
          const norm = normalizeForAlignment(oldCue.rawText || oldCue.text);
          if (norm.length >= 4) {
            cachedTranslationByNormText.set(norm, doneEntry.text);
          }
        }
      }
    }

    const basePrecision: TimingPrecision = hasWords ? 'word' : input.timingPrecision;

    const chunks: PipelineChunkSlot[] = specs.map((spec, chunkIdx) => {
      const sliceTokens = tokensForPartition.slice(spec.startIdx, spec.endIdx);
      const sliceRawCues = hasCues ? sortedRawCues.slice(spec.startIdx, spec.endIdx) : undefined;

      let rawBoundaries: number[] | undefined;
      if (sliceRawCues) {
        const bSet = new Set<number>();
        for (const rc of sliceRawCues) {
          bSet.add(Math.max(0, Math.round(rc.startMs)));
          bSet.add(Math.max(Math.round(rc.startMs) + 100, Math.round(rc.endMs)));
        }
        rawBoundaries = Array.from(bSet).sort((a, b) => a - b);
      }

      let baselineCues: SegmentedCue[];
      if (options.segmentMode === 'native') {
        if (sliceRawCues) {
          baselineCues = applyReadabilityPostProcess(
            rawCuesToNativeSegmented(sliceRawCues, basePrecision).map((c, idx) => ({
              ...c,
              id: `c${chunkIdx}n-${idx}-${shortHashSync(`${c.startMs}:${c.text}`, 8)}`,
            })),
            {
              language: sourceLang,
              allowResplit: false,
              minGapMs: 0,
              maxTrailingPadMs: 0,
            },
          );
        } else {
          baselineCues = segmentWordsByRules(sliceTokens, {
            language: sourceLang,
            granularity,
            maxCharsCjk: options.maxCharsCjk,
            maxCharsLatin: options.maxCharsLatin,
            idPrefix: `c${chunkIdx}n`,
          }).map((c) => ({ ...c, segmentedBy: 'native' as const }));
        }
      } else if (hasWords) {
        baselineCues = applyReadabilityPostProcess(
          segmentWordsByRules(sliceTokens, {
            language: sourceLang,
            granularity,
            maxCharsCjk: options.maxCharsCjk,
            maxCharsLatin: options.maxCharsLatin,
            pauseSplitMs,
            maxDurationMs,
            timingPrecision: 'word',
            idPrefix: `c${chunkIdx}r`,
          }),
          {
            language: sourceLang,
            granularity,
            maxCharsCjk: options.maxCharsCjk,
            maxCharsLatin: options.maxCharsLatin,
            minDurationMs: options.minDurationMs,
            maxDurationMs,
            minGapMs,
            targetCpsCjk: options.targetCpsCjk,
            targetCpsLatin: options.targetCpsLatin,
          },
        );
      } else {
        const merged = mergeRawCuesByRulesLocal(
          sliceRawCues ?? [],
          cjkMode,
          maxChars,
          maxDurationMs,
          basePrecision,
          `c${chunkIdx}r`,
        );
        baselineCues = applyReadabilityPostProcess(merged, {
          language: sourceLang,
          granularity,
          maxCharsCjk: options.maxCharsCjk,
          maxCharsLatin: options.maxCharsLatin,
          minDurationMs: options.minDurationMs,
          maxDurationMs,
          minGapMs,
          targetCpsCjk: options.targetCpsCjk,
          targetCpsLatin: options.targetCpsLatin,
        });
      }

      // 若 IndexedDB 断点续传传入的 existingBaseCues + existingEntries 已完整覆盖本分片、文本完全一致且 100% 译完，直接无损继承（保留原 LLM 断句与 cueId）
      let inheritedCompletedCues: SegmentedCue[] | null = null;
      if (options.existingBaseCues && options.existingEntries && sliceTokens.length > 0) {
        const chunkStart = sliceTokens[0].startMs;
        const chunkEnd = sliceTokens[sliceTokens.length - 1].endMs;
        const inRange = options.existingBaseCues.filter((c) => {
          const mid = (c.startMs + c.endMs) / 2;
          return mid >= chunkStart - 250 && mid <= chunkEnd + 250;
        });
        const sliceNormText = normalizeForAlignment(sliceTokens.map((t) => t.text).join(' '));
        const inRangeNormText = normalizeForAlignment(
          inRange.map((c) => c.rawText || c.text).join(' '),
        );
        if (
          inRange.length > 0 &&
          sliceNormText.length > 0 &&
          inRangeNormText === sliceNormText &&
          inRange[0].startMs <= chunkStart + 2500 &&
          inRange[inRange.length - 1].endMs >= chunkEnd - 2500 &&
          inRange.every(
            (c) =>
              options.existingEntries![c.id]?.status === 'done' &&
              options.existingEntries![c.id].text.trim().length > 0,
          )
        ) {
          inheritedCompletedCues = inRange.map((c) => ({ ...c }));
        }
      }

      if (inheritedCompletedCues) {
        baselineCues = inheritedCompletedCues;
      }

      // 将缓存译文按精确文本/规范化文本预挂载到基线 cue 上，实现断点续传瞬时点亮
      for (const cue of baselineCues) {
        if (!sharedEntries[cue.id]) {
          const hit =
            cachedTranslationByExactText.get(cue.text.trim()) ??
            cachedTranslationByNormText.get(normalizeForAlignment(cue.rawText || cue.text));
          if (hit) {
            sharedEntries[cue.id] = { cueId: cue.id, text: hit, status: 'done' };
          }
        }
      }

      const inheritedLlm = Boolean(
        inheritedCompletedCues?.some((c) => c.segmentedBy === 'llm'),
      );

      return {
        chunkIndex: chunkIdx,
        isSprint: spec.isSprint,
        startMs: sliceTokens[0].startMs,
        endMs: sliceTokens[sliceTokens.length - 1].endMs,
        tokens: sliceTokens,
        rawCues: sliceRawCues,
        rawBoundaries,
        baselineCues,
        currentBaseCues: baselineCues,
        dispatched: false,
        completed: false,
        usedLlmSegmentation: inheritedLlm,
      };
    });

    const initialBaseCues = assembleGlobalBaseCues(
      chunks,
      options.segmentMode === 'native' ? 0 : minGapMs,
    );
    const initialCoveredRanges: TimeRangeMs[] =
      initialBaseCues.length > 0
        ? [[initialBaseCues[0].startMs, initialBaseCues[initialBaseCues.length - 1].endMs]]
        : [];
    const initialUiCues = mergeCuesWithTranslations(initialBaseCues, sharedEntries);

    options.onInitialBaseline?.(initialUiCues, {
      baseCues: initialBaseCues,
      totalChunks: chunks.length,
      sprintChunkIndex,
      coveredRanges: initialCoveredRanges,
    });

    const wantLlmSegmentation = Boolean(options.segmentMode === 'llm' && options.llmProvider);
    const wantTranslation = Boolean(
      (options.translateEnabled ?? true) && options.llmProvider && initialBaseCues.length > 0,
    );

    // 若既无需 LLM 断句也无需翻译（如纯规则/无 Key 模式），瞬时基线即为最终产物
    if (!wantLlmSegmentation && !wantTranslation) {
      const effectiveMode: SegmentMode =
        options.segmentMode === 'llm' ? 'rule' : options.segmentMode;
      return {
        cues: initialUiCues,
        baseCues: initialBaseCues,
        entries: sharedEntries,
        effectiveSegmentMode: effectiveMode,
        totalChunks: chunks.length,
        completedChunks: chunks.length,
        llmSegmentedChunks: 0,
        fallbackChunks: 0,
        translatedCues: Object.values(sharedEntries).filter((e) => e.status === 'done').length,
        failedTranslations: Object.values(sharedEntries).filter((e) => e.status === 'failed')
          .length,
        coveredRanges: initialCoveredRanges,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      };
    }

    // Step 3：播放点优先的「快速断句 + 立即翻译」交错并发池
    const queue = new PlayheadPriorityChunkQueue(chunks, latestPlayheadMs);
    activeQueue = queue;

    const pipelineStartedAt = Date.now();
    let completedChunks = 0;
    let networkProcessedChunks = 0;
    let llmSegmentedChunks = 0;
    let fallbackChunks = 0;
    let activeRegularWorkers = 0;
    let activeBurstWorkers = 0;
    let fatalError: unknown = null;
    const extraBurstPromises: Promise<void>[] = [];
    const completedRangeList: TimeRangeMs[] = [];
    const totalUsage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

    // 投机并行全局语义预读（Speculative Parallel Pre-Flight）：
    // - Sprint Chunk #0 在 t = 0ms 零阻塞立即使用 1ms 启发式专家与本地候选术语开跑（TTFS < 1s）
    // - 同一时刻并行启动 runSemanticPreFlight；一旦 ~0.8s 返回即锁定 activeDigest 注入所有后续分片，并触发 onDigestReady！
    const hasRefineConfig = Boolean(options.refine?.enabled || options.refine?.expertId);
    let activeDigest: SemanticDigest | undefined = options.refine?.digest;
    let preflightPromise: Promise<void> | null = null;

    if (hasRefineConfig) {
      const videoSkeleton = buildVideoSemanticSkeleton(
        {
          title: options.title ?? input.title,
          description: options.description ?? input.description,
          language: sourceLang,
          cues: initialBaseCues,
        },
        {
          url: options.refine?.url,
          channelName: options.refine?.channelName,
          platform: options.refine?.platform,
        },
      );

      if (!activeDigest) {
        activeDigest = buildHeuristicSemanticDigest(videoSkeleton, {
          expertId: options.refine?.expertId,
          customExperts: options.refine?.customExperts,
          sourceLang,
        });
      }

      const untranslatedChunkCount = chunks.filter((slot) =>
        slot.baselineCues.some(
          (c) =>
            c.text.trim().length > 0 &&
            !(sharedEntries[c.id]?.status === 'done' && sharedEntries[c.id].text.trim()),
        ),
      ).length;
      const hasExistingDoneEntries = Object.values(sharedEntries).some(
        (e) => e.status === 'done' && Boolean(e.text.trim()),
      );
      // 全新任务（含单分片规则/原生轨）均并行启动 Pre-Flight 以提取全局摘要与自动术语表（供侧边栏术语表落盘）；
      // 仅当全部已译完（0 未译分片），或断点续传已译大半仅剩最后 1 个纯规则尾片补齐时跳过冗余 Pre-Flight
      const skipRedundantResumeTailPreFlight =
        hasExistingDoneEntries && untranslatedChunkCount <= 1 && !wantLlmSegmentation;
      const shouldRunNetworkPreFlight =
        untranslatedChunkCount > 0 && !skipRedundantResumeTailPreFlight;

      if (
        options.refine?.enabled &&
        !options.refine.digest &&
        wantTranslation &&
        shouldRunNetworkPreFlight &&
        options.llmProvider
      ) {
        preflightPromise = runSemanticPreFlight(videoSkeleton, {
          llmProvider: options.llmProvider,
          model: options.model,
          targetLang,
          sourceLang,
          expertId: options.refine.expertId,
          customExperts: options.refine.customExperts,
          supportsJsonMode: options.supportsJsonMode ?? true,
          timeoutMs: options.refine.preflightTimeoutMs ?? 8000,
          onUsage: (u) => {
            totalUsage.inputTokens += u.inputTokens;
            totalUsage.outputTokens += u.outputTokens;
            totalUsage.cachedInputTokens =
              (totalUsage.cachedInputTokens ?? 0) + (u.cachedInputTokens ?? 0);
          },
          signal: options.signal,
        }).then((resolvedDigest) => {
          activeDigest = resolvedDigest;
          if (!options.signal?.aborted) {
            options.onDigestReady?.(resolvedDigest);
          }
        });
      } else if (activeDigest) {
        options.onDigestReady?.(activeDigest);
      }
    }

    const processOneChunk = async (slot: PipelineChunkSlot): Promise<void> => {
      if (options.signal?.aborted || fatalError) return;

      const chunkUsage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      const oldBaselineIds = slot.baselineCues.map((c) => c.id);
      let replacedCueIds: string[] = [];
      let didNetworkWork = false;

      // 检查该分片是否在断点续传时已 100% 全部译完（若基线句全部已有 done 译文则跳过重复请求）
      const allBaselineAlreadyTranslated =
        slot.baselineCues.length > 0 &&
        slot.baselineCues.every(
          (c) => sharedEntries[c.id]?.status === 'done' && sharedEntries[c.id].text.trim(),
        );
      if (allBaselineAlreadyTranslated && slot.usedLlmSegmentation) {
        llmSegmentedChunks++;
      }

      // 3a. 单分片快速断句（14s 硬超时、maxRetries=0、超时或对齐不足 1ms 无缝采用 slot.baselineCues）
      if (wantLlmSegmentation && options.llmProvider && !allBaselineAlreadyTranslated) {
        didNetworkWork = true;
        const prevChunk = slot.chunkIndex > 0 ? chunks[slot.chunkIndex - 1] : undefined;
        const prevContext = prevChunk
          ? prevChunk.currentBaseCues.slice(-2).map((c) => c.text)
          : [];

        const isNearPlayhead =
          slot.isSprint ||
          (slot.endMs >= latestPlayheadMs - 2_000 && slot.startMs <= latestPlayheadMs + 32_000);
        const effectiveChunkSegTimeoutMs =
          options.chunkSegmentTimeoutMs !== undefined
            ? chunkSegmentTimeoutMs
            : isNearPlayhead
              ? Math.min(chunkSegmentTimeoutMs, 6_800)
              : chunkSegmentTimeoutMs;

        const llmSeg = await tryFastLlmSegmentChunk({
          slot,
          llmProvider: options.llmProvider,
          model: options.model,
          cjkMode,
          maxChars,
          language: sourceLang,
          title: options.title ?? input.title,
          granularity,
          maxCharsCjk: options.maxCharsCjk,
          maxCharsLatin: options.maxCharsLatin,
          minDurationMs: options.minDurationMs,
          maxDurationMs,
          minGapMs,
          targetCpsCjk: options.targetCpsCjk,
          targetCpsLatin: options.targetCpsLatin,
          enablePauseHints,
          minSimilarity,
          cleanDisfluencies,
          homophoneCorrection,
          glossaryTerms,
          basePrecision,
          previousContext: prevContext,
          timeoutMs: effectiveChunkSegTimeoutMs,
          callerSignal: options.signal,
        });

        if (options.signal?.aborted) return;

        if (llmSeg && llmSeg.cues.length > 0) {
          slot.currentBaseCues = llmSeg.cues;
          slot.usedLlmSegmentation = true;
          llmSegmentedChunks++;
          if (llmSeg.usage) {
            chunkUsage.inputTokens += llmSeg.usage.inputTokens;
            chunkUsage.outputTokens += llmSeg.usage.outputTokens;
            chunkUsage.cachedInputTokens =
              (chunkUsage.cachedInputTokens ?? 0) + (llmSeg.usage.cachedInputTokens ?? 0);
          }

          const newIdSet = new Set(llmSeg.cues.map((c) => c.id));
          replacedCueIds = oldBaselineIds.filter((oid) => !newIdSet.has(oid));
          for (const rid of replacedCueIds) {
            delete sharedEntries[rid];
          }

          // 若新断出的句子中有命中历史译文缓存的，直接复用
          for (const cue of slot.currentBaseCues) {
            if (!sharedEntries[cue.id]) {
              const cachedHit =
                cachedTranslationByExactText.get(cue.text.trim()) ??
                cachedTranslationByNormText.get(normalizeForAlignment(cue.rawText || cue.text));
              if (cachedHit) {
                sharedEntries[cue.id] = { cueId: cue.id, text: cachedHit, status: 'done' };
              }
            }
          }
        } else {
          // 1ms 无缝采用已预计算的规则断句结果，绝不阻塞后续翻译！
          slot.currentBaseCues = slot.baselineCues;
          slot.usedLlmSegmentation = false;
          fallbackChunks++;
        }
      }

      // 3b. 同分片内立即翻译（携带前后邻接分片上下文，单批一次直出）
      const chunkEntries: TranslationEntry[] = [];
      if (wantTranslation && options.llmProvider && slot.currentBaseCues.length > 0) {
        const untranslatedInChunk = slot.currentBaseCues.filter(
          (c) =>
            c.text.trim().length > 0 &&
            !(sharedEntries[c.id]?.status === 'done' && sharedEntries[c.id].text.trim()),
        );

        if (untranslatedInChunk.length > 0) {
          didNetworkWork = true;
          const prevNeighbor =
            slot.chunkIndex > 0 ? chunks[slot.chunkIndex - 1].currentBaseCues.slice(-4) : [];
          const nextNeighbor =
            slot.chunkIndex + 1 < chunks.length
              ? chunks[slot.chunkIndex + 1].currentBaseCues.slice(0, 1)
              : [];
          const localWindowCues = [...prevNeighbor, ...slot.currentBaseCues, ...nextNeighbor];
          const targetCueIds = untranslatedInChunk.map((c) => c.id);
          const effectiveBatchSize = Math.max(
            options.batchSize ?? 20,
            Math.min(36, untranslatedInChunk.length),
          );

          // 非首屏分片若 Pre-Flight 已就绪则直接使用锁定的 SemanticDigest；若为首屏冲刺分片则零等待立即携带启发式 Digest 开跑
          const effectiveGlossary = activeDigest?.glossary?.length
            ? mergeGlossaries(mergedGlossary, activeDigest.glossary)
            : mergedGlossary;

          const transRes = await translateCues(localWindowCues, {
            llmProvider: options.llmProvider,
            model: options.model,
            sourceLang,
            targetLang,
            title: options.title ?? input.title,
            description: options.description ?? input.description,
            glossary: effectiveGlossary,
            videoGlossary: options.videoGlossary,
            customPromptHint: options.customPromptHint,
            style: options.style,
            ...(hasRefineConfig
              ? {
                  refine: {
                    enabled: options.refine?.enabled ?? true,
                    expertId: options.refine?.expertId ?? 'auto',
                    customExperts: options.refine?.customExperts,
                    digest: activeDigest,
                    surface: 'subtitle' as const,
                    url: options.refine?.url,
                    channelName: options.refine?.channelName,
                    platform: options.refine?.platform,
                  },
                }
              : {}),
            batchSize: effectiveBatchSize,
            concurrency: 1,
            contextWindowSize: options.contextWindowSize ?? 4,
            supportsJsonMode: options.supportsJsonMode ?? true,
            maxRateLimitRetries: options.maxRateLimitRetries,
            baseBackoffMs: options.baseBackoffMs,
            existingEntries: sharedEntries,
            onlyCueIds: targetCueIds,
            signal: options.signal,
          });

          if (options.signal?.aborted) return;

          chunkUsage.inputTokens += transRes.usage.inputTokens;
          chunkUsage.outputTokens += transRes.usage.outputTokens;
          chunkUsage.cachedInputTokens =
            (chunkUsage.cachedInputTokens ?? 0) + (transRes.usage.cachedInputTokens ?? 0);

          for (const cid of targetCueIds) {
            const entry = transRes.entries[cid];
            if (entry) {
              sharedEntries[cid] = entry;
            }
          }
          for (const c of slot.currentBaseCues) {
            const entry = sharedEntries[c.id];
            if (entry) {
              chunkEntries.push(entry);
            }
          }
        } else {
          for (const c of slot.currentBaseCues) {
            const existing = sharedEntries[c.id];
            if (existing) chunkEntries.push(existing);
          }
        }
      }

      if (options.signal?.aborted) return;

      slot.completed = true;
      completedChunks++;
      if (didNetworkWork) {
        networkProcessedChunks++;
      }

      totalUsage.inputTokens += chunkUsage.inputTokens;
      totalUsage.outputTokens += chunkUsage.outputTokens;
      totalUsage.cachedInputTokens =
        (totalUsage.cachedInputTokens ?? 0) + (chunkUsage.cachedInputTokens ?? 0);

      completedRangeList.push([slot.startMs, slot.endMs]);
      const coveredRanges = mergeRanges(completedRangeList, 1200);

      const allBaseCues = assembleGlobalBaseCues(
        chunks,
        options.segmentMode === 'native' ? 0 : minGapMs,
      );
      const allCues = mergeCuesWithTranslations(allBaseCues, sharedEntries);
      const chunkIdSet = new Set(slot.currentBaseCues.map((c) => c.id));
      const patchCues = allCues.filter((c) => chunkIdSet.has(c.id));

      let translatedCues = 0;
      let failedTranslations = 0;
      for (const cue of allBaseCues) {
        const e = sharedEntries[cue.id];
        if (e?.status === 'done') translatedCues++;
        else if (e?.status === 'failed') failedTranslations++;
      }

      const remainingChunks = Math.max(0, chunks.length - completedChunks);
      const elapsedMs = Math.max(1, Date.now() - pipelineStartedAt);
      const avgChunkWallMs = elapsedMs / Math.max(1, networkProcessedChunks);
      const etaSeconds =
        remainingChunks === 0
          ? 0
          : Math.max(1, Math.ceil((remainingChunks * avgChunkWallMs) / 1000));

      const progress = Math.min(1, completedChunks / Math.max(1, chunks.length));
      const effectiveSegmentMode: SegmentMode =
        options.segmentMode === 'native'
          ? 'native'
          : llmSegmentedChunks > 0
            ? 'llm'
            : 'rule';

      const stageMessage =
        remainingChunks === 0
          ? `全部双语字幕已生成 (${completedChunks}/${chunks.length})`
          : completedChunks === 1 && slot.isSprint
            ? `首屏双语已就绪 · 后台并发生成 ${completedChunks}/${chunks.length}`
            : `首屏已出 · 并发生成双语字幕 ${completedChunks}/${chunks.length}`;

      options.onChunkCompleted?.({
        chunkIndex: slot.chunkIndex,
        isSprint: slot.isSprint,
        completedChunks,
        totalChunks: chunks.length,
        progress,
        etaSeconds,
        stageMessage,
        allCues,
        allBaseCues,
        patchCues,
        chunkBaseCues: slot.currentBaseCues,
        chunkEntries,
        allEntries: { ...sharedEntries },
        replacedCueIds,
        translatedCues,
        failedTranslations,
        usedLlmSegmentation: slot.usedLlmSegmentation,
        effectiveSegmentMode,
        coveredRanges,
        usageDelta: chunkUsage,
      });
    };

    const workerCount = Math.min(concurrency, Math.max(1, chunks.length));

    burstHook = () => {
      if (options.signal?.aborted || fatalError || !queue.hasPending) return;
      if (activeRegularWorkers < workerCount || activeBurstWorkers >= 1) return;
      const preemptSlot = queue.next();
      if (!preemptSlot) return;
      activeBurstWorkers++;
      const p = processOneChunk(preemptSlot)
        .catch((err) => {
          if (!isAbortOnlyError(err) && !options.signal?.aborted) {
            fatalError = fatalError ?? err;
          }
        })
        .finally(() => {
          activeBurstWorkers--;
        });
      extraBurstPromises.push(p);
    };

    const workerLoop = async (): Promise<void> => {
      activeRegularWorkers++;
      try {
        while (!options.signal?.aborted && !fatalError) {
          const nextSlot = queue.next();
          if (!nextSlot) return;
          await processOneChunk(nextSlot);
        }
      } catch (err) {
        if (options.signal?.aborted || isAbortOnlyError(err)) {
          throw err;
        }
        fatalError = fatalError ?? err;
        throw err;
      } finally {
        activeRegularWorkers--;
      }
    };

    try {
      await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
      while (extraBurstPromises.length > 0) {
        const pendingBurst = extraBurstPromises.splice(0, extraBurstPromises.length);
        await Promise.all(pendingBurst);
      }
      if (preflightPromise) {
        await preflightPromise;
      }
    } finally {
      activeQueue = null;
      burstHook = null;
    }

    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (fatalError) {
      throw fatalError;
    }

    const finalBaseCues = assembleGlobalBaseCues(
      chunks,
      options.segmentMode === 'native' ? 0 : minGapMs,
    );
    const finalCues = mergeCuesWithTranslations(finalBaseCues, sharedEntries);
    const finalCoveredRanges: TimeRangeMs[] =
      finalBaseCues.length > 0
        ? [[finalBaseCues[0].startMs, finalBaseCues[finalBaseCues.length - 1].endMs]]
        : [];

    let finalTranslated = 0;
    let finalFailed = 0;
    for (const cue of finalBaseCues) {
      const entry = sharedEntries[cue.id];
      if (entry?.status === 'done') finalTranslated++;
      else if (entry?.status === 'failed') finalFailed++;
    }

    const effectiveSegmentMode: SegmentMode =
      options.segmentMode === 'native'
        ? 'native'
        : llmSegmentedChunks > 0
          ? 'llm'
          : 'rule';

    return {
      cues: finalCues,
      baseCues: finalBaseCues,
      entries: sharedEntries,
      effectiveSegmentMode,
      totalChunks: chunks.length,
      completedChunks,
      llmSegmentedChunks,
      fallbackChunks,
      translatedCues: finalTranslated,
      failedTranslations: finalFailed,
      coveredRanges: finalCoveredRanges,
      ...(activeDigest ? { digest: activeDigest } : {}),
      usage: totalUsage,
    };
  };

  const promise = runAsync();
  return Object.assign(promise, controller);
}
