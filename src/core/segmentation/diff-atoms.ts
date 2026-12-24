// 规范化原子展开、软相似度计算与 Myers Diff 基础工具（零 DOM / 零外部依赖）

import type { WordToken } from '../../shared/types';
import { isCjkChar, measureSpeechWeight } from '../utils/text';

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

/** 将单个日语片假名字符（ァ-ヶ）折叠为平假名以便跨假名体软对齐 */
function foldJapaneseKanaChar(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0x30a1 && code <= 0x30f6) {
    return String.fromCharCode(code - 0x60);
  }
  return ch;
}

/**
 * 计算两个规范化原子的词形/同音相似度（0..1，>= 0.72 视为软匹配）
 */
export function computeAtomSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;

  // 单字 CJK 同音与日语平/片假名等价检查
  if (a.length === 1 && b.length === 1) {
    if (foldJapaneseKanaChar(a) === foldJapaneseKanaChar(b)) {
      return 0.96;
    }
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
  // 长度差距超过 36% 时编辑距离归一化不可能 >= 0.72，提前剪枝保证性能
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
