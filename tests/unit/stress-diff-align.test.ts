import { describe, expect, it } from 'vitest';
import type { LlmMessage, LlmProvider, WordToken } from '@/shared/types';
import {
  SOFT_MATCH_THRESHOLD,
  alignSegmentedTextToWords,
  buildPauseHintedText,
  computeAtomSimilarity,
  segmentWordsByRules,
  segmentWordsWithLlm,
} from '@/core/segmentation';
import { translateCues } from '@/core/translation';

describe('soft homophone/typo similarity & speaker boundary handling', () => {
  it('rewards near-homophone spelling fixes (>= 0.72) while rejecting unrelated words', () => {
    expect(computeAtomSimilarity('tenserflow', 'tensorflow')).toBeGreaterThanOrEqual(
      SOFT_MATCH_THRESHOLD,
    );
    expect(computeAtomSimilarity('subfloe', 'subflow')).toBeGreaterThanOrEqual(
      SOFT_MATCH_THRESHOLD,
    );
    expect(computeAtomSimilarity('州', '轴')).toBeGreaterThanOrEqual(SOFT_MATCH_THRESHOLD);
    expect(computeAtomSimilarity('banana', 'spaceship')).toBeLessThan(0.4);
  });

  it('aligns disfluency-cleaned & homophone-corrected lines with zero drift and preserves speakers', async () => {
    const tokens: WordToken[] = [
      { text: 'um', startMs: 100, endMs: 280, speaker: 'S0' },
      { text: 'tenserflow', startMs: 320, endMs: 820, speaker: 'S0', hasLeadingSpace: true },
      { text: 'keeps', startMs: 860, endMs: 1180, speaker: 'S0', hasLeadingSpace: true },
      { text: 'uh', startMs: 1200, endMs: 1350, speaker: 'S0', hasLeadingSpace: true },
      { text: '时间州', startMs: 1400, endMs: 1950, speaker: 'S0', hasLeadingSpace: true },
      { text: 'stable', startMs: 2000, endMs: 2450, speaker: 'S0', hasLeadingSpace: true },
      // Speaker switch S0 -> S1 without long acoustic gap
      { text: 'agreed', startMs: 2550, endMs: 2950, speaker: 'S1', hasLeadingSpace: true },
      { text: 'subfloe', startMs: 3000, endMs: 3500, speaker: 'S1', hasLeadingSpace: true },
      { text: 'is', startMs: 3540, endMs: 3720, speaker: 'S1', hasLeadingSpace: true },
      { text: 'fast', startMs: 3760, endMs: 4200, speaker: 'S1', hasLeadingSpace: true },
    ];

    // Pause hint must mark the speaker switch between 'stable' and 'agreed'
    const hinted = buildPauseHintedText(tokens, true, 1000);
    expect(hinted).toContain('stable / agreed');

    // Rule segmenter must never merge across S0 -> S1
    const ruled = segmentWordsByRules(tokens, { granularity: 'relaxed' });
    expect(ruled.length).toBeGreaterThanOrEqual(2);
    expect(ruled[0].speaker).toBe('S0');
    expect(ruled[ruled.length - 1].speaker).toBe('S1');

    // LLM output removes 'um'/'uh' fillers and fixes 'tenserflow'->'TensorFlow', '州'->'轴', 'subfloe'->'SubFlow'
    const mockLlm: LlmProvider = {
      id: 'mock',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete() {
        return {
          text: 'TensorFlow keeps 时间轴 stable.<br>Agreed, SubFlow is fast!',
          usage: { inputTokens: 80, outputTokens: 25, cachedInputTokens: 50 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const segRes = await segmentWordsWithLlm(tokens, {
      llmProvider: mockLlm,
      cleanDisfluencies: true,
      homophoneCorrection: true,
      minGapMs: 60,
    });

    expect(segRes.llmSucceededWindows).toBe(1);
    expect(segRes.usage).toEqual({ inputTokens: 80, outputTokens: 25, cachedInputTokens: 50 });
    expect(segRes.cues).toHaveLength(2);
    // Line 1 starts right at 'tenserflow' (320ms, skipping 'um' at 100ms!)
    expect(segRes.cues[0].startMs).toBe(320);
    expect(segRes.cues[0].speaker).toBe('S0');
    // Line 2 starts right at 'agreed' (2550ms) and ends at 'fast' (4200ms)
    expect(segRes.cues[1].startMs).toBe(2550);
    expect(segRes.cues[1].speaker).toBe('S1');

    // Verify translateCues propagates customPromptHint, videoGlossary override, and accumulated usage
    const capturedPrompts: LlmMessage[][] = [];
    const transLlm: LlmProvider = {
      id: 'trans',
      name: 'Trans',
      kind: 'openai-compatible',
      async complete({ messages }) {
        capturedPrompts.push(messages);
        return {
          text: JSON.stringify({ '1': 'TensorFlow 让时间轴保持稳定。', '2': '同意，SubFlow 极快！' }),
          usage: { inputTokens: 150, outputTokens: 40, cachedInputTokens: 100 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const transRes = await translateCues(segRes.cues, {
      llmProvider: transLlm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      customPromptHint: '计算机系统学术讲座风格，术语严谨',
      glossary: [{ source: 'SubFlow', target: '旧全局译名' }],
      videoGlossary: {
        videoKey: 'youtube:test:main',
        entries: [{ source: 'SubFlow', target: 'SubFlow 旗舰版' }],
        updatedAt: 1,
      },
    });

    expect(capturedPrompts[0][0].content).toContain('计算机系统学术讲座风格');
    expect(capturedPrompts[0][0].content).toContain('SubFlow => SubFlow 旗舰版');
    expect(transRes.usage).toEqual({ inputTokens: 150, outputTokens: 40, cachedInputTokens: 100 });
  });
});

describe('5,000-word 1-hour lecture stress benchmark (diff-align)', () => {
  it('aligns 5,000 mixed EN/CJK words with disfluency removal, homophone fixes, and speaker turns in < 150ms with zero drift', () => {
    const TOTAL_WORDS = 5000;
    const vocabEn = [
      'distributed',
      'consensus',
      'algorithm',
      ' latency',
      'throughput',
      'subtitle',
      'pipeline',
      'architecture',
      'vector',
      'attention',
      'gradient',
      'compiler',
      'schedule',
      'memory',
      'snapshot',
      'protocol',
      'bandwith',
      'checkpoint',
      'streaming',
      'inference',
    ].map((w) => w.trim());

    const cjkPairs: ReadonlyArray<[raw: string, corrected: string]> = [
      ['时间州', '时间轴'],
      ['双语字木', '双语字幕'],
      ['词级时间帧', '词级时间真'],
      ['神经网络', '神经网络'],
      ['声学停顿', '声学停顿'],
    ];

    const enTypos: ReadonlyArray<[raw: string, corrected: string]> = [
      ['tenserflow', 'TensorFlow'],
      ['subfloe', 'SubFlow'],
      ['algoritm', 'algorithm'],
      ['synchronise', 'synchronize'],
    ];

    const fillers = ['um', 'uh', '呃', '嗯'];
    const speakers = ['S0', 'S1', 'S2'];

    const tokens: WordToken[] = [];
    const expectedLineFirstTokenIdx: number[] = [];
    const expectedLineLastTokenIdx: number[] = [];
    const expectedLineSpeaker: string[] = [];
    const segmentedLines: string[] = [];

    let cursorMs = 500; // Spread realistically across ~3,600,000ms (1 hour)
    let currentLineWords: string[] = [];
    let currentLineFirstIdx = -1;
    let currentLineLastIdx = -1;
    let currentSpeaker = speakers[0];

    // Deterministic LCG PRNG
    let seed = 20261218;
    const nextRand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let i = 0; i < TOTAL_WORDS; i++) {
      // Switch speaker every ~125 words at a clean line boundary
      if (i > 0 && i % 125 === 0) {
        if (currentLineWords.length > 0) {
          segmentedLines.push(`${currentLineWords.join(' ')}.`);
          expectedLineFirstTokenIdx.push(currentLineFirstIdx);
          expectedLineLastTokenIdx.push(currentLineLastIdx);
          expectedLineSpeaker.push(currentSpeaker);
          currentLineWords = [];
          currentLineFirstIdx = -1;
          currentLineLastIdx = -1;
        }
        currentSpeaker = speakers[Math.floor(i / 125) % speakers.length];
        cursorMs += 850;
      }

      const r = nextRand();
      const durMs = 380 + Math.floor(nextRand() * 240);
      const gapMs = 90 + Math.floor(nextRand() * 140);

      // ~7% spoken disfluency fillers (omitted by LLM in cleanDisfluencies mode)
      if (r < 0.07 && currentLineWords.length > 0) {
        const filler = fillers[i % fillers.length];
        tokens.push({
          text: filler,
          startMs: cursorMs,
          endMs: cursorMs + 220,
          hasLeadingSpace: true,
          speaker: currentSpeaker,
        });
        cursorMs += 220 + gapMs;
        continue;
      }

      let rawWord: string;
      let cleanWord: string;

      if (r < 0.12) {
        // ~5% CJK mixed terms (including homophone fixes)
        const [rawCjk, fixedCjk] = cjkPairs[i % cjkPairs.length];
        rawWord = rawCjk;
        cleanWord = fixedCjk;
      } else if (r < 0.16) {
        // ~4% English ASR spelling/homophone tweaks
        const [rawEn, fixedEn] = enTypos[i % enTypos.length];
        rawWord = rawEn;
        cleanWord = fixedEn;
      } else {
        const base = `${vocabEn[(i * 7 + Math.floor(r * 19)) % vocabEn.length]}`;
        rawWord = base;
        cleanWord = currentLineWords.length === 0 ? base[0].toUpperCase() + base.slice(1) : base;
      }

      tokens.push({
        text: rawWord,
        startMs: cursorMs,
        endMs: cursorMs + durMs,
        hasLeadingSpace: tokens.length > 0,
        speaker: currentSpeaker,
      });

      if (currentLineFirstIdx === -1) currentLineFirstIdx = tokens.length - 1;
      currentLineLastIdx = tokens.length - 1;
      currentLineWords.push(cleanWord);
      cursorMs += durMs + gapMs;

      // Natural line break every ~10 content words
      if (currentLineWords.length >= 10) {
        segmentedLines.push(`${currentLineWords.join(' ')},`);
        expectedLineFirstTokenIdx.push(currentLineFirstIdx);
        expectedLineLastTokenIdx.push(currentLineLastIdx);
        expectedLineSpeaker.push(currentSpeaker);
        currentLineWords = [];
        currentLineFirstIdx = -1;
        currentLineLastIdx = -1;
        cursorMs += 320;
      }
    }

    if (currentLineWords.length > 0) {
      segmentedLines.push(`${currentLineWords.join(' ')}.`);
      expectedLineFirstTokenIdx.push(currentLineFirstIdx);
      expectedLineLastTokenIdx.push(currentLineLastIdx);
      expectedLineSpeaker.push(currentSpeaker);
    }

    expect(tokens).toHaveLength(TOTAL_WORDS);
    // Spans roughly 1 hour (~3.5M - 4.0M ms)
    expect(tokens[tokens.length - 1].endMs).toBeGreaterThan(3_200_000);

    const llmOutput = segmentedLines.join('<br>');

    // Warm-up tiny call for V8 JIT fairness, then measure full 5,000-word alignment
    alignSegmentedTextToWords(tokens.slice(0, 20), 'Warm up.');

    const t0 = performance.now();
    const result = alignSegmentedTextToWords(tokens, llmOutput, {
      baseTimingPrecision: 'word',
      segmentedBy: 'llm',
      enableSoftMatch: true,
      cleanDisfluencies: true,
    });
    const elapsedMs = performance.now() - t0;

    // 1. Hard latency budget < 150ms
    expect(elapsedMs).toBeLessThan(150);

    // 2. High fidelity & soft matches engaged
    expect(result.exceededEditLimit).toBe(false);
    expect(result.similarity).toBeGreaterThan(0.92);
    expect(result.softMatchedAtoms).toBeGreaterThan(50);
    expect(result.cues).toHaveLength(segmentedLines.length);

    // 3. Zero out-of-order, zero overlap, zero out-of-bounds, and ZERO timestamp drift across 1 hour!
    const minValidMs = tokens[0].startMs;
    const maxValidMs = tokens[tokens.length - 1].endMs;

    for (let i = 0; i < result.cues.length; i++) {
      const cue = result.cues[i];
      const expectedFirstTok = tokens[expectedLineFirstTokenIdx[i]];
      const expectedLastTok = tokens[expectedLineLastTokenIdx[i]];

      expect(cue.startMs).toBeGreaterThanOrEqual(minValidMs);
      expect(cue.endMs).toBeLessThanOrEqual(maxValidMs);
      expect(cue.endMs).toBeGreaterThan(cue.startMs);

      if (i > 0) {
        expect(cue.startMs).toBeGreaterThanOrEqual(result.cues[i - 1].endMs);
      }

      // Exact 0ms drift against ground-truth spoken token boundaries!
      expect(cue.startMs).toBe(expectedFirstTok.startMs);
      expect(cue.endMs).toBe(expectedLastTok.endMs);
      expect(cue.speaker).toBe(expectedLineSpeaker[i]);
    }
  });
});
