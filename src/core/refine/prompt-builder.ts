// ============================================================
// SubFlow v2.0 — 100% 字节级恒定前缀缓存（Prefix Prompt Caching）组装器
// 严格遵循 Golden Prefix Invariance Rule：
//   messages[0] (system, cacheable: true) = 100% 静态不变前缀：
//     [Core Contract + Active AI Expert Persona
//      + Global Context Summary + Mandatory Locked Terminology]
//   messages[1] (user) = 每批次动态滑窗：
//     [Read-Only Preceding Context + JSON ID-Map Target Batch + Read-Only Upcoming Lookahead]
// 零 DOM / 零 chrome.* 依赖
// ============================================================

import { TARGET_LANGUAGES, normalizeLanguageCode } from '../../shared/constants';
import type {
  AiExpertId,
  CustomAiExpert,
  GlossaryEntry,
  GlossaryItem,
  LlmMessage,
  SemanticDigest,
  TranslationStyle,
  VideoGlossary,
} from '../../shared/types';
import { mergeGlossaries } from '../intelligence/auto-glossary';
import { type ResolvedAiExpert, resolveAiExpert } from './experts';

export type RefineSurface = 'subtitle';

export interface RefineContextPair {
  source: string;
  target?: string;
  translation?: string;
}

export interface BuildRefineSystemPromptParams {
  sourceLang?: string;
  targetLang: string;
  surface?: RefineSurface;
  style?: TranslationStyle;
  title?: string;
  description?: string;
  url?: string;
  refineEnabled?: boolean;
  expertId?: AiExpertId;
  customExperts?: ReadonlyArray<CustomAiExpert>;
  resolvedAutoExpertId?: string;
  digest?: SemanticDigest;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>;
  customPromptHint?: string;
}

export interface BuildRefineUserPromptParams {
  payload: Record<string, string>;
  precedingContext?: ReadonlyArray<RefineContextPair>;
  lookaheadContext?: ReadonlyArray<string>;
}

function describeLanguage(code: string): string {
  const norm = normalizeLanguageCode(code);
  const found = TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === norm.toLowerCase());
  return found ? `${found.nativeLabel} (${found.code})` : code;
}

function describeStyleHint(style: TranslationStyle | undefined): string {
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

function extractDomainHost(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function combineLockedGlossaries(params: BuildRefineSystemPromptParams): GlossaryItem[] {
  const refineEnabled = params.refineEnabled ?? true;
  const digestEntries: GlossaryEntry[] =
    refineEnabled && params.digest?.glossary ? [...params.digest.glossary] : [];
  const videoEntries: ReadonlyArray<GlossaryEntry> = Array.isArray(params.videoGlossary)
    ? params.videoGlossary
    : (params.videoGlossary as VideoGlossary | undefined)?.entries ?? [];

  // 用户置顶视频术语优先 -> Pre-Flight 自动锁定术语 -> 全局自定义术语
  const combinedVideoEntries: GlossaryEntry[] = [];
  for (const e of videoEntries) {
    if (e.pinned) combinedVideoEntries.push(e);
  }
  for (const e of digestEntries) {
    combinedVideoEntries.push(e);
  }
  for (const e of videoEntries) {
    if (!e.pinned) combinedVideoEntries.push(e);
  }

  return mergeGlossaries(params.glossary, combinedVideoEntries);
}

/**
 * 构建在整篇文档/全片视频所有批次间 **100% 字节级恒定** 的可缓存 System Prompt
 */
export function buildRefineSystemPrompt(params: BuildRefineSystemPromptParams): {
  systemPrompt: string;
  resolvedExpert: ResolvedAiExpert;
} {
  const refineEnabled = params.refineEnabled ?? true;
  const autoTargetId = params.digest?.expertId || params.resolvedAutoExpertId;
  const resolvedExpert = resolveAiExpert(
    params.expertId ?? 'auto',
    params.customExperts,
    autoTargetId,
  );

  const lines: string[] = [
    `You are an expert video subtitle translator translating into ${describeLanguage(params.targetLang)}.`,
    describeStyleHint(params.style),
    '',
    'CORE TRANSLATION CONTRACT:',
    '1. STRICT 1:1 SEMANTIC BOUNDARY: Each numbered key MUST translate ONLY the words and meaning inside that exact source item. NEVER pull forward, delay, or borrow words from `PREVIOUS CONTEXT` or `UPCOMING CONTEXT` into current output lines.',
    '2. `PREVIOUS CONTEXT` and `UPCOMING CONTEXT` are strictly read-only reference for resolving pronouns, tone, and terminology consistency.',
    '3. Preserve the EXACT string keys (e.g. "1", "2"). NEVER merge keys, skip keys, add extra keys, or include timestamps.',
    '4. Keep each translation natural and concise for comfortable subtitle reading.',
    '5. Output ONLY a valid flat JSON object mapping each key to its translated string. No markdown fences, no commentary.',
    '',
    `ACTIVE AI EXPERT PERSONA [${resolvedExpert.name} (${resolvedExpert.badge})]:`,
    resolvedExpert.subtitleSystemRules,
  ];

  if (params.customPromptHint?.trim()) {
    lines.push(`Custom translation guidance: ${params.customPromptHint.trim().slice(0, 500)}`);
  }

  // Global Context Summary ({{imt_title}} + {{imt_theme}})
  const host = extractDomainHost(params.url);
  const title = params.title?.trim();
  const globalSummary = refineEnabled
    ? params.digest?.globalSummary?.trim() || params.description?.trim().slice(0, 400)
    : params.description?.trim().slice(0, 300);
  const styleRegister = refineEnabled ? params.digest?.styleRegister?.trim() : undefined;

  if (title || host || globalSummary || styleRegister) {
    lines.push('', 'GLOBAL CONTEXT SUMMARY:');
    if (title) {
      lines.push(`- Title: 《${title.slice(0, 200)}》`);
    }
    if (host) {
      lines.push(`- Source Domain: ${host}`);
    }
    if (globalSummary) {
      lines.push(`- Global Theme & Context: ${globalSummary}`);
    }
    if (styleRegister && styleRegister !== resolvedExpert.subtitleSystemRules) {
      lines.push(`- Style & Register: ${styleRegister}`);
    }
  }

  // Mandatory Locked Terminology ({{imt_terms}})
  const lockedGlossary = combineLockedGlossaries(params);
  if (lockedGlossary.length > 0) {
    lines.push(
      '',
      'MANDATORY LOCKED TERMINOLOGY (follow strictly across all batches; when source => target has identical source and target, keep the exact original term unchanged):',
    );
    for (const item of lockedGlossary.slice(0, 50)) {
      const target = item.keepOriginal ? item.source : item.target;
      const note = item.note ? ` (${item.note})` : '';
      lines.push(`- ${item.source} => ${target}${note}`);
    }
  }

  return {
    systemPrompt: lines.join('\n'),
    resolvedExpert,
  };
}

/**
 * 构建每批次动态滑动上下文的 User Prompt（不影响 messages[0] 前缀缓存！）
 */
export function buildRefineUserPrompt(params: BuildRefineUserPromptParams): string {
  const parts: string[] = [];

  if (params.precedingContext && params.precedingContext.length > 0) {
    const ctxLines = params.precedingContext.map((p) => {
      const trn = (p.target ?? p.translation ?? '').trim();
      return trn ? `- ${p.source} => ${trn}` : `- ${p.source}`;
    });
    parts.push(
      `PREVIOUS CONTEXT (REFERENCE ONLY — DO NOT TRANSLATE ANY WORDS FROM HERE INTO CURRENT LINES):\n${ctxLines.join('\n')}`,
    );
  }

  parts.push(`TRANSLATE THIS JSON OBJECT:\n${JSON.stringify(params.payload, null, 2)}`);

  if (params.lookaheadContext && params.lookaheadContext.length > 0) {
    const upcomingLines = params.lookaheadContext
      .map((u) => u.trim())
      .filter(Boolean)
      .map((u) => `- ${u}`);
    if (upcomingLines.length > 0) {
      parts.push(
        `UPCOMING CONTEXT (REFERENCE ONLY — DO NOT TRANSLATE ANY WORDS FROM HERE INTO CURRENT LINES):\n${upcomingLines.join('\n')}`,
      );
    }
  }

  return parts.join('\n\n');
}

export function buildRefineBatchMessages(
  systemParams: BuildRefineSystemPromptParams,
  userParams: BuildRefineUserPromptParams,
): {
  messages: LlmMessage[];
  resolvedExpert: ResolvedAiExpert;
} {
  const { systemPrompt, resolvedExpert } = buildRefineSystemPrompt(systemParams);
  const userPrompt = buildRefineUserPrompt(userParams);
  return {
    messages: [
      { role: 'system', content: systemPrompt, cacheable: true },
      { role: 'user', content: userPrompt },
    ],
    resolvedExpert,
  };
}
