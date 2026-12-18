// ============================================================
// SubFlow AI 字幕 v1.0 — 自动视频术语表提取与合并器
// 确定性提取（驼峰/全大写缩写/引号词/专名短语/高频中英技术词 + TF/标题/位置加权）
// + 可选单次轻量 LLM 归一与双语释义填充
// ============================================================

import { TARGET_LANGUAGES } from '../../shared/constants';
import type {
  GlossaryEntry,
  GlossaryItem,
  LlmProvider,
  LlmUsage,
  RawCue,
  SegmentedCue,
  VideoGlossary,
} from '../../shared/types';
import { stripReasoningBlocks } from '../utils/text';

export type GlossaryCueInput = Pick<RawCue | SegmentedCue, 'text' | 'startMs' | 'endMs'>;

export interface ExtractGlossaryCandidatesOptions {
  title?: string;
  description?: string;
  maxEntries?: number;
}

export interface ExtractVideoGlossaryOptions extends ExtractGlossaryCandidatesOptions {
  videoKey: string;
  targetLang?: string;
  existingEntries?: ReadonlyArray<GlossaryEntry>;
  llmProvider?: LlmProvider;
  model?: string;
  supportsJsonMode?: boolean;
  onUsage?: (usage: LlmUsage) => void;
  signal?: AbortSignal;
}

const UPPERCASE_STOPWORDS = new Set([
  'A',
  'I',
  'AM',
  'PM',
  'OK',
  'NO',
  'SO',
  'TO',
  'IN',
  'ON',
  'AT',
  'BY',
  'OR',
  'IF',
  'IS',
  'IT',
  'AS',
  'BE',
  'DO',
  'GO',
  'UP',
  'US',
  'WE',
  'HE',
  'ME',
  'MY',
  'THE',
  'AND',
  'FOR',
  'YOU',
  'ARE',
  'NOT',
  'ALL',
  'CAN',
  'OUT',
  'NOW',
  'NEW',
  'ONE',
  'TWO',
  'HOW',
  'WHY',
  'WHO',
  'YES',
  'BUT',
  'LET',
  'SEE',
  'USE',
  'GET',
  'HAS',
  'HAD',
  'WAS',
]);

const TITLE_CASE_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'this',
  'that',
  'these',
  'those',
  'there',
  'here',
  'today',
  'welcome',
  'hello',
  'hi',
  'hey',
  'thanks',
  'thank',
  'please',
  'first',
  'second',
  'third',
  'next',
  'then',
  'finally',
  'lastly',
  'also',
  'even',
  'each',
  'every',
  'when',
  'where',
  'what',
  'which',
  'while',
  'because',
  'although',
  'however',
  'therefore',
  'actually',
  'basically',
  'really',
  'very',
  'good',
  'great',
  'well',
  'auto',
  'your',
  'our',
  'their',
  'they',
  'we',
  'you',
  'it',
  'he',
  'she',
  'let',
  'now',
  'just',
  'only',
  'some',
  'many',
  'more',
  'most',
  'other',
  'into',
  'from',
  'with',
  'without',
  'about',
  'after',
  'before',
  'under',
  'over',
]);

const CJK_STOP_PHRASES = new Set([
  '我们',
  '你们',
  '他们',
  '这个',
  '那个',
  '这些',
  '那些',
  '什么',
  '怎么',
  '为什么',
  '因为',
  '所以',
  '但是',
  '如果',
  '虽然',
  '而且',
  '然后',
  '可以',
  '需要',
  '就是',
  '一个',
  '一些',
  '非常',
  '大家',
  '今天',
  '现在',
  '时候',
  '已经',
  '没有',
  '不是',
  '一下',
  '自己',
  '知道',
  '觉得',
  '看到',
]);

// 驼峰 / 内部大写 / 字母+连字符数字型号（如 SubFlow, TypeScript, IndexedDB, Nova-3, GPT-5, iPhone）
const CAMEL_OR_TECH_TOKEN_RE =
  /\b(?:[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z0-9]+|[A-Z][A-Za-z0-9]*-(?:\d+[A-Za-z0-9.]*|[A-Z][A-Za-z0-9]*))\b/g;

// 全大写缩写（如 ASR, LLM, VAD, JSON, HLS, WebRTC 前缀等 2-10 位）
const ACRONYM_RE = /\b[A-Z][A-Z0-9]{1,9}\b/g;

// 引号/书名号包裹的术语（"...", “...”, 「...」, 『...』, 《...》）
const QUOTED_TERM_RE =
  /(?:"([^"\n]{2,28})"|“([^”\n]{2,28})”|「([^」\n]{2,24})」|『([^』\n]{2,24})』|《([^》\n]{2,24})》)/g;

// 连续首字母大写专名短语（2-3 词，如 Myers Diff, Prompt Caching, Trusted Types）
const MULTI_PROPER_RE = /\b([A-Z][a-z]{2,}(?:\s+[A-Z][A-Za-z0-9-]{1,}){1,2})\b/g;

// 单一首字母大写词（句中出现或多次出现才采纳）
const SINGLE_CAPITALIZED_RE = /\b([A-Z][a-z]{2,18})\b/g;

// 中英混合技术术语（如 AI 字幕, VTT 轨道, JSON 格式, B站）
const MIXED_CJK_TECH_RE =
  /\b[A-Za-z][A-Za-z0-9.+-]{1,12}\s*[\u4e00-\u9fff]{2,5}|[\u4e00-\u9fff]{2,4}\s*[A-Z][A-Za-z0-9.+-]{1,10}\b/g;

interface CandidateBucket {
  canonical: string;
  specificityRank: number;
  count: number;
  inTitle: boolean;
  firstIndex: number;
  midSentenceHits: number;
  baseWeight: number;
  kindNote: string;
}

function normalizeCandidateKey(term: string): string {
  return term.trim().replace(/\s+/g, ' ').toLowerCase();
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ABORTED') {
    return true;
  }
  return false;
}

function cleanTerm(raw: string): string {
  return raw
    .trim()
    .replace(/^[,.;:!?()[\]{}'"`]+|[,.;:!?()[\]{}'"`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSentenceStart(text: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return true;
  const before = text.slice(0, matchIndex).trimEnd();
  if (!before) return true;
  const lastChar = before[before.length - 1];
  return /[.!?。！？\n]/.test(lastChar);
}

/**
 * 确定性提取高频专有名词、缩写、引号词与技术术语（零 LLM 调用，毫秒级完成）
 */
export function extractGlossaryCandidates(
  cues: ReadonlyArray<GlossaryCueInput>,
  options: ExtractGlossaryCandidatesOptions = {},
): GlossaryEntry[] {
  const maxEntries = Math.max(1, Math.min(50, options.maxEntries ?? 15));
  const titleText = (options.title ?? '').trim();
  const descText = (options.description ?? '').trim();
  const buckets = new Map<string, CandidateBucket>();
  const totalLines = Math.max(1, cues.length);

  const register = (
    rawTerm: string,
    params: {
      specificityRank: number;
      baseWeight: number;
      lineIndex: number;
      inTitle?: boolean;
      midSentence?: boolean;
      kindNote: string;
    },
  ): void => {
    const cleaned = cleanTerm(rawTerm);
    if (cleaned.length < 2 || cleaned.length > 32) return;
    if (/^\d+(?:[.,]\d+)*$/.test(cleaned)) return;

    const key = normalizeCandidateKey(cleaned);
    if (!key) return;
    if (TITLE_CASE_STOPWORDS.has(key) || CJK_STOP_PHRASES.has(cleaned)) return;

    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        canonical: cleaned,
        specificityRank: params.specificityRank,
        count: 1,
        inTitle: Boolean(params.inTitle),
        firstIndex: params.lineIndex,
        midSentenceHits: params.midSentence ? 1 : 0,
        baseWeight: params.baseWeight,
        kindNote: params.kindNote,
      });
      return;
    }

    existing.count += 1;
    if (params.inTitle) existing.inTitle = true;
    if (params.midSentence) existing.midSentenceHits += 1;
    if (params.lineIndex >= 0 && (existing.firstIndex < 0 || params.lineIndex < existing.firstIndex)) {
      existing.firstIndex = params.lineIndex;
    }
    if (params.specificityRank > existing.specificityRank) {
      existing.canonical = cleaned;
      existing.specificityRank = params.specificityRank;
      existing.kindNote = params.kindNote;
    }
    if (params.baseWeight > existing.baseWeight) {
      existing.baseWeight = params.baseWeight;
    }
  };

  const scanLine = (text: string, lineIndex: number, isTitle: boolean): void => {
    if (!text) return;

    // 1. 驼峰 / 技术型号
    CAMEL_OR_TECH_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CAMEL_OR_TECH_TOKEN_RE.exec(text)) !== null) {
      register(m[0], {
        specificityRank: 5,
        baseWeight: 2.5,
        lineIndex,
        inTitle: isTitle,
        midSentence: true,
        kindNote: '专名/技术标识',
      });
    }

    // 2. 全大写缩写
    ACRONYM_RE.lastIndex = 0;
    while ((m = ACRONYM_RE.exec(text)) !== null) {
      const token = m[0];
      if (UPPERCASE_STOPWORDS.has(token) || /^\d+$/.test(token)) continue;
      register(token, {
        specificityRank: 4,
        baseWeight: 2.2,
        lineIndex,
        inTitle: isTitle,
        midSentence: true,
        kindNote: '缩写术语',
      });
    }

    // 3. 引号/书名号术语
    QUOTED_TERM_RE.lastIndex = 0;
    while ((m = QUOTED_TERM_RE.exec(text)) !== null) {
      const inner = m[1] || m[2] || m[3] || m[4] || m[5] || '';
      const words = inner.trim().split(/\s+/);
      if (words.length > 4) continue;
      register(inner, {
        specificityRank: 3,
        baseWeight: 2.0,
        lineIndex,
        inTitle: isTitle,
        midSentence: true,
        kindNote: '重点术语',
      });
    }

    // 4. 多词首字母大写专名短语
    MULTI_PROPER_RE.lastIndex = 0;
    while ((m = MULTI_PROPER_RE.exec(text)) !== null) {
      const phrase = m[1];
      const parts = phrase.split(/\s+/);
      if (parts.every((p) => TITLE_CASE_STOPWORDS.has(p.toLowerCase()))) continue;
      // 若首词是句首普通虚词（如 "Then SubFlow"），剥离首词
      const cleanedParts =
        isSentenceStart(text, m.index) && TITLE_CASE_STOPWORDS.has(parts[0].toLowerCase())
          ? parts.slice(1)
          : parts;
      if (cleanedParts.length === 0) continue;
      register(cleanedParts.join(' '), {
        specificityRank: cleanedParts.length >= 2 ? 4 : 2,
        baseWeight: cleanedParts.length >= 2 ? 2.1 : 1.3,
        lineIndex,
        inTitle: isTitle,
        midSentence: !isSentenceStart(text, m.index) || cleanedParts.length >= 2,
        kindNote: '专有名词',
      });
    }

    // 5. 句中单一首字母大写专名
    SINGLE_CAPITALIZED_RE.lastIndex = 0;
    while ((m = SINGLE_CAPITALIZED_RE.exec(text)) !== null) {
      const word = m[1];
      if (TITLE_CASE_STOPWORDS.has(word.toLowerCase())) continue;
      const mid = !isSentenceStart(text, m.index);
      if (mid || isTitle) {
        register(word, {
          specificityRank: 2,
          baseWeight: 1.25,
          lineIndex,
          inTitle: isTitle,
          midSentence: mid,
          kindNote: '专有名词',
        });
      }
    }

    // 6. 中英混合技术词
    MIXED_CJK_TECH_RE.lastIndex = 0;
    while ((m = MIXED_CJK_TECH_RE.exec(text)) !== null) {
      register(m[0], {
        specificityRank: 3,
        baseWeight: 1.9,
        lineIndex,
        inTitle: isTitle,
        midSentence: true,
        kindNote: '技术术语',
      });
    }
  };

  if (titleText) scanLine(titleText, 0, true);
  if (descText) scanLine(descText.slice(0, 300), 0, false);
  for (let i = 0; i < cues.length; i++) {
    scanLine(cues[i].text, i, false);
  }

  // 若存在重复出现的纯中文技术词组（2-4 字，在标题与正文中同时出现，或在正文出现 >= 3 次的技术后缀词）
  const CJK_TECH_SUFFIX_RE =
    /[\u4e00-\u9fff]{1,4}(?:模型|算法|架构|时间轴|字幕|协议|引擎|缓存|接口|向量|矩阵|注意力|服务|系统|网络|编码|解码)/g;
  const scanCjkCompounds = (text: string, lineIndex: number, isTitle: boolean): void => {
    CJK_TECH_SUFFIX_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CJK_TECH_SUFFIX_RE.exec(text)) !== null) {
      const phrase = m[0];
      if (CJK_STOP_PHRASES.has(phrase)) continue;
      register(phrase, {
        specificityRank: 2,
        baseWeight: 1.4,
        lineIndex,
        inTitle: isTitle,
        midSentence: true,
        kindNote: '领域术语',
      });
    }
  };
  if (titleText) scanCjkCompounds(titleText, 0, true);
  for (let i = 0; i < cues.length; i++) {
    scanCjkCompounds(cues[i].text, i, false);
  }

  // 计算 TF + 标题权重 + 位置加权分值并排序
  const scored: Array<{ entry: GlossaryEntry; score: number }> = [];
  for (const bucket of buckets.values()) {
    // 单一普通大写词若只出现 1 次且不在标题中且不是驼峰/缩写，跳过以防误收
    if (
      bucket.specificityRank <= 2 &&
      !bucket.inTitle &&
      bucket.count < 2 &&
      bucket.midSentenceHits < 1
    ) {
      continue;
    }

    const tfWeight = 1 + Math.log2(bucket.count);
    const titleBonus = bucket.inTitle ? 3.0 : 0;
    const earlyRatio = bucket.firstIndex >= 0 ? 1 - bucket.firstIndex / totalLines : 0.5;
    const positionBonus = earlyRatio >= 0.8 ? 1.1 : earlyRatio * 0.6;
    const score = bucket.baseWeight * tfWeight + titleBonus + positionBonus;

    scored.push({
      score,
      entry: {
        source: bucket.canonical,
        target: '',
        note: bucket.kindNote,
        autoExtracted: true,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score || a.entry.source.localeCompare(b.entry.source));
  return scored.slice(0, maxEntries).map((s) => s.entry);
}

function describeTargetLang(code: string): string {
  const found = TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === code.toLowerCase());
  return found ? `${found.nativeLabel} (${found.code})` : code;
}

function extractJsonText(raw: string): string {
  const trimmed = stripReasoningBlocks(raw);
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence) return fence[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const firstBracket = trimmed.indexOf('[');
  if (firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket)) {
    const lastBrace = trimmed.lastIndexOf('}');
    if (lastBrace > firstBrace) return trimmed.slice(firstBrace, lastBrace + 1);
  }
  if (firstBracket >= 0) {
    const lastBracket = trimmed.lastIndexOf(']');
    if (lastBracket > firstBracket) return trimmed.slice(firstBracket, lastBracket + 1);
  }
  return trimmed;
}

function parseLlmGlossaryEntries(
  rawText: string,
  candidates: ReadonlyArray<GlossaryEntry>,
): GlossaryEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonText(rawText));
  } catch {
    return null;
  }

  const candidateMap = new Map<string, GlossaryEntry>();
  for (const c of candidates) {
    candidateMap.set(normalizeCandidateKey(c.source), c);
  }

  const out: GlossaryEntry[] = [];
  const seen = new Set<string>();

  const pushItem = (sourceRaw: unknown, targetRaw: unknown, noteRaw?: unknown, keepRaw?: unknown) => {
    if (typeof sourceRaw !== 'string' || !sourceRaw.trim()) return;
    const source = sourceRaw.trim();
    const key = normalizeCandidateKey(source);
    if (seen.has(key)) return;
    seen.add(key);

    const matched = candidateMap.get(key);
    const target = typeof targetRaw === 'string' ? targetRaw.trim() : '';
    const note = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim() : matched?.note;
    const keepOriginal = typeof keepRaw === 'boolean' ? keepRaw : undefined;

    out.push({
      source: matched?.source ?? source,
      target,
      ...(note ? { note } : {}),
      ...(keepOriginal !== undefined ? { keepOriginal } : {}),
      autoExtracted: true,
    });
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        pushItem(rec.source ?? rec.term, rec.target ?? rec.translation, rec.note, rec.keepOriginal);
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const list = Array.isArray(obj.terms)
      ? obj.terms
      : Array.isArray(obj.entries)
        ? obj.entries
        : Array.isArray(obj.glossary)
          ? obj.glossary
          : null;
    if (list) {
      for (const item of list) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          pushItem(rec.source ?? rec.term, rec.target ?? rec.translation, rec.note, rec.keepOriginal);
        }
      }
    } else {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') {
          pushItem(k, v);
        }
      }
    }
  }

  return out.length > 0 ? out : null;
}

/**
 * 提取视频专属术语表：先确定性挖掘高权重候选，若提供 llmProvider 则做一次轻量归一并填充推荐译名
 */
export async function extractVideoGlossary(
  cues: ReadonlyArray<GlossaryCueInput>,
  options: ExtractVideoGlossaryOptions,
): Promise<VideoGlossary> {
  const candidates = extractGlossaryCandidates(cues, options);
  const existingMap = new Map<string, GlossaryEntry>();
  if (options.existingEntries) {
    for (const item of options.existingEntries) {
      const key = normalizeCandidateKey(item.source);
      if (key) existingMap.set(key, { ...item });
    }
  }

  let extractedEntries = candidates;

  if (options.llmProvider && candidates.length > 0) {
    const targetLang = options.targetLang ?? 'zh-CN';
    const sampleSnippets = cues
      .slice(0, 12)
      .map((c) => c.text.trim())
      .filter(Boolean)
      .join(' | ')
      .slice(0, 600);

    const systemPrompt = [
      '[TASK: GLOSSARY_TERM_EXTRACTION]',
      `You are a domain terminology curator building a video glossary for ${describeTargetLang(targetLang)}.`,
      'Normalize the candidate terms below, filter out non-terminology noise, and provide concise target-language equivalents.',
      'For brand names, acronyms, or code identifiers best kept in their original form, set target to the canonical original or standard bilingual form.',
      'Return ONLY a JSON object with shape: {"terms": [{"source": "Term", "target": "译名", "note": "简注"}]}',
    ].join('\n');

    const userPrompt = [
      ...(options.title ? [`VIDEO_TITLE: ${options.title}`] : []),
      ...(sampleSnippets ? [`SAMPLE_CONTEXT: ${sampleSnippets}`] : []),
      `CANDIDATE_TERMS: ${JSON.stringify(candidates.map((c) => c.source))}`,
    ].join('\n');

    try {
      const response = await options.llmProvider.complete({
        model: options.model,
        messages: [
          { role: 'system', content: systemPrompt, cacheable: true },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.1,
        jsonMode: options.supportsJsonMode ?? true,
        signal: options.signal,
      });
      if (response.usage) {
        options.onUsage?.(response.usage);
      }
      const parsed = parseLlmGlossaryEntries(response.text, candidates);
      if (parsed && parsed.length > 0) {
        extractedEntries = parsed;
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      // 无 Key / 限流 / 离线时平滑降级为确定性候选列表
    }
  }

  // 合并已有人工/置顶条目（已有非空译文或 pinned 条目优先保留）
  const merged: GlossaryEntry[] = [];
  const seen = new Set<string>();

  for (const existing of existingMap.values()) {
    if (existing.pinned || existing.target.trim().length > 0) {
      const key = normalizeCandidateKey(existing.source);
      seen.add(key);
      merged.push(existing);
    }
  }

  for (const item of extractedEntries) {
    const key = normalizeCandidateKey(item.source);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const prev = existingMap.get(key);
    merged.push({
      ...item,
      target: prev?.target?.trim() ? prev.target : item.target,
      ...(prev?.pinned ? { pinned: true } : {}),
    });
  }

  return {
    videoKey: options.videoKey,
    entries: merged,
    updatedAt: Date.now(),
  };
}

/**
 * 合并全局术语表与当前视频专属术语表（单视频术语优先级高于全局术语）
 */
export function mergeGlossaries(
  globalGlossary?: ReadonlyArray<GlossaryItem>,
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>,
): GlossaryItem[] {
  const videoEntries: ReadonlyArray<GlossaryEntry> = Array.isArray(videoGlossary)
    ? videoGlossary
    : (videoGlossary as VideoGlossary | undefined)?.entries ?? [];

  const merged: GlossaryItem[] = [];
  const seen = new Set<string>();

  // 1. 单视频术语优先（仅纳入已有目标译文或显式 keepOriginal 的有效条目）
  for (const entry of videoEntries) {
    const source = entry.source.trim();
    const target = entry.target.trim();
    if (!source || (!target && !entry.keepOriginal)) continue;
    const key = normalizeCandidateKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      source,
      target: entry.keepOriginal ? source : target,
      ...(entry.keepOriginal ? { keepOriginal: true } : {}),
      ...(entry.note ? { note: entry.note } : {}),
    });
  }

  // 2. 全局自定义术语补充
  if (globalGlossary) {
    for (const item of globalGlossary) {
      const source = item.source.trim();
      const target = item.target.trim();
      if (!source || (!target && !item.keepOriginal)) continue;
      const key = normalizeCandidateKey(source);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...item, source, target: item.keepOriginal ? source : target });
    }
  }

  return merged;
}
