// ============================================================
// SubFlow AI 字幕 v1.0 — 点击单词 AI 语境释义查询器（带内存 LRU 缓存与离线上下文降级）
// ============================================================

import { TARGET_LANGUAGES } from '../../shared/constants';
import type {
  LlmProvider,
  LlmUsage,
  WordLookupRequest,
  WordLookupResult,
} from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import { stripReasoningBlocks } from '../utils/text';

export interface LookupWordOptions {
  model?: string;
  supportsJsonMode?: boolean;
  cacheCapacity?: number;
  onUsage?: (usage: LlmUsage) => void;
  signal?: AbortSignal;
}

class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  public get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  public set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  public clear(): void {
    this.map.clear();
  }

  public get size(): number {
    return this.map.size;
  }
}

const DEFAULT_LOOKUP_CACHE = new LruCache<string, WordLookupResult>(256);

export function clearWordLookupCache(): void {
  DEFAULT_LOOKUP_CACHE.clear();
}

export function getWordLookupCacheSize(): number {
  return DEFAULT_LOOKUP_CACHE.size;
}

// 内置高频影视/学术/字幕技术核心词典（支持免 Key 沙盒演示与离线即时降级）
const OFFLINE_CORE_LEXICON: Record<
  string,
  { phonetic: string; pos: string; meaning: string }
> = {
  subtitle: { phonetic: '/ˈsʌbtaɪtl/', pos: 'n.', meaning: '字幕；副标题' },
  subtitles: { phonetic: '/ˈsʌbtaɪtlz/', pos: 'n.', meaning: '字幕（复数）' },
  caption: { phonetic: '/ˈkæpʃn/', pos: 'n.', meaning: '字幕；说明文字' },
  captions: { phonetic: '/ˈkæpʃnz/', pos: 'n.', meaning: '（隐藏式）字幕' },
  punctuation: { phonetic: '/ˌpʌŋktʃuˈeɪʃn/', pos: 'n.', meaning: '标点符号；标点法' },
  timestamp: { phonetic: '/ˈtaɪmstæmp/', pos: 'n.', meaning: '时间戳' },
  timestamps: { phonetic: '/ˈtaɪmstæmps/', pos: 'n.', meaning: '时间戳（复数）' },
  pause: { phonetic: '/pɔːz/', pos: 'n./v.', meaning: '停顿；暂停' },
  pauses: { phonetic: '/ˈpɔːzɪz/', pos: 'n.', meaning: '停顿处；间歇' },
  context: { phonetic: '/ˈkɒntekst/', pos: 'n.', meaning: '上下文；语境；背景' },
  timing: { phonetic: '/ˈtaɪmɪŋ/', pos: 'n.', meaning: '时间轴；时序；时机控制' },
  intact: { phonetic: '/ɪnˈtækt/', pos: 'adj.', meaning: '完整无损的；原封不动的' },
  alignment: { phonetic: '/əˈlaɪnmənt/', pos: 'n.', meaning: '对齐；校准' },
  bilingual: { phonetic: '/ˌbaɪˈlɪŋɡwəl/', pos: 'adj.', meaning: '双语的' },
  rhythm: { phonetic: '/ˈrɪðəm/', pos: 'n.', meaning: '节奏；韵律' },
  consistent: { phonetic: '/kənˈsɪstənt/', pos: 'adj.', meaning: '一致的；连贯的' },
  distributed: { phonetic: '/dɪˈstrɪbjuːtɪd/', pos: 'adj.', meaning: '分布式的；分散的' },
  natural: { phonetic: '/ˈnætʃrəl/', pos: 'adj.', meaning: '自然的；顺畅的' },
  sentence: { phonetic: '/ˈsentəns/', pos: 'n.', meaning: '句子；语句' },
  translate: { phonetic: '/trænzˈleɪt/', pos: 'v.', meaning: '翻译；转化' },
  translates: { phonetic: '/trænzˈleɪts/', pos: 'v.', meaning: '翻译（第三人称单数）' },
  split: { phonetic: '/splɪt/', pos: 'v./n.', meaning: '切分；断开' },
  splits: { phonetic: '/splɪts/', pos: 'v.', meaning: '切分；断句' },
  dive: { phonetic: '/daɪv/', pos: 'n./v.', meaning: '深入剖析（deep dive）；潜入' },
  original: { phonetic: '/əˈrɪdʒənl/', pos: 'adj./n.', meaning: '原始的；原文' },
  stream: { phonetic: '/striːm/', pos: 'n./v.', meaning: '流；实时流式传输' },
  phrase: { phonetic: '/freɪz/', pos: 'n.', meaning: '短语；词组' },
  model: { phonetic: '/ˈmɒdl/', pos: 'n.', meaning: '模型' },
  token: { phonetic: '/ˈtəʊkən/', pos: 'n.', meaning: '词元；标记' },
};

export function inferBasicLemma(word: string): string {
  const lower = word.trim().toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '');
  if (lower.length <= 3) return lower || word.trim();
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('ing') && lower.length > 5) {
    const stem = lower.slice(0, -3);
    return stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]
      ? stem.slice(0, -1)
      : stem;
  }
  if (lower.endsWith('ed') && lower.length > 4) {
    return lower.endsWith('ied') ? `${lower.slice(0, -3)}y` : lower.slice(0, -2);
  }
  if (lower.endsWith('es') && lower.length > 4 && !lower.endsWith('ses')) {
    return lower.slice(0, -1);
  }
  if (lower.endsWith('s') && !lower.endsWith('ss') && !lower.endsWith('us') && !lower.endsWith('is')) {
    return lower.slice(0, -1);
  }
  return lower;
}

function buildLookupCacheKey(req: WordLookupRequest): string {
  const normWord = req.word.trim().toLowerCase();
  const src = (req.sourceLang ?? 'auto').trim().toLowerCase();
  const tgt = (req.targetLang ?? 'zh-CN').trim().toLowerCase();
  const ctxHash = shortHashSync(req.contextText.trim().toLowerCase(), 10);
  return `${src}|${tgt}|${normWord}|${ctxHash}`;
}

function describeTargetLang(code: string): string {
  const found = TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === code.toLowerCase());
  return found ? `${found.nativeLabel} (${found.code})` : code;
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

function extractJsonObjectText(raw: string): string {
  const trimmed = stripReasoningBlocks(raw);
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence) return fence[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1);
  }
  return trimmed;
}

function buildFallbackLookupResult(
  req: WordLookupRequest,
  reasonNote?: string,
): WordLookupResult {
  const cleanWord = req.word.trim().replace(/^[,.;:!?()[\]{}'"`]+|[,.;:!?()[\]{}'"`]+$/g, '') || req.word.trim();
  const lower = cleanWord.toLowerCase();
  const lemma = inferBasicLemma(cleanWord);
  const hit = OFFLINE_CORE_LEXICON[lower] ?? OFFLINE_CORE_LEXICON[lemma];

  if (hit) {
    const contextDetail = req.contextTranslation?.trim()
      ? `${hit.meaning}（本句语境：「${req.contextTranslation.trim()}」）`
      : hit.meaning;
    return {
      word: cleanWord,
      lemma,
      phonetic: hit.phonetic,
      pos: hit.pos,
      meaningInContext: contextDetail,
      generalMeaning: hit.meaning,
      note: reasonNote ?? '离线词典与当前句上下文速查（配置 LLM Key 可获深度语境解析）',
      cached: false,
    };
  }

  const meaningInContext = req.contextTranslation?.trim()
    ? `请结合本句译文理解：「${req.contextTranslation.trim()}」`
    : `出现在句中：「${req.contextText.trim().slice(0, 80)}」`;

  return {
    word: cleanWord,
    lemma,
    meaningInContext,
    generalMeaning: `词形原形参考：${lemma}`,
    note: reasonNote ?? '未配置 LLM 服务商，当前展示离线上下文参考',
    cached: false,
  };
}

/**
 * 结合当前整句原文与译文查询单词精准语境释义（内存 LRU 缓存命中 0ms 返回）
 */
export async function lookupWordInContext(
  req: WordLookupRequest,
  llmProvider?: LlmProvider,
  modelOrOptions?: string | LookupWordOptions,
): Promise<WordLookupResult> {
  const cleanWord =
    req.word.trim().replace(/^[,.;:!?()[\]{}'"`]+|[,.;:!?()[\]{}'"`]+$/g, '') || req.word.trim();
  if (!cleanWord) {
    return {
      word: '',
      meaningInContext: '未选中有效词汇',
      generalMeaning: '',
      cached: false,
    };
  }

  const opts: LookupWordOptions =
    typeof modelOrOptions === 'string'
      ? { model: modelOrOptions }
      : (modelOrOptions ?? {});

  const normalizedReq: WordLookupRequest = { ...req, word: cleanWord };
  const cacheKey = buildLookupCacheKey(normalizedReq);
  const cachedHit = DEFAULT_LOOKUP_CACHE.get(cacheKey);
  if (cachedHit) {
    return { ...cachedHit, cached: true };
  }

  if (!llmProvider) {
    return buildFallbackLookupResult(normalizedReq);
  }

  const targetLang = req.targetLang ?? 'zh-CN';
  const systemPrompt = [
    '[TASK: WORD_LOOKUP_IN_CONTEXT]',
    `You are a concise contextual lexicographer explaining a clicked word in ${describeTargetLang(targetLang)}.`,
    'Explain the exact meaning of WORD within CONTEXT_SENTENCE, plus its lemma, IPA phonetic, part of speech, and general dictionary meaning.',
    'Output ONLY a valid JSON object with shape:',
    '{"word": "...", "lemma": "...", "phonetic": "/.../", "pos": "n./v./adj.", "meaningInContext": "concise meaning in this sentence", "generalMeaning": "common dictionary meanings", "note": "optional brief usage tip"}',
  ].join('\n');

  const userLines = [
    `WORD: ${cleanWord}`,
    `CONTEXT_SENTENCE: ${req.contextText.trim()}`,
  ];
  if (req.contextTranslation?.trim()) {
    userLines.push(`EXISTING_LINE_RENDERING: ${req.contextTranslation.trim()}`);
  }

  try {
    const response = await llmProvider.complete({
      model: opts.model,
      messages: [
        { role: 'system', content: systemPrompt, cacheable: true },
        { role: 'user', content: userLines.join('\n') },
      ],
      temperature: 0.1,
      jsonMode: opts.supportsJsonMode ?? true,
      signal: opts.signal,
    });

    if (response.usage) {
      opts.onUsage?.(response.usage);
    }

    const parsed = JSON.parse(extractJsonObjectText(response.text)) as Record<string, unknown>;
    const meaningInContext =
      typeof parsed.meaningInContext === 'string' && parsed.meaningInContext.trim()
        ? parsed.meaningInContext.trim()
        : '';
    const generalMeaning =
      typeof parsed.generalMeaning === 'string' && parsed.generalMeaning.trim()
        ? parsed.generalMeaning.trim()
        : meaningInContext;

    if (!meaningInContext) {
      return buildFallbackLookupResult(normalizedReq, '模型未返回结构化释义，已回退至上下文参考');
    }

    const result: WordLookupResult = {
      word: typeof parsed.word === 'string' && parsed.word.trim() ? parsed.word.trim() : cleanWord,
      lemma:
        typeof parsed.lemma === 'string' && parsed.lemma.trim()
          ? parsed.lemma.trim()
          : inferBasicLemma(cleanWord),
      ...(typeof parsed.phonetic === 'string' && parsed.phonetic.trim()
        ? { phonetic: parsed.phonetic.trim() }
        : {}),
      ...(typeof parsed.pos === 'string' && parsed.pos.trim() ? { pos: parsed.pos.trim() } : {}),
      meaningInContext,
      generalMeaning,
      ...(typeof parsed.note === 'string' && parsed.note.trim() ? { note: parsed.note.trim() } : {}),
      cached: false,
    };

    DEFAULT_LOOKUP_CACHE.set(cacheKey, result);
    return result;
  } catch (err) {
    if (isAbortError(err)) throw err;
    return buildFallbackLookupResult(
      normalizedReq,
      'AI 查词服务暂不可用，已回退至离线词典与上下文参考',
    );
  }
}
