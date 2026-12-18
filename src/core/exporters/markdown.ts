// ============================================================
// SubFlow AI 字幕 v1.0 — 结构化 Markdown 学习笔记导出器
// 包含：YAML Frontmatter、标题头、AI 核心要点 TL;DR、可跳转章节大纲、
// 术语对照表（Markdown GFM 表格）与带 [mm:ss] 时间戳的双语正文
// ============================================================

import type {
  GlossaryEntry,
  GlossaryItem,
  SubtitleCue,
  SubtitleExportContent,
  VideoGlossary,
  VideoSummary,
} from '../../shared/types';
import { mergeGlossaries } from '../intelligence/auto-glossary';
import { formatMmSs } from '../intelligence/summarizer';

export interface MarkdownExportOptions {
  content?: SubtitleExportContent;
  title?: string;
  videoKey?: string;
  sourceLang?: string;
  targetLang?: string;
  summary?: VideoSummary | null;
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry> | null;
  glossary?: ReadonlyArray<GlossaryItem>;
  exportedAt?: string;
}

function escapeYamlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ').trim()}"`;
}

function escapeMdTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function exportToMarkdown(
  cues: ReadonlyArray<SubtitleCue>,
  options: MarkdownExportOptions = {},
): string {
  const content = options.content ?? 'bilingual-trans-top';
  const title = (options.title ?? 'SubFlow AI 视频学习笔记').trim() || 'SubFlow AI 视频学习笔记';
  const exportedIso = options.exportedAt ?? new Date().toISOString();
  const summary = options.summary ?? null;

  // 合并视频术语表（含未填译文的候选词亦可在笔记中展示）与全局术语表
  const vg = options.videoGlossary;
  const rawVideoEntries: ReadonlyArray<GlossaryEntry> = Array.isArray(vg)
    ? vg
    : vg && 'videoKey' in vg && Array.isArray(vg.entries)
      ? vg.entries
      : [];
  const mergedTranslated = mergeGlossaries(options.glossary, rawVideoEntries);
  const tableEntries: Array<{ source: string; target: string; note: string }> = [];
  const seenTerms = new Set<string>();

  for (const item of mergedTranslated) {
    const key = item.source.trim().toLowerCase();
    if (!key || seenTerms.has(key)) continue;
    seenTerms.add(key);
    tableEntries.push({
      source: item.source.trim(),
      target: item.keepOriginal ? item.source.trim() : item.target.trim(),
      note: item.note?.trim() ?? '',
    });
  }
  for (const raw of rawVideoEntries) {
    const key = raw.source.trim().toLowerCase();
    if (!key || seenTerms.has(key)) continue;
    seenTerms.add(key);
    tableEntries.push({
      source: raw.source.trim(),
      target: raw.target.trim() || '—',
      note: raw.note?.trim() ?? '',
    });
  }

  const lines: string[] = [];

  // 1. YAML Frontmatter
  lines.push('---');
  lines.push(`title: ${escapeYamlString(title)}`);
  if (options.videoKey) lines.push(`video_key: ${escapeYamlString(options.videoKey)}`);
  if (options.sourceLang) lines.push(`source_lang: ${escapeYamlString(options.sourceLang)}`);
  if (options.targetLang) lines.push(`target_lang: ${escapeYamlString(options.targetLang)}`);
  lines.push(`cues: ${cues.length}`);
  lines.push(`exported_at: ${escapeYamlString(exportedIso)}`);
  if (summary && summary.keywords.length > 0) {
    lines.push(`tags: [${summary.keywords.map(escapeYamlString).join(', ')}]`);
  }
  lines.push('generator: "SubFlow AI Subtitle v1.0"');
  lines.push('---');
  lines.push('');

  // 2. 标题头
  lines.push(`# ${title}`);
  lines.push('');
  const metaBadges: string[] = [`共 ${cues.length} 句`];
  if (cues.length > 0) {
    metaBadges.push(`时长 ${formatMmSs(cues[cues.length - 1].endMs)}`);
  }
  if (options.sourceLang || options.targetLang) {
    metaBadges.push(`${options.sourceLang ?? 'auto'} → ${options.targetLang ?? 'zh-CN'}`);
  }
  lines.push(`> ${metaBadges.join(' · ')}`);
  lines.push('');

  // 3. AI 核心要点与章节大纲
  if (summary && (summary.tldr.length > 0 || summary.chapters.length > 0 || summary.keywords.length > 0)) {
    if (summary.tldr.length > 0) {
      lines.push('## 核心要点 (TL;DR)');
      lines.push('');
      for (const point of summary.tldr) {
        lines.push(`- ${point.trim()}`);
      }
      if (summary.keywords.length > 0) {
        lines.push('');
        lines.push(`**关键词**：${summary.keywords.map((k) => `\`${k.trim()}\``).join(' · ')}`);
      }
      lines.push('');
    }

    if (summary.chapters.length > 0) {
      lines.push('## 章节时间轴 (Chapters)');
      lines.push('');
      for (const ch of summary.chapters) {
        const ts = formatMmSs(ch.startMs);
        const desc = ch.summary?.trim() ? ` — ${ch.summary.trim()}` : '';
        lines.push(`- \`[${ts}]\` **${ch.title.trim()}**${desc}`);
      }
      lines.push('');
    }
  }

  // 4. 术语表 Markdown 表格
  if (tableEntries.length > 0) {
    lines.push('## 术语对照表 (Glossary)');
    lines.push('');
    lines.push('| 原词 (Source) | 译名 (Target) | 备注 (Note) |');
    lines.push('| :--- | :--- | :--- |');
    for (const entry of tableEntries) {
      lines.push(
        `| ${escapeMdTableCell(entry.source)} | ${escapeMdTableCell(entry.target || '—')} | ${escapeMdTableCell(entry.note || '—')} |`,
      );
    }
    lines.push('');
  }

  // 5. 双语带时间戳正文
  lines.push('## 字幕正文 (Transcript)');
  lines.push('');

  for (const cue of cues) {
    const orig = cue.text.trim();
    const trans = (cue.translation ?? '').trim();
    if (!orig && !trans) continue;

    const ts = `[${formatMmSs(cue.startMs)}]`;
    const speakerPrefix = cue.speaker ? `**${cue.speaker}**: ` : '';

    switch (content) {
      case 'original-only': {
        if (!orig) continue;
        lines.push(`- \`${ts}\` ${speakerPrefix}${orig}`);
        break;
      }
      case 'translation-only': {
        const line = trans || orig;
        if (!line) continue;
        lines.push(`- \`${ts}\` ${speakerPrefix}${line}`);
        break;
      }
      case 'bilingual-orig-top': {
        if (orig && trans) {
          lines.push(`- \`${ts}\` ${speakerPrefix}${orig}  `);
          lines.push(`  ${trans}`);
        } else {
          lines.push(`- \`${ts}\` ${speakerPrefix}${orig || trans}`);
        }
        break;
      }
      case 'bilingual-trans-top':
      default: {
        if (trans && orig) {
          lines.push(`- \`${ts}\` ${speakerPrefix}**${trans}**  `);
          lines.push(`  ${orig}`);
        } else {
          lines.push(`- \`${ts}\` ${speakerPrefix}${trans || orig}`);
        }
        break;
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}
