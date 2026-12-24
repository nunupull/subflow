import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSrt, parseWebVtt, toTranscriptInput } from '@/core/parsers';
import { runInterleavedSubtitlePipeline } from '@/core/pipeline';
import { segmentTranscript } from '@/core/segmentation';
import { SubtitleOrchestrator } from '@/runtime/orchestrator';
import {
  buildBaseKey,
  createDefaultSettings,
  IDB_NAME,
  SEGMENT_VERSION,
} from '@/shared/constants';
import type { TranscriptInput } from '@/shared/types';
import {
  closeCacheDb,
  getBaseTrack,
  putBaseTrack,
} from '@/storage/cache';
import { saveSettings } from '@/storage/settings';
import { getTelemetry, resetTelemetry } from '@/storage/telemetry';

async function deleteTestDb(): Promise<void> {
  await closeCacheDb();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(IDB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

function createTestOrchestrator(): SubtitleOrchestrator {
  return new SubtitleOrchestrator({
    sendToTab: async () => {},
    broadcast: () => {},
    updateBadge: async () => {},
    setTabPopupEnabled: async () => {},
    startOffscreenCapture: async () => {},
    stopOffscreenCapture: async () => {},
    sendToOffscreen: () => {},
    closeOffscreenIfIdle: async () => {},
    tryImmediateTabCapture: async () => null,
  });
}

describe('Regression #7: Mixed inline word-timestamp + plain-cue WebVTT preserves all cues', () => {
  const MIXED_VTT = `WEBVTT

00:00.000 --> 00:02.000
Hello <00:01.000>world!

00:02.000 --> 00:04.000
Goodbye.
`;

  it('marks mixed.vtt as cue-level in parseWebVtt and preserves both "Hello world!" and "Goodbye." after chunk-runner', async () => {
    const parsed = parseWebVtt(MIXED_VTT);
    expect(parsed.cues).toHaveLength(2);
    expect(parsed.cues[0]?.text).toBe('Hello world!');
    expect(parsed.cues[0]?.words?.map((w) => w.text)).toEqual(['Hello', 'world!']);
    expect(parsed.cues[1]?.text).toBe('Goodbye.');
    expect(parsed.hasWordTimestamps).toBe(false);
    expect(parsed.timingPrecision).toBe('cue');
    expect(parsed.words).toEqual([]);

    const input = toTranscriptInput({
      videoKey: 'local:mixed-vtt:main',
      language: 'en',
      origin: 'imported',
      parsed,
      title: 'mixed.vtt',
    });

    const ruleRes = await runInterleavedSubtitlePipeline(input, {
      segmentMode: 'rule',
      translateEnabled: false,
      sourceLang: 'en',
      targetLang: 'zh-CN',
    });
    expect(ruleRes.cues.map((c) => c.text)).toEqual(['Hello world!', 'Goodbye.']);

    const nativeRes = await runInterleavedSubtitlePipeline(input, {
      segmentMode: 'native',
      translateEnabled: false,
      sourceLang: 'en',
      targetLang: 'zh-CN',
    });
    expect(nativeRes.cues.map((c) => c.text)).toEqual(['Hello world!', 'Goodbye.']);
  });

  it('synthesizes missing cue tokens in chunk-runner and segmentTranscript even if a hybrid TranscriptInput arrives with timingPrecision="word"', async () => {
    const hybridInput: TranscriptInput = {
      videoKey: 'local:hybrid-direct:main',
      language: 'en',
      origin: 'imported',
      timingPrecision: 'word',
      words: [
        { text: 'Hello', startMs: 0, endMs: 1000 },
        { text: 'world!', startMs: 1000, endMs: 2000, hasLeadingSpace: true },
      ],
      cues: [
        {
          id: 'vtt-0-0',
          startMs: 0,
          endMs: 2000,
          text: 'Hello world!',
          words: [
            { text: 'Hello', startMs: 0, endMs: 1000 },
            { text: 'world!', startMs: 1000, endMs: 2000, hasLeadingSpace: true },
          ],
        },
        {
          id: 'vtt-1-2000',
          startMs: 2000,
          endMs: 4000,
          text: 'Goodbye.',
        },
      ],
      isStreaming: false,
      title: 'hybrid-direct',
    };

    const chunked = await runInterleavedSubtitlePipeline(hybridInput, {
      segmentMode: 'rule',
      translateEnabled: false,
      sourceLang: 'en',
      targetLang: 'zh-CN',
    });
    const chunkedJoined = chunked.cues.map((c) => c.text).join(' ');
    expect(chunkedJoined).toContain('Hello world!');
    expect(chunkedJoined).toContain('Goodbye.');

    const chunkedNative = await runInterleavedSubtitlePipeline(hybridInput, {
      segmentMode: 'native',
      translateEnabled: false,
      sourceLang: 'en',
      targetLang: 'zh-CN',
    });
    expect(chunkedNative.cues.map((c) => c.text)).toEqual(['Hello world!', 'Goodbye.']);

    const segmented = await segmentTranscript(hybridInput, { mode: 'rule' });
    const segmentedJoined = segmented.cues.map((c) => c.text).join(' ');
    expect(segmentedJoined).toContain('Hello world!');
    expect(segmentedJoined).toContain('Goodbye.');
  });
});

describe('Regression #6: Re-importing revised subtitle for the same video invalidates stale cached tracks & translations', () => {
  const SRT_A = `1
00:00:00,000 --> 00:00:02,200
Welcome to the system lecture.

2
00:00:02,400 --> 00:00:05,000
Today we study compilers in detail.
`;

  // Only a single word modified ("compilers" -> "interpreters"), identical timestamps & videoKey
  const SRT_B = `1
00:00:00,000 --> 00:00:02,200
Welcome to the system lecture.

2
00:00:02,400 --> 00:00:05,000
Today we study interpreters in detail.
`;

  beforeEach(async () => {
    await deleteTestDb();
    await resetTelemetry();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await saveSettings(createDefaultSettings());
    await deleteTestDb();
  });

  it('re-processes revised subtitle B for the same videoKey when translation is OFF (even with pre-existing ASR cache), updating raw track, processed track, and SRT/VTT exports', async () => {
    const cfg = createDefaultSettings();
    cfg.cache.enabled = true;
    cfg.segmentation.enabled = true;
    cfg.segmentation.mode = 'rule';
    cfg.translation.enabled = false;
    cfg.display.stripTrailingPeriod = false;
    await saveSettings(cfg);

    const videoKey = 'local:same_video_no_trans:main';
    // Pre-seed a completed ASR track on the same videoKey to reproduce the exact audit scenario
    const oldAsrBaseKey = buildBaseKey({
      videoKey,
      sourceLang: 'en',
      origin: 'asr-batch',
      segmentMode: 'rule',
    });
    await putBaseTrack({
      baseKey: oldAsrBaseKey,
      videoKey,
      platform: 'local',
      title: 'Lecture Video',
      sourceLang: 'en',
      origin: 'asr-batch',
      timingPrecision: 'cue',
      segmentMode: 'rule',
      segmentVersion: SEGMENT_VERSION,
      sourceHash: 'old-asr-hash',
      coveredRanges: [[0, 5000]],
      isComplete: true,
      cues: [
        {
          id: 'asr-0',
          index: 0,
          startMs: 0,
          endMs: 5000,
          rawText: 'Stale automatic speech recognition line.',
          text: 'Stale automatic speech recognition line.',
          timingPrecision: 'cue',
          stability: 'finalized',
          segmentedBy: 'rule',
        },
      ],
      createdAt: Date.now() - 5000,
      updatedAt: Date.now() - 5000,
      lastAccessedAt: Date.now() - 5000,
    });

    const orchestrator = createTestOrchestrator();

    // 1. Import subtitle A -> must NOT return stale ASR track
    const inputA = toTranscriptInput({
      videoKey,
      language: 'en',
      origin: 'imported',
      parsed: parseSrt(SRT_A),
      title: 'Lecture Video',
    });
    const resA = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputA,
      targetLang: 'zh-CN',
    });
    expect(resA.cues.map((c) => c.text).join(' ')).toContain('compilers');
    expect(resA.cues.map((c) => c.text).join(' ')).not.toContain('Stale automatic');

    // Re-importing identical subtitle A hits cache
    const hitsBeforeRepeatA = (await getTelemetry()).cacheHits;
    const resARepeat = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputA,
      targetLang: 'zh-CN',
    });
    expect((await getTelemetry()).cacheHits).toBe(hitsBeforeRepeatA + 1);
    expect(resARepeat.cues.map((c) => c.text).join(' ')).toContain('compilers');

    // 2. Modify one word ("compilers" -> "interpreters") and import subtitle B for the SAME videoKey
    const inputB = toTranscriptInput({
      videoKey,
      language: 'en',
      origin: 'imported',
      parsed: parseSrt(SRT_B),
      title: 'Lecture Video',
    });
    const resB = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputB,
      targetLang: 'zh-CN',
    });

    // Verify raw native baseline track in IndexedDB
    const nativeBaseKey = buildBaseKey({
      videoKey,
      sourceLang: 'en',
      origin: 'imported',
      segmentMode: 'native',
    });
    const rawTrackB = await getBaseTrack(nativeBaseKey);
    expect(rawTrackB?.cues.map((c) => c.text).join(' ')).toContain('interpreters');
    expect(rawTrackB?.cues.map((c) => c.text).join(' ')).not.toContain('compilers');

    // Verify processed track & returned cues
    const processedTrackB = await getBaseTrack(resB.baseKey);
    expect(processedTrackB?.cues.map((c) => c.text).join(' ')).toContain('interpreters');
    expect(processedTrackB?.cues.map((c) => c.text).join(' ')).not.toContain('compilers');
    expect(resB.cues.map((c) => c.text).join(' ')).toContain('interpreters');
    expect(resB.cues.map((c) => c.text).join(' ')).not.toContain('compilers');

    // Verify exported SRT and VTT both reflect B
    const exportedSrt = await orchestrator.handleExportTrack({
      type: 'EXPORT_TRACK',
      baseKey: resB.baseKey,
      translationKey: resB.translationKey,
      format: 'srt',
      content: 'original-only',
    });
    const exportedVtt = await orchestrator.handleExportTrack({
      type: 'EXPORT_TRACK',
      baseKey: resB.baseKey,
      translationKey: resB.translationKey,
      format: 'vtt',
      content: 'original-only',
    });
    expect(exportedSrt.content).toContain('interpreters');
    expect(exportedSrt.content).not.toContain('compilers');
    expect(exportedVtt.content).toContain('interpreters');
    expect(exportedVtt.content).not.toContain('compilers');
  });

  it('re-processes revised subtitle B and parameter changes (enableTranslation, targetLang, aiRefine, expertId) when translation is ON', async () => {
    const cfg = createDefaultSettings();
    cfg.cache.enabled = true;
    cfg.segmentation.enabled = true;
    cfg.segmentation.mode = 'rule';
    cfg.translation.enabled = true;
    cfg.translation.targetLang = 'zh-CN';
    cfg.refine.enabled = true;
    cfg.refine.expertId = 'auto';
    cfg.display.stripTrailingPeriod = false;
    cfg.llm.activeProfileId = 'custom-llm';
    cfg.llm.profiles = cfg.llm.profiles.map((p) =>
      p.id === 'custom-llm'
        ? { ...p, baseUrl: 'http://127.0.0.1:19992/v1', apiKey: 'sk-test', model: 'mock-llm' }
        : p,
    );
    await saveSettings(cfg);

    let translationBatchCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('/chat/completions')) {
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
      const body = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sys = body.messages?.[0]?.content ?? '';
      const user = body.messages?.[body.messages.length - 1]?.content ?? '';

      // Pre-Flight SemanticDigest request
      if (sys.includes('domainBadge') || sys.includes('globalSummary')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    expertId: 'tech-code',
                    domainBadge: '编程技术',
                    confidence: 0.95,
                    globalSummary: '编程语言课程导论',
                    styleRegister: '准确专业',
                    detectedSourceLang: 'en',
                    glossary: [],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 40 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      translationBatchCalls++;
      const marker = 'TRANSLATE THIS JSON OBJECT:\n';
      const markerIdx = user.indexOf(marker);
      let payloadObj: Record<string, string> = {};
      if (markerIdx >= 0) {
        const after = user.slice(markerIdx + marker.length);
        const endBrace = after.indexOf('\n}');
        const jsonSlice = endBrace >= 0 ? after.slice(0, endBrace + 2) : after;
        payloadObj = JSON.parse(jsonSlice) as Record<string, string>;
      } else {
        const jsonMatch = /\{[\s\S]*\}/.exec(user);
        if (jsonMatch) {
          payloadObj = JSON.parse(jsonMatch[0]) as Record<string, string>;
        }
      }

      const isJa = sys.includes('日本語') || sys.includes('Japanese') || user.includes('日本語');
      const prefix = isJa
        ? `【日本語講義訳#${translationBatchCalls}】`
        : `【中文课程译文#${translationBatchCalls}】`;
      const outMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(payloadObj)) {
        outMap[k] = `${prefix}${v}`;
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(outMap) } }],
          usage: { prompt_tokens: 90, completion_tokens: 35 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const orchestrator = createTestOrchestrator();
    const videoKey = 'local:same_video_with_trans:main';

    // 1. Import subtitle A with translation ON
    const inputA = toTranscriptInput({
      videoKey,
      language: 'en',
      origin: 'imported',
      parsed: parseSrt(SRT_A),
      title: 'Compiler Talk',
    });
    const resA = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputA,
      targetLang: 'zh-CN',
    });
    expect(translationBatchCalls).toBe(1);
    expect(resA.cues.map((c) => c.text).join(' ')).toContain('compilers');
    expect(resA.cues.map((c) => c.translation).join(' ')).toContain('compilers');

    // Re-importing identical subtitle A with identical parameters hits cache (0 extra LLM calls)
    const resACached = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputA,
      targetLang: 'zh-CN',
    });
    expect(translationBatchCalls).toBe(1);
    expect(resACached.cues.map((c) => c.translation).join(' ')).toContain('compilers');

    // 2. Modify single word ("compilers" -> "interpreters") and import subtitle B for SAME videoKey
    const inputB = toTranscriptInput({
      videoKey,
      language: 'en',
      origin: 'imported',
      parsed: parseSrt(SRT_B),
      title: 'Compiler Talk',
    });
    const resB = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputB,
      targetLang: 'zh-CN',
    });
    expect(translationBatchCalls).toBe(2);

    const nativeBaseKey = buildBaseKey({
      videoKey,
      sourceLang: 'en',
      origin: 'imported',
      segmentMode: 'native',
    });
    const rawTrackB = await getBaseTrack(nativeBaseKey);
    expect(rawTrackB?.cues.map((c) => c.text).join(' ')).toContain('interpreters');
    expect(rawTrackB?.cues.map((c) => c.text).join(' ')).not.toContain('compilers');

    const processedTrackB = await getBaseTrack(resB.baseKey);
    expect(processedTrackB?.cues.map((c) => c.text).join(' ')).toContain('interpreters');
    expect(processedTrackB?.cues.map((c) => c.text).join(' ')).not.toContain('compilers');
    expect(resB.cues.map((c) => c.text).join(' ')).toContain('interpreters');
    expect(resB.cues.map((c) => c.translation).join(' ')).toContain('interpreters');
    expect(resB.cues.map((c) => c.translation).join(' ')).not.toContain('compilers');

    const exportedSrtB = await orchestrator.handleExportTrack({
      type: 'EXPORT_TRACK',
      baseKey: resB.baseKey,
      translationKey: resB.translationKey,
      format: 'srt',
      content: 'bilingual-trans-top',
    });
    const exportedVttB = await orchestrator.handleExportTrack({
      type: 'EXPORT_TRACK',
      baseKey: resB.baseKey,
      translationKey: resB.translationKey,
      format: 'vtt',
      content: 'bilingual-trans-top',
    });
    expect(exportedSrtB.content).toContain('interpreters');
    expect(exportedSrtB.content).toContain('【中文课程译文#2】');
    expect(exportedSrtB.content).not.toContain('compilers');
    expect(exportedVttB.content).toContain('interpreters');
    expect(exportedVttB.content).toContain('【中文课程译文#2】');
    expect(exportedVttB.content).not.toContain('compilers');

    // 3. Toggling aiRefine (true -> false) or expertId ('auto' -> 'academic') or targetLang ('zh-CN' -> 'ja') invalidates translation cache
    cfg.refine.enabled = false;
    await saveSettings(cfg);
    const resNoRefine = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputB,
      targetLang: 'zh-CN',
    });
    expect(translationBatchCalls).toBe(3);
    expect(resNoRefine.cues.map((c) => c.translation).join(' ')).toContain('【中文课程译文#3】');

    cfg.refine.enabled = true;
    cfg.refine.expertId = 'academic';
    await saveSettings(cfg);
    const resAcademic = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputB,
      targetLang: 'zh-CN',
    });
    expect(translationBatchCalls).toBe(4);
    expect(resAcademic.cues.map((c) => c.translation).join(' ')).toContain('【中文课程译文#4】');

    const resJa = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputB,
      targetLang: 'ja',
    });
    expect(translationBatchCalls).toBe(5);
    expect(resJa.cues.map((c) => c.translation).join(' ')).toContain('【日本語講義訳#5】');

    // 4. Turning translation OFF returns monolingual cues and monolingual export without stale translations
    cfg.translation.enabled = false;
    await saveSettings(cfg);
    const resTransOff = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: inputB,
      targetLang: 'zh-CN',
    });
    expect(resTransOff.translationKey).toBeUndefined();
    expect(resTransOff.cues.every((c) => c.translation === undefined)).toBe(true);
    const exportedMonolingualSrt = await orchestrator.handleExportTrack({
      type: 'EXPORT_TRACK',
      baseKey: resTransOff.baseKey,
      translationKey: resTransOff.translationKey,
      format: 'srt',
      content: 'bilingual-trans-top',
    });
    expect(exportedMonolingualSrt.content).toContain('interpreters');
    expect(exportedMonolingualSrt.content).not.toContain('【中文课程译文#');
  });
});
