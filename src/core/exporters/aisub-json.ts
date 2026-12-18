// SubFlow 原生完整备份格式 .aisub.json（含词级时间戳、多语译文层与术语表）

import { AISUB_FORMAT_ID, SCHEMA_VERSION } from '../../shared/constants';
import type {
  AisubJsonDocument,
  GlossaryItem,
  SegmentedCue,
  SubtitleTrack,
  TranslationLayer,
  VideoGlossary,
  VideoSummary,
} from '../../shared/types';

export function exportToAisubJson(params: {
  track: SubtitleTrack;
  translations?: ReadonlyArray<TranslationLayer>;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | null;
  summary?: VideoSummary | null;
}): string {
  const doc: AisubJsonDocument = {
    format: AISUB_FORMAT_ID,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    track: params.track,
    translations: params.translations ? [...params.translations] : [],
    ...(params.glossary && params.glossary.length > 0 ? { glossary: [...params.glossary] } : {}),
    ...(params.videoGlossary && params.videoGlossary.entries.length > 0
      ? { videoGlossary: params.videoGlossary }
      : {}),
    ...(params.summary ? { summary: params.summary } : {}),
  };
  return JSON.stringify(doc, null, 2);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidCue(v: unknown): v is SegmentedCue {
  if (!isObj(v)) return false;
  return (
    typeof v.id === 'string' &&
    typeof v.startMs === 'number' &&
    Number.isFinite(v.startMs) &&
    typeof v.endMs === 'number' &&
    Number.isFinite(v.endMs) &&
    typeof v.text === 'string'
  );
}

export interface AisubImportResult {
  ok: true;
  document: AisubJsonDocument;
}

export interface AisubImportError {
  ok: false;
  error: string;
}

/** 解析并严格校验 .aisub.json 备份文档 */
export function parseAisubJson(rawText: string): AisubImportResult | AisubImportError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : 'parse failed'}`,
    };
  }

  if (!isObj(parsed)) {
    return { ok: false, error: 'Root document must be a JSON object.' };
  }
  if (parsed.format !== AISUB_FORMAT_ID) {
    return { ok: false, error: `Unsupported format: expected "${AISUB_FORMAT_ID}".` };
  }
  if (typeof parsed.schemaVersion !== 'number' || parsed.schemaVersion > SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported schemaVersion: ${String(parsed.schemaVersion)}.`,
    };
  }

  const track = parsed.track;
  if (
    !isObj(track) ||
    typeof track.baseKey !== 'string' ||
    typeof track.videoKey !== 'string' ||
    typeof track.platform !== 'string' ||
    typeof track.sourceLang !== 'string' ||
    !Array.isArray(track.cues)
  ) {
    return { ok: false, error: 'Invalid or incomplete "track" field.' };
  }

  const validCues: SegmentedCue[] = [];
  for (let i = 0; i < track.cues.length; i++) {
    const rawCue = track.cues[i];
    if (!isValidCue(rawCue)) {
      return { ok: false, error: `Invalid cue at index ${i}.` };
    }
    validCues.push({
      ...rawCue,
      index: i,
      rawText: typeof rawCue.rawText === 'string' ? rawCue.rawText : rawCue.text,
      timingPrecision: rawCue.timingPrecision ?? 'cue',
      stability: rawCue.stability ?? 'finalized',
      segmentedBy: rawCue.segmentedBy ?? 'native',
    });
  }

  const now = Date.now();
  const normalizedTrack: SubtitleTrack = {
    ...(track as unknown as SubtitleTrack),
    cues: validCues,
    coveredRanges: Array.isArray(track.coveredRanges)
      ? (track.coveredRanges as SubtitleTrack['coveredRanges'])
      : validCues.length > 0
        ? [[validCues[0].startMs, validCues[validCues.length - 1].endMs]]
        : [],
    isComplete: typeof track.isComplete === 'boolean' ? track.isComplete : true,
    createdAt: typeof track.createdAt === 'number' ? track.createdAt : now,
    updatedAt: typeof track.updatedAt === 'number' ? track.updatedAt : now,
    lastAccessedAt: now,
  };

  const translations: TranslationLayer[] = [];
  if (Array.isArray(parsed.translations)) {
    for (const layer of parsed.translations) {
      if (
        isObj(layer) &&
        typeof layer.translationKey === 'string' &&
        typeof layer.baseKey === 'string' &&
        typeof layer.targetLang === 'string' &&
        isObj(layer.entries)
      ) {
        translations.push({
          ...(layer as unknown as TranslationLayer),
          completedBatches: Array.isArray(layer.completedBatches) ? layer.completedBatches : [],
          updatedAt: typeof layer.updatedAt === 'number' ? layer.updatedAt : now,
          lastAccessedAt: now,
        });
      }
    }
  }

  const glossary: GlossaryItem[] | undefined = Array.isArray(parsed.glossary)
    ? parsed.glossary.filter(
        (g): g is GlossaryItem =>
          isObj(g) && typeof g.source === 'string' && typeof g.target === 'string',
      )
    : undefined;

  return {
    ok: true,
    document: {
      format: AISUB_FORMAT_ID,
      schemaVersion: parsed.schemaVersion,
      exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
      track: normalizedTrack,
      translations,
      ...(glossary ? { glossary } : {}),
    },
  };
}
