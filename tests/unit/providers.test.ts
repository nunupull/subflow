import { describe, expect, it, vi } from 'vitest';
import type { AsrProfile, LlmProfile } from '@/shared/types';
import {
  CompanionClient,
  DeepgramAsrProvider,
  GeminiLlmProvider,
  OpenAiCompatAsrProvider,
  OpenAiCompatLlmProvider,
  ProviderError,
  SiliconFlowAsrProvider,
  cleanSenseVoiceOutput,
  createAsrProvider,
  createLlmProvider,
  type WebSocketLikeConstructor,
} from '@/providers';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

describe('LLM providers', () => {
  it('sends OpenAI-compatible payload, handles jsonMode, and maps 401/429 errors', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        choices: [{ message: { content: '{"1":"你好"}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4 },
      }),
    );

    const profile: LlmProfile = {
      id: 'deepseek',
      name: 'DeepSeek',
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
      model: 'deepseek-flash',
      supportsJsonMode: true,
    };
    const llm = createLlmProvider(profile, { fetchImpl: fetchMock });
    expect(llm).toBeInstanceOf(OpenAiCompatLlmProvider);

    const res = await llm.complete({
      messages: [{ role: 'user', content: 'hi' }],
      jsonMode: true,
    });
    expect(res.text).toBe('{"1":"你好"}');
    expect(res.usage?.cachedInputTokens).toBe(4);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(init?.body)).response_format).toEqual({ type: 'json_object' });

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'bad key' } }, 401));
    await expect(llm.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'LLM_AUTH_FAILED',
      retryable: false,
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'slow down' }, 429, { 'retry-after': '3' }),
    );
    await expect(llm.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'LLM_RATE_LIMITED',
      retryable: true,
      retryAfterMs: 3000,
    });
  });

  it('allows empty API key on local Ollama/stub endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    );
    const llm = new OpenAiCompatLlmProvider(
      {
        id: 'ollama',
        name: 'Ollama',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        model: 'qwen2.5:7b',
      },
      { fetchImpl: fetchMock },
    );
    const hc = await llm.healthCheck();
    expect(hc.ok).toBe(true);
  });

  it('calls native Gemini generateContent with x-goog-api-key, thinkingBudget: 0, and responseMimeType', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        candidates: [{ content: { parts: [{ text: '{"1":"ok"}' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
      }),
    );
    const gemini = new GeminiLlmProvider(
      {
        id: 'gemini',
        name: 'Gemini',
        kind: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-test',
        model: 'gemini-2.5-flash-lite',
        thinkingBudget: 0,
      },
      { fetchImpl: fetchMock },
    );

    const res = await gemini.complete({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
      ],
      jsonMode: true,
    });
    expect(res.text).toBe('{"1":"ok"}');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
    );
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIza-test');
    const body = JSON.parse(String(init?.body));
    expect(body.systemInstruction.parts[0].text).toBe('sys');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });
});

describe('ASR providers', () => {
  it('streams Deepgram Nova-3 over WS with token subprotocol, control messages, and timeline anchor', async () => {
    const sentFrames: unknown[] = [];
    let capturedUrl = '';
    let capturedProtocols: string | string[] | undefined;
    let instance: FakeWebSocket | null = null;

    class FakeWebSocket {
      public readyState = 0;
      public binaryType = 'blob';
      public onopen: (() => void) | null = null;
      public onmessage: ((ev: { data: unknown }) => void) | null = null;
      public onerror: (() => void) | null = null;
      public onclose: ((ev: { code: number; reason: string }) => void) | null = null;

      constructor(url: string, protocols?: string | string[]) {
        capturedUrl = url;
        capturedProtocols = protocols;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        instance = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }

      send(data: unknown) {
        sentFrames.push(data);
      }

      close(code = 1000, reason = '') {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const profile: AsrProfile = {
      id: 'dg',
      name: 'Deepgram',
      kind: 'deepgram',
      baseUrl: 'wss://api.deepgram.com/v1/listen',
      apiKey: 'dg-secret',
      model: 'nova-3',
      streaming: true,
      wordTimestamps: true,
      diarize: true,
    };

    const dg = createAsrProvider(profile, {
      WebSocketImpl: FakeWebSocket as unknown as WebSocketLikeConstructor,
    });
    expect(dg).toBeInstanceOf(DeepgramAsrProvider);

    const results: unknown[] = [];
    const utteranceEnds: number[] = [];
    const session = await dg.openStream!({
      initialTimeline: { epochId: 2, videoTimeMs: 10000, playbackRate: 1.5, paused: false },
      onResult: (r) => results.push(r),
      onUtteranceEnd: (t) => utteranceEnds.push(t),
      onError: () => {},
      onClose: () => {},
    });

    expect(capturedProtocols).toEqual(['token', 'dg-secret']);
    expect(capturedUrl).toContain('model=nova-3');
    expect(capturedUrl).toContain('encoding=linear16');
    expect(capturedUrl).toContain('utterance_end_ms=1000');
    expect(capturedUrl).toContain('diarize_model=latest');

    session.send(new Int16Array(1600)); // 100ms
    session.keepAlive();
    session.finalize();
    expect(sentFrames[1]).toBe(JSON.stringify({ type: 'KeepAlive' }));
    expect(sentFrames[2]).toBe(JSON.stringify({ type: 'Finalize' }));

    instance!.onmessage?.({
      data: JSON.stringify({
        type: 'Results',
        is_final: true,
        speech_final: true,
        channel: {
          detected_language: 'en',
          alternatives: [
            {
              transcript: 'Hello.',
              words: [{ word: 'hello', punctuated_word: 'Hello.', start: 1.0, end: 1.4, speaker: 0 }],
            },
          ],
        },
      }),
    });
    instance!.onmessage?.({ data: JSON.stringify({ type: 'UtteranceEnd', last_word_end: 2.0 }) });

    // 10000 + 1000 * 1.5 = 11500
    expect(results[0]).toMatchObject({
      text: 'Hello.',
      isFinal: true,
      speechFinal: true,
      epochId: 2,
      words: [{ text: 'Hello.', startMs: 11500, endMs: 12100, speaker: 'S0' }],
    });
    expect(utteranceEnds).toEqual([13000]);

    await session.close();
    expect(sentFrames[3]).toBe(JSON.stringify({ type: 'CloseStream' }));
  });

  it('sends OpenAI-compatible Groq verbose_json multipart request, shifts offsets, and filters hallucinations', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        text: 'Hello world',
        language: 'en',
        duration: 2.0,
        words: [
          { word: 'Hello', start: 0.2, end: 0.6 },
          { word: ' world', start: 0.7, end: 1.2 },
        ],
        segments: [
          { id: 0, start: 0.2, end: 1.2, text: 'Hello world', no_speech_prob: 0.05, avg_logprob: -0.2 },
          { id: 1, start: 1.3, end: 2.0, text: 'loop loop loop', compression_ratio: 3.1 },
        ],
      }),
    );

    const asr = new OpenAiCompatAsrProvider(
      {
        id: 'groq',
        name: 'Groq',
        kind: 'openai-compatible',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: 'gsk-test',
        model: 'whisper-large-v3-turbo',
        streaming: false,
        wordTimestamps: true,
        maxFileBytes: 1024 * 1024,
      },
      { fetchImpl: fetchMock },
    );

    const res = await asr.transcribeBatch(new Uint8Array([1, 2, 3, 4]), {
      chunkStartMs: 5000,
      language: 'en-US',
    });
    expect(res.words?.[0]).toMatchObject({ text: 'Hello', startMs: 5200, endMs: 5600 });
    expect(res.cues).toHaveLength(1); // hallucinated segment dropped

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    const form = init?.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('language')).toBe('en');
    expect(form.getAll('timestamp_granularities[]')).toContain('word');

    // Rejects oversized payload before uploading
    await expect(asr.transcribeBatch(new Uint8Array(2 * 1024 * 1024))).rejects.toBeInstanceOf(
      ProviderError,
    );
  });

  it('cleans SiliconFlow SenseVoiceSmall tags and aligns to VAD chunk interval', async () => {
    expect(cleanSenseVoiceOutput('<|zh|><|EMO_UNKNOWN|><|Speech|><|withitn|>你好世界。')).toEqual({
      text: '你好世界。',
      language: 'zh-CN',
      events: [],
      isNoSpeech: false,
    });

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ text: '<|en|><|NEUTRAL|><|Speech|>Hello from SenseVoice.' }),
    );
    const sf = new SiliconFlowAsrProvider(
      {
        id: 'sf',
        name: 'SiliconFlow',
        kind: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: 'sf-key',
        model: 'FunAudioLLM/SenseVoiceSmall',
        streaming: false,
        wordTimestamps: false,
      },
      { fetchImpl: fetchMock },
    );

    const res = await sf.transcribeBatch(new Uint8Array([1, 2]), {
      chunkStartMs: 2000,
      chunkEndMs: 5500,
    });
    expect(res.timingPrecision).toBe('vad-chunk');
    expect(res.language).toBe('en');
    expect(res.cues).toEqual([
      { id: 'sf-2000-5500', startMs: 2000, endMs: 5500, text: 'Hello from SenseVoice.' },
    ]);
  });

  it('supports optional CompanionClient healthCheck, submitJob, and pollJob', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ jobId: 'j1', status: 'queued' }))
      .mockResolvedValueOnce(jsonResponse({ jobId: 'j1', status: 'completed', progress: 1 }));

    const client = new CompanionClient(
      {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8765',
        apiKey: 'local-tok',
        preferFullBatch: true,
        useAsWsProxy: false,
      },
      { fetchImpl: fetchMock },
    );

    expect((await client.healthCheck()).ok).toBe(true);
    expect((await client.submitJob({ url: 'https://example.com/v', videoKey: 'web:1:main' })).jobId).toBe('j1');
    expect((await client.pollJob('j1')).status).toBe('completed');
  });
});
