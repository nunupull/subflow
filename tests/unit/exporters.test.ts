import { describe, expect, it } from 'vitest';
import type { SubtitleCue, SubtitleTrack, TranslationLayer } from '@/shared/types';
import {
  exportSubtitles,
  exportToAisubJson,
  exportToSrt,
  exportToTxt,
  exportToVtt,
  mergeCuesWithTranslations,
  parseAisubJson,
} from '@/core/exporters';

const sampleCues: SubtitleCue[] = [
  {
    id: 'c1',
    index: 0,
    startMs: 1200,
    endMs: 3450,
    rawText: 'Hello world.',
    text: 'Hello world.',
    timingPrecision: 'word',
    stability: 'finalized',
    status: 'finalized',
    segmentedBy: 'llm',
    translation: '你好，世界。',
    translationStatus: 'done',
  },
  {
    id: 'c2',
    index: 1,
    startMs: 3661005,
    endMs: 3664000,
    rawText: 'One hour later.',
    text: 'One hour later.',
    timingPrecision: 'word',
    stability: 'finalized',
    status: 'finalized',
    segmentedBy: 'llm',
    translation: '一小时后。',
    translationStatus: 'done',
  },
];

describe('exporters', () => {
  it('exports SRT in bilingual (trans-top & orig-top) and single-language modes', () => {
    const transTop = exportToSrt(sampleCues, 'bilingual-trans-top');
    expect(transTop).toContain('00:00:01,200 --> 00:00:03,450\n你好，世界\nHello world');
    expect(transTop).toContain('01:01:01,005 --> 01:01:04,000');

    const transTopKeepPeriod = exportToSrt(sampleCues, 'bilingual-trans-top', {
      display: { stripTrailingPeriod: false },
    });
    expect(transTopKeepPeriod).toContain(
      '00:00:01,200 --> 00:00:03,450\n你好，世界。\nHello world.',
    );

    const origTop = exportToSrt(sampleCues, 'bilingual-orig-top');
    expect(origTop).toContain('Hello world\n你好，世界');

    const onlyTrans = exportToSrt(sampleCues, 'translation-only');
    expect(onlyTrans).not.toContain('Hello world');
    expect(onlyTrans).toContain('你好，世界');

    const onlyOrig = exportToSrt(sampleCues, 'original-only');
    expect(onlyOrig).not.toContain('你好，世界');
  });

  it('exports VTT with header and dot milliseconds, and TXT', () => {
    const vtt = exportToVtt(sampleCues, 'bilingual-trans-top');
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vtt).toContain('00:00:01.200 --> 00:00:03.450');

    const txt = exportToTxt(sampleCues, 'original-only', { includeTimestamps: true });
    expect(txt).toContain('[00:01] Hello world.');
    expect(txt).toContain('[61:01] One hour later.');
  });

  it('round-trips .aisub.json and rejects malformed documents', () => {
    const track: SubtitleTrack = {
      baseKey: 'v1|youtube:abc:main|en|native-asr|llm|1',
      videoKey: 'youtube:abc:main',
      platform: 'youtube',
      title: 'Demo: Video / Test?',
      sourceLang: 'en',
      origin: 'native-asr',
      timingPrecision: 'word',
      segmentMode: 'llm',
      segmentVersion: 1,
      coveredRanges: [[0, 4000]],
      isComplete: true,
      cues: sampleCues.map(({ status: _s, translation: _t, translationStatus: _ts, ...rest }) => rest),
      createdAt: 1000,
      updatedAt: 2000,
      lastAccessedAt: 2000,
    };
    const layer: TranslationLayer = {
      translationKey: `${track.baseKey}|zh-CN|deepseek:deepseek-flash|1`,
      baseKey: track.baseKey,
      targetLang: 'zh-CN',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      promptVersion: 1,
      entries: {
        c1: { cueId: 'c1', text: '你好，世界。', status: 'done' },
      },
      completedBatches: [0],
      updatedAt: 2000,
      lastAccessedAt: 2000,
    };

    const payload = exportSubtitles({
      format: 'aisub-json',
      content: 'bilingual-trans-top',
      track,
      translations: [layer],
      glossary: [{ source: 'SubFlow', target: 'SubFlow', keepOriginal: true }],
    });
    expect(payload.filename).toBe('Demo Video Test.aisub.json');

    const imported = parseAisubJson(payload.content);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.document.track.cues).toHaveLength(2);
      expect(imported.document.translations).toHaveLength(1);
      expect(imported.document.glossary?.[0].source).toBe('SubFlow');
    }

    expect(parseAisubJson(exportToAisubJson({ track })).ok).toBe(true);
    expect(parseAisubJson('{"format":"other","schemaVersion":1}').ok).toBe(false);
    expect(parseAisubJson('not json').ok).toBe(false);

    const merged = mergeCuesWithTranslations(track.cues, layer.entries);
    expect(merged[0].translation).toBe('你好，世界。');
    expect(merged[1].translationStatus).toBe('none');
  });
});
