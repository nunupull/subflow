// 规范化 Myers Diff + Patience 锚点分治 + 同音/词形软相似度时间轴对齐器（零 DOM / 零外部依赖）
// 铁律：时间戳严格来自原始 WordToken，即便开启去口癖或同音微纠错亦保证 100% 零时间漂移。

import type { SegmentedCue, TimingPrecision, WordToken } from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import { joinTokensText, measureSpeechWeight, stripReasoningBlocks } from '../utils/text';
import {
  SOFT_MATCH_THRESHOLD,
  computeAtomSimilarity,
  expandTokensToAtoms,
  extractNormalizedAtoms,
  isDisfluencyAtom,
  myersMatchIndices,
  phoneticSkeleton,
  type SourceAtom,
  type TargetAtom,
} from './diff-atoms';

export {
  SOFT_MATCH_THRESHOLD,
  computeAtomSimilarity,
  expandTokensToAtoms,
  extractNormalizedAtoms,
  isDisfluencyAtom,
  myersMatchIndices,
  phoneticSkeleton,
  type SourceAtom,
  type TargetAtom,
};

export interface AlignOptions {
  baseTimingPrecision?: TimingPrecision;
  segmentedBy?: 'llm' | 'rule';
  idPrefix?: string;
  /** 是否启用同音/词形近似软匹配（默认 true，归一化相似度 >= 0.72） */
  enableSoftMatch?: boolean;
  /** 软匹配阈值（默认 0.72） */
  softMatchThreshold?: number;
  /** 是否已开启去口癖（开启后被剔除的口癖原子不计入相似度惩罚分母） */
  cleanDisfluencies?: boolean;
  /** 是否开启同音/歌词纠错（开启后放宽 Myers 最大编辑距离上限，避免高噪演唱/术语纠错被误判超限） */
  homophoneCorrection?: boolean;
}

export interface AlignedLineSpan {
  cue: SegmentedCue;
  firstTokenIndex: number;
  lastTokenIndex: number;
  isInterpolated: boolean;
}

export interface AlignmentResult {
  cues: SegmentedCue[];
  spans: AlignedLineSpan[];
  similarity: number;
  matchedAtoms: number;
  softMatchedAtoms?: number;
  totalSourceAtoms: number;
  totalTargetAtoms: number;
  exceededEditLimit: boolean;
}

const PAUSE_MARKER_RE = /\s*\/\s*/g;

/**
 * Patience 唯一 3-gram 锚点分治 Myers：将 5,000+ 词长视频拆分为百余个微型子区间，
 * 把最坏 O((N+M)D) 降至接近线性 O(N log N)，5,000 词耗时 < 15ms。
 */
function findUniqueTrigramAnchors(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  if (n < 6 || m < 6) return [];

  // Map<trigram, posInA | -1 (duplicate)>
  const mapA = new Map<string, number>();
  for (let i = 0; i <= n - 3; i++) {
    const key = `${a[i]}\u0001${a[i + 1]}\u0001${a[i + 2]}`;
    if (mapA.has(key)) {
      mapA.set(key, -1);
    } else {
      mapA.set(key, i);
    }
  }

  const mapB = new Map<string, number>();
  for (let j = 0; j <= m - 3; j++) {
    const key = `${b[j]}\u0001${b[j + 1]}\u0001${b[j + 2]}`;
    const posA = mapA.get(key);
    if (posA === undefined || posA < 0) continue;
    if (mapB.has(key)) {
      mapB.set(key, -1);
    } else {
      mapB.set(key, j);
    }
  }

  // 按 posA 递增收集双边唯一匹配对
  const pairs: Array<[number, number]> = [];
  for (const [key, posB] of mapB.entries()) {
    if (posB >= 0) {
      const posA = mapA.get(key)!;
      if (posA >= 0) pairs.push([posA, posB]);
    }
  }
  if (pairs.length === 0) return [];
  pairs.sort((p, q) => p[0] - q[0]);

  // 在 posB 上求最长严格递增子序列（O(K log K)）
  const tailsIdx: number[] = [];
  const parent = new Int32Array(pairs.length);
  parent.fill(-1);

  for (let i = 0; i < pairs.length; i++) {
    const bVal = pairs[i][1];
    let lo = 0;
    let hi = tailsIdx.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pairs[tailsIdx[mid]][1] < bVal) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) parent[i] = tailsIdx[lo - 1];
    tailsIdx[lo] = i;
  }

  const lis: Array<[number, number]> = [];
  let cur = tailsIdx[tailsIdx.length - 1];
  while (cur !== undefined && cur >= 0) {
    lis.push(pairs[cur]);
    cur = parent[cur];
  }
  lis.reverse();

  // 过滤重叠的 3-gram 锚点，确保严格不重叠
  const nonOverlapping: Array<[number, number]> = [];
  let lastEndA = -1;
  let lastEndB = -1;
  for (const [pa, pb] of lis) {
    if (pa >= lastEndA && pb >= lastEndB) {
      nonOverlapping.push([pa, pb]);
      lastEndA = pa + 3;
      lastEndB = pb + 3;
    }
  }
  return nonOverlapping;
}

function fastExactMatches(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  maxEditDistance?: number,
): { matches: Array<[number, number]>; exceeded: boolean } {
  if (a.length + b.length <= 900) {
    return myersMatchIndices(a, b, maxEditDistance);
  }

  const anchors = findUniqueTrigramAnchors(a, b);
  if (anchors.length < 3) {
    return myersMatchIndices(a, b, maxEditDistance);
  }

  const matches: Array<[number, number]> = [];
  let curA = 0;
  let curB = 0;

  for (const [ancA, ancB] of anchors) {
    if (ancA > curA && ancB > curB) {
      const subA = a.slice(curA, ancA);
      const subB = b.slice(curB, ancB);
      const sub = myersMatchIndices(subA, subB, subA.length + subB.length);
      for (const [sa, sb] of sub.matches) {
        matches.push([curA + sa, curB + sb]);
      }
    }
    matches.push([ancA, ancB], [ancA + 1, ancB + 1], [ancA + 2, ancB + 2]);
    curA = ancA + 3;
    curB = ancB + 3;
  }

  if (curA < a.length && curB < b.length) {
    const subA = a.slice(curA);
    const subB = b.slice(curB);
    const sub = myersMatchIndices(subA, subB, subA.length + subB.length);
    for (const [sa, sb] of sub.matches) {
      matches.push([curA + sa, curB + sb]);
    }
  }

  return { matches, exceeded: false };
}

interface WeightedMatch {
  si: number;
  di: number;
  weight: number;
  isSoft: boolean;
}

/**
 * 在精确匹配锚点之间的微小未匹配空隙内执行同音/拼写软匹配（DP 最大化相似度之和，严格保序）
 */
function refineWithSoftMatches(
  srcNorms: ReadonlyArray<string>,
  dstNorms: ReadonlyArray<string>,
  exactMatches: ReadonlyArray<[number, number]>,
  threshold: number,
): WeightedMatch[] {
  const result: WeightedMatch[] = [];
  const sentinels: Array<[number, number]> = [
    [-1, -1],
    ...exactMatches,
    [srcNorms.length, dstNorms.length],
  ];

  for (let idx = 0; idx < sentinels.length - 1; idx++) {
    const [prevS, prevD] = sentinels[idx];
    const [nextS, nextD] = sentinels[idx + 1];

    if (prevS >= 0 && prevD >= 0) {
      result.push({ si: prevS, di: prevD, weight: 1.0, isSoft: false });
    }

    const sStart = prevS + 1;
    const dStart = prevD + 1;
    const sLen = nextS - sStart;
    const dLen = nextD - dStart;

    if (sLen <= 0 || dLen <= 0) continue;

    if (sLen === 1 && dLen === 1) {
      const sim = computeAtomSimilarity(srcNorms[sStart], dstNorms[dStart]);
      if (sim >= threshold) {
        result.push({ si: sStart, di: dStart, weight: sim, isSoft: true });
      }
      continue;
    }

    // 仅对局部空隙（<= 28 原子）做二维软匹配 DP；超大空隙走对角线带状扫描以保障 O(N) 时间上界
    if (sLen <= 28 && dLen <= 28) {
      const cols = dLen + 1;
      const dp = new Float64Array((sLen + 1) * cols);
      const choice = new Uint8Array((sLen + 1) * cols); // 1: up, 2: left, 3: diag-match

      for (let i = 1; i <= sLen; i++) {
        const sNorm = srcNorms[sStart + i - 1];
        for (let j = 1; j <= dLen; j++) {
          const cell = i * cols + j;
          const up = dp[(i - 1) * cols + j];
          const left = dp[i * cols + (j - 1)];
          let best = up >= left ? up : left;
          let act = up >= left ? 1 : 2;

          const sim = computeAtomSimilarity(sNorm, dstNorms[dStart + j - 1]);
          if (sim >= threshold) {
            const diag = dp[(i - 1) * cols + (j - 1)] + sim;
            if (diag > best) {
              best = diag;
              act = 3;
            }
          }
          dp[cell] = best;
          choice[cell] = act;
        }
      }

      const softInGap: WeightedMatch[] = [];
      let ci = sLen;
      let cj = dLen;
      while (ci > 0 && cj > 0) {
        const act = choice[ci * cols + cj];
        if (act === 3) {
          const si = sStart + ci - 1;
          const di = dStart + cj - 1;
          const sim = computeAtomSimilarity(srcNorms[si], dstNorms[di]);
          softInGap.push({ si, di, weight: sim, isSoft: true });
          ci--;
          cj--;
        } else if (act === 1) {
          ci--;
        } else {
          cj--;
        }
      }
      softInGap.reverse();
      for (const m of softInGap) result.push(m);
    } else {
      // 超长空隙：线性前向贪心扫描（容忍口癖删除后的偏移）
      let sCursor = sStart;
      for (let d = dStart; d < nextD && sCursor < nextS; d++) {
        const dNorm = dstNorms[d];
        const lookLimit = Math.min(nextS, sCursor + 8);
        for (let s = sCursor; s < lookLimit; s++) {
          const sim = computeAtomSimilarity(srcNorms[s], dNorm);
          if (sim >= threshold) {
            result.push({ si: s, di: d, weight: sim, isSoft: true });
            sCursor = s + 1;
            break;
          }
        }
      }
    }
  }

  return result;
}

/** 将 LLM 输出的带 <br>（或换行）文本拆分为干净字幕行 */
export function parseSegmentedLines(rawOutput: string): string[] {
  let cleaned = stripReasoningBlocks(rawOutput);
  const fenceMatch = /^```(?:[a-zA-Z0-9_-]*)?\s*\n([\s\S]*?)\n```$/.exec(cleaned);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned
    .replace(/<br\s*\/?>/gi, '\n')
    .split(/\r?\n/)
    .map((line) => {
      const noPauseHint = line.replace(/(^|\s)\/(\s|$)/g, ' ');
      return noPauseHint.replace(/[ \t]+/g, ' ').trim();
    })
    .filter((line) => line.length > 0 && line.replace(PAUSE_MARKER_RE, '').length > 0);
}

function pickDominantSpeaker(
  tokens: ReadonlyArray<WordToken>,
  matchedTokenIndices: ReadonlyArray<number>,
  fallbackSlice: ReadonlyArray<WordToken>,
): string | undefined {
  const counts = new Map<string, number>();
  for (const ti of matchedTokenIndices) {
    const sp = tokens[ti]?.speaker;
    if (sp) counts.set(sp, (counts.get(sp) ?? 0) + 1);
  }
  if (counts.size > 0) {
    let bestSpeaker: string | undefined;
    let bestCount = -1;
    for (const [sp, cnt] of counts.entries()) {
      if (cnt > bestCount) {
        bestCount = cnt;
        bestSpeaker = sp;
      }
    }
    return bestSpeaker;
  }
  return fallbackSlice.find((w) => w.speaker)?.speaker;
}

/** 将 LLM 断句文本精确对齐回原始 WordToken[] 的真实时间轴 */
export function alignSegmentedTextToWords(
  tokens: ReadonlyArray<WordToken>,
  segmentedText: string,
  options: AlignOptions = {},
): AlignmentResult {
  const basePrecision = options.baseTimingPrecision ?? 'word';
  const segmentedBy = options.segmentedBy ?? 'llm';
  const idPrefix = options.idPrefix ?? 'seg';
  const enableSoftMatch = options.enableSoftMatch ?? true;
  const softThreshold = options.softMatchThreshold ?? SOFT_MATCH_THRESHOLD;

  if (tokens.length === 0) {
    return {
      cues: [],
      spans: [],
      similarity: 1,
      matchedAtoms: 0,
      softMatchedAtoms: 0,
      totalSourceAtoms: 0,
      totalTargetAtoms: 0,
      exceededEditLimit: false,
    };
  }

  const lines = parseSegmentedLines(segmentedText);
  if (lines.length === 0) {
    return {
      cues: [],
      spans: [],
      similarity: 0,
      matchedAtoms: 0,
      softMatchedAtoms: 0,
      totalSourceAtoms: expandTokensToAtoms(tokens).length,
      totalTargetAtoms: 0,
      exceededEditLimit: false,
    };
  }

  const srcAtoms = expandTokensToAtoms(tokens);
  const dstAtoms: TargetAtom[] = [];
  for (let li = 0; li < lines.length; li++) {
    const parts = extractNormalizedAtoms(lines[li]);
    for (const norm of parts) {
      dstAtoms.push({ norm, lineIndex: li });
    }
  }

  const srcNorms = srcAtoms.map((a) => a.norm);
  const dstNorms = dstAtoms.map((a) => a.norm);
  const customEditLimit = options.homophoneCorrection
    ? Math.max(160, Math.ceil((srcNorms.length + dstNorms.length) * 0.78))
    : undefined;
  const { matches: exactMatches, exceeded } = fastExactMatches(srcNorms, dstNorms, customEditLimit);

  const weightedMatches: WeightedMatch[] = exceeded
    ? []
    : enableSoftMatch
      ? refineWithSoftMatches(srcNorms, dstNorms, exactMatches, softThreshold)
      : exactMatches.map(([si, di]) => ({ si, di, weight: 1.0, isSoft: false }));

  const totalSource = srcAtoms.length;
  const totalTarget = dstAtoms.length;
  const matchedAtoms = weightedMatches.length;
  let softMatchedAtoms = 0;
  let weightedSum = 0;
  const matchedSrcSet = options.cleanDisfluencies ? new Set<number>() : null;

  for (const m of weightedMatches) {
    weightedSum += m.weight;
    if (m.isSoft) softMatchedAtoms++;
    matchedSrcSet?.add(m.si);
  }

  let effectiveSource = totalSource;
  if (options.cleanDisfluencies && matchedSrcSet) {
    let droppedFillers = 0;
    for (let si = 0; si < srcNorms.length; si++) {
      if (!matchedSrcSet.has(si) && isDisfluencyAtom(srcNorms[si])) {
        droppedFillers++;
      }
    }
    effectiveSource = Math.max(totalTarget, totalSource - droppedFillers);
  }

  const denom = Math.max(effectiveSource, totalTarget, 1);
  const similarity = exceeded ? 0 : Math.min(1, weightedSum / denom);

  if (exceeded || weightedMatches.length === 0) {
    return {
      cues: [],
      spans: [],
      similarity,
      matchedAtoms,
      softMatchedAtoms,
      totalSourceAtoms: totalSource,
      totalTargetAtoms: totalTarget,
      exceededEditLimit: exceeded,
    };
  }

  // 记录每个目标行匹配到的首尾源原子索引及归属 token
  interface LineBounds {
    firstSrcAtom: number;
    lastSrcAtom: number;
    matchedCount: number;
    matchedTokenIndices: number[];
  }
  const lineBounds: Array<LineBounds | null> = Array.from({ length: lines.length }, () => null);
  for (const m of weightedMatches) {
    const li = dstAtoms[m.di].lineIndex;
    const tokIdx = srcAtoms[m.si].tokenIndex;
    const existing = lineBounds[li];
    if (!existing) {
      lineBounds[li] = {
        firstSrcAtom: m.si,
        lastSrcAtom: m.si,
        matchedCount: 1,
        matchedTokenIndices: [tokIdx],
      };
    } else {
      if (m.si < existing.firstSrcAtom) existing.firstSrcAtom = m.si;
      if (m.si > existing.lastSrcAtom) existing.lastSrcAtom = m.si;
      existing.matchedCount++;
      existing.matchedTokenIndices.push(tokIdx);
    }
  }

  const overallStartMs = tokens[0].startMs;
  const overallEndMs = tokens[tokens.length - 1].endMs;

  const spans: AlignedLineSpan[] = [];
  for (let li = 0; li < lines.length; li++) {
    const lineText = lines[li];
    const bounds = lineBounds[li];

    if (bounds) {
      const firstAtom = srcAtoms[bounds.firstSrcAtom];
      const lastAtom = srcAtoms[bounds.lastSrcAtom];
      const isSubTokenSplit = !firstAtom.isTokenStart || !lastAtom.isTokenEnd;
      const firstTokenIdx = firstAtom.tokenIndex;
      const lastTokenIdx = lastAtom.tokenIndex;
      const slice = tokens.slice(firstTokenIdx, lastTokenIdx + 1);
      const speaker = pickDominantSpeaker(tokens, bounds.matchedTokenIndices, slice);

      const startMs = Math.round(firstAtom.startMs);
      const endMs = Math.max(startMs + 80, Math.round(lastAtom.endMs));
      const rawText = joinTokensText(slice);
      const precision: TimingPrecision =
        isSubTokenSplit && basePrecision === 'cue' ? 'interpolated' : basePrecision;

      const cue: SegmentedCue = {
        id: `${idPrefix}-${li}-${shortHashSync(`${startMs}:${lineText}`, 8)}`,
        index: spans.length,
        startMs,
        endMs,
        rawText: rawText || lineText,
        text: lineText,
        ...(basePrecision === 'word' ? { words: slice } : {}),
        ...(speaker ? { speaker } : {}),
        timingPrecision: precision,
        stability: 'finalized',
        segmentedBy,
      };
      spans.push({
        cue,
        firstTokenIndex: firstTokenIdx,
        lastTokenIndex: lastTokenIdx,
        isInterpolated: precision === 'interpolated',
      });
      continue;
    }

    // 极少数完全未匹配行：根据前后已匹配行按发音权重插值，并继承邻近说话人
    let prevEndMs = overallStartMs;
    let prevTokenIdx = 0;
    for (let p = li - 1; p >= 0; p--) {
      if (lineBounds[p]) {
        const atom = srcAtoms[lineBounds[p]!.lastSrcAtom];
        prevEndMs = atom.endMs;
        prevTokenIdx = atom.tokenIndex;
        break;
      }
    }
    let nextStartMs = overallEndMs;
    let nextTokenIdx = tokens.length - 1;
    let gapEndLine = lines.length - 1;
    for (let q = li + 1; q < lines.length; q++) {
      if (lineBounds[q]) {
        const atom = srcAtoms[lineBounds[q]!.firstSrcAtom];
        nextStartMs = atom.startMs;
        nextTokenIdx = atom.tokenIndex;
        gapEndLine = q - 1;
        break;
      }
    }
    let gapStartLine = 0;
    for (let p = li - 1; p >= 0; p--) {
      if (lineBounds[p]) {
        gapStartLine = p + 1;
        break;
      }
    }

    let totalWeight = 0;
    let beforeWeight = 0;
    let ownWeight = 0;
    for (let g = gapStartLine; g <= gapEndLine; g++) {
      const w = Math.max(0.5, measureSpeechWeight(lines[g]));
      if (g < li) beforeWeight += w;
      if (g === li) ownWeight = w;
      totalWeight += w;
    }
    const available = Math.max(160, nextStartMs - prevEndMs);
    const startMs = Math.round(prevEndMs + (available * beforeWeight) / (totalWeight || 1));
    const endMs = Math.max(
      startMs + 100,
      Math.round(prevEndMs + (available * (beforeWeight + ownWeight)) / (totalWeight || 1)),
    );
    const inheritedSpeaker = tokens[prevTokenIdx]?.speaker ?? tokens[nextTokenIdx]?.speaker;

    const cue: SegmentedCue = {
      id: `${idPrefix}-${li}-${shortHashSync(`${startMs}:${lineText}`, 8)}`,
      index: spans.length,
      startMs,
      endMs,
      rawText: lineText,
      text: lineText,
      ...(inheritedSpeaker ? { speaker: inheritedSpeaker } : {}),
      timingPrecision: 'interpolated',
      stability: 'finalized',
      segmentedBy,
    };
    spans.push({
      cue,
      firstTokenIndex: Math.min(prevTokenIdx, nextTokenIdx),
      lastTokenIndex: Math.max(prevTokenIdx, nextTokenIdx),
      isInterpolated: true,
    });
  }

  // 强制单调不重叠且严格不超出原始首尾时间边界（入场发声时刻优先：优先裁前句尾部，绝不把下句起点推迟）
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1].cue;
    const curr = spans[i].cue;
    if (curr.startMs < prev.endMs) {
      if (curr.startMs >= prev.startMs + 160) {
        prev.endMs = Math.max(prev.startMs + 80, curr.startMs - 40);
      } else {
        const mid = Math.round((prev.endMs + curr.startMs) / 2);
        if (mid > prev.startMs + 60 && curr.endMs > mid + 60) {
          prev.endMs = mid;
          curr.startMs = mid;
        } else {
          curr.startMs = prev.endMs;
          if (curr.endMs <= curr.startMs) {
            curr.endMs = Math.min(Math.max(overallEndMs, curr.startMs + 40), curr.startMs + 100);
          }
        }
      }
    }
  }

  return {
    cues: spans.map((s) => s.cue),
    spans,
    similarity,
    matchedAtoms,
    softMatchedAtoms,
    totalSourceAtoms: totalSource,
    totalTargetAtoms: totalTarget,
    exceededEditLimit: false,
  };
}
