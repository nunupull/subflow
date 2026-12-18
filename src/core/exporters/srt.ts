// SRT 字幕导出器（支持双语译上/原上、仅译文、仅原文）

import type {
  ExtensionSettings,
  SubtitleCue,
  SubtitleExportContent,
} from '../../shared/types';
import { formatCueLines } from './shared';

export interface SrtExportOptions {
  display?: Partial<ExtensionSettings['display']>;
  stripTrailingPeriod?: boolean;
}

export function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}

export function exportToSrt(
  cues: ReadonlyArray<SubtitleCue>,
  content: SubtitleExportContent = 'bilingual-trans-top',
  options: SrtExportOptions = {},
): string {
  const stripTrailingPeriod =
    options.stripTrailingPeriod ?? options.display?.stripTrailingPeriod !== false;
  const blocks: string[] = [];
  let seq = 1;
  for (const cue of cues) {
    const lines = formatCueLines(cue, content, { stripTrailingPeriod });
    if (lines.length === 0) continue;
    blocks.push(
      `${seq}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n${lines.join('\n')}`,
    );
    seq++;
  }
  return blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}
