import { toUiCueStatus } from '../../shared/constants';
import type {
  ExtensionSettings,
  SegmentedCue,
  SubtitleCue,
  SubtitleExportContent,
  TranslationEntry,
} from '../../shared/types';
import { stripTrailingSentencePeriod } from '../utils/text';

export interface FormatCueLinesOptions {
  /** 是否剥离每句末尾句号（默认 false，由各导出器按 display?.stripTrailingPeriod !== false 传入） */
  stripTrailingPeriod?: boolean;
  display?: Partial<ExtensionSettings['display']>;
}

export function formatCueLines(
  cue: Pick<SubtitleCue, 'text' | 'translation' | 'speaker'>,
  content: SubtitleExportContent,
  options?: FormatCueLinesOptions,
): string[] {
  const shouldStrip =
    options?.stripTrailingPeriod ??
    (options?.display !== undefined ? options.display.stripTrailingPeriod !== false : false);
  const rawOrig = cue.text.trim();
  const rawTrans = (cue.translation ?? '').trim();
  const orig = shouldStrip ? stripTrailingSentencePeriod(rawOrig) : rawOrig;
  const trans = shouldStrip ? stripTrailingSentencePeriod(rawTrans) : rawTrans;

  switch (content) {
    case 'original-only':
      return orig ? [orig] : [];
    case 'translation-only':
      return trans ? [trans] : orig ? [orig] : [];
    case 'bilingual-orig-top':
      return [orig, trans].filter(Boolean);
    case 'bilingual-trans-top':
    default:
      return [trans, orig].filter(Boolean);
  }
}

/** 将源语言基底 cues 与独立译文层 entries 合并为渲染/导出用 SubtitleCue[] */
export function mergeCuesWithTranslations(
  cues: ReadonlyArray<SegmentedCue>,
  entries?: Record<string, TranslationEntry>,
): SubtitleCue[] {
  return cues.map((cue) => {
    const entry = entries?.[cue.id];
    const hasTrans = Boolean(entry && entry.status === 'done' && entry.text.trim());
    return {
      ...cue,
      status: toUiCueStatus(cue.stability),
      ...(hasTrans ? { translation: entry!.text } : {}),
      translationStatus: !entry ? 'none' : entry.status,
    };
  });
}

export function sanitizeExportFilename(title: string | undefined, ext: string): string {
  const base = (title || 'subtitles')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${base || 'subtitles'}.${ext}`;
}
