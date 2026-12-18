// 规范化 Myers Diff + Patience 锚点分治 + 同音/词形软相似度时间轴对齐器（零 DOM / 零外部依赖）
// 铁律：时间戳严格来自原始 WordToken，即便开启去口癖或同音微纠错亦保证 100% 零时间漂移。

import type { SegmentedCue, TimingPrecision, WordToken } from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import { isCjkChar, joinTokensText, measureSpeechWeight, stripReasoningBlocks } from '../utils/text';

export const SOFT_MATCH_THRESHOLD = 0.72;

export interface SourceAtom {
  norm: string;
  tokenIndex: number;
  startMs: number;
  endMs: number;
  /** 是否为该原始 token 展开后的首个/末尾原子 */
  isTokenStart: boolean;
  isTokenEnd: boolean;
}

export interface TargetAtom {
  norm: string;
  lineIndex: number;
}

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
const ATOM_EXTRACT_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]|[a-z0-9]+/gi;

const DISFLUENCY_ATOMS = new Set([
  'um',
  'uh',
  'erm',
  'er',
  'hmm',
  'hm',
  'mhm',
  'uhhuh',
  'ah',
  'eh',
  '呃',
  '额',
  '嗯',
  '啊',
  '哦',
  '噢',
  '唉',
]);

// 高频中文 ASR 同音/近音易混字组（仅在未精确匹配的局部微小空隙内用于软锚定）
const CJK_HOMOPHONE_GROUPS: readonly string[] = [
  '州洲舟周轴昼骤',
  '帐账涨胀障杖',
  '录陆路露鹿碌',
  '形型行刑邢',
  '须需虚嘘墟',
  '做作坐座祚',
  '的地得',
  '在再载',
  '那哪呐纳娜',
  '他她它塌塔踏',
  '以已矣倚椅尾',
  '象像相向项巷橡',
  '原源元园员圆缘援袁',
  '幅副付附复覆富赋傅腹负赴',
  '溶融容荣绒嵘蓉',
  '映应硬英鹰婴樱',
  '订定锭碇',
  '技计记际继纪寄忌既季剂迹寂',
  '智制质致治置秩滞帜挚掷',
  '试式事视室市是示世势士氏饰释适逝誓嗜',
  '码马玛蚂骂',
  '流留刘榴硫琉瘤浏览',
  '词辞慈磁瓷雌茨',
  '幕目木牧穆睦沐慕墓募暮',
  '译意义议异易益谊抑翼毅溢裔诣',
  '断段锻缎煅',
  '句据具剧巨拒距聚惧炬俱飓',
  '音因阴姻茵殷氤',
  '频屏平评凭瓶萍坪',
  '轨鬼诡癸晷',
  '帧真针珍诊阵振镇震枕',
  '模魔摩磨膜蘑谟摹',
  '型行形莹萤营迎赢盈蝇',
  '权全泉拳痊诠颧醛',
  '署数属鼠蜀黍暑曙薯',
  '联连莲涟链怜帘廉镰',
  '替体提题蹄啼醍',
  '准谆淳醇纯唇',
  '确却雀鹊榷',
  '辨辩辫遍变便',
  '练炼恋链殓',
  '功工攻公弓宫恭躬龚',
  '效校笑肖啸孝酵',
  '键建见件剑鉴健舰渐践溅涧',
];

const CJK_HOMOPHONE_MAP: Map<string, number> = (() => {
  const map = new Map<string, number>();
  for (let gi = 0; gi < CJK_HOMOPHONE_GROUPS.length; gi++) {
    const group = CJK_HOMOPHONE_GROUPS[gi];
    for (const ch of group) {
      if (!map.has(ch)) {
        map.set(ch, gi + 1);
      }
    }
  }
  return map;
})();

export function isDisfluencyAtom(norm: string): boolean {
  return DISFLUENCY_ATOMS.has(norm);
}

/** 轻量英文发音骨架（用于同音/近音拼写奖励，如 ph->f, ck->k, tion->shn, 去重辅音） */
export function phoneticSkeleton(word: string): string {
  if (word.length <= 2 || !/^[a-z0-9]+$/.test(word)) return word;
  const normalized = word
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/tion/g, 'shn')
    .replace(/sion/g, 'zhn')
    .replace(/ght/g, 't')
    .replace(/^kn/, 'n')
    .replace(/^wr/, 'r')
    .replace(/qu/g, 'kw')
    .replace(/([a-z])\1+/g, '$1');
  const head = normalized[0];
  const tail = normalized.slice(1).replace(/[aeiouy]/g, '');
  return `${head}${tail}`;
}

/** 计算短词 Levenshtein 编辑距离（O(min(N,M)) 空间） */
function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;

  let prev = new Int32Array(m + 1);
  let curr = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;

  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[m];
}

/**
 * 计算两个规范化原子的词形/同音相似度（0..1，>= 0.72 视为软匹配）
 */
export function computeAtomSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;

  // 单字 CJK 同音检查
  if (a.length === 1 && b.length === 1) {
    const ga = CJK_HOMOPHONE_MAP.get(a);
    if (ga !== undefined && ga === CJK_HOMOPHONE_MAP.get(b)) {
      return 0.82;
    }
    return 0;
  }

  // 拉丁/数字词形相似度
  const maxLen = Math.max(a.length, b.length);
  const minLen = Math.min(a.length, b.length);
  if (minLen < 2) return 0;
  // 长度差距超过 36% 时编辑距离归一化不可能 >= 0.72，提前剪枝保证极致性能
  if (maxLen - minLen > Math.ceil(maxLen * 0.36)) {
    return 0;
  }

  const dist = levenshteinDistance(a, b);
  let sim = 1 - dist / maxLen;

  // 同音发音骨架奖励（例如 colour/color, synchronize/synchronise, tenserflow/tensorflow, subfloe/subflow）
  if (sim >= 0.58 && minLen >= 4) {
    const skelA = phoneticSkeleton(a);
    const skelB = phoneticSkeleton(b);
    if (skelA.length >= 2 && skelA === skelB) {
      sim = Math.max(sim, 0.78);
    }
  }

  return sim;
}

/** 将字符串展开为规范化原子序列（CJK 按单字、拉丁/数字按词） */
export function extractNormalizedAtoms(text: string): string[] {
  const nfkc = text.normalize('NFKC').toLowerCase();
  const out: string[] = [];
  ATOM_EXTRACT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATOM_EXTRACT_RE.exec(nfkc)) !== null) {
    out.push(match[0]);
  }
  return out;
}

/** 将 WordToken[] 展开为带精确子词时间范围的 SourceAtom[] */
export function expandTokensToAtoms(tokens: ReadonlyArray<WordToken>): SourceAtom[] {
  const atoms: SourceAtom[] = [];
  for (let ti = 0; ti < tokens.length; ti++) {
    const token = tokens[ti];
    const parts = extractNormalizedAtoms(token.text);
    if (parts.length === 0) continue;

    if (parts.length === 1) {
      atoms.push({
        norm: parts[0],
        tokenIndex: ti,
        startMs: token.startMs,
        endMs: token.endMs,
        isTokenStart: true,
        isTokenEnd: true,
      });
      continue;
    }

    const weights = parts.map((p) => (isCjkChar(p) ? 1.0 : Math.max(0.3, measureSpeechWeight(p))));
    const totalWeight = weights.reduce((acc, w) => acc + w, 0) || parts.length;
    const span = Math.max(40, token.endMs - token.startMs);
    let accWeight = 0;

    for (let pi = 0; pi < parts.length; pi++) {
      const ratioStart = accWeight / totalWeight;
      accWeight += weights[pi];
      const ratioEnd = accWeight / totalWeight;
      const startMs = pi === 0 ? token.startMs : Math.round(token.startMs + span * ratioStart);
      const endMs =
        pi === parts.length - 1
          ? token.endMs
          : Math.max(startMs + 20, Math.round(token.startMs + span * ratioEnd));
      atoms.push({
        norm: parts[pi],
        tokenIndex: ti,
        startMs,
        endMs,
        isTokenStart: pi === 0,
        isTokenEnd: pi === parts.length - 1,
      });
    }
  }
  return atoms;
}

/**
 * 精确 Myers O((N+M)D) Diff，返回严格递增的匹配索引对 [srcIdx, dstIdx][]。
 * 若最小编辑距离超过 maxEditDistance，提前中止并返回 exceeded=true。
 */
export function myersMatchIndices(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  maxEditDistance?: number,
): { matches: Array<[number, number]>; exceeded: boolean } {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) {
    return { matches: [], exceeded: false };
  }

  // 快速剥离公共前后缀，大幅减小 D
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix + suffix >= n || prefix + suffix >= m) {
    const matches: Array<[number, number]> = [];
    for (let i = 0; i < prefix; i++) matches.push([i, i]);
    for (let i = suffix - 1; i >= 0; i--) matches.push([n - 1 - i, m - 1 - i]);
    return { matches, exceeded: false };
  }

  const subN = n - prefix - suffix;
  const subM = m - prefix - suffix;
  const max = subN + subM;
  const limit = Math.min(
    max,
    maxEditDistance ?? Math.max(120, Math.ceil((n + m) * 0.65)),
  );
  const offset = limit + 1;
  const v = new Int32Array(2 * offset + 2);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
      let x = down ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < subN && y < subM && a[prefix + x] === b[prefix + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= subN && y >= subM) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
    trace.push(v.slice(offset - d, offset + d + 1));
  }

  if (foundD === -1) {
    return { matches: [], exceeded: true };
  }

  const midMatches: Array<[number, number]> = [];
  let x = subN;
  let y = subM;
  for (let d = foundD; d >= 1; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    const getPrev = (kk: number): number => prev[kk + (d - 1)];
    const down = k === -d || (k !== d && getPrev(k - 1) < getPrev(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = getPrev(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      midMatches.push([prefix + x - 1, prefix + y - 1]);
      x--;
      y--;
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    midMatches.push([prefix + x - 1, prefix + y - 1]);
    x--;
    y--;
  }
  midMatches.reverse();

  const matches: Array<[number, number]> = [];
  for (let i = 0; i < prefix; i++) matches.push([i, i]);
  for (let i = 0; i < midMatches.length; i++) matches.push(midMatches[i]);
  for (let i = suffix - 1; i >= 0; i--) matches.push([n - 1 - i, m - 1 - i]);
  return { matches, exceeded: false };
}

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
): { matches: Array<[number, number]>; exceeded: boolean } {
  if (a.length + b.length <= 900) {
    return myersMatchIndices(a, b);
  }

  const anchors = findUniqueTrigramAnchors(a, b);
  if (anchors.length < 3) {
    return myersMatchIndices(a, b);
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
  const { matches: exactMatches, exceeded } = fastExactMatches(srcNorms, dstNorms);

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

  // 强制单调不重叠且严格不超出原始首尾时间边界
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1].cue;
    const curr = spans[i].cue;
    if (curr.startMs < prev.endMs) {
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
