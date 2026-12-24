// 播放点感知时间分片与原生 cue 边界吸附辅助工具（零 DOM 依赖）

import type { RawCue, SegmentedCue, TimingPrecision, WordToken } from '../../shared/types';
import {
  SYNTAX_CHUNK_SPLIT_PENALTY,
  isSyntaxLockedBoundary,
} from '../segmentation/syntax-guard';
import { shortHashSync } from '../utils/hash';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  WEAK_PUNCT_END_RE,
  joinTokensText,
  measureDisplayWidth,
  measureSpeechWeight,
} from '../utils/text';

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

// 紧随冲刺分片之后的二号快速接力分片（Follow-Up Sprint Chunk #1）：~35-42 秒 / 70-95 词
const FOLLOWUP_MIN_WORDS = 70;
const FOLLOWUP_TARGET_WORDS = 82;
const FOLLOWUP_MAX_WORDS = 95;
const FOLLOWUP_MIN_DURATION_MS = 32_000;
const FOLLOWUP_TARGET_DURATION_MS = 38_000;
const FOLLOWUP_MAX_DURATION_MS = 42_000;

// 常规后台分片（Regular Chunk）：~42-56 秒 / 95-130 词（硬上限 <= 64s）
const REGULAR_MIN_WORDS = 95;
const REGULAR_TARGET_WORDS = 112;
const REGULAR_MAX_WORDS = 130;
const REGULAR_MIN_DURATION_MS = 42_000;
const REGULAR_TARGET_DURATION_MS = 49_000;
const REGULAR_MAX_DURATION_MS = 56_000;
const HARD_MAX_CHUNK_DURATION_MS = 64_000;

const EDGE_SNAP_THRESHOLD_MS = 650;

export interface ChunkSliceSpec {
  startIdx: number;
  endIdx: number;
  isSprint: boolean;
}

export function countTokenWordUnits(token: WordToken, cjkMode: boolean): number {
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
export function scoreSplitBoundary(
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
export function sliceRangeIntoChunks(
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
 * 前后其余区间按常规分片切分
 */
export function partitionTokensPlayheadAware(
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

  // 紧随 Sprint Chunk #0 之后切出 1 个快速接力分片（Follow-Up Sprint Chunk ~35-42s / 70-95 词）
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

export function mergeRawCuesByRulesLocal(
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

export function snapInterpolatedToRawBoundaries(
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
