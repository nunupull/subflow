// 英语/中文紧耦合语法短语防腰斩检测器（零 DOM 依赖）
// 供 rule-segmenter.ts、readability.ts 与 chunk-runner.ts 共用，严禁在紧耦合语法结构中间切分。

import type { WordToken } from '../../shared/types';
import { LATIN_ABBREV_RE, STRONG_PUNCT_END_RE, WEAK_PUNCT_END_RE } from '../utils/text';

/** 明显真实长静音豁免阈值（>= 900ms 允许断开） */
export const SYNTAX_LONG_SILENCE_EXEMPT_MS = 900;

/** 规则断句 DP 对紧耦合语法边界的惩罚代价 */
export const SYNTAX_DP_BREAK_PENALTY = 150;

/** 分片边界评分器对紧耦合语法边界的负分惩罚 */
export const SYNTAX_CHUNK_SPLIT_PENALTY = 180;

// 纯主格代词（句内几乎绝不作宾语收尾）
const STRICT_NOMINATIVE_PRONOUNS = new Set(['i', 'he', 'she', 'we', 'they', 'who']);

// 主格/宾格或引导词兼任代词（流畅语流中紧跟谓语动词，或在从属连词后引导从句）
const CLAUSE_SUBJECT_OR_REL_PRONOUNS = new Set([
  'you',
  'it',
  'there',
  'that',
  'which',
  'what',
]);

// 从属/并列引导词（若其后紧跟 you/it/there/that，则该代词必为从句主语而非上句宾语）
const CLAUSE_INTRODUCERS = new Set([
  'when',
  'whenever',
  'if',
  'unless',
  'because',
  'although',
  'though',
  'while',
  'whereas',
  'as',
  'since',
  'until',
  'once',
  'before',
  'after',
  'where',
  'wherever',
  'why',
  'how',
  'whether',
  'that',
  'and',
  'but',
  'or',
  'so',
  'yet',
  'then',
]);

// 严禁置于行尾悬空的英语功能词：缩写、助动词、情态动词、系动词、否定词、副词修饰语、冠词、介词、代词限定词、连词
const TIGHT_LATIN_TAILS = new Set([
  // 常见缩写
  "you're",
  "i'm",
  "we're",
  "they're",
  "he's",
  "she's",
  "it's",
  "that's",
  "there's",
  "here's",
  "what's",
  "who's",
  "where's",
  "how's",
  "let's",
  "i've",
  "you've",
  "we've",
  "they've",
  "i'll",
  "you'll",
  "he'll",
  "she'll",
  "it'll",
  "we'll",
  "they'll",
  "that'll",
  "i'd",
  "you'd",
  "he'd",
  "she'd",
  "we'd",
  "they'd",
  "don't",
  "doesn't",
  "didn't",
  "can't",
  'cannot',
  "couldn't",
  "won't",
  "wouldn't",
  "shouldn't",
  "mustn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "haven't",
  "hasn't",
  "hadn't",
  // 助动词 / 情态动词 / 系动词
  'can',
  'could',
  'will',
  'would',
  'shall',
  'should',
  'may',
  'might',
  'must',
  'do',
  'does',
  'did',
  'is',
  'am',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  // 否定词与紧耦合程度/焦点副词
  'not',
  'never',
  'just',
  'also',
  'really',
  'very',
  'too',
  'still',
  'already',
  'even',
  'only',
  'completely',
  'totally',
  // 冠词 / 物主代词 / 指示代词 / 量词限定词
  'a',
  'an',
  'the',
  'my',
  'your',
  'his',
  'her',
  'its',
  'our',
  'their',
  'this',
  'these',
  'those',
  'some',
  'any',
  'no',
  'every',
  'each',
  'all',
  'both',
  'many',
  'much',
  'few',
  'other',
  'another',
  'such',
  'whose',
  // 介词
  'of',
  'to',
  'in',
  'on',
  'at',
  'for',
  'with',
  'by',
  'from',
  'about',
  'into',
  'onto',
  'upon',
  'over',
  'under',
  'through',
  'between',
  'among',
  'without',
  'within',
  'across',
  'behind',
  'beyond',
  'toward',
  'towards',
  'against',
  'during',
  'despite',
  'per',
  'via',
  'like',
  'near',
  'before',
  'after',
  'since',
  'until',
  'till',
  'as',
  'than',
  // 从属/并列连词（严禁悬空在行尾）
  'and',
  'or',
  'but',
  'nor',
  'yet',
  'so',
  'because',
  'although',
  'though',
  'while',
  'whereas',
  'if',
  'unless',
  'whether',
  'when',
  'whenever',
  'where',
  'wherever',
  'how',
  'why',
]);

// 固定双词搭配（prev|next）
const TIGHT_LATIN_BIGRAMS = new Set([
  // 从属引导词 + 主语/不定式
  'when|it',
  'when|you',
  'when|we',
  'when|i',
  'when|they',
  'if|you',
  'if|it',
  'if|we',
  'if|i',
  'if|they',
  'as|it',
  'as|you',
  'as|we',
  'how|to',
  'how|you',
  'how|it',
  'how|we',
  'where|it',
  'where|you',
  'where|to',
  // 固定动词/形容词 + 介词/小品词搭配
  'comes|to',
  'come|to',
  'came|to',
  'feel|like',
  'feels|like',
  'felt|like',
  'feeling|like',
  'look|like',
  'looks|like',
  'looked|like',
  'looking|like',
  'looking|for',
  'look|for',
  'looks|for',
  'look|at',
  'looks|at',
  'looked|at',
  'looking|at',
  'based|on',
  'depend|on',
  'depends|on',
  'depending|on',
  'work|on',
  'works|on',
  'working|on',
  'worked|on',
  'focus|on',
  'focused|on',
  'focusing|on',
  'talk|about',
  'talks|about',
  'talking|about',
  'talked|about',
  'think|about',
  'thinks|about',
  'thinking|about',
  'thought|about',
  'going|to',
  'trying|to',
  'try|to',
  'tried|to',
  'want|to',
  'wants|to',
  'wanted|to',
  'need|to',
  'needs|to',
  'needed|to',
  'have|to',
  'has|to',
  'had|to',
  'used|to',
  'able|to',
  'due|to',
  'according|to',
  'compared|to',
  'up|to',
  'next|to',
  'in|order',
  'order|to',
  'as|well',
  'well|as',
  'such|as',
  'even|though',
  'even|if',
  'so|that',
  'as|soon',
  'soon|as',
  'as|long',
  'long|as',
  'rather|than',
  'more|than',
  'less|than',
  'other|than',
  'instead|of',
  'because|of',
  'out|of',
  'lot|of',
  'lots|of',
  'kind|of',
  'sort|of',
  'part|of',
  'ahead|of',
  'behind|the',
  'on|the',
  'in|the',
  'at|the',
  'of|the',
  'to|the',
  'for|the',
  'with|the',
  'from|the',
  'by|the',
  'level|up',
  'set|up',
  'pick|up',
  'end|up',
  'find|out',
  'figure|out',
  'check|out',
  'turn|out',
  'turns|out',
  'tip|number',
  'number|one',
  'number|two',
  'number|three',
  'number|four',
  'number|five',
  'number|six',
  'number|seven',
  'number|eight',
  'number|nine',
  'number|ten',
  'claude|code',
]);

// 固定三词搭配（prevPrev|prev|next）
const TIGHT_LATIN_TRIGRAMS = new Set([
  'when|it|comes',
  'in|order|to',
  'as|well|as',
  'as|soon|as',
  'as|long|as',
  'as|far|as',
  'feel|like|you',
  "feel|like|you're",
]);

const TIGHT_CJK_TAIL_CHARS = new Set([
  '的',
  '地',
  '得',
  '在',
  '从',
  '向',
  '往',
  '对',
  '把',
  '被',
  '将',
  '给',
  '让',
  '使',
  '由',
  '和',
  '与',
  '及',
  '或',
  '并',
  '而',
  '很',
  '更',
  '最',
  '太',
  '真',
  '不',
  '没',
  '别',
  '未',
  '已',
  '正',
  '曾',
  '刚',
  '要',
  '会',
  '能',
  '该',
  '每',
  '各',
  '某',
  '之',
]);

const TIGHT_CJK_TAIL_WORDS = [
  '对于',
  '关于',
  '以及',
  '或者',
  '并且',
  '非常',
  '十分',
  '特别',
  '没有',
  '已经',
  '正在',
  '曾经',
  '刚刚',
  '能够',
  '可以',
  '应该',
  '必须',
  '如果',
  '虽然',
  '因为',
  '所以',
];

const TIGHT_CJK_HEAD_CHARS = new Set([
  '的',
  '地',
  '得',
  '了',
  '着',
  '过',
  '吗',
  '呢',
  '吧',
  '啊',
  '呀',
  '嘛',
  '们',
]);

// 日语黏着助词与动词/形容词活用助动词（不得在连续语流中从词干劈开到下一行句首）
const TIGHT_JA_HEAD_TOKENS = new Set([
  'の',
  'が',
  'を',
  'に',
  'へ',
  'と',
  'で',
  'も',
  'は',
  'ば',
  'か',
  'な',
  'ね',
  'よ',
  'わ',
  'や',
  'から',
  'まで',
  'より',
  'だけ',
  'しか',
  'ほど',
  'くらい',
  'ぐらい',
  'など',
  'とか',
  'って',
  'にとって',
  'について',
  'として',
  'た',
  'だ',
  'て',
  'ない',
  'なかっ',
  'ます',
  'まし',
  'ません',
  'たい',
  'たく',
  'てる',
  'てく',
  'ていく',
  'ちゃう',
  'じゃう',
  'れる',
  'られる',
  'せる',
  'させる',
  'ましょう',
  'でしょう',
  'んです',
  'のです',
]);

const JA_PREV_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;
const JA_BOUND_SILENCE_EXEMPT_MS = 1150;
const JA_COMPOUND_SILENCE_EXEMPT_MS = 1350;
const JA_SOKUON_TAIL_RE = /[っッ]$/;

// 高频日语四字熟语与固定复合词（防止 YouTube 滚动事件边界将其拆成 0.7s 单半词闪烁）
const TIGHT_JA_COMPOUND_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['一生', '懸命'],
  ['隣り', '合い'],
  ['巡り', '会え'],
  ['巡り', '逢え'],
  ['仕方が', 'ない'],
  ['仕方', 'ない'],
];

/** 规范化单个英文词（统一弯撇号为 ASCII `'`，剥离首尾标点并转小写） */
export function normalizeSyntaxWord(raw: string): string {
  if (!raw) return '';
  const normalized = raw.trim().replace(/[’‘]/g, "'");
  let start = 0;
  let end = normalized.length;
  while (start < end) {
    const c = normalized.charCodeAt(start);
    const isAlphaNum =
      (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (isAlphaNum) break;
    start++;
  }
  while (end > start) {
    const c = normalized.charCodeAt(end - 1);
    const isAlphaNum =
      (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (isAlphaNum) break;
    end--;
  }
  return start >= end ? '' : normalized.slice(start, end).toLowerCase();
}

export function hasExplicitBreakPunctuation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (STRONG_PUNCT_END_RE.test(trimmed) && !LATIN_ABBREV_RE.test(trimmed)) {
    return true;
  }
  if (WEAK_PUNCT_END_RE.test(trimmed)) {
    return true;
  }
  return /[—–-]$/.test(trimmed);
}

/**
 * 纯文本层面的紧耦合语法检测（假设无显式标点阻断）
 */
export function isTightSyntaxWordPair(
  prevRaw: string,
  nextRaw: string,
  prevPrevRaw?: string,
  cjkMode = false,
  gapMs = 0,
): boolean {
  if (hasExplicitBreakPunctuation(prevRaw)) return false;

  if (cjkMode) {
    const prevTrim = prevRaw.trim();
    const nextTrim = nextRaw.trim();
    if (!prevTrim || !nextTrim) return false;
    const lastCh = prevTrim[prevTrim.length - 1];
    const firstCh = nextTrim[0];
    // 日语高频固定复合词（如「一生|懸命」「仕方が|ない」）在 < 1350ms 滚动切分下保持一体
    if (
      gapMs < JA_COMPOUND_SILENCE_EXEMPT_MS &&
      TIGHT_JA_COMPOUND_PAIRS.some(
        ([left, right]) => prevTrim.endsWith(left) && nextTrim.startsWith(right),
      )
    ) {
      return true;
    }
    // 日语促音尾（撮っ|て、とっ|て）与黏着助词/助动词在 < 1150ms 连续发声内禁止中劈
    if (gapMs < JA_BOUND_SILENCE_EXEMPT_MS && JA_PREV_CHAR_RE.test(lastCh)) {
      if (JA_SOKUON_TAIL_RE.test(prevTrim)) return true;
      const nextClean = nextTrim.replace(/[。！？、，,.!?]+$/g, '');
      if (nextClean && TIGHT_JA_HEAD_TOKENS.has(nextClean)) return true;
    }
    if (gapMs >= SYNTAX_LONG_SILENCE_EXEMPT_MS) return false;
    if (lastCh && TIGHT_CJK_TAIL_CHARS.has(lastCh)) return true;
    if (firstCh && TIGHT_CJK_HEAD_CHARS.has(firstCh)) return true;
    if (TIGHT_CJK_TAIL_WORDS.some((w) => prevTrim.endsWith(w))) return true;
    return false;
  }

  if (gapMs >= SYNTAX_LONG_SILENCE_EXEMPT_MS) return false;

  const prev = normalizeSyntaxWord(prevRaw);
  const next = normalizeSyntaxWord(nextRaw);
  if (!prev || !next) return false;

  const prevPrev = prevPrevRaw ? normalizeSyntaxWord(prevPrevRaw) : '';

  if (prevPrev && TIGHT_LATIN_TRIGRAMS.has(`${prevPrev}|${prev}|${next}`)) {
    return true;
  }
  if (TIGHT_LATIN_BIGRAMS.has(`${prev}|${next}`)) {
    return true;
  }
  if (TIGHT_LATIN_TAILS.has(prev)) {
    return true;
  }
  if (STRICT_NOMINATIVE_PRONOUNS.has(prev)) {
    return true;
  }
  if (CLAUSE_SUBJECT_OR_REL_PRONOUNS.has(prev)) {
    // 若前接从属/并列引导词（如 when it | comes, how you | build, if you | feel），直到 900ms 均锁定
    if (!prevPrev || CLAUSE_INTRODUCERS.has(prevPrev)) {
      return true;
    }
    // 普通连续语流（< 550ms 无换气停顿）中代词后紧跟谓语动词亦严禁劈开
    if (gapMs < 550) {
      return true;
    }
  }

  return false;
}

/**
 * 检测两个相邻 WordToken 之间是否处于紧耦合语法禁切点
 */
export function isSyntaxLockedBoundary(
  prev: WordToken,
  next: WordToken | undefined,
  prevPrev?: WordToken,
  cjkMode = false,
): boolean {
  if (!next) return false;
  if (prev.speaker && next.speaker && prev.speaker !== next.speaker) {
    return false;
  }
  const gapMs = Math.max(0, next.startMs - prev.endMs);
  return isTightSyntaxWordPair(prev.text, next.text, prevPrev?.text, cjkMode, gapMs);
}
