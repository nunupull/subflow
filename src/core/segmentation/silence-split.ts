// 句内多秒静音/间奏空窗切分器（防止单条字幕跨越 2.4s+ 器乐独奏或长停顿冻结在屏幕上）

import type { SegmentedCue, WordToken } from '../../shared/types';
import { joinTokensText, measureSpeechWeight } from '../utils/text';
import { extractNormalizedAtoms } from './diff-atoms';
import { isTightSyntaxWordPair } from './syntax-guard';

const DEFAULT_HARD_INTERNAL_GAP_MS = 2400;
const VOCAL_INTERNAL_GAP_MS = 1150;
const CARRYOVER_OUTLIER_GAP_MS = 1050;

/** 仅由孤立日语/中文黏着语素（如词尾「た」「て」「の」「ね」「了」）构成的残尾，跨停顿时吸附到主发声侧 */
const BOUND_OUTLIER_RE = /^(?:た|だ|て|で|の|に|が|を|も|は|な|ね|よ|わ|か|り|っ|ッ|了|的|地|得|着|过)$/u;

function countChars(text: string): number {
  return Array.from(text.trim()).length;
}

/** 检测单条带词级时间戳的字幕是否处于慢速歌唱/抒情节奏（需按单乐句停顿防提前剧透） */
export function isSlowVocalCue(cue: SegmentedCue, cjkMode: boolean): boolean {
  if (!cue.words || cue.words.length < 4) return false;
  const spanSec = (cue.endMs - cue.startMs) / 1000;
  let durSum = 0;
  for (let i = 0; i < cue.words.length; i++) {
    durSum += Math.max(0, cue.words[i].endMs - cue.words[i].startMs);
  }
  const avgWordDurMs = durSum / cue.words.length;
  if (avgWordDurMs >= 360) return true;
  if (spanSec < 2.2) return false;
  const totalUnits = cjkMode ? countChars(joinTokensText(cue.words)) : cue.words.length;
  return totalUnits / spanSec <= (cjkMode ? 4.6 : 1.75);
}

/**
 * 依据 leftWords 与 rightWords 的规范化原子计数，在 cue.text 中精确定位切分字符偏移。
 */
function findAlignedTextSplitOffset(
  text: string,
  leftWords: ReadonlyArray<WordToken>,
  rightWords: ReadonlyArray<WordToken>,
  cjkMode: boolean,
): number {
  const trimmed = text.trim();
  if (trimmed.length < 2) return -1;

  const leftAtoms = extractNormalizedAtoms(joinTokensText(leftWords));
  const rightAtoms = extractNormalizedAtoms(joinTokensText(rightWords));
  const totalWordAtoms = leftAtoms.length + rightAtoms.length;

  // 收集 cue.text 中每个可对齐原子的字符边界
  const re =
    /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]|[a-z0-9]+/gi;
  const spans: Array<{ norm: string; start: number; end: number }> = [];
  const lowerNfkc = trimmed.normalize('NFKC').toLowerCase();
  let match: RegExpExecArray | null;
  while ((match = re.exec(lowerNfkc)) !== null) {
    spans.push({ norm: match[0], start: match.index, end: match.index + match[0].length });
  }

  if (spans.length >= 2 && totalWordAtoms > 0) {
    const targetAtomIdx = Math.max(
      1,
      Math.min(spans.length - 1, Math.round((spans.length * leftAtoms.length) / totalWordAtoms)),
    );
    const lastLeftAtom = leftAtoms[leftAtoms.length - 1];
    const firstRightAtom = rightAtoms[0];

    let bestIdx = targetAtomIdx;
    let bestScore = Number.NEGATIVE_INFINITY;
    const lo = Math.max(1, targetAtomIdx - 4);
    const hi = Math.min(spans.length - 1, targetAtomIdx + 4);

    for (let idx = lo; idx <= hi; idx++) {
      let score = -Math.abs(idx - targetAtomIdx) * 1.5;
      if (lastLeftAtom && spans[idx - 1].norm === lastLeftAtom) score += 6;
      if (firstRightAtom && spans[idx].norm === firstRightAtom) score += 6;
      const between = trimmed.slice(spans[idx - 1].end, spans[idx].start);
      if (/[。！？.!?]/.test(between)) score += 5;
      else if (/[，、,;:]/.test(between)) score += 3;
      else if (/\s/.test(between)) score += 1.5;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    // 保留紧跟在左侧原子后的闭合标点，再在标点之后切开
    let splitPos = spans[bestIdx - 1].end;
    while (splitPos < spans[bestIdx].start && /[。！？.!?，、,;；:：'"”’)\]]/.test(trimmed[splitPos])) {
      splitPos++;
    }
    if (splitPos > 0 && splitPos < trimmed.length) {
      return splitPos;
    }
  }

  // 回退：按发音权重比例在最接近的空格或字边界切开
  const leftW = Math.max(0.5, measureSpeechWeight(joinTokensText(leftWords)));
  const rightW = Math.max(0.5, measureSpeechWeight(joinTokensText(rightWords)));
  const approx = Math.max(
    1,
    Math.min(trimmed.length - 1, Math.round((trimmed.length * leftW) / (leftW + rightW))),
  );
  if (!cjkMode) {
    let bestSpace = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 1; i < trimmed.length - 1; i++) {
      if (/\s/.test(trimmed[i])) {
        const d = Math.abs(i - approx);
        if (d < bestDist) {
          bestDist = d;
          bestSpace = i;
        }
      }
    }
    if (bestSpace > 0) return bestSpace;
  }
  return approx;
}

function splitOneCueOnSilence(
  cue: SegmentedCue,
  cjkMode: boolean,
  hardInternalGapMs: number,
  adaptiveVocal: boolean,
  depth = 0,
): SegmentedCue[] {
  if (depth >= 5 || !cue.words || cue.words.length < 2) {
    return [cue];
  }

  const words = cue.words;

  // 1. 优先收口 YouTube 滚动 ASR 跨句滞后粘连的单字尾/首助词（如「ごめん」+ 1.74s +「ね」），
  //    保留 cue.text 完整语义但剥离滞后孤词时间戳，防止拖长本句并推迟下句入场
  const lastWord = words[words.length - 1];
  const prevLastWord = words[words.length - 2];
  const tailGap = lastWord.startMs - prevLastWord.endMs;
  const tailTrim = lastWord.text.trim();
  if (
    tailGap >= CARRYOVER_OUTLIER_GAP_MS &&
    countChars(tailTrim) <= 1 &&
    BOUND_OUTLIER_RE.test(tailTrim) &&
    countChars(joinTokensText(words.slice(0, -1))) >= 2
  ) {
    const trimmedWords = words.slice(0, -1);
    const clampedEnd = Math.max(cue.startMs + 120, trimmedWords[trimmedWords.length - 1].endMs);
    return splitOneCueOnSilence(
      { ...cue, endMs: clampedEnd, words: trimmedWords },
      cjkMode,
      hardInternalGapMs,
      adaptiveVocal,
      depth + 1,
    );
  }

  const firstWord = words[0];
  const secondWord = words[1];
  const headGap = secondWord.startMs - firstWord.endMs;
  const headTrim = firstWord.text.trim();
  if (
    headGap >= CARRYOVER_OUTLIER_GAP_MS &&
    countChars(headTrim) <= 1 &&
    BOUND_OUTLIER_RE.test(headTrim) &&
    countChars(joinTokensText(words.slice(1))) >= 2
  ) {
    const trimmedWords = words.slice(1);
    const clampedStart = Math.min(cue.endMs - 120, trimmedWords[0].startMs);
    return splitOneCueOnSilence(
      { ...cue, startMs: clampedStart, words: trimmedWords },
      cjkMode,
      hardInternalGapMs,
      adaptiveVocal,
      depth + 1,
    );
  }

  const effectiveGapThreshold =
    adaptiveVocal && isSlowVocalCue(cue, cjkMode)
      ? Math.min(hardInternalGapMs, VOCAL_INTERNAL_GAP_MS)
      : hardInternalGapMs;

  let largestGap = -1;
  let splitIdx = -1;
  for (let i = 1; i < words.length; i++) {
    const gap = words[i].startMs - words[i - 1].endMs;
    if (gap < effectiveGapThreshold || gap <= largestGap) continue;
    if (gap < hardInternalGapMs) {
      const prevPrev = i >= 2 ? words[i - 2].text : undefined;
      if (isTightSyntaxWordPair(words[i - 1].text, words[i].text, prevPrev, cjkMode, gap)) {
        continue;
      }
      if (cjkMode) {
        const lChars = countChars(joinTokensText(words.slice(0, i)));
        const rChars = countChars(joinTokensText(words.slice(i)));
        if (lChars < 3 || rChars < 3) continue;
      } else if (i < 2 || words.length - i < 2) {
        continue;
      }
    }
    largestGap = gap;
    splitIdx = i;
  }

  if (splitIdx < 1) {
    return [cue];
  }

  const leftWords = words.slice(0, splitIdx);
  const rightWords = words.slice(splitIdx);
  const leftRaw = joinTokensText(leftWords).trim();
  const rightRaw = joinTokensText(rightWords).trim();
  const leftChars = countChars(leftRaw);
  const rightChars = countChars(rightRaw);

  // 若跨长间奏的一侧仅为 1 字黏着语素/回声残尾（如「のに会え」+ 7s 静音 +「た」），直接收缩时间戳至主发声侧，不拆碎词形也不冻结屏幕
  if (rightChars <= 1 && leftChars >= 2 && BOUND_OUTLIER_RE.test(rightRaw)) {
    const clampedEnd = Math.max(cue.startMs + 120, leftWords[leftWords.length - 1].endMs);
    return splitOneCueOnSilence(
      {
        ...cue,
        endMs: clampedEnd,
        words: leftWords,
      },
      cjkMode,
      hardInternalGapMs,
      adaptiveVocal,
      depth + 1,
    );
  }
  if (leftChars <= 1 && rightChars >= 2 && BOUND_OUTLIER_RE.test(leftRaw)) {
    const clampedStart = Math.min(cue.endMs - 120, rightWords[0].startMs);
    return splitOneCueOnSilence(
      {
        ...cue,
        startMs: clampedStart,
        words: rightWords,
      },
      cjkMode,
      hardInternalGapMs,
      adaptiveVocal,
      depth + 1,
    );
  }

  const splitOffset = findAlignedTextSplitOffset(cue.text, leftWords, rightWords, cjkMode);
  const leftText = splitOffset > 0 ? cue.text.slice(0, splitOffset).trim() : leftRaw;
  const rightText = splitOffset > 0 ? cue.text.slice(splitOffset).trim() : rightRaw;

  if (!leftText || !rightText) {
    // 无法对文本执行有意义切分时，收缩至发声权重更重的一侧以消除跨间奏冻结
    const keepLeft = leftChars >= rightChars;
    const kept = keepLeft ? leftWords : rightWords;
    return [
      {
        ...cue,
        startMs: kept[0].startMs,
        endMs: Math.max(kept[0].startMs + 120, kept[kept.length - 1].endMs),
        words: kept,
      },
    ];
  }

  const firstHalf: SegmentedCue = {
    ...cue,
    id: `${cue.id}-s1`,
    startMs: Math.max(0, Math.round(leftWords[0].startMs)),
    endMs: Math.max(
      Math.round(leftWords[0].startMs) + 120,
      Math.round(leftWords[leftWords.length - 1].endMs),
    ),
    text: leftText,
    rawText: leftRaw || leftText,
    words: leftWords,
  };
  const secondHalf: SegmentedCue = {
    ...cue,
    id: `${cue.id}-s2`,
    startMs: Math.max(firstHalf.endMs, Math.round(rightWords[0].startMs)),
    endMs: Math.max(
      Math.round(rightWords[0].startMs) + 120,
      Math.round(rightWords[rightWords.length - 1].endMs),
    ),
    text: rightText,
    rawText: rightRaw || rightText,
    words: rightWords,
  };

  return [
    ...splitOneCueOnSilence(firstHalf, cjkMode, hardInternalGapMs, adaptiveVocal, depth + 1),
    ...splitOneCueOnSilence(secondHalf, cjkMode, hardInternalGapMs, adaptiveVocal, depth + 1),
  ];
}

/**
 * 扫描所有带词级时间戳的字幕，拆开跨越长静音/乐句间奏的粘连句，并收口滞后单字助词，消除长间奏冻结与提前剧透。
 */
export function splitCuesOnInternalSilence(
  cues: ReadonlyArray<SegmentedCue>,
  cjkMode: boolean,
  hardInternalGapMs = DEFAULT_HARD_INTERNAL_GAP_MS,
): SegmentedCue[] {
  const adaptiveVocal = hardInternalGapMs === DEFAULT_HARD_INTERNAL_GAP_MS;
  const out: SegmentedCue[] = [];
  for (const cue of cues) {
    out.push(...splitOneCueOnSilence(cue, cjkMode, hardInternalGapMs, adaptiveVocal, 0));
  }
  return out;
}
