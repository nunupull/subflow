import { describe, expect, it, vi } from 'vitest';
import {
  alignSegmentedTextToWords,
  extractVideoGlossary,
  generateVideoSummary,
  lookupWordInContext,
  parseJsonIdMap,
  runInterleavedSubtitlePipeline,
  stripReasoningBlocks,
  type ChunkCompletedEvent,
} from '@/core';
import {
  AnthropicLlmProvider,
  GeminiLlmProvider,
  OpenAiCompatLlmProvider,
  ProviderError,
  isAbortLike,
} from '@/providers';
import { PRESET_LLM_PROFILES } from '@/shared/constants';
import type {
  LlmCompleteOptions,
  LlmProvider,
  SubtitleCue,
  TranscriptInput,
  WordToken,
} from '@/shared/types';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const VOCAB = [
  'welcome',
  'today',
  'we',
  'build',
  'fast',
  'live',
  'subtitle',
  'streams',
  'for',
  'modern',
  'web',
  'video',
  'players',
  'using',
  'smart',
  'chunk',
  'queues',
  'and',
  'clean',
  'pause',
  'splits',
  'with',
  'zero',
  'delay',
];

/**
 * 构造 45 分钟（2,700,000 ms）、6,000 词的模拟 YouTube ASR 词流，
 * 每 ~12 词注入一次 >= 760ms 的自然声学停顿，总跨度精确覆盖 00:00 ~ 45:00
 */
function build45Min6000WordTranscript(): TranscriptInput {
  const totalWords = 6000;
  const words: WordToken[] = new Array(totalWords);
  let cursorMs = 0;

  for (let i = 0; i < totalWords; i++) {
    const word = VOCAB[i % VOCAB.length];
    const wordDur = 365;
    const isNaturalPause = i > 0 && i % 12 === 0;
    if (isNaturalPause) {
      cursorMs += 780;
    } else if (i > 0) {
      cursorMs += 20;
    }
    words[i] = {
      text: word,
      startMs: cursorMs,
      endMs: cursorMs + wordDur,
      hasLeadingSpace: i > 0,
    };
    cursorMs += wordDur;
  }

  return {
    videoKey: 'youtube:long45m6000w:main',
    language: 'en',
    origin: 'native-asr',
    timingPrecision: 'word',
    durationMs: words[words.length - 1].endMs,
    words,
    isStreaming: false,
    title: '45-Minute Systems Lecture on Streaming Subtitles',
  };
}

/**
 * 从断句请求 user prompt 中提取待断句原文并按 <= 38 字符自然行宽插入 `<br>`，外层包裹 `<think>` 推理块
 */
function mockSegmentTranscriptText(userContent: string): string {
  const marker = 'Transcript to segment:\n';
  const idx = userContent.indexOf(marker);
  const raw = (idx >= 0 ? userContent.slice(idx + marker.length) : userContent)
    .replace(/\s*\/\s*/g, ' ')
    .trim();
  const tokens = raw.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let buf: string[] = [];
  let chars = 0;
  for (const tok of tokens) {
    if (buf.length > 0 && chars + 1 + tok.length > 38) {
      const first = buf[0];
      lines.push(`${first[0].toUpperCase()}${first.slice(1)} ${buf.slice(1).join(' ')}.`.trim());
      buf = [tok];
      chars = tok.length;
    } else {
      buf.push(tok);
      chars += (buf.length > 1 ? 1 : 0) + tok.length;
    }
  }
  if (buf.length > 0) {
    const first = buf[0];
    lines.push(
      buf.length > 1
        ? `${first[0].toUpperCase()}${first.slice(1)} ${buf.slice(1).join(' ')}.`
        : `${first[0].toUpperCase()}${first.slice(1)}.`,
    );
  }
  return `<think>Analyzing ${tokens.length} spoken words and acoustic pause hints before inserting breaks...</think>\n${lines.join('<br>')}`;
}

/**
 * 从翻译请求 user prompt 中解析 JSON payload 并为每个槽位生成中文译文，外层包裹 `<think>` 推理块
 */
function mockTranslateJsonPayload(userContent: string): string {
  const marker = 'TRANSLATE THIS JSON OBJECT:\n';
  const after = userContent.split(marker)[1] ?? userContent;
  const jsonPart = after.split('\n\nUPCOMING CONTEXT')[0]?.trim() ?? after.trim();
  const parsed = JSON.parse(jsonPart) as Record<string, string>;
  const out: Record<string, string> = {};
  for (const [k, src] of Object.entries(parsed)) {
    out[k] = `【中文译文#${k}】${src.slice(0, 18)}`;
  }
  return `<think>Translating ${Object.keys(parsed).length} subtitle lines coherently...</think>\n${JSON.stringify(out)}`;
}

function verifyMonotonicNoOverlap(cues: ReadonlyArray<SubtitleCue>, label: string): void {
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (c.index !== i) {
      throw new Error(`[${label}] Expected cue[${i}].index === ${i}, got ${c.index}`);
    }
    if (c.endMs <= c.startMs) {
      throw new Error(`[${label}] Invalid cue duration at ${i}: ${c.startMs}..${c.endMs}`);
    }
    if (c.text.includes('<think') || (c.translation && c.translation.includes('<think'))) {
      throw new Error(`[${label}] Unstripped <think> tag leaked at cue ${i}`);
    }
    if (i > 0) {
      const prev = cues[i - 1];
      if (c.startMs <= prev.startMs) {
        throw new Error(
          `[${label}] Non-monotonic startMs at ${i}: prev=${prev.startMs}, curr=${c.startMs}`,
        );
      }
      if (c.startMs < prev.endMs) {
        throw new Error(
          `[${label}] Overlapping cues at ${i - 1}->${i}: prev.endMs=${prev.endMs} > curr.startMs=${c.startMs}`,
        );
      }
    }
  }
}

describe('Playhead-first interleaved streaming pipeline (45-min / 6,000-word benchmark)', () => {
  it(
    'delivers first bilingual subtitles at 15:00 playhead in < 250ms (~2 RTTs at 80ms/call) and completes full 45-min video with strictly monotonic timeline',
    async () => {
      const transcript = build45Min6000WordTranscript();
      expect(transcript.words).toHaveLength(6000);
      // 总时长约 45 分钟（~2,700s）
      expect(transcript.durationMs!).toBeGreaterThan(2_600_000);

      const abortCtrl = new AbortController();
      const playheadMs = 15 * 60 * 1000; // 15:00 (900,000 ms)
      const fixedLlmLatencyMs = 80;
      let totalLlmCalls = 0;

      const slowThinkingLlm: LlmProvider = {
        id: 'mock-slow-80ms',
        name: 'Mock 80ms Thinking LLM',
        kind: 'openai-compatible',
        async complete(opts: LlmCompleteOptions) {
          totalLlmCalls++;
          await sleepWithSignal(fixedLlmLatencyMs, opts.signal);
          const sys = opts.messages[0]?.content ?? '';
          const user = opts.messages[opts.messages.length - 1]?.content ?? '';
          if (sys.includes('subtitle segmentation editor')) {
            return {
              text: stripReasoningBlocks(mockSegmentTranscriptText(user)),
              usage: { inputTokens: 120, outputTokens: 110 },
            };
          }
          return {
            text: stripReasoningBlocks(mockTranslateJsonPayload(user)),
            usage: { inputTokens: 160, outputTokens: 140 },
          };
        },
        async healthCheck() {
          return { ok: true };
        },
      };

      const t0 = performance.now();
      let baselineMs = -1;
      let baselineCueCount = 0;
      let firstPlayheadBilingualMs = -1;
      let firstChunkEvent: ChunkCompletedEvent | null = null;

      try {
        const result = await runInterleavedSubtitlePipeline(transcript, {
          segmentMode: 'llm',
          llmProvider: slowThinkingLlm,
          playheadMs,
          concurrency: 3,
          sourceLang: 'en',
          targetLang: 'zh-CN',
          signal: abortCtrl.signal,
          onInitialBaseline: (initialCues) => {
            baselineMs = performance.now() - t0;
            baselineCueCount = initialCues.length;
            verifyMonotonicNoOverlap(initialCues, 'baseline');
          },
          onChunkCompleted: (ev) => {
            if (!firstChunkEvent) {
              firstChunkEvent = ev;
            }
            if (firstPlayheadBilingualMs < 0) {
              const hitCue = ev.allCues.find(
                (c) =>
                  c.startMs <= playheadMs + 1500 &&
                  c.endMs >= playheadMs - 1500 &&
                  c.translationStatus === 'done' &&
                  Boolean(c.translation?.includes('【中文译文#')),
              );
              if (hitCue) {
                firstPlayheadBilingualMs = performance.now() - t0;
              }
            }
            verifyMonotonicNoOverlap(ev.allCues, `chunk-${ev.chunkIndex}`);
          },
        });

        const totalWallMs = performance.now() - t0;
        console.info(
          `[perf-benchmark 45m/6000w] baseline=${baselineMs.toFixed(2)}ms (${baselineCueCount} cues), TTFS@15:00=${firstPlayheadBilingualMs.toFixed(1)}ms, full=${totalWallMs.toFixed(0)}ms (${result.totalChunks} chunks, ${totalLlmCalls} calls)`,
        );

        // 1. 瞬时规则基线已发出，全片时间轴零空白（单跑 ~12-30ms，放宽至 < 120ms 防全量并发套件抖动）
        expect(baselineMs).toBeGreaterThanOrEqual(0);
        expect(baselineMs).toBeLessThan(120);
        expect(baselineCueCount).toBeGreaterThan(400);

        // 2. 首屏双语在基线发出后 < 250ms（仅 2 次串行 80ms RTT ≈ 180ms，总耗时 < 360ms，而非旧架构 32*80 = 2560ms+）即命中 15:00 播放点
        expect(firstPlayheadBilingualMs).toBeGreaterThan(140);
        expect(firstPlayheadBilingualMs - baselineMs).toBeLessThan(250);
        expect(firstPlayheadBilingualMs).toBeLessThan(360);
        expect(firstChunkEvent!.isSprint).toBe(true);
        expect(firstChunkEvent!.patchCues.every((c) => c.translationStatus === 'done')).toBe(true);

        // 3. 全片在并发池（concurrency=3）下快速完成，所有句子全部产出干净中文译文、严格单调无重叠
        expect(result.completedChunks).toBe(result.totalChunks);
        expect(result.effectiveSegmentMode).toBe('llm');
        expect(result.fallbackChunks).toBe(0);
        expect(result.failedTranslations).toBe(0);
        expect(result.translatedCues).toBe(result.cues.length);
        expect(totalLlmCalls).toBe(result.totalChunks * 2);
        expect(totalWallMs).toBeLessThan(result.totalChunks * fixedLlmLatencyMs * 1.35);
        verifyMonotonicNoOverlap(result.cues, 'final');
      } finally {
        abortCtrl.abort();
      }
    },
    15_000,
  );

  it('degrades a timed-out segmentation chunk to rule cues in ~1ms with 0 retries and immediately finishes translating that chunk', async () => {
    const words: WordToken[] = Array.from({ length: 140 }, (_, i) => ({
      text: VOCAB[i % VOCAB.length],
      startMs: i * 450 + Math.floor(i / 10) * 800,
      endMs: i * 450 + Math.floor(i / 10) * 800 + 360,
      hasLeadingSpace: i > 0,
    }));

    const input: TranscriptInput = {
      videoKey: 'youtube:timeout-degrade:main',
      language: 'en',
      origin: 'native-asr',
      timingPrecision: 'word',
      words,
      isStreaming: false,
    };

    let segCalls = 0;
    let transCalls = 0;

    const flakySegLlm: LlmProvider = {
      id: 'flaky-seg',
      name: 'Flaky Seg LLM',
      kind: 'openai-compatible',
      async complete(opts) {
        const sys = opts.messages[0]?.content ?? '';
        const user = opts.messages[opts.messages.length - 1]?.content ?? '';
        if (sys.includes('subtitle segmentation editor')) {
          segCalls++;
          // 第 1 个分片断句故意挂起超时（模拟上游网关死锁）
          if (segCalls === 1) {
            await sleepWithSignal(5000, opts.signal);
          }
          await sleepWithSignal(10, opts.signal);
          return { text: stripReasoningBlocks(mockSegmentTranscriptText(user)) };
        }
        transCalls++;
        await sleepWithSignal(10, opts.signal);
        return { text: stripReasoningBlocks(mockTranslateJsonPayload(user)) };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const t0 = performance.now();
    const res = await runInterleavedSubtitlePipeline(input, {
      segmentMode: 'llm',
      llmProvider: flakySegLlm,
      playheadMs: 0,
      concurrency: 2,
      chunkSegmentTimeoutMs: 60, // 60ms 单分片断句硬超时
      sourceLang: 'en',
      targetLang: 'zh-CN',
    });
    const elapsed = performance.now() - t0;

    // 挂起分片在 60ms 硬超时后 0 重试（segCalls 等于总分片数，无二次重试），立即规则降级并完成全片双语翻译
    expect(elapsed).toBeLessThan(400);
    expect(segCalls).toBe(res.totalChunks);
    expect(transCalls).toBe(res.totalChunks);
    expect(res.fallbackChunks).toBe(1);
    expect(res.failedTranslations).toBe(0);
    expect(res.translatedCues).toBe(res.cues.length);
    expect(res.cues.every((c) => c.translationStatus === 'done' && Boolean(c.translation))).toBe(
      true,
    );
  });

  it('supports dynamic Seek reprioritization so a newly seeked playhead chunk jumps to the front of the queue', async () => {
    const transcript = build45Min6000WordTranscript();
    const completedChunkOrder: number[] = [];

    const task = runInterleavedSubtitlePipeline(transcript, {
      segmentMode: 'rule',
      playheadMs: 0,
      concurrency: 1,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      llmProvider: {
        id: 'seek-mock',
        name: 'Seek Mock',
        kind: 'openai-compatible',
        async complete(opts) {
          await sleepWithSignal(25, opts.signal);
          const user = opts.messages[opts.messages.length - 1]?.content ?? '';
          return { text: stripReasoningBlocks(mockTranslateJsonPayload(user)) };
        },
        async healthCheck() {
          return { ok: true };
        },
      },
      onChunkCompleted: (ev) => {
        completedChunkOrder.push(ev.chunkIndex);
        // 第 0 片刚完成时模拟用户拖动进度条到 30:00 (1,800,000 ms)
        if (completedChunkOrder.length === 1) {
          task.reprioritize(30 * 60 * 1000);
        }
      },
    });

    const res = await task;
    expect(res.completedChunks).toBe(res.totalChunks);
    expect(completedChunkOrder[0]).toBe(0);
    // 第 2 个完成的分片应当直接跳到 30:00 附近的高索引分片，而非顺序跑 chunk 1
    expect(completedChunkOrder[1]).toBeGreaterThan(15);
  });
});

describe('Reasoning <think> stripping, preset models, hard timeouts & parameter adaptation', () => {
  it('strips closed, multiline, template-prefixed, and truncated <think>/<thinking> blocks cleanly across all parsers', () => {
    expect(
      stripReasoningBlocks('<think>\nLong chain of thought...\n</think>\nHello<br>World'),
    ).toBe('Hello<br>World');
    expect(
      stripReasoningBlocks('<thinking attr="1">step 1</thinking> {"1":"你好"} <think>truncated...'),
    ).toBe('{"1":"你好"}');
    expect(stripReasoningBlocks('Implicit template thought without open tag</think>\nDone!')).toBe(
      'Done!',
    );

    const tokens: WordToken[] = [
      { text: 'hello', startMs: 0, endMs: 300 },
      { text: 'world', startMs: 350, endMs: 700 },
    ];
    const aligned = alignSegmentedTextToWords(
      tokens,
      '<think>Let me analyze 500 tokens of grammar unrelated to the words...</think>\nHello world!',
    );
    expect(aligned.similarity).toBe(1);
    expect(aligned.cues[0].text).toBe('Hello world!');

    const idMap = parseJsonIdMap(
      '<think>Drafting JSON {"1":"bad draft"} ...</think>\n{"1":"精准译文"}',
      ['1'],
    );
    expect(idMap.translations).toEqual({ '1': '精准译文' });

    // Intelligence modules defensive stripping
    return Promise.all([
      generateVideoSummary(
        [{ id: 'c1', startMs: 1000, endMs: 3000, text: 'Distributed consensus explained.' }],
        {
          videoKey: 'youtube:v1:main',
          llmProvider: {
            id: 'm',
            name: 'M',
            kind: 'openai-compatible',
            complete: async () => ({
              text: '<think>reasoning...</think>{"tldr":["分布式共识"],"chapters":[{"cueId":"c1","title":"共识导论"}],"keywords":["Raft"]}',
            }),
            healthCheck: async () => ({ ok: true }),
          },
        },
      ).then((sum) => {
        expect(sum.generatedBy).toBe('llm');
        expect(sum.chapters[0].title).toBe('共识导论');
      }),
      lookupWordInContext(
        { word: 'consensus', contextText: 'Distributed consensus explained.' },
        {
          id: 'm',
          name: 'M',
          kind: 'openai-compatible',
          complete: async () => ({
            text: '<thinking>lexical analysis</thinking>{"word":"consensus","meaningInContext":"共识机制","generalMeaning":"一致意见"}',
          }),
          healthCheck: async () => ({ ok: true }),
        },
      ).then((lk) => {
        expect(lk.meaningInContext).toBe('共识机制');
      }),
      extractVideoGlossary(
        [{ startMs: 0, endMs: 2000, text: 'SubFlow uses IndexedDB for subtitle caching.' }],
        {
          videoKey: 'youtube:v1:main',
          llmProvider: {
            id: 'm',
            name: 'M',
            kind: 'openai-compatible',
            complete: async () => ({
              text: '<think>picking terms</think>{"terms":[{"source":"SubFlow","target":"SubFlow 字幕"}]}',
            }),
            healthCheck: async () => ({ ok: true }),
          },
        },
      ).then((gl) => {
        expect(gl.entries.some((e) => e.target === 'SubFlow 字幕')).toBe(true);
      }),
    ]);
  });

  it('updates PRESET_LLM_PROFILES defaults to fast non-reasoning official models', () => {
    const deepseek = PRESET_LLM_PROFILES.find((p) => p.id === 'deepseek')!;
    expect(deepseek.model).toBe('deepseek-chat');
    expect(deepseek.availableModels).toEqual(['deepseek-chat', 'deepseek-reasoner']);

    const openai = PRESET_LLM_PROFILES.find((p) => p.id === 'openai')!;
    expect(openai.model).toBe('gpt-4.1-mini');
    expect(openai.availableModels).toEqual(['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-5-mini']);

    const siliconflow = PRESET_LLM_PROFILES.find((p) => p.id === 'siliconflow')!;
    expect(siliconflow.model).toBe('deepseek-ai/DeepSeek-V3');
    expect(siliconflow.availableModels).toEqual([
      'deepseek-ai/DeepSeek-V3',
      'Qwen/Qwen2.5-32B-Instruct',
      'Qwen/Qwen3-32B',
    ]);
  });

  it('adapts Qwen3 enable_thinking:false and gpt-5-mini reasoning params, and auto-strips extension fields on HTTP 400', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];

    // 1. Qwen/Qwen3-32B -> enable_thinking: false + strips <think> from response
    const qwenFetch = vi.fn<typeof fetch>(async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({
        choices: [{ message: { content: '<think>short</think>{"1":"你好"}' } }],
      });
    });
    const qwenProvider = new OpenAiCompatLlmProvider(
      {
        id: 'siliconflow',
        name: 'SiliconFlow',
        kind: 'openai-compatible',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: 'sk-sf',
        model: 'Qwen/Qwen3-32B',
        supportsJsonMode: true,
      },
      { fetchImpl: qwenFetch },
    );
    const qwenRes = await qwenProvider.complete({
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.1,
      jsonMode: true,
    });
    expect(sentBodies[0].enable_thinking).toBe(false);
    expect(qwenRes.text).toBe('{"1":"你好"}');

    // 显式带 thinking 后缀的模型不附加 enable_thinking: false
    await qwenProvider.complete({
      model: 'Qwen/Qwen3-32B-Thinking',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(sentBodies[1].enable_thinking).toBeUndefined();

    // 2. gpt-5-mini -> 不传非 1 temperature，maxTokens -> max_completion_tokens，附加 reasoning_effort: 'low'
    const gpt5Bodies: Array<Record<string, unknown>> = [];
    const gpt5Fetch = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      gpt5Bodies.push(parsed);
      // 模拟第三方中转第一次因不识别 reasoning_effort / response_format 返回 HTTP 400
      if (gpt5Bodies.length === 1) {
        return jsonResponse({ error: { message: 'Unrecognized parameter: reasoning_effort' } }, 400);
      }
      return jsonResponse({
        choices: [{ message: { content: '{"1":"自动剥离重试成功"}' } }],
      });
    });
    const gpt5Provider = new OpenAiCompatLlmProvider(
      {
        id: 'openai',
        name: 'OpenAI Proxy',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-oa',
        model: 'gpt-5-mini',
        supportsJsonMode: true,
      },
      { fetchImpl: gpt5Fetch },
    );
    const gpt5Res = await gpt5Provider.complete({
      messages: [{ role: 'user', content: 'translate' }],
      temperature: 0.1,
      maxTokens: 500,
      jsonMode: true,
    });

    expect(gpt5Fetch).toHaveBeenCalledTimes(2);
    // 第 1 次请求参数自适应检查
    expect(gpt5Bodies[0].temperature).toBeUndefined();
    expect(gpt5Bodies[0].max_tokens).toBeUndefined();
    expect(gpt5Bodies[0].max_completion_tokens).toBe(500);
    expect(gpt5Bodies[0].reasoning_effort).toBe('low');
    expect(gpt5Bodies[0].response_format).toEqual({ type: 'json_object' });
    // 第 2 次 400 容错重试已自动剥离扩展字段
    expect(gpt5Bodies[1].reasoning_effort).toBeUndefined();
    expect(gpt5Bodies[1].response_format).toBeUndefined();
    expect(gpt5Bodies[1].enable_thinking).toBeUndefined();
    expect(gpt5Res.text).toBe('{"1":"自动剥离重试成功"}');
  });

  it('guards Gemini thinkingConfig to 2.5/3 models with 400 retry, and enforces hard timeouts across all 3 LLM providers', async () => {
    const geminiBodies: Array<Record<string, unknown>> = [];
    const geminiFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      geminiBodies.push(body);
      const genCfg = body.generationConfig as Record<string, unknown>;
      if (genCfg.thinkingConfig) {
        return jsonResponse({ error: { message: 'Thinking budget 0 not supported on pro' } }, 400);
      }
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: '<think>hidden</think>OK' }] } }],
      });
    });

    const gemini = new GeminiLlmProvider(
      {
        id: 'gemini',
        name: 'Gemini',
        kind: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-key',
        model: 'gemini-2.0-flash',
        thinkingBudget: 0,
      },
      { fetchImpl: geminiFetch },
    );

    // gemini-2.0-flash 不应携带 thinkingConfig
    await gemini.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(geminiFetch).toHaveBeenCalledTimes(1);
    expect(
      (geminiBodies[0].generationConfig as Record<string, unknown>).thinkingConfig,
    ).toBeUndefined();

    // gemini-2.5-pro 携带 thinkingConfig 遇 400 自动剥离并重试成功
    const proRes = await gemini.complete({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(geminiFetch).toHaveBeenCalledTimes(3);
    expect(
      (geminiBodies[1].generationConfig as Record<string, unknown>).thinkingConfig,
    ).toEqual({ thinkingBudget: 0 });
    expect(
      (geminiBodies[2].generationConfig as Record<string, unknown>).thinkingConfig,
    ).toBeUndefined();
    expect(proRes.text).toBe('OK');

    // 三大 Provider 硬超时测试（即使上游 fetch 完全挂起不响应 signal 也能准时脱困）
    const hangingFetch: typeof fetch = () => new Promise<Response>(() => {});

    const oaHang = new OpenAiCompatLlmProvider(
      {
        id: 'oa',
        name: 'OA',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-1',
        model: 'gpt-4.1-mini',
      },
      { fetchImpl: hangingFetch, defaultTimeoutMs: 40, healthCheckTimeoutMs: 35 },
    );
    const gmHang = new GeminiLlmProvider(
      {
        id: 'gm',
        name: 'GM',
        kind: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-1',
        model: 'gemini-2.5-flash-lite',
      },
      { fetchImpl: hangingFetch, defaultTimeoutMs: 40 },
    );
    const claudeHang = new AnthropicLlmProvider(
      {
        id: 'cl',
        name: 'Claude',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-1',
        model: 'claude-haiku-4-5',
      },
      { fetchImpl: hangingFetch, defaultTimeoutMs: 40 },
    );

    for (const p of [oaHang, gmHang, claudeHang]) {
      await expect(
        p.complete({ messages: [{ role: 'user', content: 'hang' }] }),
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        message: 'LLM 请求超时',
        retryable: true,
      });
    }

    const hc = await oaHang.healthCheck();
    expect(hc.ok).toBe(false);
    expect(hc.errorCode).toBe('NETWORK_ERROR');
    expect(hc.error).toContain('LLM 请求超时');

    // 调用方传入更短的 AbortSignal.timeout(25) 应以先触发者为准并同样抛出 ProviderError('LLM 请求超时')
    const longDefaultProvider = new OpenAiCompatLlmProvider(
      {
        id: 'oa2',
        name: 'OA2',
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-1',
        model: 'gpt-4.1-mini',
      },
      { fetchImpl: hangingFetch, defaultTimeoutMs: 10_000 },
    );
    await expect(
      longDefaultProvider.complete({
        messages: [{ role: 'user', content: 'short caller timeout' }],
        signal: AbortSignal.timeout(25),
      }),
    ).rejects.toBeInstanceOf(ProviderError);

    // 用户主动取消（常规 AbortController.abort()）仍保持 AbortError 供编排器静默取消
    const userCancel = new AbortController();
    setTimeout(() => userCancel.abort(), 15);
    await expect(
      longDefaultProvider.complete({
        messages: [{ role: 'user', content: 'user cancel' }],
        signal: userCancel.signal,
      }),
    ).rejects.toSatisfy((err: unknown) => isAbortLike(err));
  });
});
