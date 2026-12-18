import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmUsage, SegmentedCue } from '@/shared/types';
import {
  clearWordLookupCache,
  estimateAsrCostUsd,
  estimateLlmCostUsd,
  extractGlossaryCandidates,
  extractVideoGlossary,
  generateVideoSummary,
  getWordLookupCacheSize,
  lookupWordInContext,
  mergeGlossaries,
} from '@/core/intelligence';

function makeCue(
  id: string,
  index: number,
  startMs: number,
  endMs: number,
  text: string,
): SegmentedCue {
  return {
    id,
    index,
    startMs,
    endMs,
    rawText: text,
    text,
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  };
}

describe('auto-glossary extraction & merging', () => {
  const sampleCues: SegmentedCue[] = [
    makeCue('c1', 0, 500, 3200, 'Welcome to SubFlow and IndexedDB architecture.'),
    makeCue('c2', 1, 3500, 6800, 'We combine ASR word tokens with "Myers Diff" alignment.'),
    makeCue('c3', 2, 7200, 10500, 'SubFlow keeps VAD chunks and LLM Prompt Caching fast.'),
    makeCue('c4', 3, 11000, 14500, 'IndexedDB stores bilingual tracks locally with ASR precision.'),
  ];

  it('deterministically extracts CamelCase, acronyms, and quoted terms weighted by TF & title', () => {
    const entries = extractGlossaryCandidates(sampleCues, {
      title: 'SubFlow ASR & Myers Diff Deep Dive',
      maxEntries: 10,
    });
    const sources = entries.map((e) => e.source);
    expect(sources).toContain('SubFlow');
    expect(sources).toContain('ASR');
    expect(sources).toContain('IndexedDB');
    expect(sources).toContain('Myers Diff');
    // Title + repeated term should rank at the very top
    expect(sources.slice(0, 3)).toContain('SubFlow');
    expect(entries.every((e) => e.autoExtracted)).toBe(true);
  });

  it('normalizes terms via LLM when available and prioritizes video glossary over global glossary', async () => {
    const onUsage = vi.fn<(u: LlmUsage) => void>();
    const mockLlm: LlmProvider = {
      id: 'mock-llm',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete() {
        return {
          text: JSON.stringify({
            terms: [
              { source: 'SubFlow', target: 'SubFlow 字幕引擎', note: '产品名' },
              { source: 'Myers Diff', target: '迈尔斯差分算法', note: '对齐核心' },
            ],
          }),
          usage: { inputTokens: 120, outputTokens: 45, cachedInputTokens: 60 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const glossary = await extractVideoGlossary(sampleCues, {
      videoKey: 'youtube:demo123:main',
      title: 'SubFlow Deep Dive',
      llmProvider: mockLlm,
      onUsage,
      existingEntries: [{ source: 'ASR', target: '自动语音识别（置顶）', pinned: true }],
    });

    expect(onUsage).toHaveBeenCalledWith({
      inputTokens: 120,
      outputTokens: 45,
      cachedInputTokens: 60,
    });
    expect(glossary.entries.find((e) => e.source === 'ASR')?.target).toBe('自动语音识别（置顶）');
    expect(glossary.entries.find((e) => e.source === 'Myers Diff')?.target).toBe('迈尔斯差分算法');

    const merged = mergeGlossaries(
      [
        { source: 'myers diff', target: '全局旧译名' },
        { source: 'VAD', target: '语音活动检测' },
      ],
      glossary,
    );
    expect(merged.find((m) => m.source.toLowerCase() === 'myers diff')?.target).toBe(
      '迈尔斯差分算法',
    );
    expect(merged.find((m) => m.source === 'VAD')?.target).toBe('语音活动检测');
  });
});

describe('summarizer anti-hallucination cueId anchoring & rule fallback', () => {
  const lectureCues: SegmentedCue[] = [
    makeCue('cue-open', 0, 1250, 4200, 'Welcome back to distributed consensus systems.'),
    makeCue('cue-problem', 1, 6800, 10200, 'First, network partitions break naive leader election.'),
    makeCue('cue-raft', 2, 14500, 18900, 'Next, Raft introduces randomized election timeouts.'),
    makeCue('cue-quorum', 3, 22400, 26800, 'Finally, quorum intersection guarantees log safety.'),
  ];

  it('strictly resolves chapter startMs from cueId and discards hallucinated timestamps/cueIds', async () => {
    const llm: LlmProvider = {
      id: 'mock',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete({ messages }) {
        // Verify compact outline contains [#cueId mm:ss] anchors
        expect(messages[1].content).toContain('[#cue-open 00:01]');
        expect(messages[1].content).toContain('[#cue-raft 00:14]');
        return {
          text: JSON.stringify({
            tldr: ['分布式共识核心在于法定人数交集与随机选举超时。'],
            chapters: [
              // Deliberately supply fake startMs + out-of-order chapters + one non-existent cueId
              { cueId: 'cue-raft', startMs: 999999, title: 'Raft 随机超时机制', summary: '解决选主活锁' },
              { cueId: 'hallucinated-cue-999', startMs: 5000, title: '幻觉章节' },
              { cueId: '#cue-open', startMs: 888888, title: '课程导言', summary: '共识问题背景' },
            ],
            keywords: ['Raft', 'Quorum'],
          }),
          usage: { inputTokens: 200, outputTokens: 90 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const summary = await generateVideoSummary(lectureCues, {
      videoKey: 'youtube:raft01:main',
      title: 'Raft Consensus',
      llmProvider: llm,
    });

    expect(summary.generatedBy).toBe('llm');
    expect(summary.chapters).toHaveLength(2);
    // Sorted monotonically & strictly equal to real cue.startMs (1250 and 14500, NOT 888888/999999!)
    expect(summary.chapters[0]).toMatchObject({
      cueId: 'cue-open',
      startMs: 1250,
      title: '课程导言',
    });
    expect(summary.chapters[1]).toMatchObject({
      cueId: 'cue-raft',
      startMs: 14500,
      title: 'Raft 随机超时机制',
    });
  });

  it('falls back to deterministic rule chapters when no LLM is configured or LLM fails', async () => {
    const failingLlm: LlmProvider = {
      id: 'fail',
      name: 'Fail',
      kind: 'openai-compatible',
      async complete() {
        throw new Error('503 Service Unavailable');
      },
      async healthCheck() {
        return { ok: false };
      },
    };

    const fallback = await generateVideoSummary(lectureCues, {
      videoKey: 'youtube:raft01:main',
      title: 'Raft Consensus',
      llmProvider: failingLlm,
    });

    expect(fallback.generatedBy).toBe('rule');
    expect(fallback.tldr.length).toBeGreaterThan(0);
    expect(fallback.chapters.length).toBeGreaterThanOrEqual(2);
    const validMap = new Map(lectureCues.map((c) => [c.id, c.startMs]));
    for (const ch of fallback.chapters) {
      expect(validMap.get(ch.cueId)).toBe(ch.startMs);
    }
  });
});

describe('word-lookup in context & LRU cache', () => {
  beforeEach(() => {
    clearWordLookupCache();
  });

  it('caches contextual word lookups in LRU and avoids redundant LLM calls', async () => {
    let calls = 0;
    const llm: LlmProvider = {
      id: 'dict-llm',
      name: 'Dict',
      kind: 'openai-compatible',
      async complete() {
        calls++;
        return {
          text: JSON.stringify({
            word: 'intact',
            lemma: 'intact',
            phonetic: '/ɪnˈtækt/',
            pos: 'adj.',
            meaningInContext: '（时间轴）完整无损的，未被破坏的',
            generalMeaning: '完好无损的；原封不动的',
          }),
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const req = {
      word: 'intact.',
      contextText: 'Your original timing stays fully intact.',
      contextTranslation: '原始时间轴则始终保持完整不变。',
      sourceLang: 'en',
      targetLang: 'zh-CN',
    };

    const first = await lookupWordInContext(req, llm);
    expect(first.cached).toBe(false);
    expect(first.word).toBe('intact');
    expect(first.meaningInContext).toContain('完整无损');
    expect(calls).toBe(1);
    expect(getWordLookupCacheSize()).toBe(1);

    const second = await lookupWordInContext({ ...req, word: 'INTACT' }, llm);
    expect(second.cached).toBe(true);
    expect(second.meaningInContext).toBe(first.meaningInContext);
    expect(calls).toBe(1);

    // Offline Zero-Key fallback without LLM provider
    clearWordLookupCache();
    const offline = await lookupWordInContext(req);
    expect(offline.cached).toBe(false);
    expect(offline.phonetic).toBe('/ɪnˈtækt/');
    expect(offline.meaningInContext).toContain('原始时间轴');
  });
});

describe('2026 LLM & ASR cost estimator', () => {
  it('computes LLM token costs with prompt-cache discount and $0 for local Ollama', () => {
    const claudeUncached = estimateLlmCostUsd({
      model: 'claude-haiku-4-5',
      inputTokens: 100_000,
      outputTokens: 10_000,
      cachedInputTokens: 0,
    });
    const claudeCached = estimateLlmCostUsd({
      model: 'claude-haiku-4-5',
      inputTokens: 100_000,
      outputTokens: 10_000,
      cachedInputTokens: 80_000,
    });
    expect(claudeUncached).toBeCloseTo(0.15, 5); // 0.1 * $1 + 0.01 * $5
    expect(claudeCached).toBeLessThan(claudeUncached);
    expect(claudeCached).toBeCloseTo(0.078, 5); // 0.02*$1 + 0.08*$0.1 + 0.01*$5

    expect(
      estimateLlmCostUsd({
        providerId: 'ollama',
        model: 'qwen2.5:7b',
        inputTokens: 500_000,
        outputTokens: 100_000,
      }),
    ).toBe(0);
  });

  it('computes ASR audio duration costs respecting Groq minimum billable window and free SenseVoice', () => {
    // Groq 3s chunk is billed at minBillableSeconds = 10s ($0.04 / 3600 * 10)
    const groqShort = estimateAsrCostUsd({
      providerId: 'groq-whisper-turbo',
      model: 'whisper-large-v3-turbo',
      durationSeconds: 3,
      minBillableSeconds: 10,
    });
    const groq10s = estimateAsrCostUsd({
      providerId: 'groq-whisper-turbo',
      model: 'whisper-large-v3-turbo',
      durationSeconds: 10,
      minBillableSeconds: 10,
    });
    expect(groqShort).toBe(groq10s);
    expect(groq10s).toBeGreaterThan(0);

    const elevenLabs1Min = estimateAsrCostUsd({
      providerId: 'elevenlabs-scribe',
      model: 'scribe_v1',
      durationSeconds: 60,
    });
    expect(elevenLabs1Min).toBeCloseTo(0.4 / 60, 5);

    const freeSenseVoice = estimateAsrCostUsd({
      providerId: 'siliconflow-sensevoice',
      model: 'FunAudioLLM/SenseVoiceSmall',
      durationSeconds: 600,
    });
    expect(freeSenseVoice).toBe(0);
  });
});
