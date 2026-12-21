import { describe, expect, it } from 'vitest';
import { DeepgramAsrProvider } from '@/providers/asr/deepgram';
import {
  StreamSegmenter,
  applyReadabilityPostProcess,
} from '@/core/segmentation';
import type {
  AsrProfile,
  AsrResult,
  LlmProvider,
  SegmentedCue,
  WordToken,
} from '@/shared/types';

class MockDeepgramSocket {
  public static instances: MockDeepgramSocket[] = [];
  public readyState = 0;
  public binaryType = 'arraybuffer';
  public sentPayloads: unknown[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public onerror: (() => void) | null = null;
  public onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(
    public readonly url: string,
    public readonly protocols?: string | string[],
  ) {
    MockDeepgramSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }

  public send(data: unknown): void {
    this.sentPayloads.push(data);
  }

  public close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  public emitServerJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function makePcmChunkMs(durationMs: number, sampleRate = 16000): Int16Array {
  return new Int16Array(Math.round((durationMs / 1000) * sampleRate));
}

describe('Subtitle Sync & Seamless Cue Handoff Regression Suite', () => {
  it('1. DeepgramAsrProvider 1s TIMELINE_SYNC heartbeats never drop or forward-clamp delayed in-epoch ASR utterances, while still dropping stale pre-seek packets', async () => {
    MockDeepgramSocket.instances = [];
    const profile: AsrProfile = {
      id: 'deepgram-nova3',
      name: 'Deepgram Nova-3',
      kind: 'deepgram',
      baseUrl: 'wss://api.deepgram.com/v1/listen',
      apiKey: 'dg-test-token',
      model: 'nova-3',
      streaming: true,
      wordTimestamps: true,
      language: 'en',
    };

    const results: AsrResult[] = [];
    const provider = new DeepgramAsrProvider(profile, {
      WebSocketImpl: MockDeepgramSocket as unknown as typeof WebSocket,
    });

    const session = await provider.openStream({
      model: 'nova-3',
      language: 'en',
      sampleRate: 16000,
      initialTimeline: {
        epochId: 1,
        videoTimeMs: 0,
        playbackRate: 1,
        paused: false,
      },
      onResult: (r) => results.push(r),
      onError: () => {},
      onClose: () => {},
    });

    const ws = MockDeepgramSocket.instances[0]!;

    // Simulate 3.4s of streaming audio with 1-second player heartbeats (same epochId = 1)
    session.send(makePcmChunkMs(1000));
    session.updateTimeline?.({
      epochId: 1,
      videoTimeMs: 1000,
      playbackRate: 1,
      paused: false,
    });
    session.send(makePcmChunkMs(1000));
    session.updateTimeline?.({
      epochId: 1,
      videoTimeMs: 2000,
      playbackRate: 1,
      paused: false,
    });
    session.send(makePcmChunkMs(1000));
    session.updateTimeline?.({
      epochId: 1,
      videoTimeMs: 3000,
      playbackRate: 1,
      paused: false,
    });
    session.send(makePcmChunkMs(400)); // sentAudioMs is now 3400ms

    // Deepgram returns final words spoken at 1.20s..2.55s (850ms behind sentAudioMs=3400ms, 450ms behind heartbeat=3000ms)
    ws.emitServerJson({
      type: 'Results',
      is_final: true,
      speech_final: true,
      channel: {
        alternatives: [
          {
            transcript: 'Next sentence connects seamlessly.',
            words: [
              { word: 'next', punctuated_word: 'Next', start: 1.2, end: 1.5 },
              { word: 'sentence', punctuated_word: 'sentence', start: 1.54, end: 1.95 },
              { word: 'connects', punctuated_word: 'connects', start: 2.0, end: 2.3 },
              { word: 'seamlessly', punctuated_word: 'seamlessly.', start: 2.32, end: 2.55 },
            ],
          },
        ],
      },
    });

    // Must NOT be dropped, and word timestamps must preserve true 1200ms..2550ms positions (NOT clamped to 3000ms!)
    expect(results).toHaveLength(1);
    expect(results[0].words?.[0].startMs).toBeGreaterThanOrEqual(1150);
    expect(results[0].words?.[0].startMs).toBeLessThanOrEqual(1250);
    expect(results[0].words?.[3].endMs).toBeGreaterThanOrEqual(2500);
    expect(results[0].words?.[3].endMs).toBeLessThanOrEqual(2600);

    // Now simulate an actual user Seek to 40,000ms (epochId increments to 2 at sentAudioMs=3400ms)
    session.updateTimeline?.({
      epochId: 2,
      videoTimeMs: 40_000,
      playbackRate: 1,
      paused: false,
    });

    // Late pre-seek callback from audio 2.6s..3.0s (< epochStartAudioMs 3400ms - 200ms) MUST be dropped
    ws.emitServerJson({
      type: 'Results',
      is_final: true,
      channel: {
        alternatives: [
          {
            transcript: 'stale before seek',
            words: [{ word: 'stale', start: 2.6, end: 3.0 }],
          },
        ],
      },
    });
    expect(results).toHaveLength(1);

    // Post-seek audio 3.6s..4.2s maps to 40,200ms..40,800ms
    session.send(makePcmChunkMs(1000));
    ws.emitServerJson({
      type: 'Results',
      is_final: true,
      channel: {
        alternatives: [
          {
            transcript: 'after seek',
            words: [
              { word: 'after', start: 3.6, end: 3.9 },
              { word: 'seek', start: 3.92, end: 4.2 },
            ],
          },
        ],
      },
    });
    expect(results).toHaveLength(2);
    expect(results[1].epochId).toBe(2);
    expect(results[1].words?.[0].startMs).toBe(40_200);
    expect(results[1].words?.[1].endMs).toBe(40_800);

    await session.close();
  });

  it('2. StreamSegmenter.flush() keeps in-flight flushing cues continuously visible in snapshot.allCues while awaiting async LLM segmentation', async () => {
    const seg = new StreamSegmenter({ language: 'en' });

    const firstSentenceWords: WordToken[] = [
      { text: 'When', startMs: 1000, endMs: 1220 },
      { text: 'watching', startMs: 1250, endMs: 1580 },
      { text: 'live', startMs: 1600, endMs: 1850 },
      { text: 'streams', startMs: 1880, endMs: 2250 },
      { text: 'subtitles', startMs: 2280, endMs: 2700 },
      { text: 'must', startMs: 2730, endMs: 2960 },
      { text: 'never', startMs: 2990, endMs: 3260 },
      { text: 'blink', startMs: 3290, endMs: 3580 },
      { text: 'out.', startMs: 3600, endMs: 3900 },
    ];

    seg.ingestResult({
      text: firstSentenceWords.map((w) => w.text).join(' '),
      words: firstSentenceWords,
      isFinal: true,
      speechFinal: true,
      epochId: 0,
    });

    let resolveLlm!: (val: { text: string }) => void;
    const deferredLlm: LlmProvider = {
      id: 'deferred-mock',
      name: 'Deferred Mock',
      kind: 'openai-compatible',
      complete: () =>
        new Promise<{ text: string }>((resolve) => {
          resolveLlm = resolve;
        }),
      healthCheck: async () => ({ ok: true }),
    };

    const flushPromise = seg.flush({
      forceAll: true,
      useLlm: true,
      llmProvider: deferredLlm,
    });

    // While flush() is awaiting LLM network response, speaker starts the NEXT sentence (4100ms..4800ms)
    const midFlushSnap = seg.ingestResult({
      text: 'And the next line',
      words: [
        { text: 'And', startMs: 4100, endMs: 4260 },
        { text: 'the', startMs: 4280, endMs: 4420 },
        { text: 'next', startMs: 4450, endMs: 4650 },
        { text: 'line', startMs: 4680, endMs: 4900 },
      ],
      isFinal: false,
      epochId: 0,
    });

    // CRITICAL: The first sentence (1000..3900ms) MUST STILL BE IN allCues while LLM flush is in-flight!
    const midJoinedText = midFlushSnap.allCues.map((c) => c.text).join(' ');
    expect(midJoinedText).toMatch(/When watching live streams/i);
    expect(midJoinedText).toMatch(/And the next line/i);

    // Resolve LLM segmentation and verify atomic swap with zero duplicate cues
    resolveLlm({
      text: 'When watching live streams,<br>subtitles must never blink out.',
    });
    const flushed = await flushPromise;
    expect(flushed.newlyFinalized).toHaveLength(2);

    const postFlushStreamMatches = flushed.snapshot.allCues.filter((c) =>
      /watching live streams/i.test(c.text),
    );
    expect(postFlushStreamMatches).toHaveLength(1);
    expect(postFlushStreamMatches[0].stability).toBe('finalized');
  });

  it('3. applyReadabilityPostProcess holds word-timed trailing tails at normal speaking pace (15 CPS) and smoothly bridges conversational breath gaps (<= 600ms) while preserving real silences (> 750ms)', () => {
    const mkCue = (
      id: string,
      index: number,
      text: string,
      startMs: number,
      endMs: number,
    ): SegmentedCue => {
      const tokens = text.split(' ');
      const step = Math.floor((endMs - startMs) / tokens.length);
      const words: WordToken[] = tokens.map((w, idx) => ({
        text: w,
        startMs: startMs + idx * step,
        endMs: idx === tokens.length - 1 ? endMs : startMs + (idx + 1) * step - 20,
        hasLeadingSpace: idx > 0,
      }));
      return {
        id,
        index,
        startMs,
        endMs,
        rawText: text,
        text,
        words,
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'llm',
      };
    };

    // Sentence 1: 45 chars spoken over 3000ms (15 CPS < targetCpsLatin 20, so dur=3000 > desiredDur=2250!)
    // Sentence 2 starts 480ms later at 4480ms (continuous conversational breath!)
    // Sentence 3 starts 1800ms after Sentence 2 ends (true dramatic pause at 7200..9000ms!)
    const rawCues: SegmentedCue[] = [
      mkCue('s1', 0, 'So before we dive right into the terminal now', 1000, 4000),
      mkCue('s2', 1, 'Here is workflow number nine for modern teams', 4480, 7200),
      mkCue('s3', 2, 'Now let us examine the final benchmark chart', 9000, 11800),
    ];

    const post = applyReadabilityPostProcess(rawCues, {
      language: 'en',
      minGapMs: 80,
    });

    // 1) Conversational 480ms breath gap between s1 (4000) and s2 (4480) is bridged right up to s2.startMs - minGapMs (4400ms)!
    expect(post[1].startMs - post[0].endMs).toBe(80);
    expect(post[0].endMs).toBe(4400);

    // 2) Across the real 1800ms silence between s2 (7200) and s3 (9000), s2 still gets a natural post-speech reading hold (> 7200ms)
    //    WITHOUT bridging across the real pause (leaving >= 1300ms of clean silence before s3)!
    expect(post[1].endMs).toBeGreaterThanOrEqual(7450);
    expect(post[2].startMs - post[1].endMs).toBeGreaterThanOrEqual(1300);
  });

  it('4. renders authentic official brand SVG paths in SubFlow ProviderBadgeIcon (DeepSeek whale, OpenAI, Gemini, Claude, SiliconFlow, Groq, Ollama)', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ProviderBadgeIcon } = await import('@/components/refine/AiRefineControlCard');
    const { PRESET_LLM_PROFILES } = await import('@/shared/constants');

    const renderForId = (id: string) => {
      const prof = PRESET_LLM_PROFILES.find((p) => p.id === id);
      return renderToStaticMarkup(React.createElement(ProviderBadgeIcon, { profile: prof }));
    };

    const deepseekHtml = renderForId('deepseek');
    expect(deepseekHtml).toContain('M23.748 4.482');
    expect(deepseekHtml).toContain('#4D6BFE');
    expect(deepseekHtml).not.toContain('<circle');
    expect(renderForId('openai')).toContain('M9.205 8.658');
    expect(renderForId('gemini')).toContain('M20.616 10.835');
    expect(renderForId('anthropic-claude')).toContain('M4.709 15.955');
    expect(renderForId('siliconflow')).toContain('#6E29F6');
    expect(renderForId('groq-llm')).toContain('M12.036 2');
    expect(renderForId('ollama')).toContain('M7.905 1.09');
  });
});
