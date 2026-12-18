export * from './aisub-json';
export * from './ass';
export * from './markdown';
export * from './shared';
export * from './srt';
export * from './txt';
export * from './vtt';

import type {
  ExportedSubtitlePayload,
  ExtensionSettings,
  GlossaryItem,
  SubtitleCue,
  SubtitleExportContent,
  SubtitleExportFormat,
  SubtitleTrack,
  TranslationLayer,
  VideoGlossary,
  VideoSummary,
} from '../../shared/types';
import { exportToAisubJson } from './aisub-json';
import { exportToAss } from './ass';
import { exportToMarkdown } from './markdown';
import { mergeCuesWithTranslations, sanitizeExportFilename } from './shared';
import { exportToSrt } from './srt';
import { exportToTxt } from './txt';
import { exportToVtt } from './vtt';

export function exportSubtitles(params: {
  format: SubtitleExportFormat;
  content: SubtitleExportContent;
  track?: SubtitleTrack;
  cues?: ReadonlyArray<SubtitleCue>;
  translations?: ReadonlyArray<TranslationLayer>;
  activeTranslation?: TranslationLayer;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | null;
  summary?: VideoSummary | null;
  display?: Partial<ExtensionSettings['display']>;
  title?: string;
}): ExportedSubtitlePayload {
  const title = params.title ?? params.track?.title;
  const resolvedCues: ReadonlyArray<SubtitleCue> =
    params.cues ??
    (params.track
      ? mergeCuesWithTranslations(params.track.cues, params.activeTranslation?.entries)
      : []);

  switch (params.format) {
    case 'srt':
      return {
        format: 'srt',
        filename: sanitizeExportFilename(title, 'srt'),
        mimeType: 'application/x-subrip;charset=utf-8',
        content: exportToSrt(resolvedCues, params.content),
      };
    case 'vtt':
      return {
        format: 'vtt',
        filename: sanitizeExportFilename(title, 'vtt'),
        mimeType: 'text/vtt;charset=utf-8',
        content: exportToVtt(resolvedCues, params.content),
      };
    case 'txt':
      return {
        format: 'txt',
        filename: sanitizeExportFilename(title, 'txt'),
        mimeType: 'text/plain;charset=utf-8',
        content: exportToTxt(resolvedCues, params.content),
      };
    case 'ass':
      return {
        format: 'ass',
        filename: sanitizeExportFilename(title, 'ass'),
        mimeType: 'text/x-ssa;charset=utf-8',
        content: exportToAss(resolvedCues, {
          content: params.content,
          title,
          display: params.display,
        }),
      };
    case 'md':
      return {
        format: 'md',
        filename: sanitizeExportFilename(title, 'md'),
        mimeType: 'text/markdown;charset=utf-8',
        content: exportToMarkdown(resolvedCues, {
          content: params.content,
          title,
          videoKey: params.track?.videoKey,
          sourceLang: params.track?.sourceLang,
          targetLang: params.activeTranslation?.targetLang,
          summary: params.summary,
          videoGlossary: params.videoGlossary,
          glossary: params.glossary,
        }),
      };
    case 'aisub-json': {
      if (!params.track) {
        throw new Error('Cannot export .aisub.json without a SubtitleTrack.');
      }
      return {
        format: 'aisub-json',
        filename: sanitizeExportFilename(title, 'aisub.json'),
        mimeType: 'application/json;charset=utf-8',
        content: exportToAisubJson({
          track: params.track,
          translations:
            params.translations ?? (params.activeTranslation ? [params.activeTranslation] : []),
          glossary: params.glossary,
          videoGlossary: params.videoGlossary,
          summary: params.summary,
        }),
      };
    }
  }
}
