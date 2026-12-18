// WebVTT 字幕导出器

import type {
  ExtensionSettings,
  SubtitleCue,
  SubtitleExportContent,
} from '../../shared/types';
import { formatCueLines } from './shared';

export interface VttExportOptions {
  display?: Partial<ExtensionSettings['display']>;
  stripTrailingPeriod?: boolean;
}

export function formatVttTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')}.` +
    `${String(millis).padStart(3, '0')}`
  );
}

export function exportToVtt(
  cues: ReadonlyArray<SubtitleCue>,
  content: SubtitleExportContent = 'bilingual-trans-top',
  options: VttExportOptions = {},
): string {
  const stripTrailingPeriod =
    options.stripTrailingPeriod ?? options.display?.stripTrailingPeriod !== false;
  const blocks: string[] = ['WEBVTT'];
  for (const cue of cues) {
    const lines = formatCueLines(cue, content, { stripTrailingPeriod });
    if (lines.length === 0) continue;
    blocks.push(
      `${formatVttTimestamp(cue.startMs)} --> ${formatVttTimestamp(cue.endMs)}\n${lines.join('\n')}`,
    );
  }
  return blocks.join('\n\n') + '\n';
}
