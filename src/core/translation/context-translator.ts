// 上下文感知双语翻译器
// 特性：视频标题/术语表 Prompt Caching 前缀 + 前 N 句已译上下文 + 后 M 句预览
//      + 播放位置优先队列 + 并发池限流 + 429 指数退避 + 四级二分降级重试直到单句

import { TARGET_LANGUAGES } from '../../shared/constants';
import type {
  AiExpertId,
  CustomAiExpert,
  GlossaryEntry,
  GlossaryItem,
  LlmMessage,
  LlmProvider,
  LlmUsage,
  SegmentedCue,
  SemanticDigest,
  TranslationEntry,
  TranslationStyle,
  VideoGlossary,
} from '../../shared/types';
import { mergeGlossaries } from '../intelligence/auto-glossary';
import {
  type RefineSurface,
  buildRefineSystemPrompt,
} from '../refine/prompt-builder';
import { routeAiExpertHeuristic } from '../refine/router';
import { buildNumberedSlots, parseJsonIdMap } from './json-map';

export interface RefineTranslateConfig {
  enabled: boolean;
  expertId?: AiExpertId;
  customExperts?: ReadonlyArray<CustomAiExpert>;
  digest?: SemanticDigest;
  surface?: RefineSurface;
  url?: string;
  channelName?: string;
  platform?: string;
}

export interface ContextTranslateOptions {
  llmProvider: LlmProvider;
  model?: string;
  sourceLang: string;
  targetLang: string;
  title?: string;
  description?: string;
  glossary?: ReadonlyArray<GlossaryItem>;
  /** 单视频专属术语表（与全局 glossary 合并且优先级更高） */
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>;
  /** 用户自定义领域/风格提示词 */
  customPromptHint?: string;
  style?: TranslationStyle;
  /** v2.0 AI 专家路由 + AI 精翻上下文与锁定术语配置 */
  refine?: RefineTranslateConfig;
  batchSize?: number;
  concurrency?: number;
  contextWindowSize?: number;
  lookaheadSize?: number;
  supportsJsonMode?: boolean;
  /** 已有译文（支持断点续传与仅重试失败句） */
  existingEntries?: Record<string, TranslationEntry>;
  /** 可选：仅翻译指定 cueId 集合 */
  onlyCueIds?: ReadonlyArray<string>;
  /** 可选：当前播放时间（ms），优先翻译附近批次实现首批秒出 */
  priorityTimeMs?: number;
  /** 429/503 最大退避重试次数 */
  maxRateLimitRetries?: number;
  /** 退避基准毫秒（单元测试可传小值如 1） */
  baseBackoffMs?: number;
  /** 自定义休眠函数（便于测试注入） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onBatch?: (info: {
    batchIndex: number;
    entries: TranslationEntry[];
    completedCount: number;
    totalCount: number;
    progress: number;
    allEntries: Record<string, TranslationEntry>;
  }) => void;
  signal?: AbortSignal;
}

export interface ContextTranslateResult {
  entries: Record<string, TranslationEntry>;
  succeededCount: number;
  failedCount: number;
  totalCalls: number;
  usage: LlmUsage;
}

interface ContextPair {
  source: string;
  target?: string;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Translation aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Translation aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function describeLanguage(code: string): string {
  const found = TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === code.toLowerCase());
  return found ? `${found.nativeLabel} (${found.code})` : code;
}

function describeStyle(style: TranslationStyle): string {
  switch (style) {
    case 'concise':
      return 'Keep translations crisp and subtitle-friendly (concise, easy to scan in 2-3 seconds).';
    case 'literal':
      return 'Stay closely faithful to the original wording and structure while remaining grammatical.';
    case 'natural':
    default:
      return 'Produce natural, idiomatic, spoken-style subtitle translations suitable for quick reading.';
  }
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

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function getRetryAfterMs(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'retryAfterMs' in err) {
    const v = (err as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

function isRetryableLlmError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (code === 'LLM_RATE_LIMITED' || code === 'NETWORK_ERROR') return true;
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  }
  return false;
}

export function buildTranslationSystemPrompt(params: {
  sourceLang: string;
  targetLang: string;
  style: TranslationStyle;
  title?: string;
  description?: string;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>;
  customPromptHint?: string;
}): string {
  const lines = [
    `You are an expert video subtitle translator translating into ${describeLanguage(params.targetLang)}.`,
    describeStyle(params.style),
    'RULES:',
    '1. STRICT 1:1 SEMANTIC BOUNDARY: Each numbered translation MUST translate ONLY the words and meaning contained in that exact numbered source line itself. NEVER pull forward, delay, or borrow any words, proper nouns, or clauses from `UPCOMING CONTEXT` or `PREVIOUS CONTEXT` into the current numbered line.',
    '2. `PREVIOUS CONTEXT` and `UPCOMING CONTEXT` are strictly read-only reference for resolving pronouns, tone, and terminology consistency — DO NOT translate any words from them into your current output lines.',
    '3. Preserve the EXACT string keys (e.g. "1", "2"). NEVER merge keys, skip keys, add extra keys, or include timestamps.',
    '4. Keep each translation natural and concise for comfortable subtitle reading.',
    '5. Output ONLY a valid flat JSON object mapping each key to its translated string. No markdown fences, no commentary.',
  ];
  if (params.title) {
    lines.push(`\nVideo title: ${params.title}`);
  }
  if (params.description) {
    lines.push(`Video summary: ${params.description.slice(0, 400)}`);
  }
  if (params.customPromptHint?.trim()) {
    lines.push(`\nDomain & custom translation guidance: ${params.customPromptHint.trim().slice(0, 500)}`);
  }
  const mergedGlossary = mergeGlossaries(params.glossary, params.videoGlossary);
  if (mergedGlossary.length > 0) {
    lines.push('\nTerminology glossary (follow strictly):');
    for (const item of mergedGlossary.slice(0, 50)) {
      const target = item.keepOriginal ? item.source : item.target;
      const note = item.note ? ` (${item.note})` : '';
      lines.push(`- ${item.source} => ${target}${note}`);
    }
  }
  return lines.join('\n');
}

function buildBatchUserPrompt(
  payload: Record<string, string>,
  previous: ReadonlyArray<ContextPair>,
  upcoming: ReadonlyArray<string>,
): string {
  const parts: string[] = [];
  if (previous.length > 0) {
    const ctxLines = previous.map((p) =>
      p.target ? `- ${p.source} => ${p.target}` : `- ${p.source}`,
    );
    parts.push(
      `PREVIOUS CONTEXT (REFERENCE ONLY — DO NOT TRANSLATE ANY WORDS FROM HERE INTO CURRENT LINES):\n${ctxLines.join('\n')}`,
    );
  }
  parts.push(`TRANSLATE THIS JSON OBJECT:\n${JSON.stringify(payload, null, 2)}`);
  if (upcoming.length > 0) {
    parts.push(
      `UPCOMING CONTEXT (REFERENCE ONLY — DO NOT TRANSLATE ANY WORDS FROM HERE INTO CURRENT LINES):\n${upcoming.map((u) => `- ${u}`).join('\n')}`,
    );
  }
  return parts.join('\n\n');
}

/** 批量上下文感知翻译（支持并发池、429 退避与四级二分降级重试） */
export async function translateCues(
  allCues: ReadonlyArray<SegmentedCue>,
  options: ContextTranslateOptions,
): Promise<ContextTranslateResult> {
  const entries: Record<string, TranslationEntry> = {};
  if (options.existingEntries) {
    for (const [k, v] of Object.entries(options.existingEntries)) {
      entries[k] = { ...v };
    }
  }

  const cueIndexMap = new Map<string, number>();
  allCues.forEach((c, idx) => cueIndexMap.set(c.id, idx));

  const onlySet = options.onlyCueIds ? new Set(options.onlyCueIds) : null;
  const todo = allCues.filter((cue) => {
    if (!cue.text.trim()) return false;
    if (onlySet && !onlySet.has(cue.id)) return false;
    if (!onlySet && entries[cue.id]?.status === 'done' && entries[cue.id].text.trim()) {
      return false;
    }
    return true;
  });

  if (todo.length === 0) {
    const succeededCount = Object.values(entries).filter((e) => e.status === 'done').length;
    const failedCount = Object.values(entries).filter((e) => e.status === 'failed').length;
    return {
      entries,
      succeededCount,
      failedCount,
      totalCalls: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    };
  }

  const batchSize = Math.max(1, Math.min(50, options.batchSize ?? 18));
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 3));
  const contextWindow = Math.max(0, Math.min(10, options.contextWindowSize ?? 4));
  const lookahead = Math.max(0, Math.min(4, options.lookaheadSize ?? 1));
  const supportsJsonMode = options.supportsJsonMode ?? true;
  const maxRateLimitRetries = Math.max(0, options.maxRateLimitRetries ?? 3);
  const baseBackoffMs = options.baseBackoffMs ?? 800;
  const sleepFn = options.sleep ?? defaultSleep;

  // 固定 System Prompt 置于最前，最大化 Prompt Caching 命中率
  let systemPrompt: string;
  if (options.refine) {
    const requestedExpert = options.refine.expertId ?? 'auto';
    const heuristicAutoId =
      requestedExpert === 'auto' && !options.refine.digest
        ? routeAiExpertHeuristic({
            url: options.refine.url,
            title: options.title,
            description: options.description,
            channelName: options.refine.channelName,
            platform: options.refine.platform,
            sampleText: allCues
              .slice(0, 14)
              .map((c) => c.text)
              .join(' '),
            surface: options.refine.surface ?? 'subtitle',
            customExperts: options.refine.customExperts,
          }).expertId
        : undefined;

    systemPrompt = buildRefineSystemPrompt({
      sourceLang: options.sourceLang,
      targetLang: options.targetLang,
      surface: options.refine.surface ?? 'subtitle',
      style: options.style ?? 'natural',
      title: options.title,
      description: options.description,
      url: options.refine.url,
      refineEnabled: options.refine.enabled,
      expertId: requestedExpert,
      customExperts: options.refine.customExperts,
      resolvedAutoExpertId: heuristicAutoId,
      digest: options.refine.digest,
      glossary: options.glossary,
      videoGlossary: options.videoGlossary,
      customPromptHint: options.customPromptHint,
    }).systemPrompt;
  } else {
    systemPrompt = buildTranslationSystemPrompt({
      sourceLang: options.sourceLang,
      targetLang: options.targetLang,
      style: options.style ?? 'natural',
      title: options.title,
      description: options.description,
      glossary: options.glossary,
      videoGlossary: options.videoGlossary,
      customPromptHint: options.customPromptHint,
    });
  }

  interface BatchJob {
    batchIndex: number;
    cues: SegmentedCue[];
  }
  const batches: BatchJob[] = [];
  for (let i = 0; i < todo.length; i += batchSize) {
    batches.push({
      batchIndex: batches.length,
      cues: todo.slice(i, i + batchSize),
    });
  }

  // 播放位置优先排序：优先翻译 priorityTimeMs 所在批次及紧随其后的 2 批
  if (typeof options.priorityTimeMs === 'number' && Number.isFinite(options.priorityTimeMs)) {
    const pTime = options.priorityTimeMs;
    let pivot = batches.findIndex((b) => b.cues[b.cues.length - 1].endMs >= pTime);
    if (pivot < 0) pivot = 0;
    const prioritized = [
      ...batches.slice(pivot),
      ...batches.slice(0, pivot),
    ];
    batches.splice(0, batches.length, ...prioritized);
  }

  let totalCalls = 0;
  let completedCount = 0;
  let fatalAuthError: unknown = null;
  const totalUsage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

  const callWithBackoff = async (messages: LlmMessage[]): Promise<string> => {
    let attempt = 0;
    while (true) {
      if (options.signal?.aborted) {
        throw new DOMException('Translation aborted', 'AbortError');
      }
      totalCalls++;
      try {
        const res = await options.llmProvider.complete({
          model: options.model,
          messages,
          temperature: 0.2,
          jsonMode: supportsJsonMode,
          signal: options.signal,
        });
        if (res.usage) {
          totalUsage.inputTokens += res.usage.inputTokens;
          totalUsage.outputTokens += res.usage.outputTokens;
          totalUsage.cachedInputTokens =
            (totalUsage.cachedInputTokens ?? 0) + (res.usage.cachedInputTokens ?? 0);
        }
        return res.text;
      } catch (err) {
        if (isAbortError(err)) throw err;
        const code = getErrorCode(err);
        if (code === 'LLM_AUTH_FAILED' || code === 'LLM_NOT_CONFIGURED') {
          fatalAuthError = err;
          throw err;
        }
        if (attempt < maxRateLimitRetries && isRetryableLlmError(err)) {
          const retryAfter = getRetryAfterMs(err);
          const jitter = Math.random() * Math.min(250, baseBackoffMs * 0.3);
          const delay = retryAfter ?? baseBackoffMs * 2 ** attempt + jitter;
          attempt++;
          await sleepFn(delay, options.signal);
          continue;
        }
        throw err;
      }
    }
  };

  const gatherContext = (subset: ReadonlyArray<SegmentedCue>): {
    previous: ContextPair[];
    upcoming: string[];
  } => {
    if (subset.length === 0) return { previous: [], upcoming: [] };
    const firstIdx = cueIndexMap.get(subset[0].id) ?? -1;
    const lastIdx = cueIndexMap.get(subset[subset.length - 1].id) ?? -1;
    const previous: ContextPair[] = [];
    if (firstIdx > 0 && contextWindow > 0) {
      const start = Math.max(0, firstIdx - contextWindow);
      for (let i = start; i < firstIdx; i++) {
        const prevCue = allCues[i];
        const prevEntry = entries[prevCue.id];
        previous.push({
          source: prevCue.text,
          ...(prevEntry?.status === 'done' ? { target: prevEntry.text } : {}),
        });
      }
    }
    const upcoming: string[] = [];
    if (lastIdx >= 0 && lookahead > 0) {
      const end = Math.min(allCues.length, lastIdx + 1 + lookahead);
      for (let i = lastIdx + 1; i < end; i++) {
        upcoming.push(allCues[i].text);
      }
    }
    return { previous, upcoming };
  };

  /**
   * 四级防漏行翻译：
   * L1 整批 JSON ID-Map -> L2 少数缺失定向重试 -> L3 二分拆分递归 -> L4 单句失败标记保留原文
   */
  const translateSubset = async (
    subset: ReadonlyArray<SegmentedCue>,
    allowTargetedRetry: boolean,
  ): Promise<TranslationEntry[]> => {
    if (subset.length === 0) return [];
    if (options.signal?.aborted) {
      throw new DOMException('Translation aborted', 'AbortError');
    }

    const { slots, payload } = buildNumberedSlots(subset);
    const slotToCue = new Map(slots.map((s, idx) => [s.slotId, subset[idx]]));
    const expectedIds = slots.map((s) => s.slotId);
    const { previous, upcoming } = gatherContext(subset);

    const messages: LlmMessage[] = [
      { role: 'system', content: systemPrompt, cacheable: true },
      { role: 'user', content: buildBatchUserPrompt(payload, previous, upcoming) },
    ];

    let rawText: string;
    try {
      rawText = await callWithBackoff(messages);
    } catch (err) {
      if (isAbortError(err) || fatalAuthError) throw err;
      const errMsg = err instanceof Error ? err.message : 'Translation request failed';
      // 非鉴权且非 429 耗尽的异常：若批较大尝试二分一次，否则标记失败
      if (subset.length > 1) {
        const mid = Math.ceil(subset.length / 2);
        const left = await translateSubset(subset.slice(0, mid), false);
        const right = await translateSubset(subset.slice(mid), false);
        return [...left, ...right];
      }
      return subset.map((cue) => ({
        cueId: cue.id,
        text: '',
        status: 'failed',
        error: errMsg,
      }));
    }

    const parsed = parseJsonIdMap(rawText, expectedIds, {
      sourceTexts: payload,
      sourceLang: options.sourceLang,
      targetLang: options.targetLang,
    });

    const resolved = new Map<string, TranslationEntry>();
    for (const [slotId, translatedText] of Object.entries(parsed.translations)) {
      const cue = slotToCue.get(slotId);
      if (cue) {
        resolved.set(cue.id, {
          cueId: cue.id,
          text: translatedText,
          status: 'done',
        });
      }
    }

    const missingCues = parsed.missingIds
      .map((sid) => slotToCue.get(sid))
      .filter((c): c is SegmentedCue => Boolean(c));

    if (missingCues.length > 0) {
      const missingRatio = missingCues.length / subset.length;
      if (subset.length === 1) {
        // L4 单句兜底：若曾有一次机会再试一次，否则标 failed 保留原文
        if (allowTargetedRetry) {
          const retried = await translateSubset(missingCues, false);
          for (const e of retried) resolved.set(e.cueId, e);
        } else {
          resolved.set(subset[0].id, {
            cueId: subset[0].id,
            text: '',
            status: 'failed',
            error:
              parsed.untranslatedIds.length > 0
                ? 'Model returned untranslated text'
                : 'Model failed to return translation',
          });
        }
      } else if (
        allowTargetedRetry &&
        missingCues.length <= Math.min(4, Math.floor(subset.length / 2)) &&
        missingRatio <= 0.3
      ) {
        // L2 少数缺行定向重试
        const retried = await translateSubset(missingCues, false);
        for (const e of retried) resolved.set(e.cueId, e);
      } else {
        // L3 二分降级重试（若只剩 1 条缺失则直接单句重试）
        if (missingCues.length === 1) {
          const retried = await translateSubset(missingCues, false);
          for (const e of retried) resolved.set(e.cueId, e);
        } else {
          const mid = Math.ceil(missingCues.length / 2);
          const left = await translateSubset(missingCues.slice(0, mid), false);
          const right = await translateSubset(missingCues.slice(mid), false);
          for (const e of [...left, ...right]) resolved.set(e.cueId, e);
        }
      }
    }

    return subset.map(
      (cue) =>
        resolved.get(cue.id) ?? {
          cueId: cue.id,
          text: '',
          status: 'failed',
          error: 'Missing translation entry',
        },
    );
  };

  // 真实并发池调度
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.aborted || fatalAuthError) return;
      const job = batches[cursor++];
      if (!job) return;

      const batchEntries = await translateSubset(job.cues, true);
      for (const entry of batchEntries) {
        entries[entry.cueId] = entry;
      }
      completedCount += job.cues.length;
      options.onBatch?.({
        batchIndex: job.batchIndex,
        entries: batchEntries,
        completedCount,
        totalCount: todo.length,
        progress: Math.min(1, completedCount / todo.length),
        allEntries: entries,
      });
    }
  };

  const workerCount = Math.min(concurrency, batches.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (fatalAuthError) {
    throw fatalAuthError;
  }

  let succeededCount = 0;
  let failedCount = 0;
  for (const e of Object.values(entries)) {
    if (e.status === 'done') succeededCount++;
    else if (e.status === 'failed') failedCount++;
  }

  return {
    entries,
    succeededCount,
    failedCount,
    totalCalls,
    usage: totalUsage,
  };
}
