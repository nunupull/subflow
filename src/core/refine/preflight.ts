// ============================================================
// SubFlow v2.0 — 全篇语义预读引擎（Semantic Pre-Flight Digest）
// 构建 < 900 token 分层骨架 + 候选术语，8000ms 超时保护 + <think> 剥离 + 1ms 确定性降级
// 绝不阻塞或中断主翻译管线！
// 零 DOM / 零 chrome.* 依赖
// ============================================================

import { TARGET_LANGUAGES, normalizeLanguageCode } from '../../shared/constants';
import type {
  AiExpertId,
  CustomAiExpert,
  GlossaryEntry,
  LlmProvider,
  LlmUsage,
  RawCue,
  SegmentedCue,
  SemanticDigest,
  TranscriptInput,
  WordToken,
} from '../../shared/types';
import { extractGlossaryCandidates } from '../intelligence/auto-glossary';
import { detectScriptLanguageHint, joinTokensText, stripReasoningBlocks } from '../utils/text';
import { BUILTIN_AI_EXPERTS, resolveAiExpert } from './experts';
import { routeAiExpertHeuristic } from './router';

export interface SemanticSkeleton {
  url?: string;
  title: string;
  description?: string;
  metaDescription?: string;
  channelName?: string;
  platform?: string;
  htmlLang?: string;
  jsonLdTypes?: ReadonlyArray<string>;
  headings?: ReadonlyArray<string>;
  sampleText: string;
  candidateTerms?: ReadonlyArray<string>;
  codeDensity?: number;
  hasMath?: boolean;
  surface?: 'subtitle';
}

export interface RunSemanticPreFlightOptions {
  llmProvider?: LlmProvider;
  model?: string;
  targetLang?: string;
  sourceLang?: string;
  expertId?: AiExpertId;
  customExperts?: ReadonlyArray<CustomAiExpert>;
  supportsJsonMode?: boolean;
  /** 默认 8000ms；超时后 1ms 无缝降级至启发式 SemanticDigest */
  timeoutMs?: number;
  onUsage?: (usage: LlmUsage) => void;
  signal?: AbortSignal;
}

const VALID_EXPERT_IDS = new Set<string>(
  BUILTIN_AI_EXPERTS.filter((e) => e.id !== 'auto').map((e) => e.id),
);

const CODE_LIKE_TERM_RE =
  /^(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+|[A-Z0-9_.-]{2,12}|--[a-z0-9-]+|[A-Za-z0-9_.]+\(\))$/;

function describeTargetLanguage(code: string): string {
  const norm = normalizeLanguageCode(code);
  const found = TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === norm.toLowerCase());
  return found ? `${found.nativeLabel} (${found.code})` : norm;
}

function extractJsonObjectString(raw: string): string {
  const cleaned = stripReasoningBlocks(raw);
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const body = fence ? fence[1].trim() : cleaned;
  const first = body.indexOf('{');
  const last = body.lastIndexOf('}');
  if (first >= 0 && last > first) {
    return body.slice(first, last + 1);
  }
  return body;
}

function buildStratifiedLinesSample(lines: ReadonlyArray<string>, maxChars = 1450): string {
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return '';
  const joinedAll = nonEmpty.join(' | ');
  if (joinedAll.length <= maxChars) return joinedAll;

  const slices: string[] = [];
  const headBudget = Math.floor(maxChars * 0.46);
  let acc = '';
  for (let i = 0; i < nonEmpty.length && acc.length < headBudget; i++) {
    acc += (acc ? ' | ' : '') + nonEmpty[i];
  }
  slices.push(acc.slice(0, headBudget));

  const anchors = [0.35, 0.65, 0.9];
  const anchorBudget = Math.floor((maxChars - headBudget) / anchors.length);
  for (const ratio of anchors) {
    const startIdx = Math.min(nonEmpty.length - 1, Math.floor(nonEmpty.length * ratio));
    let chunk = '';
    for (let i = startIdx; i < nonEmpty.length && chunk.length < anchorBudget; i++) {
      chunk += (chunk ? ' | ' : '') + nonEmpty[i];
    }
    if (chunk) slices.push(chunk.slice(0, anchorBudget));
  }

  return slices.join('\n...\n').slice(0, maxChars);
}

/**
 * 从视频字幕输入（TranscriptInput / SegmentedCue[] / RawCue[] / WordToken[]）毫秒级抽样构建 `< 900 token` 语义骨架
 */
export function buildVideoSemanticSkeleton(
  input: Pick<TranscriptInput, 'title' | 'description' | 'language'> & {
    cues?: ReadonlyArray<Pick<RawCue | SegmentedCue, 'text' | 'startMs' | 'endMs'>>;
    words?: ReadonlyArray<WordToken>;
  },
  meta?: {
    url?: string;
    channelName?: string;
    platform?: string;
  },
): SemanticSkeleton {
  const lines: string[] = [];
  let cueInputs: Array<{ text: string; startMs: number; endMs: number }> = [];

  if (input.cues && input.cues.length > 0) {
    cueInputs = input.cues.map((c) => ({
      text: c.text,
      startMs: c.startMs,
      endMs: c.endMs,
    }));
    for (const c of input.cues) {
      if (c.text.trim()) lines.push(c.text.trim());
    }
  } else if (input.words && input.words.length > 0) {
    // 按 ~14 词分组快速构造抽样行
    const step = 14;
    for (let i = 0; i < input.words.length; i += step) {
      const slice = input.words.slice(i, i + step);
      const text = joinTokensText(slice);
      if (text) {
        lines.push(text);
        cueInputs.push({
          text,
          startMs: slice[0].startMs,
          endMs: slice[slice.length - 1].endMs,
        });
      }
    }
  }

  const candidates = extractGlossaryCandidates(cueInputs, {
    title: input.title,
    description: input.description,
    maxEntries: 22,
  });

  return {
    url: meta?.url,
    title: input.title ?? '',
    description: input.description,
    channelName: meta?.channelName,
    platform: meta?.platform,
    htmlLang: input.language && input.language !== 'auto' ? input.language : undefined,
    sampleText: buildStratifiedLinesSample(lines, 1450),
    candidateTerms: candidates.map((c) => c.source),
    surface: 'subtitle',
  };
}

/**
 * 1ms 确定性启发式 SemanticDigest 生成器（用于首屏投机批次 & Pre-Flight 超时/错误零阻塞兜底）
 */
export function buildHeuristicSemanticDigest(
  skeleton: SemanticSkeleton,
  options: Pick<
    RunSemanticPreFlightOptions,
    'expertId' | 'customExperts' | 'sourceLang'
  > = {},
): SemanticDigest {
  const heuristicRoute = routeAiExpertHeuristic({
    url: skeleton.url,
    title: skeleton.title,
    description: skeleton.description,
    metaDescription: skeleton.metaDescription,
    channelName: skeleton.channelName,
    platform: skeleton.platform,
    headings: skeleton.headings,
    sampleText: skeleton.sampleText,
    candidateTerms: skeleton.candidateTerms,
    jsonLdTypes: skeleton.jsonLdTypes,
    codeDensity: skeleton.codeDensity,
    hasMath: skeleton.hasMath,
    surface: skeleton.surface,
    customExperts: options.customExperts,
  });

  const requestedId = (options.expertId ?? 'auto').trim() || 'auto';
  const resolved =
    requestedId === 'auto'
      ? resolveAiExpert('auto', options.customExperts, heuristicRoute.expertId)
      : resolveAiExpert(requestedId, options.customExperts);

  const rawTerms = skeleton.candidateTerms ?? [];
  const fallbackCandidates =
    rawTerms.length > 0
      ? rawTerms
      : extractGlossaryCandidates(
          skeleton.sampleText
            ? [{ text: skeleton.sampleText, startMs: 0, endMs: 1000 }]
            : [],
          {
            title: skeleton.title,
            description: skeleton.description ?? skeleton.metaDescription,
            maxEntries: 18,
          },
        ).map((c) => c.source);

  const glossary: GlossaryEntry[] = [];
  const seen = new Set<string>();
  for (const term of fallbackCandidates.slice(0, 20)) {
    const clean = term.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // 驼峰代码标识符、型号与缩写默认锁定保持原词，确保零 LLM 时专名依然 100% 不被乱译
    if (CODE_LIKE_TERM_RE.test(clean)) {
      glossary.push({
        source: clean,
        target: clean,
        keepOriginal: true,
        autoExtracted: true,
      });
    }
  }

  const descSnippet = (skeleton.description || skeleton.metaDescription || '').trim().slice(0, 140);
  const headingSnippet =
    skeleton.headings && skeleton.headings.length > 0
      ? skeleton.headings.slice(0, 4).join(' / ').slice(0, 120)
      : '';
  const summaryParts = [
    skeleton.title ? `《${skeleton.title.slice(0, 100)}》` : '',
    descSnippet || headingSnippet,
  ].filter(Boolean);

  const detectedHint =
    (options.sourceLang && options.sourceLang !== 'auto' && options.sourceLang !== 'multi'
      ? normalizeLanguageCode(options.sourceLang)
      : undefined) ??
    (skeleton.htmlLang ? normalizeLanguageCode(skeleton.htmlLang) : undefined) ??
    detectScriptLanguageHint(`${skeleton.title} ${skeleton.sampleText.slice(0, 500)}`);

  return {
    expertId: resolved.id,
    domainBadge: resolved.badge,
    confidence: requestedId === 'auto' ? heuristicRoute.confidence : 1,
    globalSummary: summaryParts.join(' — ').slice(0, 240) || `${resolved.badge}语境内容`,
    styleRegister: resolved.subtitleSystemRules,
    ...(detectedHint && detectedHint !== 'auto' ? { detectedSourceLang: detectedHint } : {}),
    glossary,
    generatedBy: 'heuristic',
    createdAt: Date.now(),
  };
}

function parsePreFlightDigestResponse(
  rawText: string,
  fallback: SemanticDigest,
  options: Pick<RunSemanticPreFlightOptions, 'expertId' | 'customExperts'>,
): SemanticDigest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObjectString(rawText));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;

  const requestedId = (options.expertId ?? 'auto').trim() || 'auto';
  let resolvedExpert = resolveAiExpert(
    requestedId,
    options.customExperts,
    fallback.expertId,
  );

  if (requestedId === 'auto' && typeof obj.expertId === 'string') {
    const candidateId = obj.expertId.trim();
    const isCustom = Boolean(options.customExperts?.some((c) => c.id === candidateId));
    if (VALID_EXPERT_IDS.has(candidateId) || isCustom) {
      resolvedExpert = resolveAiExpert('auto', options.customExperts, candidateId);
    }
  }

  const rawConf = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
    ? Math.max(0, Math.min(1, obj.confidence))
    : fallback.confidence;

  // 若 Stage 1 启发式置信度极高 (>= 0.85) 而 LLM 返回了宽泛 general 且低置信度，则保留精确领域专家
  if (
    requestedId === 'auto' &&
    resolvedExpert.id === 'general' &&
    fallback.expertId !== 'general' &&
    fallback.confidence >= 0.85 &&
    rawConf < 0.8
  ) {
    resolvedExpert = resolveAiExpert('auto', options.customExperts, fallback.expertId);
  }

  const domainBadge =
    requestedId === 'auto'
      ? resolvedExpert.badge ||
        (typeof obj.domainBadge === 'string' && obj.domainBadge.trim()
          ? obj.domainBadge.trim().slice(0, 12)
          : fallback.domainBadge)
      : resolvedExpert.badge;

  const globalSummary =
    typeof obj.globalSummary === 'string' && obj.globalSummary.trim()
      ? obj.globalSummary.trim().slice(0, 320)
      : typeof obj.summary === 'string' && obj.summary.trim()
        ? obj.summary.trim().slice(0, 320)
        : fallback.globalSummary;

  const styleRegister =
    typeof obj.styleRegister === 'string' && obj.styleRegister.trim()
      ? obj.styleRegister.trim().slice(0, 260)
      : fallback.styleRegister;

  const detectedSourceLang =
    typeof obj.detectedSourceLang === 'string' && obj.detectedSourceLang.trim()
      ? normalizeLanguageCode(obj.detectedSourceLang.trim())
      : fallback.detectedSourceLang;

  const glossary: GlossaryEntry[] = [];
  const seen = new Set<string>();
  const rawGlossary = Array.isArray(obj.glossary)
    ? obj.glossary
    : Array.isArray(obj.terms)
      ? obj.terms
      : null;

  if (rawGlossary) {
    for (const item of rawGlossary) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const source = typeof (rec.source ?? rec.term) === 'string'
        ? String(rec.source ?? rec.term).trim()
        : '';
      if (!source || source.length > 48) continue;
      const key = source.toLowerCase();
      if (seen.has(key)) continue;

      const rawTarget = typeof (rec.target ?? rec.translation) === 'string'
        ? String(rec.target ?? rec.translation).trim()
        : '';
      const keepOriginal =
        typeof rec.keepOriginal === 'boolean'
          ? rec.keepOriginal
          : rawTarget === source && source.length > 0;
      const target = keepOriginal ? source : rawTarget;
      if (!target && !keepOriginal) continue;

      seen.add(key);
      const note = typeof rec.note === 'string' && rec.note.trim() ? rec.note.trim().slice(0, 60) : undefined;
      glossary.push({
        source,
        target,
        ...(keepOriginal ? { keepOriginal: true } : {}),
        ...(note ? { note } : {}),
        autoExtracted: true,
      });
      if (glossary.length >= 25) break;
    }
  }

  // 仅当 LLM 未返回任何有效术语条目时，才以启发式提取的代码标识符术语兜底
  if (glossary.length === 0) {
    for (const hEntry of fallback.glossary) {
      if (glossary.length >= 25) break;
      const key = hEntry.source.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        glossary.push(hEntry);
      }
    }
  }

  return {
    expertId: resolvedExpert.id,
    domainBadge,
    confidence: rawConf,
    globalSummary,
    styleRegister,
    ...(detectedSourceLang && detectedSourceLang !== 'auto' ? { detectedSourceLang } : {}),
    glossary,
    generatedBy: 'llm',
    createdAt: Date.now(),
  };
}

/**
 * 执行单次 `< 900 token` 全篇语义预读（Pre-Flight SemanticDigest）：
 * - `timeoutMs: 8000`（支持调用方覆盖），`temperature: 0.1`，`jsonMode: true`
 * - 自动剥离 `<think>` 块，任何超时/限流/JSON 异常均在 `1ms` 内静默回退至确定性启发式 `SemanticDigest`
 */
export async function runSemanticPreFlight(
  skeleton: SemanticSkeleton,
  options: RunSemanticPreFlightOptions = {},
): Promise<SemanticDigest> {
  const fallback = buildHeuristicSemanticDigest(skeleton, options);
  if (!options.llmProvider) {
    return fallback;
  }
  if (options.signal?.aborted) {
    return fallback;
  }

  const targetLang = normalizeLanguageCode(options.targetLang || 'zh-CN');
  const expertCatalog = Array.from(VALID_EXPERT_IDS).join('|');

  const systemPrompt = [
    '[TASK: SEMANTIC_PREFLIGHT_DIGEST]',
    `Perform a fast semantic pre-flight analysis (SemanticDigest) of the video transcript skeleton for translation into ${describeTargetLanguage(targetLang)}.`,
    `1. Select best expertId from: ${expertCatalog} (heuristic hint: "${fallback.expertId}" / "${fallback.domainBadge}").`,
    '2. Write a dense 1-2 sentence globalSummary (<= 110 chars) capturing core subject, speaker/author stance, and context.',
    '3. Write a brief styleRegister (<= 80 chars) guiding tone, register, and syntax.',
    '4. Curate up to 18 high-value ambiguous/proper-noun glossary terms mapping source -> target (if code identifier, API, acronym, or brand should stay untranslated, set target equal to source and keepOriginal: true). Exclude trivial everyday words.',
    'Return ONLY a valid JSON object: {"expertId":"...","domainBadge":"...","confidence":0.92,"globalSummary":"...","styleRegister":"...","detectedSourceLang":"...","glossary":[{"source":"...","target":"...","keepOriginal":false}]}',
  ].join('\n');

  const userLines: string[] = [];
  if (skeleton.url) {
    userLines.push(`URL: ${skeleton.url.slice(0, 180)}`);
  }
  if (skeleton.title) {
    userLines.push(`TITLE: ${skeleton.title.slice(0, 180)}`);
  }
  if (skeleton.channelName) {
    userLines.push(`AUTHOR_OR_CHANNEL: ${skeleton.channelName.slice(0, 80)}`);
  }
  const desc = (skeleton.description || skeleton.metaDescription || '').trim();
  if (desc) {
    userLines.push(`DESCRIPTION: ${desc.slice(0, 260)}`);
  }
  if (skeleton.headings && skeleton.headings.length > 0) {
    userLines.push(`HEADINGS: ${skeleton.headings.slice(0, 14).join(' | ').slice(0, 320)}`);
  }
  if (skeleton.sampleText) {
    userLines.push(`CONTENT_SAMPLE:\n${skeleton.sampleText.slice(0, 1500)}`);
  }
  const terms = (skeleton.candidateTerms ?? []).slice(0, 22);
  if (terms.length > 0) {
    userLines.push(`CANDIDATE_TERMS: ${JSON.stringify(terms)}`);
  }

  const timeoutMs = Math.max(200, options.timeoutMs ?? 8000);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new DOMException('Semantic pre-flight timeout', 'TimeoutError');
      controller.abort(err);
      reject(err);
    }, timeoutMs);

    if (options.signal) {
      onCallerAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        const err = new DOMException('Aborted', 'AbortError');
        controller.abort(err);
        reject(err);
      };
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  });

  try {
    const completeCall = (
      options.llmProvider.complete as (
        opts: Parameters<LlmProvider['complete']>[0] & { timeoutMs?: number },
      ) => ReturnType<LlmProvider['complete']>
    )({
      model: options.model,
      messages: [
        { role: 'system', content: systemPrompt, cacheable: true },
        { role: 'user', content: userLines.join('\n') },
      ],
      temperature: 0.1,
      maxTokens: 480,
      jsonMode: options.supportsJsonMode ?? true,
      signal: controller.signal,
      timeoutMs,
    });

    const response = await Promise.race([completeCall, timeoutPromise]);
    if (response.usage) {
      options.onUsage?.(response.usage);
    }
    const parsed = parsePreFlightDigestResponse(response.text, fallback, options);
    return parsed ?? fallback;
  } catch {
    return fallback;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (options.signal && onCallerAbort) {
      options.signal.removeEventListener('abort', onCallerAbort);
    }
  }
}
