// 纯文本 TXT 字幕导出器

import type { SubtitleCue, SubtitleExportContent } from '../../shared/types';
import { formatCueLines } from './shared';

export function exportToTxt(
  cues: ReadonlyArray<SubtitleCue>,
  content: SubtitleExportContent = 'bilingual-trans-top',
  options: { includeTimestamps?: boolean } = {},
): string {
  const blocks: string[] = [];
  for (const cue of cues) {
    const lines = formatCueLines(cue, content);
    if (lines.length === 0) continue;
    if (options.includeTimestamps) {
      const totalSec = Math.floor(Math.max(0, cue.startMs) / 1000);
      const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
      const ss = String(totalSec % 60).padStart(2, '0');
      blocks.push(`[${mm}:${ss}] ${lines.join('\n')}`);
    } else {
      blocks.push(lines.join('\n'));
    }
  }
  const sep =
    content === 'bilingual-trans-top' || content === 'bilingual-orig-top' ? '\n\n' : '\n';
  return blocks.join(sep) + (blocks.length > 0 ? '\n' : '');
}
