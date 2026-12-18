import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider, RawCue, SegmentedCue, WordToken } from '@/shared/types';
import {
  StreamSegmenter,
  alignSegmentedTextToWords,
  applyReadabilityPostProcess,
  dedupeOverlapTokens,
  packTokenWindows,
  segmentRawCues,
  segmentTranscript,
  segmentWordsByRules,
  segmentWordsWithLlm,
} from '@/core/segmentation';

function makeWords(words: string[], startMs = 0, stepMs = 300, gapMs = 40): WordToken[] {
  let cursor = startMs;
  return words.map((text, idx) => {
    const tok: WordToken = {
      text,
      startMs: cursor,
      endMs: cursor + stepMs,
      hasLeadingSpace: idx > 0,
    };
    cursor += stepMs + gapMs;
    return tok;
  });
}

function makeMockLlm(responses: Array<string | Error>): LlmProvider & { calls: number } {
  let idx = 0;
  const provider: LlmProvider & { calls: number } = {
    id: 'mock',
    name: 'Mock LLM',
    kind: 'openai-compatible',
    calls: 0,
    async complete() {
      provider.calls++;
      const next = responses[Math.min(idx, responses.length - 1)];
      idx++;
      if (next instanceof Error) throw next;
      return { text: next };
    },
    async healthCheck() {
      return { ok: true };
    },
  };
  return provider;
}

describe('pre-split & diff-align', () => {
  it('packs natural pause groups without overlap and splits overlong runs with overlap', () => {
    const a = makeWords(['one', 'two', 'three'], 0);
    const b = makeWords(['four', 'five', 'six'], 5000);
    const wins = packTokenWindows([...a, ...b], { pauseSplitMs: 1000, windowWordLimit: 50 });
    expect(wins).toHaveLength(1);
    expect(wins[0].hasRightOverlap).toBe(false);

    const long = makeWords(
      Array.from({ length: 60 }, (_, i) => `word${i}`),
      0,
      200,
      20,
    );
    const sliding = packTokenWindows(long, { windowWordLimit: 25, windowOverlapWords: 5 });
    expect(sliding.length).toBeGreaterThanOrEqual(2);
    expect(sliding[0].hasRightOverlap).toBe(true);
    expect(sliding[sliding.length - 1].isLast).toBe(true);
  });

  it('aligns English/Chinese/Japanese mixed segmented text with restored punctuation back to exact timestamps', () => {
    const tokens: WordToken[] = [
      { text: 'hello', startMs: 100, endMs: 400 },
      { text: 'world', startMs: 450, endMs: 800 },
      { text: '今天', startMs: 1200, endMs: 1600 },
      { text: 'テスト', startMs: 1650, endMs: 2200 },
      { text: 'SubFlow', startMs: 2300, endMs: 2900 },
    ];
    const llmOut = 'Hello, world!<br>今天テスト SubFlow。';
    const res = alignSegmentedTextToWords(tokens, llmOut);
    expect(res.similarity).toBe(1);
    expect(res.cues).toHaveLength(2);
    expect(res.cues[0]).toMatchObject({ startMs: 100, endMs: 800, text: 'Hello, world!' });
    expect(res.cues[1]).toMatchObject({ startMs: 1200, endMs: 2900, text: '今天テスト SubFlow。' });
  });

  it('detects hallucinated/rewritten output via low similarity and strips leaked pause hints', () => {
    const tokens = makeWords(['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'the', 'lazy', 'dog']);
    const hallucinated = alignSegmentedTextToWords(
      tokens,
      'completely unrelated banana spaceship symphony<br>something else entirely',
    );
    expect(hallucinated.similarity).toBeLessThan(0.3);

    const withMarker = alignSegmentedTextToWords(
      tokens,
      'The quick brown fox /<br>/ jumps over the lazy dog.',
    );
    expect(withMarker.cues[0].text).not.toContain('/');
    expect(withMarker.cues[1].text).not.toContain('/');
  });
});

describe('rule-segmenter & readability', () => {
  it('breaks long word streams respecting granularity presets', () => {
    const tokens = makeWords(
      'we are building an artificial intelligence subtitle extension that makes videos without captions super easy to read and understand'.split(
        ' ',
      ),
      0,
      280,
      30,
    );
    const compact = segmentWordsByRules(tokens, { granularity: 'compact', language: 'en' });
    const relaxed = segmentWordsByRules(tokens, { granularity: 'relaxed', language: 'en' });
    expect(compact.length).toBeGreaterThan(relaxed.length);
  });

  it('moves orphan trailing function word forward on rule cues, pads short cues, and removes flicker overlaps', () => {
    const cues: SegmentedCue[] = [
      {
        id: 'c1',
        index: 0,
        startMs: 0,
        endMs: 1200,
        rawText: 'we love the',
        text: 'we love the',
        words: [
          { text: 'we', startMs: 0, endMs: 300 },
          { text: 'love', startMs: 350, endMs: 750 },
          { text: 'the', startMs: 800, endMs: 1200 },
        ],
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'rule',
      },
      {
        id: 'c2',
        index: 1,
        startMs: 1220, // < 80ms gap
        endMs: 1700, // short cue (< 1000ms)
        rawText: 'new design',
        text: 'new design',
        words: [
          { text: 'new', startMs: 1220, endMs: 1450 },
          { text: 'design', startMs: 1480, endMs: 1700 },
        ],
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'rule',
      },
      {
        id: 'c3',
        index: 2,
        startMs: 3500,
        endMs: 5000,
        rawText: 'thanks',
        text: 'thanks',
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'rule',
      },
    ];
    const post = applyReadabilityPostProcess(cues, {
      language: 'en',
      maxCharsLatin: 84,
      minGapMs: 80,
      minDurationMs: 1000,
      maxTrailingPadMs: 350,
    });
    expect(post[0].text).not.toMatch(/\bthe$/);
    expect(post[1].startMs - post[0].endMs).toBeGreaterThanOrEqual(80);
  });
});

describe('llm-segmenter & cue-fallback', () => {
  it('retries once on low fidelity and succeeds on second attempt', async () => {
    const tokens = makeWords([
      'hello',
      'everyone',
      'welcome',
      'back',
      'to',
      'our',
      'channel',
      'today',
    ]);
    const llm = makeMockLlm([
      'totally wrong rewritten garbage text',
      'Hello everyone,<br>welcome back to our channel today.',
    ]);
    const onBatch = vi.fn();
    const res = await segmentWordsWithLlm(tokens, {
      llmProvider: llm,
      language: 'en',
      maxRetries: 1,
      minSimilarityThreshold: 0.85,
      onBatch,
    });
    expect(llm.calls).toBe(2);
    expect(res.retryCount).toBe(1);
    expect(res.llmSucceededWindows).toBe(1);
    expect(res.fallbackWindows).toBe(0);
    expect(res.cues).toHaveLength(2);
    expect(onBatch).toHaveBeenCalledTimes(1);
  });

  it('gracefully falls back to rule-segmenter when LLM keeps failing', async () => {
    const tokens = makeWords(['this', 'is', 'a', 'stable', 'fallback', 'test', 'for', 'subtitles']);
    const llm = makeMockLlm(['bad one', 'still bad']);
    const res = await segmentWordsWithLlm(tokens, {
      llmProvider: llm,
      language: 'en',
      maxRetries: 1,
      minSimilarityThreshold: 0.9,
    });
    expect(res.fallbackWindows).toBe(1);
    expect(res.cues.length).toBeGreaterThan(0);
    expect(res.cues[0].segmentedBy).toBe('rule');
  });

  it('handles cue-level Bilibili subtitles with rule fallback and unified segmentTranscript', async () => {
    const rawCues: RawCue[] = [
      { id: 'b1', startMs: 0, endMs: 1200, text: '大家好' },
      { id: 'b2', startMs: 1300, endMs: 2600, text: '欢迎来到视频' },
      { id: 'b3', startMs: 4500, endMs: 6500, text: '今天我们聊断句算法' },
    ];
    const ruled = await segmentRawCues(rawCues, { mode: 'rule', language: 'zh-CN' });
    expect(ruled.usedLlm).toBe(false);
    expect(ruled.cues).toHaveLength(2); // b1 + b2 merged, b3 separated by 1.9s gap

    const unified = await segmentTranscript(
      {
        videoKey: 'bilibili:BV1:1',
        language: 'zh-CN',
        origin: 'native-asr',
        timingPrecision: 'cue',
        cues: rawCues,
        isStreaming: false,
      },
      { mode: 'native' },
    );
    expect(unified.effectiveMode).toBe('native');
    expect(unified.cues).toHaveLength(3);
  });
});

describe('stream-segmenter', () => {
  it('deduplicates overlapping words across consecutive HTTP chunks', () => {
    const existing = makeWords(['hello', 'world', 'this', 'is'], 0, 300, 50);
    // overlap starts around 'this' (700ms)
    const incoming: WordToken[] = [
      { text: 'this', startMs: 720, endMs: 1000 },
      { text: 'is', startMs: 1060, endMs: 1350 },
      { text: 'awesome', startMs: 1400, endMs: 1800 },
    ];
    const deduped = dedupeOverlapTokens(existing, incoming);
    expect(deduped.map((w) => w.text)).toEqual(['awesome']);
  });

  it('tracks tentative -> pending -> finalized states and resets pending on epoch change', async () => {
    const seg = new StreamSegmenter({ language: 'en' });

    const s1 = seg.ingestResult({
      text: 'hel',
      isFinal: false,
      chunkStartMs: 1000,
      chunkEndMs: 1300,
      epochId: 0,
    });
    expect(s1.tentative?.stability).toBe('tentative');
    expect(s1.finalized).toHaveLength(0);

    const s2 = seg.ingestResult({
      text: 'Hello world.',
      isFinal: true,
      speechFinal: true,
      epochId: 0,
      words: [
        { text: 'Hello', startMs: 1000, endMs: 1300 },
        { text: 'world.', startMs: 1350, endMs: 1700 },
      ],
    });
    expect(s2.tentative).toBeNull();
    expect(s2.pending.length).toBeGreaterThan(0);
    expect(s2.shouldFlush).toBe(true);

    const flushed = await seg.flush({ forceAll: true });
    expect(flushed.newlyFinalized).toHaveLength(1);
    expect(flushed.newlyFinalized[0].stability).toBe('finalized');
    expect(flushed.snapshot.coveredRanges).toEqual([[1000, 1700]]);

    // Seek resets epoch & ignores stale results
    seg.ingestResult({
      text: 'stale draft',
      isFinal: false,
      chunkStartMs: 1800,
      chunkEndMs: 2100,
      epochId: 0,
    });
    const afterReset = seg.resetEpoch(1);
    expect(afterReset.tentative).toBeNull();
    expect(afterReset.pending).toHaveLength(0);
    expect(afterReset.finalized).toHaveLength(1);

    const ignored = seg.ingestResult({
      text: 'late callback from old epoch',
      isFinal: true,
      chunkStartMs: 2000,
      chunkEndMs: 2500,
      epochId: 0,
    });
    expect(ignored.pending).toHaveLength(0);
  });
});
