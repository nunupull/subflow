// 字幕可读性硬约束与后处理（对标 Netflix 指南与 Web 双语推荐值）
// 1. 孤立虚词修复  2. 短句合并  3. 超长句二次切分  4. 时长/CPS 延展  5. 去重叠与防闪烁最小间隙

import { GRANULARITY_PRESETS, READABILITY_DEFAULTS } from '../../shared/constants';
import type { SegmentedCue, SegmentationGranularity } from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  isCjkDominant,
  isCjkLanguage,
  joinTokensText,
  measureDisplayWidth,
  measureSpeechWeight,
} from '../utils/text';
import { segmentWordsByRules } from './rule-segmenter';
import { isSlowVocalCue, splitCuesOnInternalSilence } from './silence-split';
import { isTightSyntaxWordPair, normalizeSyntaxWord } from './syntax-guard';

const LATIN_ORPHANS = new Set([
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
  'and',
  'or',
  'but',
  'is',
  'are',
  'was',
  'were',
]);

const CJK_ORPHANS = new Set(['的', '地', '得', '在', '和', '与', '是', '把', '被', '将']);

export interface ReadabilityOptions {
  language?: string;
  granularity?: SegmentationGranularity;
  maxCharsLatin?: number;
  maxCharsCjk?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
  minGapMs?: number;
  targetCpsLatin?: number;
  targetCpsCjk?: number;
  maxTrailingPadMs?: number;
  /** 是否允许修改（合并/拆分）文本边界；对原始 native 基线轨可设为 false 仅做去重叠 */
  allowResplit?: boolean;
}

function cloneCue(cue: SegmentedCue): SegmentedCue {
  return {
    ...cue,
    ...(cue.words ? { words: cue.words.slice() } : {}),
  };
}

function isStrongEnding(text: string): boolean {
  const trimmed = text.trim();
  return STRONG_PUNCT_END_RE.test(trimmed) && !LATIN_ABBREV_RE.test(trimmed);
}

const CLAUSE_SPLIT_STARTERS = new Set([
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
  'who',
  'if',
  'unless',
  'until',
  'since',
  'after',
  'before',
]);

const CJK_SPLIT_PREFIXES = [
  '但是',
  '不过',
  '因为',
  '所以',
  '如果',
  '虽然',
  '而且',
  '并且',
  '然后',
  '因此',
  '同时',
  '此外',
  '另外',
];

const CJK_CLOSING_PUNCT = new Set([
  '，',
  '。',
  '！',
  '？',
  '；',
  '：',
  '、',
  '）',
  '》',
  '」',
  '』',
  '”',
  '’',
  ',',
  '.',
  '!',
  '?',
  ';',
  ':',
  ')',
  ']',
]);

/**
 * 保格式超长从句切分器（专供 segmentedBy === 'llm' 超长句使用）：
 * 直接在 cue.text 的内部标点（`? `、`. `、`! `、`; `、`, `、` — `）或主从连词边界切开，
 * 100% 保留 LLM 恢复的大小写与标点，并按词数/发音权重同步切分 cue.words 与 startMs/endMs。
 */
export function splitFormattedCuePreservingText(
  cue: SegmentedCue,
  cjkMode: boolean,
  maxChars?: number,
  hardMaxDurationMs?: number,
  depth = 0,
): SegmentedCue[] {
  const text = cue.text.trim();
  if (text.length < 6) return [cue];

  let leftText = '';
  let rightText = '';
  let lastLeftNorm = '';
  let firstRightNorm = '';

  if (!cjkMode) {
    const tokenSpans: Array<{ word: string; start: number; end: number }> = [];
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      tokenSpans.push({ word: m[0], start: m.index, end: m.index + m[0].length });
    }
    if (tokenSpans.length < 4) return [cue];

    const n = tokenSpans.length;
    const totalW = Math.max(1, measureDisplayWidth(text, false));
    const midW = totalW / 2;
    const minK = Math.max(1, Math.floor(n * 0.18));
    const maxK = Math.min(n - 1, Math.ceil(n * 0.82));

    let bestK = -1;
    let bestCost = Number.POSITIVE_INFINITY;

    for (let k = minK; k <= maxK; k++) {
      const prevSpan = tokenSpans[k - 1];
      const nextSpan = tokenSpans[k];
      const prevPrevWord = k >= 2 ? tokenSpans[k - 2].word : undefined;
      const prevWord = prevSpan.word;
      const nextWord = nextSpan.word;

      const candidateLeft = text.slice(0, prevSpan.end).trim();
      const leftW = measureDisplayWidth(candidateLeft, false);
      let cost = (Math.abs(leftW - midW) / midW) * 45;

      if (STRONG_PUNCT_END_RE.test(prevWord) && !LATIN_ABBREV_RE.test(prevWord)) {
        cost -= 95;
      } else if (/[;:—–]$/.test(prevWord) || prevWord === '—' || prevWord === '--') {
        cost -= 75;
      } else if (/[,]+["'”’)\]]*$/.test(prevWord)) {
        cost -= 58;
      } else if (nextWord === '—' || nextWord === '--') {
        cost -= 65;
      }

      const nextNorm = normalizeSyntaxWord(nextWord);
      const next2Norm = k + 1 < n ? normalizeSyntaxWord(tokenSpans[k + 1].word) : '';
      const next3Norm = k + 2 < n ? normalizeSyntaxWord(tokenSpans[k + 2].word) : '';
      const isIdiomaticWhenItComes =
        nextNorm === 'when' && next2Norm === 'it' && next3Norm === 'comes';

      if (isTightSyntaxWordPair(prevWord, nextWord, prevPrevWord, false, 0)) {
        cost += 220;
      } else if (nextNorm && CLAUSE_SPLIT_STARTERS.has(nextNorm) && !isIdiomaticWhenItComes) {
        cost -= 22;
      }

      if (cost < bestCost) {
        bestCost = cost;
        bestK = k;
      }
    }

    if (bestK <= 0 || bestK >= n) return [cue];
    leftText = text.slice(0, tokenSpans[bestK - 1].end).trim();
    rightText = text.slice(tokenSpans[bestK].start).trim();
    lastLeftNorm = normalizeSyntaxWord(tokenSpans[bestK - 1].word);
    firstRightNorm = normalizeSyntaxWord(tokenSpans[bestK].word);
  } else {
    const chars = Array.from(text);
    if (chars.length < 6) return [cue];
    const mid = chars.length / 2;
    const minPos = Math.max(2, Math.floor(chars.length * 0.18));
    const maxPos = Math.min(chars.length - 2, Math.ceil(chars.length * 0.82));

    let bestPos = -1;
    let bestCost = Number.POSITIVE_INFINITY;

    for (let i = minPos; i <= maxPos; i++) {
      const prev = chars[i - 1];
      const curr = chars[i];
      // 禁止劈开夹杂的英文单词或数字，且禁止把后置标点留到下半句开头
      if (/[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(curr)) continue;
      if (CJK_CLOSING_PUNCT.has(curr)) continue;

      let cost = (Math.abs(i - mid) / Math.max(1, mid)) * 45;
      if (/[。！？.!?]/.test(prev)) cost -= 95;
      else if (/[；：;:—–]/.test(prev)) cost -= 75;
      else if (/[，、,]/.test(prev)) cost -= 58;
      else if (/\s/.test(curr)) cost -= 20;

      const leftPreview = chars.slice(Math.max(0, i - 3), i).join('');
      const rightPreview = chars.slice(i, Math.min(chars.length, i + 3)).join('').trim();
      if (isTightSyntaxWordPair(leftPreview, rightPreview, undefined, true, 0)) {
        cost += 200;
      } else {
        if (CJK_SPLIT_PREFIXES.some((p) => rightPreview.startsWith(p))) {
          cost -= 22;
        }
        // 优先在日语助词后切分从句（如「存在が | 世界を」），避免把双汉字词（如「世 | 界」）拦腰劈开
        if (/[がはをにでともへ]/.test(prev) && !/[ぁ-ゖァ-ヶ]/.test(curr)) {
          cost -= 28;
        } else if (/[\u4e00-\u9fff]/.test(prev) && /[\u4e00-\u9fff]/.test(curr)) {
          cost += 26;
        }
      }

      if (cost < bestCost) {
        bestCost = cost;
        bestPos = i;
      }
    }

    if (bestPos <= 0) return [cue];
    leftText = chars.slice(0, bestPos).join('').trim();
    rightText = chars.slice(bestPos).join('').trim();
  }

  if (!leftText || !rightText) return [cue];

  const leftWeight = Math.max(0.5, measureSpeechWeight(leftText));
  const rightWeight = Math.max(0.5, measureSpeechWeight(rightText));
  const ratio = leftWeight / (leftWeight + rightWeight);

  let firstHalf: SegmentedCue;
  let secondHalf: SegmentedCue;

  if (cue.words && cue.words.length >= 2) {
    const words = cue.words;
    const wordWeights = words.map((w) => Math.max(0.25, measureSpeechWeight(w.text)));
    const totalWordW = wordWeights.reduce((a, b) => a + b, 0) || words.length;
    const targetW = totalWordW * ratio;

    let acc = 0;
    let approxSplit = 1;
    let bestWeightDiff = Number.POSITIVE_INFINITY;
    for (let wi = 1; wi < words.length; wi++) {
      acc += wordWeights[wi - 1];
      const diff = Math.abs(acc - targetW);
      if (diff < bestWeightDiff) {
        bestWeightDiff = diff;
        approxSplit = wi;
      }
    }

    let wordSplit = approxSplit;
    if (!cjkMode && (lastLeftNorm || firstRightNorm)) {
      const lo = Math.max(1, approxSplit - 3);
      const hi = Math.min(words.length - 1, approxSplit + 3);
      let bestMatchScore = -1;
      for (let wi = lo; wi <= hi; wi++) {
        const wPrev = normalizeSyntaxWord(words[wi - 1].text);
        const wNext = normalizeSyntaxWord(words[wi].text);
        let s = 0;
        if (lastLeftNorm && wPrev === lastLeftNorm) s += 2;
        if (firstRightNorm && wNext === firstRightNorm) s += 2;
        if (s > bestMatchScore) {
          bestMatchScore = s;
          if (s > 0) wordSplit = wi;
        }
      }
    }

    const leftWords = words.slice(0, wordSplit);
    const rightWords = words.slice(wordSplit);
    const leftEndMs = Math.max(cue.startMs + 120, leftWords[leftWords.length - 1].endMs);
    const rightStartMs = Math.max(leftEndMs, rightWords[0].startMs);
    const rightEndMs = Math.max(rightStartMs + 120, cue.endMs);

    firstHalf = {
      ...cue,
      id: `${cue.id}-a`,
      startMs: cue.startMs,
      endMs: leftEndMs,
      text: leftText,
      rawText: joinTokensText(leftWords) || leftText,
      words: leftWords,
      timingPrecision: cue.timingPrecision,
    };
    secondHalf = {
      ...cue,
      id: `${cue.id}-b`,
      startMs: rightStartMs,
      endMs: rightEndMs,
      text: rightText,
      rawText: joinTokensText(rightWords) || rightText,
      words: rightWords,
      timingPrecision: cue.timingPrecision,
    };
  } else {
    const span = Math.max(400, cue.endMs - cue.startMs);
    const splitMs = Math.round(cue.startMs + span * ratio);
    firstHalf = {
      ...cue,
      id: `${cue.id}-a`,
      endMs: Math.max(cue.startMs + 200, splitMs),
      text: leftText,
      rawText: leftText,
      timingPrecision: 'interpolated',
      words: undefined,
    };
    secondHalf = {
      ...cue,
      id: `${cue.id}-b`,
      startMs: Math.max(cue.startMs + 200, splitMs),
      endMs: Math.max(splitMs + 200, cue.endMs),
      text: rightText,
      rawText: rightText,
      timingPrecision: 'interpolated',
      words: undefined,
    };
  }

  if (depth < 2 && maxChars !== undefined && hardMaxDurationMs !== undefined) {
    const out: SegmentedCue[] = [];
    for (const part of [firstHalf, secondHalf]) {
      const partW = measureDisplayWidth(part.text, cjkMode);
      const partDur = part.endMs - part.startMs;
      if (partW > maxChars * 1.35 || partDur > hardMaxDurationMs) {
        out.push(
          ...splitFormattedCuePreservingText(
            part,
            cjkMode,
            maxChars,
            hardMaxDurationMs,
            depth + 1,
          ),
        );
      } else {
        out.push(part);
      }
    }
    return out;
  }

  return [firstHalf, secondHalf];
}
/** 将一条无词级时间戳的规则超长句按发音权重在最均衡的标点/空格/字边界拆分为两句 */
function splitLongCueWithoutWords(cue: SegmentedCue, cjkMode: boolean): SegmentedCue[] {
  const text = cue.text.trim();
  if (text.length < 4) return [cue];

  const chars = Array.from(text);
  const mid = Math.floor(chars.length / 2);
  let bestPos = -1;
  let bestScore = Number.POSITIVE_INFINITY;

  const minPos = Math.max(2, Math.floor(chars.length * 0.25));
  const maxPos = Math.min(chars.length - 2, Math.ceil(chars.length * 0.75));

  for (let i = minPos; i <= maxPos; i++) {
    const prev = chars[i - 1];
    const curr = chars[i];
    if (!cjkMode && !/\s/.test(curr) && !/[,.;:!?，。；：！？、]/.test(prev)) {
      continue;
    }
    let score = Math.abs(i - mid);
    if (/[.!?。！？]/.test(prev)) score -= 12;
    else if (/[,;:，、；：]/.test(prev)) score -= 8;
    else if (/\s/.test(curr)) score -= 2;
    if (cjkMode && CJK_ORPHANS.has(prev)) score += 10;

    if (score < bestScore) {
      bestScore = score;
      bestPos = i;
    }
  }

  if (bestPos === -1) {
    if (!cjkMode) return [cue];
    bestPos = mid;
  }

  const left = chars.slice(0, bestPos).join('').trim();
  const right = chars.slice(bestPos).join('').trim();
  if (!left || !right) return [cue];

  const leftW = Math.max(0.5, measureSpeechWeight(left));
  const rightW = Math.max(0.5, measureSpeechWeight(right));
  const span = Math.max(400, cue.endMs - cue.startMs);
  const splitMs = Math.round(cue.startMs + (span * leftW) / (leftW + rightW));

  return [
    {
      ...cue,
      id: `${cue.id}-a`,
      endMs: Math.max(cue.startMs + 200, splitMs),
      text: left,
      rawText: left,
      timingPrecision: 'interpolated',
      words: undefined,
    },
    {
      ...cue,
      id: `${cue.id}-b`,
      startMs: Math.max(cue.startMs + 200, splitMs),
      endMs: Math.max(splitMs + 200, cue.endMs),
      text: right,
      rawText: right,
      timingPrecision: 'interpolated',
      words: undefined,
    },
  ];
}

function moveOrphanWordForward(
  curr: SegmentedCue,
  next: SegmentedCue,
  cjkMode: boolean,
  maxChars: number,
): boolean {
  // 严禁对 LLM 已恢复大小写与标点的句子使用原始全小写 cue.words 覆写 cue.text
  if (curr.segmentedBy === 'llm' || next.segmentedBy === 'llm') return false;
  if (curr.speaker && next.speaker && curr.speaker !== next.speaker) return false;
  if (next.startMs - curr.endMs > 400) return false;
  if (isStrongEnding(curr.text)) return false;

  // 若有精确词级时间戳，直接移动末尾 WordToken 保证时间轴零漂移
  if (curr.words && curr.words.length >= 3 && next.words && next.words.length >= 1) {
    const tail = curr.words[curr.words.length - 1];
    const cleanTail = tail.text.trim().toLowerCase().replace(/[^a-z\u4e00-\u9fff]/g, '');
    const isOrphan = cjkMode ? CJK_ORPHANS.has(cleanTail) : LATIN_ORPHANS.has(cleanTail);
    if (!isOrphan) return false;

    const candidateNextText = joinTokensText([tail, ...next.words]);
    if (measureDisplayWidth(candidateNextText, cjkMode) > maxChars) return false;

    const moved = curr.words.pop()!;
    next.words.unshift(moved);
    curr.text = joinTokensText(curr.words);
    curr.rawText = curr.text;
    curr.endMs = Math.max(curr.startMs + 100, curr.words[curr.words.length - 1].endMs);
    next.text = candidateNextText;
    next.rawText = candidateNextText;
    next.startMs = Math.min(next.endMs - 100, moved.startMs);
    return true;
  }

  return false;
}

/** 执行完整可读性后处理并返回新数组 */
export function applyReadabilityPostProcess(
  inputCues: ReadonlyArray<SegmentedCue>,
  options: ReadabilityOptions = {},
): SegmentedCue[] {
  const valid = inputCues
    .filter((c) => c && c.text.trim().length > 0 && Number.isFinite(c.startMs) && Number.isFinite(c.endMs))
    .map(cloneCue)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  if (valid.length === 0) return [];

  const sample = valid
    .slice(0, 20)
    .map((c) => c.text)
    .join(' ');
  const cjkMode =
    options.language && options.language !== 'auto' && options.language !== 'multi'
      ? isCjkLanguage(options.language)
      : isCjkDominant(sample);

  const preset = GRANULARITY_PRESETS[options.granularity ?? 'standard'];
  const maxChars = cjkMode
    ? (options.maxCharsCjk ?? preset.maxCharsCjk)
    : (options.maxCharsLatin ?? preset.maxCharsLatin);
  const minDurationMs = options.minDurationMs ?? READABILITY_DEFAULTS.minDurationMs;
  const maxDurationMs = options.maxDurationMs ?? preset.maxDurationMs;
  const hardMaxDurationMs = Math.max(maxDurationMs, READABILITY_DEFAULTS.hardMaxDurationMs);
  const minGapMs = options.minGapMs ?? READABILITY_DEFAULTS.minGapMs;
  const targetCps = cjkMode
    ? (options.targetCpsCjk ?? READABILITY_DEFAULTS.targetCpsCjk)
    : (options.targetCpsLatin ?? READABILITY_DEFAULTS.targetCpsLatin);
  const maxTrailingPadMs = options.maxTrailingPadMs ?? READABILITY_DEFAULTS.maxTrailingPadMs;
  const allowResplit = options.allowResplit ?? true;

  let cues = valid;

  if (allowResplit) {
    // 1. 孤立虚词右移
    for (let i = 0; i < cues.length - 1; i++) {
      moveOrphanWordForward(cues[i], cues[i + 1], cjkMode, maxChars);
    }

    // 2. 合并过短的相邻碎句
    const merged: SegmentedCue[] = [];
    for (const curr of cues) {
      const prev = merged[merged.length - 1];
      if (!prev) {
        merged.push(curr);
        continue;
      }
      const gap = curr.startMs - prev.endMs;
      const sameSpeaker = !prev.speaker || !curr.speaker || prev.speaker === curr.speaker;
      const prevDur = prev.endMs - prev.startMs;
      const currDur = curr.endMs - curr.startMs;
      const combinedDur = curr.endMs - prev.startMs;
      const involvesLlm = prev.segmentedBy === 'llm' || curr.segmentedBy === 'llm';
      const slowVocalMergeBlocked =
        gap > 180 &&
        combinedDur > 3800 &&
        (isSlowVocalCue(prev, cjkMode) || isSlowVocalCue(curr, cjkMode));
      if (
        sameSpeaker &&
        !slowVocalMergeBlocked &&
        gap <= (involvesLlm ? 250 : 350) &&
        combinedDur <= Math.min(5500, maxDurationMs)
      ) {
        const prevW = measureDisplayWidth(prev.text, cjkMode);
        const currW = measureDisplayWidth(curr.text, cjkMode);
        const prevHasWeakPause = /[,;:，；：—–-]$/.test(prev.text.trim());
        const shouldMerge = involvesLlm
          ? (prevW <= (cjkMode ? 3 : 8) || currW <= (cjkMode ? 3 : 8)) &&
            !isStrongEnding(prev.text) &&
            !prevHasWeakPause
          : (prevDur < 900 ||
              currDur < 750 ||
              prevW < Math.min(cjkMode ? 7 : 15, maxChars * 0.22) ||
              currW < Math.min(cjkMode ? 6 : 13, maxChars * 0.2)) &&
            !isStrongEnding(prev.text);

        if (shouldMerge) {
          const combinedText = joinTokensText([{ text: prev.text }, { text: curr.text }]);
          const combinedW = measureDisplayWidth(combinedText, cjkMode);
          if (combinedW <= maxChars) {
            prev.text = combinedText;
            prev.rawText = joinTokensText([{ text: prev.rawText }, { text: curr.rawText }]);
            prev.endMs = Math.max(prev.endMs, curr.endMs);
            if (prev.words && curr.words) {
              prev.words = [...prev.words, ...curr.words];
            } else {
              prev.words = undefined;
            }
            if (curr.timingPrecision === 'interpolated') {
              prev.timingPrecision = 'interpolated';
            }
            if (involvesLlm) {
              prev.segmentedBy = 'llm';
            }
            continue;
          }
        }
      }
      merged.push(curr);
    }
    cues = splitCuesOnInternalSilence(merged, cjkMode);

    // 3. 超长句二次切分（对 LLM 断句绝不调用会抹杀大小写与标点的 segmentWordsByRules；
    //    仅对无词级时间戳的跨间奏短句交由 Step 4 收敛尾音停留时长，有词级时仍按 hardMaxDurationMs 切分）
    const resplit: SegmentedCue[] = [];
    for (const cue of cues) {
      const width = measureDisplayWidth(cue.text, cjkMode);
      const dur = cue.endMs - cue.startMs;
      const hasMultiWords = Boolean(cue.words && cue.words.length >= 2);
      const isShortMusicGapCue = width <= maxChars * 0.55 && !hasMultiWords;

      if (cue.segmentedBy === 'llm') {
        if (width <= maxChars * 1.35 && (dur <= hardMaxDurationMs || isShortMusicGapCue)) {
          resplit.push(cue);
          continue;
        }
        resplit.push(
          ...splitFormattedCuePreservingText(cue, cjkMode, maxChars, hardMaxDurationMs),
        );
        continue;
      }

      if (width <= maxChars * 1.25 && (dur <= hardMaxDurationMs || isShortMusicGapCue)) {
        resplit.push(cue);
        continue;
      }

      if (cue.words && cue.words.length >= 2) {
        const sub = segmentWordsByRules(cue.words, {
          language: options.language,
          granularity: options.granularity,
          maxCharsCjk: options.maxCharsCjk,
          maxCharsLatin: options.maxCharsLatin,
          maxDurationMs,
          timingPrecision: cue.timingPrecision,
          stability: cue.stability,
          idPrefix: 'post',
        });
        if (sub.length > 0) {
          for (const s of sub) {
            s.segmentedBy = cue.segmentedBy;
            if (!s.speaker && cue.speaker) {
              s.speaker = cue.speaker;
            }
            resplit.push(s);
          }
          continue;
        }
      }
      resplit.push(...splitLongCueWithoutWords(cue, cjkMode));
    }
    cues = resplit;
  }

  // 4. 间奏/掌声空窗孤立短句防冻结收敛 + 时长与 CPS 延展（仅借用空闲静音）
  for (let i = 0; i < cues.length; i++) {
    const curr = cues[i];
    const next = cues[i + 1];
    curr.startMs = Math.max(0, Math.round(curr.startMs));
    curr.endMs = Math.max(curr.startMs + 80, Math.round(curr.endMs));

    let dur = curr.endMs - curr.startMs;
    const width = measureDisplayWidth(curr.text, cjkMode);

    // 防止 2 词残句（如 "to speak"）跨越 15 秒器乐间奏/掌声空窗在屏幕上长时间冻结：
    // 当原始时长超过 maxDurationMs 且词级时间戳显示真实发声早已结束（或无词级但文本极短），收敛至自然阅读停留时长
    let clampedLongInterlude = false;
    if (dur > maxDurationMs) {
      const speechWeight = measureSpeechWeight(curr.text);
      const naturalReadingHoldMs = Math.min(
        maxDurationMs,
        Math.max(2200, Math.round(speechWeight * 260 + 1400)),
      );
      if (curr.words && curr.words.length > 0) {
        const lastWordEndMs = curr.words[curr.words.length - 1].endMs;
        if (lastWordEndMs + 900 < curr.endMs) {
          const naturalEndMs = Math.max(lastWordEndMs + 900, curr.startMs + naturalReadingHoldMs);
          curr.endMs = Math.min(curr.endMs, naturalEndMs);
          dur = curr.endMs - curr.startMs;
          clampedLongInterlude = true;
        }
      } else if (allowResplit && width <= maxChars * 0.55 && naturalReadingHoldMs + 1500 < dur) {
        curr.endMs = curr.startMs + naturalReadingHoldMs;
        dur = naturalReadingHoldMs;
        clampedLongInterlude = true;
      }
    }

    if (!clampedLongInterlude) {
      const neededForCps = Math.ceil((width / Math.max(1, targetCps)) * 1000);
      const desiredDur = Math.min(maxDurationMs, Math.max(minDurationMs, neededForCps));
      const rawGapToNext = next ? next.startMs - curr.endMs : Number.POSITIVE_INFINITY;
      const isWordOrResegmented =
        curr.timingPrecision === 'word' ||
        curr.timingPrecision === 'interpolated' ||
        curr.segmentedBy !== 'native';

      // 连续讲话换气桥接（Netflix/BBC 字幕链式衔接）：句间间隙在 (minGapMs .. 620ms] 内时直接平滑衔接到下句前 minGapMs，消除句尾瞬灭空窗
      if (
        next &&
        isWordOrResegmented &&
        rawGapToNext > minGapMs &&
        rawGapToNext <= 620 &&
        dur < maxDurationMs
      ) {
        const bridgeTargetEnd = Math.min(curr.startMs + maxDurationMs, next.startMs - minGapMs);
        if (bridgeTargetEnd > curr.endMs) {
          curr.endMs = Math.round(bridgeTargetEnd);
          dur = curr.endMs - curr.startMs;
        }
      } else {
        // 真实停顿 (> 620ms) 或末句：即使常速说话 (14-18 CPS, dur >= desiredDur)，也为词级句尾补充 ~320ms 自然声学余韵与双语阅读驻留
        const cpsShortfall = Math.max(0, desiredDur - dur);
        const naturalTailHoldMs = isWordOrResegmented ? Math.min(maxTrailingPadMs, 320) : 0;
        const extraWanted = Math.min(
          Math.max(0, maxDurationMs - dur),
          Math.max(cpsShortfall, naturalTailHoldMs),
        );
        if (extraWanted > 0) {
          const availableGap = next
            ? Math.max(0, next.startMs - curr.endMs - minGapMs)
            : maxTrailingPadMs;
          const pad = Math.min(extraWanted, availableGap, maxTrailingPadMs);
          if (pad > 0) {
            curr.endMs += Math.round(pad);
          }
        }
      }
    }
  }

  // 5. 去重叠与最小防闪烁间隙
  for (let i = 0; i < cues.length - 1; i++) {
    const curr = cues[i];
    const next = cues[i + 1];
    const gap = next.startMs - curr.endMs;
    if (gap >= minGapMs) continue;

    if (curr.endMs > next.startMs) {
      // 入场发声时刻优先：优先裁剪前句尾部，绝不把下句起始时刻向后推迟造成歌词/人声滞后
      if (next.startMs - minGapMs >= curr.startMs + 160) {
        curr.endMs = next.startMs - minGapMs;
      } else {
        const mid = Math.round((curr.endMs + next.startMs) / 2);
        const halfGap = Math.floor(minGapMs / 2);
        if (mid - halfGap >= curr.startMs + 250 && next.endMs >= mid + halfGap + 250) {
          curr.endMs = mid - halfGap;
          next.startMs = mid + halfGap;
        } else {
          curr.endMs = Math.max(curr.startMs + 150, next.startMs - minGapMs);
          if (next.startMs < curr.endMs) next.startMs = curr.endMs;
          if (next.endMs <= next.startMs) next.endMs = next.startMs + 150;
        }
      }
    } else {
      // 0 <= gap < minGapMs：轻度收缩前句尾部
      const shrink = minGapMs - gap;
      if (curr.endMs - shrink >= curr.startMs + READABILITY_DEFAULTS.hardMinDurationMs) {
        curr.endMs -= shrink;
      }
    }
  }

  // 6. 重排 index 并确保 id 唯一
  const seenIds = new Set<string>();
  return cues.map((cue, idx) => {
    let id = cue.id || `cue-${idx}-${shortHashSync(`${cue.startMs}:${cue.text}`, 8)}`;
    while (seenIds.has(id)) {
      id = `${id}-${idx}`;
    }
    seenIds.add(id);
    return { ...cue, id, index: idx };
  });
}
