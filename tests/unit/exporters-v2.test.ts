import { describe, expect, it } from 'vitest';
import type { SubtitleCue, VideoGlossary, VideoSummary } from '@/shared/types';
import {
  exportSubtitles,
  exportToAss,
  exportToMarkdown,
  formatAssTimestamp,
  hexToAssColor,
} from '@/core/exporters';

const SAMPLE_CUES: SubtitleCue[] = [
  {
    id: 'cue-1',
    index: 0,
    startMs: 500,
    endMs: 3200,
    rawText: 'Welcome back to our subtitle deep dive.',
    text: 'Welcome back to our subtitle deep dive.',
    translation: '欢迎回到我们的字幕技术深度解析。',
    speaker: 'S0',
    status: 'finalized',
    translationStatus: 'done',
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  },
  {
    id: 'cue-2',
    index: 1,
    startMs: 4100,
    endMs: 6800,
    rawText: 'Your original timing stays fully intact.',
    text: 'Your original timing stays fully intact.',
    translation: '原始时间轴始终保持完整无损。',
    speaker: 'S1',
    status: 'finalized',
    translationStatus: 'done',
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  },
];

describe('ASS flagship exporter (.ass)', () => {
  it('converts #RRGGBB + opacity to exact ASS &HAABBGGRR byte order and carries centiseconds cleanly', () => {
    // #F8FAFC (R=F8, G=FA, B=FC), opacity=1 -> alpha=00 -> &H00FCFAF8
    expect(hexToAssColor('#F8FAFC', 1)).toBe('&H00FCFAF8');
    // #090B10 (R=09, G=0B, B=10), opacity=0.72 -> alpha=round(0.28*255)=71=0x47 -> &H47100B09
    expect(hexToAssColor('#090B10', 0.72)).toBe('&H47100B09');
    // Pure red #FF0000 fully transparent (opacity=0) -> &HFF0000FF
    expect(hexToAssColor('#FF0000', 0)).toBe('&HFF0000FF');

    expect(formatAssTimestamp(500)).toBe('0:00:00.50');
    // 999ms rounds to 100cs -> must carry to 0:00:01.00 (never .100!)
    expect(formatAssTimestamp(999)).toBe('0:00:01.00');
    expect(formatAssTimestamp(3_723_450)).toBe('1:02:03.45');
  });

  it('maps capsule/external-bar presets to BorderStyle=3 and cinema outline to BorderStyle=1', () => {
    const capsuleAss = exportToAss(SAMPLE_CUES, {
      title: 'SubFlow Demo',
      content: 'bilingual-trans-top',
      display: {
        preset: 'capsule',
        primaryColor: '#F8FAFC',
        secondaryColor: '#CBD5E1',
        backgroundColor: '#090B10',
        backgroundOpacity: 0.72,
        showSpeakerLabel: true,
      },
    });

    expect(capsuleAss).toContain('[Script Info]');
    expect(capsuleAss).toContain('PlayResX: 1920');
    expect(capsuleAss).toContain('PlayResY: 1080');
    expect(capsuleAss).toContain('[V4+ Styles]');
    expect(capsuleAss).toContain('&H00FCFAF8');
    expect(capsuleAss).toContain('&H47100B09');
    // BorderStyle=3 opaque box
    expect(capsuleAss).toMatch(/Style: Primary,[^,\n]+,\d+,&H00FCFAF8,[^,\n]+,&H47100B09,&H47100B09,0,0,0,0,100,100,0,0,3,/);
    expect(capsuleAss).toContain(
      'Dialogue: 0,0:00:00.50,0:00:03.20,Primary,S0,0,0,0,,[S0] 欢迎回到我们的字幕技术深度解析\\N{\\rSecondary}Welcome back to our subtitle deep dive',
    );

    const outlineAss = exportToAss(SAMPLE_CUES, {
      content: 'bilingual-orig-top',
      display: {
        preset: 'outline',
        backgroundOpacity: 0,
        textShadow: true,
        showSpeakerLabel: false,
      },
    });
    // BorderStyle=1 outline + shadow
    expect(outlineAss).toMatch(/Style: Primary,[^\n]+,100,100,0,0,1,2\.4,1\.4,2,/);
    expect(outlineAss).toContain(
      'Welcome back to our subtitle deep dive\\N{\\rSecondary}欢迎回到我们的字幕技术深度解析',
    );

    const payload = exportSubtitles({
      format: 'ass',
      content: 'bilingual-trans-top',
      cues: SAMPLE_CUES,
      title: 'Lecture 01: Alignment',
    });
    expect(payload.filename).toBe('Lecture 01 Alignment.ass');
    expect(payload.mimeType).toContain('text/x-ssa');
  });
});

describe('Markdown structured study note exporter (.md)', () => {
  it('renders YAML frontmatter, TL;DR, chapter timeline, glossary table, and bilingual cues', () => {
    const summary: VideoSummary = {
      videoKey: 'youtube:demo123:main',
      tldr: ['使用 Myers Diff 将 AI 断句映射回原始词级时间轴。'],
      chapters: [
        {
          id: 'ch-1',
          cueId: 'cue-1',
          startMs: 500,
          title: '字幕技术痛点与导言',
          summary: '介绍自动字幕常见断行问题',
        },
        {
          id: 'ch-2',
          cueId: 'cue-2',
          startMs: 4100,
          title: '零漂移时间轴保障',
          summary: '解释原始时间戳不可变原则',
        },
      ],
      keywords: ['SubFlow', 'Myers Diff'],
      model: 'deepseek-flash',
      generatedBy: 'llm',
      createdAt: 1700000000000,
    };

    const videoGlossary: VideoGlossary = {
      videoKey: 'youtube:demo123:main',
      entries: [
        { source: 'SubFlow', target: 'SubFlow 字幕工作流', note: '核心产品 | MV3' },
      ],
      updatedAt: 1700000000000,
    };

    const md = exportToMarkdown(SAMPLE_CUES, {
      title: 'SubFlow 技术讲座',
      videoKey: 'youtube:demo123:main',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      content: 'bilingual-trans-top',
      summary,
      videoGlossary,
      exportedAt: '2026-12-18T00:00:00.000Z',
    });

    expect(md).toContain('title: "SubFlow 技术讲座"');
    expect(md).toContain('## 核心要点 (TL;DR)');
    expect(md).toContain('`SubFlow` · `Myers Diff`');
    expect(md).toContain('## 章节时间轴 (Chapters)');
    expect(md).toContain('`[00:04]` **零漂移时间轴保障** — 解释原始时间戳不可变原则');
    expect(md).toContain('## 术语对照表 (Glossary)');
    // Escaped pipe inside note cell
    expect(md).toContain('| SubFlow | SubFlow 字幕工作流 | 核心产品 \\| MV3 |');
    expect(md).toContain('## 字幕正文 (Transcript)');
    expect(md).toContain('- `[00:00]` **S0**: **欢迎回到我们的字幕技术深度解析。**');
    expect(md).toContain('  Welcome back to our subtitle deep dive.');

    const payload = exportSubtitles({
      format: 'md',
      content: 'bilingual-trans-top',
      cues: SAMPLE_CUES,
      summary,
      videoGlossary,
      title: 'SubFlow Notes',
    });
    expect(payload.filename).toBe('SubFlow Notes.md');
    expect(payload.mimeType).toContain('text/markdown');
  });
});
