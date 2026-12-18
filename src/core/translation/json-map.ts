// 编号 JSON ID-Map 构建、容错解析与缺行/错位/未翻译校验

import { normalizeLanguageCode } from '../../shared/constants';
import {
  containsTargetScript,
  diceSimilarity,
  sanitizeSubtitleText,
  stripReasoningBlocks,
} from '../utils/text';

export interface NumberedSlotItem {
  slotId: string;
  cueId: string;
  text: string;
}

export interface ParsedIdMapResult {
  /** slotId -> 译文 */
  translations: Record<string, string>;
  missingIds: string[];
  extraIds: string[];
  untranslatedIds: string[];
  parsedVia: 'json' | 'regex' | 'failed';
}

export interface ValidateIdMapOptions {
  sourceTexts?: Record<string, string>;
  sourceLang?: string;
  targetLang?: string;
}

/** 为一批字幕分配紧凑的 "1", "2", ... 槽位编号，降低弱模型抄错 ID 的概率 */
export function buildNumberedSlots(
  items: ReadonlyArray<{ id: string; text: string }>,
): { slots: NumberedSlotItem[]; payload: Record<string, string> } {
  const slots: NumberedSlotItem[] = [];
  const payload: Record<string, string> = {};
  for (let i = 0; i < items.length; i++) {
    const slotId = String(i + 1);
    slots.push({ slotId, cueId: items[i].id, text: items[i].text });
    payload[slotId] = items[i].text;
  }
  return { slots, payload };
}

function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const fence = /```(?:json|JSON|[a-zA-Z0-9_-]*)?\s*\n?([\s\S]*?)```/.exec(trimmed);
  return fence ? fence[1].trim() : trimmed;
}

function tryExtractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripMarkdownFence(raw);
  const candidates: string[] = [cleaned];
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(cleaned.slice(firstBracket, lastBracket + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        // 兼容 { translations: { ... } } / { items: [...] } 嵌套包装
        if (
          obj.translations &&
          typeof obj.translations === 'object' &&
          !Array.isArray(obj.translations)
        ) {
          return obj.translations as Record<string, unknown>;
        }
        if (Array.isArray(obj.translations)) {
          return arrayToRecord(obj.translations);
        }
        if (Array.isArray(obj.items)) {
          return arrayToRecord(obj.items);
        }
        return obj;
      }
      if (Array.isArray(parsed)) {
        const rec = arrayToRecord(parsed);
        if (rec) return rec;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function arrayToRecord(arr: unknown[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const item of arr) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const id = rec.id ?? rec.key ?? rec.index;
      const val = rec.text ?? rec.translation ?? rec.value;
      if (id !== undefined && typeof val === 'string') {
        out[String(id)] = val;
        count++;
      }
    }
  }
  return count > 0 ? out : null;
}

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function tryRegexFallback(raw: string): Record<string, string> {
  const cleaned = stripMarkdownFence(raw);
  const out: Record<string, string> = {};

  // 1. JSON-like "12": "..."
  const jsonPairRe = /"(\d+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = jsonPairRe.exec(cleaned)) !== null) {
    out[m[1]] = unescapeJsonString(m[2]);
  }
  if (Object.keys(out).length > 0) return out;

  // 2. XML-like <l id="12">...</l>
  const tagRe = /<l\s+id=["']?(\d+)["']?\s*>([\s\S]*?)<\/l>/gi;
  while ((m = tagRe.exec(cleaned)) !== null) {
    out[m[1]] = m[2].trim();
  }
  if (Object.keys(out).length > 0) return out;

  // 3. 编号行 [12] ...
  const lineRe = /^\s*\[(\d+)\]\s*(.+?)\s*$/gm;
  while ((m = lineRe.exec(cleaned)) !== null) {
    out[m[1]] = m[2].trim();
  }
  return out;
}

const INLINE_PLACEHOLDER_TAG_RE = /<\/?x\d+>|<v\d+\s*\/>/gi;

function isSuspectedUntranslated(
  source: string | undefined,
  translated: string,
  sourceLang?: string,
  targetLang?: string,
): boolean {
  if (!source || !targetLang) return false;
  const srcNorm = normalizeLanguageCode(sourceLang).toLowerCase().split('-')[0];
  const tgtNorm = normalizeLanguageCode(targetLang).toLowerCase().split('-')[0];
  if (!tgtNorm || tgtNorm === 'auto' || srcNorm === tgtNorm) return false;

  // 仅针对目标语与拉丁字母明显不同（如 zh/yue/ja/ko/ru/uk/ar/fa/he/th/hi/bn/el）且原文足够长的句子做未翻译检测
  const nonLatinTargets = new Set([
    'zh',
    'yue',
    'ja',
    'ko',
    'ru',
    'uk',
    'ar',
    'fa',
    'he',
    'th',
    'hi',
    'bn',
    'el',
  ]);
  if (!nonLatinTargets.has(tgtNorm)) return false;

  const cleanSource = source.replace(INLINE_PLACEHOLDER_TAG_RE, ' ').trim();
  const cleanTranslated = translated.replace(INLINE_PLACEHOLDER_TAG_RE, ' ').trim();

  const alphaOnly = cleanSource.replace(/[^a-zA-Z]/g, '');
  // 排除纯数字、极短专有名词/缩写/纯内联占位符（如 "API", "OK", "<v1/>"）
  if (alphaOnly.length < 8) return false;
  const wordCount = cleanSource.split(/\s+/).filter(Boolean).length;
  if (wordCount < 3) return false;

  if (containsTargetScript(cleanTranslated, targetLang)) return false;
  return diceSimilarity(cleanSource, cleanTranslated) >= 0.88;
}

/** 容错解析 LLM 返回的编号译文映射并校验缺失/多余/未翻译项 */
export function parseJsonIdMap(
  rawText: string,
  expectedIds: ReadonlyArray<string>,
  options: ValidateIdMapOptions = {},
): ParsedIdMapResult {
  const cleanedInput = stripReasoningBlocks(rawText);
  const expectedSet = new Set(expectedIds);
  const rawObj = tryExtractJsonObject(cleanedInput);

  let rawMap: Record<string, string> = {};
  let parsedVia: ParsedIdMapResult['parsedVia'] = 'failed';

  if (rawObj) {
    parsedVia = 'json';
    for (const [k, v] of Object.entries(rawObj)) {
      if (typeof v === 'string') {
        rawMap[k.trim()] = stripReasoningBlocks(v);
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        rawMap[k.trim()] = String(v);
      }
    }
  } else {
    rawMap = tryRegexFallback(cleanedInput);
    if (Object.keys(rawMap).length > 0) {
      parsedVia = 'regex';
    }
  }

  const translations: Record<string, string> = {};
  const extraIds: string[] = [];
  const untranslatedIds: string[] = [];

  for (const [k, rawVal] of Object.entries(rawMap)) {
    if (!expectedSet.has(k)) {
      extraIds.push(k);
      continue;
    }
    const cleaned = sanitizeSubtitleText(rawVal);
    if (!cleaned || /^[\p{P}\p{S}]+$/u.test(cleaned)) {
      continue;
    }
    const src = options.sourceTexts?.[k];
    if (isSuspectedUntranslated(src, cleaned, options.sourceLang, options.targetLang)) {
      untranslatedIds.push(k);
      continue;
    }
    translations[k] = cleaned;
  }

  const missingIds: string[] = [];
  for (const id of expectedIds) {
    if (!(id in translations)) {
      missingIds.push(id);
    }
  }

  return {
    translations,
    missingIds,
    extraIds,
    untranslatedIds,
    parsedVia,
  };
}
