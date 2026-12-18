// 预切分与滑动窗口打包（按停顿间隙 + 强标点 + 窗口词数上限）

import type { WordToken } from '../../shared/types';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  measureSpeechWeight,
} from '../utils/text';

export interface TokenGroup {
  tokens: WordToken[];
  startIndex: number;
  /** 开区间 [startIndex, endIndex) */
  endIndex: number;
  unitCount: number;
  hasNaturalPauseAfter: boolean;
}

export interface SegmentationWindow {
  tokens: WordToken[];
  /** 在原始 tokens 中的起始索引 */
  startIndex: number;
  /** 本窗口包含的开区间结束索引 */
  endIndex: number;
  /** 建议提交的安全边界（不含右侧 overlap 预览区） */
  commitEndIndex: number;
  hasRightOverlap: boolean;
  isLast: boolean;
}

export interface PreSplitOptions {
  pauseSplitMs?: number;
  strongPunctPauseMs?: number;
  isCjk?: boolean;
}

export interface PackWindowOptions extends PreSplitOptions {
  windowWordLimit?: number;
  windowOverlapWords?: number;
  maxWindowDurationMs?: number;
}

function estimateTokenUnits(token: WordToken, isCjk: boolean): number {
  const trimmed = token.text.trim();
  if (!trimmed) return 0;
  if (isCjk) {
    return Math.max(1, Math.round(measureSpeechWeight(trimmed)));
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  return Math.max(1, words.length);
}

/** 判断两词之间是否适合作为天然语义段落切点 */
export function isNaturalParagraphBreak(
  prev: WordToken,
  next: WordToken,
  pauseSplitMs: number,
  strongPunctPauseMs: number,
): boolean {
  if (prev.speaker && next.speaker && prev.speaker !== next.speaker) {
    return true;
  }
  const gap = next.startMs - prev.endMs;
  if (gap >= pauseSplitMs) return true;
  const text = prev.text.trim();
  if (gap >= strongPunctPauseMs && STRONG_PUNCT_END_RE.test(text) && !LATIN_ABBREV_RE.test(text)) {
    return true;
  }
  return false;
}

/** 按停顿间隙将词序列预切分为若干逻辑段落 */
export function splitTokensByPause(
  tokens: ReadonlyArray<WordToken>,
  options: PreSplitOptions = {},
): TokenGroup[] {
  if (tokens.length === 0) return [];
  const pauseSplitMs = options.pauseSplitMs ?? 1000;
  const strongPunctPauseMs = options.strongPunctPauseMs ?? 300;
  const isCjk = options.isCjk ?? false;

  const groups: TokenGroup[] = [];
  let groupStart = 0;
  let units = 0;

  for (let i = 0; i < tokens.length; i++) {
    units += estimateTokenUnits(tokens[i], isCjk);
    const next = tokens[i + 1];
    if (!next || isNaturalParagraphBreak(tokens[i], next, pauseSplitMs, strongPunctPauseMs)) {
      groups.push({
        tokens: tokens.slice(groupStart, i + 1),
        startIndex: groupStart,
        endIndex: i + 1,
        unitCount: units,
        hasNaturalPauseAfter: Boolean(next),
      });
      groupStart = i + 1;
      units = 0;
    }
  }

  return groups;
}

/** 将超长无停顿词序列按滑动窗口切分（带右侧 overlap） */
function sliceOverlongRange(
  tokens: ReadonlyArray<WordToken>,
  startIndex: number,
  endIndex: number,
  unitLimit: number,
  overlapUnits: number,
  maxDurationMs: number,
  isCjk: boolean,
): SegmentationWindow[] {
  const windows: SegmentationWindow[] = [];
  let cursor = startIndex;

  while (cursor < endIndex) {
    let units = 0;
    let i = cursor;
    const baseStartMs = tokens[cursor].startMs;
    while (i < endIndex) {
      const nextUnits = units + estimateTokenUnits(tokens[i], isCjk);
      const spanMs = tokens[i].endMs - baseStartMs;
      if (i > cursor && (nextUnits > unitLimit || spanMs > maxDurationMs)) {
        break;
      }
      units = nextUnits;
      i++;
    }

    const isTail = i >= endIndex;
    if (isTail) {
      windows.push({
        tokens: tokens.slice(cursor, endIndex),
        startIndex: cursor,
        endIndex,
        commitEndIndex: endIndex,
        hasRightOverlap: false,
        isLast: true,
      });
      break;
    }

    // 向前回退约 overlapUnits 作为安全提交边界
    let backUnits = 0;
    let commitEnd = i;
    while (commitEnd > cursor + 1 && backUnits < overlapUnits) {
      commitEnd--;
      backUnits += estimateTokenUnits(tokens[commitEnd], isCjk);
    }
    // 确保每次至少前进 1 个 token，防止死循环
    if (commitEnd <= cursor) {
      commitEnd = Math.min(i, cursor + 1);
    }

    windows.push({
      tokens: tokens.slice(cursor, i),
      startIndex: cursor,
      endIndex: i,
      commitEndIndex: commitEnd,
      hasRightOverlap: commitEnd < i,
      isLast: false,
    });
    cursor = commitEnd;
  }

  return windows;
}

/** 打包为适合 LLM 单次请求的窗口列表（优先在天然停顿处无重叠切分） */
export function packTokenWindows(
  tokens: ReadonlyArray<WordToken>,
  options: PackWindowOptions = {},
): SegmentationWindow[] {
  if (tokens.length === 0) return [];
  const isCjk = options.isCjk ?? false;
  const unitLimit = Math.max(20, options.windowWordLimit ?? (isCjk ? 480 : 360));
  const overlapUnits = Math.max(
    0,
    Math.min(Math.floor(unitLimit * 0.35), options.windowOverlapWords ?? (isCjk ? 55 : 45)),
  );
  const maxDurationMs = options.maxWindowDurationMs ?? 180_000;

  const groups = splitTokensByPause(tokens, options);
  const windows: SegmentationWindow[] = [];

  let batchStart = -1;
  let batchEnd = -1;
  let batchUnits = 0;

  const flushBatch = () => {
    if (batchStart < 0 || batchEnd <= batchStart) return;
    windows.push({
      tokens: tokens.slice(batchStart, batchEnd),
      startIndex: batchStart,
      endIndex: batchEnd,
      commitEndIndex: batchEnd,
      hasRightOverlap: false,
      isLast: false,
    });
    batchStart = -1;
    batchEnd = -1;
    batchUnits = 0;
  };

  for (const group of groups) {
    const groupDuration =
      group.tokens[group.tokens.length - 1].endMs - group.tokens[0].startMs;

    if (group.unitCount > unitLimit || groupDuration > maxDurationMs) {
      flushBatch();
      const sliced = sliceOverlongRange(
        tokens,
        group.startIndex,
        group.endIndex,
        unitLimit,
        overlapUnits,
        maxDurationMs,
        isCjk,
      );
      windows.push(...sliced);
      continue;
    }

    if (batchStart === -1) {
      batchStart = group.startIndex;
      batchEnd = group.endIndex;
      batchUnits = group.unitCount;
      continue;
    }

    const combinedDuration =
      group.tokens[group.tokens.length - 1].endMs - tokens[batchStart].startMs;
    if (batchUnits + group.unitCount <= unitLimit && combinedDuration <= maxDurationMs) {
      batchEnd = group.endIndex;
      batchUnits += group.unitCount;
    } else {
      flushBatch();
      batchStart = group.startIndex;
      batchEnd = group.endIndex;
      batchUnits = group.unitCount;
    }
  }

  flushBatch();

  for (let i = 0; i < windows.length; i++) {
    windows[i].isLast = i === windows.length - 1;
  }
  return windows;
}
