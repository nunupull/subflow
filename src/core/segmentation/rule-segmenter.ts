// 无 LLM 时的智能规则断句降级器（Knuth-Plass / DP 最小代价断行）
// 综合停顿间隙、强/弱标点、从句连接词、行长均衡与孤立词惩罚

import { GRANULARITY_PRESETS } from '../../shared/constants';
import type {
  CueStability,
  SegmentedCue,
  SegmentationGranularity,
  TimingPrecision,
  WordToken,
} from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  WEAK_PUNCT_END_RE,
  isCjkDominant,
  isCjkLanguage,
  isUnspacedScriptChar,
  joinTokensText,
  measureDisplayWidth,
  measureSpeechWeight,
} from '../utils/text';
import {
  SYNTAX_DP_BREAK_PENALTY,
  isSyntaxLockedBoundary,
  normalizeSyntaxWord,
} from './syntax-guard';

const LATIN_CLAUSE_STARTERS = new Set([
  'and',
  'but',
  'or',
  'so',
  'yet',
  'because',
  'although',
  'though',
  'however',
  'therefore',
  'while',
  'whereas',
  'when',
  'whenever',
  'where',
  'which',
  'that',
  'who',
  'whom',
  'if',
  'unless',
  'until',
  'since',
  'then',
  'after',
  'before',
]);

const LATIN_ORPHAN_TAILS = new Set([
  'a',
  'an',
  'the',
  'of',
  'to',
  'in',
  'on',
  'at',
  'for',
  'with',
  'by',
  'from',
  'as',
  'into',
  'and',
  'or',
  'but',
  'is',
  'are',
  'was',
  'were',
  'be',
  'my',
  'your',
  'his',
  'her',
  'our',
  'their',
]);

const CJK_CLAUSE_PREFIXES = [
  '但是',
  '可是',
  '不过',
  '因为',
  '所以',
  '如果',
  '虽然',
  '而且',
  '并且',
  '然后',
  '但是',
  '此外',
  '另外',
  '因此',
  '只要',
  '只有',
  '以及',
  '或者',
  '甚至',
  '其实',
  '同时',
];

const CJK_ORPHAN_TAILS = new Set(['的', '地', '得', '在', '和', '与', '是', '把', '被', '将', '之']);

export interface RuleSegmentOptions {
  language?: string;
  granularity?: SegmentationGranularity;
  maxCharsLatin?: number;
  maxCharsCjk?: number;
  pauseSplitMs?: number;
  maxDurationMs?: number;
  timingPrecision?: TimingPrecision;
  stability?: CueStability;
  idPrefix?: string;
}

/** 若单个 token 长度远超单行上限（常见于无词级边界的 CJK 长短语），按比例拆分为子 token */
function subdivideOversizedTokens(
  tokens: ReadonlyArray<WordToken>,
  maxChars: number,
  cjkMode: boolean,
): WordToken[] {
  const result: WordToken[] = [];
  for (const token of tokens) {
    const width = measureDisplayWidth(token.text, cjkMode);
    if (width <= maxChars * 1.15) {
      result.push(token);
      continue;
    }

    const parts: string[] = [];
    const hasKoreanSpaces = /[\uac00-\ud7af]/.test(token.text) && /\s/.test(token.text.trim());
    if (cjkMode && !hasKoreanSpaces) {
      // 中/日/泰按单字或连续分词词块拆分（韩语带空格短语走按空格分词，绝不拆碎谚文音节）
      const regex =
        /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\u0e00-\u0eff\u1780-\u17ff]|[^\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\u0e00-\u0eff\u1780-\u17ff\s]+|\s+/g;
      let m: RegExpExecArray | null;
      while ((m = regex.exec(token.text)) !== null) {
        if (m[0].trim()) parts.push(m[0].trim());
      }
    } else {
      parts.push(...token.text.trim().split(/\s+/).filter(Boolean));
    }

    if (parts.length <= 1) {
      result.push(token);
      continue;
    }

    const weights = parts.map((p) => Math.max(0.25, measureSpeechWeight(p)));
    const total = weights.reduce((a, b) => a + b, 0) || parts.length;
    const span = Math.max(80, token.endMs - token.startMs);
    let acc = 0;
    for (let i = 0; i < parts.length; i++) {
      const startMs = i === 0 ? token.startMs : Math.round(token.startMs + (span * acc) / total);
      acc += weights[i];
      const endMs =
        i === parts.length - 1
          ? token.endMs
          : Math.max(startMs + 40, Math.round(token.startMs + (span * acc) / total));
      result.push({
        text: parts[i],
        startMs,
        endMs,
        hasLeadingSpace: i > 0 ? !isUnspacedScriptChar(parts[i][0]) : token.hasLeadingSpace,
        ...(token.speaker ? { speaker: token.speaker } : {}),
        ...(token.confidence !== undefined ? { confidence: token.confidence } : {}),
      });
    }
  }
  return result;
}

function boundaryBonus(
  tokens: ReadonlyArray<WordToken>,
  idx: number,
  cjkMode: boolean,
  pauseSplitMs: number,
  nextSlicePreview: string,
): number {
  const prev = tokens[idx];
  const next = tokens[idx + 1];
  const prevPrev = idx > 0 ? tokens[idx - 1] : undefined;
  let score = 0;
  const prevText = prev.text.trim();
  const gap = next ? next.startMs - prev.endMs : 0;

  if (next) {
    if (gap >= pauseSplitMs) score -= 62;
    else if (gap >= 480) score -= 38;
    else if (gap >= 300) score -= 18;
    else if (gap >= 180) score -= 6;

    if (prev.speaker && next.speaker && prev.speaker !== next.speaker) {
      score -= 75;
    }
  }

  const lastCh = prevText.length > 0 ? prevText.charCodeAt(prevText.length - 1) : 0;
  const maybeHasPunct =
    lastCh > 122 ||
    (lastCh < 97 && (lastCh < 65 || lastCh > 90) && (lastCh < 48 || lastCh > 57));

  let hasStrongPunct = false;
  let hasWeakPunct = false;
  if (maybeHasPunct) {
    if (STRONG_PUNCT_END_RE.test(prevText) && !LATIN_ABBREV_RE.test(prevText)) {
      hasStrongPunct = true;
      score -= 56;
    } else if (WEAK_PUNCT_END_RE.test(prevText)) {
      hasWeakPunct = true;
      score -= 26;
    }
  }

  if (next) {
    const locked = isSyntaxLockedBoundary(prev, next, prevPrev, cjkMode);
    if (locked) {
      score += SYNTAX_DP_BREAK_PENALTY;
      return score;
    }

    if (cjkMode) {
      if (CJK_CLAUSE_PREFIXES.some((p) => nextSlicePreview.startsWith(p))) {
        score -= 14;
      }
      const lastChar = prevText[prevText.length - 1];
      if (lastChar && CJK_ORPHAN_TAILS.has(lastChar)) {
        score += 90;
      }
    } else {
      const nextWord = normalizeSyntaxWord(next.text);
      const nextNextWord = tokens[idx + 2] ? normalizeSyntaxWord(tokens[idx + 2].text) : '';
      const next3Word = tokens[idx + 3] ? normalizeSyntaxWord(tokens[idx + 3].text) : '';

      // "when it comes to ..." 在句中充当介词短语，无停顿/无标点时不主动在此拆碎完整意群
      const isIdiomaticWhenItComes =
        nextWord === 'when' && nextNextWord === 'it' && next3Word === 'comes';
      const isRestrictiveRelative =
        (nextWord === 'that' || nextWord === 'which' || nextWord === 'who') &&
        !hasWeakPunct &&
        !hasStrongPunct &&
        gap < 260;

      if (nextWord && LATIN_CLAUSE_STARTERS.has(nextWord) && !isIdiomaticWhenItComes) {
        score -= isRestrictiveRelative ? 3 : gap >= 220 || hasWeakPunct ? 14 : 8;
      } else if (
        gap >= 220 &&
        ((nextWord === 'here' && (nextNextWord === 'is' || nextNextWord === 'are')) ||
          nextWord === 'today' ||
          nextWord === "don't" ||
          nextWord === "let's")
      ) {
        score -= 14;
      }

      if (!hasStrongPunct && !hasWeakPunct) {
        const prevWord = normalizeSyntaxWord(prevText);
        if (prevWord && LATIN_ORPHAN_TAILS.has(prevWord)) {
          score += 95;
        }
      }
    }
  }

  return score;
}

/** 使用 DP 在 WordToken[] 上执行规则式均衡断句 */
export function segmentWordsByRules(
  inputTokens: ReadonlyArray<WordToken>,
  options: RuleSegmentOptions = {},
): SegmentedCue[] {
  if (inputTokens.length === 0) return [];

  const sampleText = inputTokens
    .slice(0, 60)
    .map((t) => t.text)
    .join(' ');
  const cjkMode =
    options.language && options.language !== 'auto' && options.language !== 'multi'
      ? isCjkLanguage(options.language)
      : isCjkDominant(sampleText);

  const preset = GRANULARITY_PRESETS[options.granularity ?? 'standard'];
  const maxChars = cjkMode
    ? (options.maxCharsCjk ?? preset.maxCharsCjk)
    : (options.maxCharsLatin ?? preset.maxCharsLatin);
  const idealChars = cjkMode
    ? Math.min(maxChars * 0.82, preset.idealCharsCjk)
    : Math.min(maxChars * 0.82, preset.idealCharsLatin);
  const pauseSplitMs = options.pauseSplitMs ?? preset.pauseSplitMs;
  const maxDurationMs = options.maxDurationMs ?? preset.maxDurationMs;
  const stability = options.stability ?? 'finalized';
  const basePrecision = options.timingPrecision ?? 'word';
  const idPrefix = options.idPrefix ?? 'rule';

  const tokens = subdivideOversizedTokens(inputTokens, maxChars, cjkMode);
  const n = tokens.length;
  if (n === 0) return [];

  // 预计算每个 token 之后的 CJK 2 字预览、显示宽度及边界奖励（将内层 DP O(28*N) 正则开销降至 O(N) 纯浮点运算）
  const cjkPreview: string[] = cjkMode
    ? tokens.map((_, idx) => `${tokens[idx].text.trim()}${tokens[idx + 1]?.text.trim() ?? ''}`)
    : [];

  const tokWidths = new Float64Array(n);
  const boundaryCosts = new Float64Array(n);
  for (let idx = 0; idx < n; idx++) {
    tokWidths[idx] = measureDisplayWidth(tokens[idx].text.trim(), cjkMode);
    if (idx < n - 1) {
      boundaryCosts[idx] = boundaryBonus(
        tokens,
        idx,
        cjkMode,
        pauseSplitMs,
        cjkMode ? cjkPreview[idx + 1] : '',
      );
    }
  }

  const dp = new Float64Array(n + 1);
  dp.fill(Number.POSITIVE_INFINITY);
  dp[0] = 0;
  const prevIdx = new Int32Array(n + 1);
  prevIdx.fill(-1);

  const maxLookahead = cjkMode
    ? Math.max(28, Math.ceil(maxChars * 1.8))
    : Math.max(32, Math.ceil(maxChars / 2.4));
  const spaceWidth = cjkMode ? 0 : 1;
  const hardBreakGapMs = Math.max(1150, Math.round(pauseSplitMs * 1.45));
  const isolatedShortPauseMs = Math.min(pauseSplitMs, 450);

  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(dp[i])) continue;
    let width = 0;
    const startMs = tokens[i].startMs;
    const endLimit = Math.min(n, i + maxLookahead);

    for (let j = i + 1; j <= endLimit; j++) {
      const tok = tokens[j - 1];
      const tokWidth = tokWidths[j - 1];
      width += j === i + 1 ? tokWidth : tokWidth + spaceWidth;
      const durationMs = tok.endMs - startMs;
      const isLast = j === n;

      // 超过合理窗口且不是第一个词，停止向右扩展
      if (j > i + 1 && (width > maxChars * 1.45 || durationMs > maxDurationMs * 1.5)) {
        break;
      }

      // 强停顿（> 2 * pauseSplitMs）或明确说话人切换禁止跨越合并
      if (j > i + 1) {
        const prevTok = tokens[j - 2];
        if (tok.speaker && prevTok.speaker && tok.speaker !== prevTok.speaker) {
          break;
        }
        const innerGap = tok.startMs - prevTok.endMs;
        if (innerGap >= hardBreakGapMs) {
          break;
        }
      }

      const nextGapMs = !isLast ? tokens[j].startMs - tok.endMs : Number.POSITIVE_INFINITY;
      let lineCost = 16; // 基础每行成本，优先保持完整意群、避免无停顿过度切碎
      const ratioDiff = (width - idealChars) / Math.max(1, idealChars);
      const hasClearTailPause = isLast || nextGapMs >= Math.min(pauseSplitMs, 680);
      lineCost += ratioDiff * ratioDiff * (hasClearTailPause && width <= maxChars ? 8 : 32);

      if (width > maxChars) {
        lineCost += 220 + (width - maxChars) * 28;
      } else if (!isLast && width < maxChars * 0.25 && nextGapMs < isolatedShortPauseMs) {
        lineCost += 30;
      }

      if (durationMs > maxDurationMs) {
        lineCost += 180 + ((durationMs - maxDurationMs) / 1000) * 60;
      }

      if (!isLast) {
        lineCost += boundaryCosts[j - 1];
      }

      const candidate = dp[i] + lineCost;
      if (candidate < dp[j]) {
        dp[j] = candidate;
        prevIdx[j] = i;
      }
    }
  }

  // 回溯断点
  const ranges: Array<[number, number]> = [];
  let cur = n;
  while (cur > 0) {
    const p = prevIdx[cur];
    if (p < 0 || p >= cur) {
      ranges.push([cur - 1, cur]);
      cur -= 1;
    } else {
      ranges.push([p, cur]);
      cur = p;
    }
  }
  ranges.reverse();

  const cues: SegmentedCue[] = [];
  for (const [start, end] of ranges) {
    const slice = tokens.slice(start, end);
    const text = joinTokensText(slice);
    if (!text) continue;
    const startMs = Math.round(slice[0].startMs);
    const endMs = Math.max(startMs + 80, Math.round(slice[slice.length - 1].endMs));
    const speaker = slice.find((w) => w.speaker)?.speaker;

    cues.push({
      id: `${idPrefix}-${cues.length}-${shortHashSync(`${startMs}:${text}`, 8)}`,
      index: cues.length,
      startMs,
      endMs,
      rawText: text,
      text,
      ...(basePrecision === 'word' ? { words: slice } : {}),
      ...(speaker ? { speaker } : {}),
      timingPrecision: basePrecision,
      stability,
      segmentedBy: 'rule',
    });
  }

  return cues;
}
