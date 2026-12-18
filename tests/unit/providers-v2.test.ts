import { describe, expect, it, vi } from 'vitest';
import type { AsrProfile, AsrResult, LlmProfile } from '@/shared/types';
import { ANTHROPIC_API_VERSION, createAsrProvider, createLlmProvider } from '@/providers';
import type { WebSocketLikeConstructor } from '@/providers/asr/deepgram';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public url: string;
  public readyState = 0;
  public binaryType: BinaryType = 'blob';
  public sent: Array<string | ArrayBuffer> = [];
  public onopen: ((ev: Event) => void) | null = null;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;
  public onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      }
    });
  }

  public send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  public emitJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  public close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

describe('AnthropicLlmProvider (Claude Messages API + Prompt Caching)', () => {
  const profile: LlmProfile = {
    id: 'anthropic-claude',
    name: 'Anthropic Claude',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'mock-ant-test-token',
    model: 'claude-haiku-4-5',
    supportsJsonMode: true,
  };

  it('sends required Anthropic headers, ephemeral cache_control on system block, and parses cache_read_input_tokens', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({
        id: 'msg_01',
        content: [{ type: 'text', text: '{"1":"欢迎来到 Claude 双语字幕。"}' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 40,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 360,
          output_tokens: 22,
        },
      });
    });

    const provider = createLlmProvider(profile, { fetchImpl: fetchMock });
    expect(provider.kind).toBe('anthropic');

    const res = await provider.complete({
      messages: [
        { role: 'system', content: 'Translate into Simplified Chinese.', cacheable: true },
        { role: 'user', content: '{"1":"Welcome to Claude bilingual subtitles."}' },
      ],
      temperature: 0.1,
      maxTokens: 512,
    });

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('mock-ant-test-token');
    expect(headers['anthropic-version']).toBe(ANTHROPIC_API_VERSION);
    expect(headers['anthropic-dangerous-direct-browser-access']).toBe('true');

    const parsedBody = JSON.parse(String(capturedInit?.body)) as {
      model: string;
      max_tokens: number;
      system: Array<{ type: string; text: string; cache_control?: { type: string } }>;
    };
    expect(parsedBody.model).toBe('claude-haiku-4-5');
    expect(parsedBody.max_tokens).toBe(512);
    expect(parsedBody.system[0].cache_control).toEqual({ type: 'ephemeral' });

    expect(res.text).toBe('{"1":"欢迎来到 Claude 双语字幕。"}');
    expect(res.usage).toEqual({
      inputTokens: 400, // 40 uncached + 360 cache_read
      outputTokens: 22,
      cachedInputTokens: 360,
    });
  });

  it('maps HTTP 401 and 429 Retry-After accurately and supports healthCheck', async () => {
    const authFailFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({ error: { message: 'invalid x-api-key' } }, 401),
    );
    const badProvider = createLlmProvider(profile, { fetchImpl: authFailFetch });
    const hc = await badProvider.healthCheck();
    expect(hc.ok).toBe(false);
    expect(hc.errorCode).toBe('LLM_AUTH_FAILED');

    const rateLimitFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({ error: { message: 'rate limited' } }, 429, { 'retry-after': '2' }),
    );
    const rlProvider = createLlmProvider(profile, { fetchImpl: rateLimitFetch });
    await expect(
      rlProvider.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      code: 'LLM_RATE_LIMITED',
      retryable: true,
      retryAfterMs: 2000,
    });
  });
});

describe('ElevenLabsAsrProvider, AssemblyAiAsrProvider & DashScopeAsrProvider', () => {
  it('handles ElevenLabs Scribe batch word timestamps + realtime token WS streaming', async () => {
    MockWebSocket.instances = [];
    const elProfile: AsrProfile = {
      id: 'elevenlabs-scribe',
      name: 'ElevenLabs Scribe',
      kind: 'elevenlabs-scribe',
      baseUrl: 'https://api.elevenlabs.io/v1',
      apiKey: 'xi-test-key',
      model: 'scribe_v1',
      streaming: true,
      wordTimestamps: true,
      diarize: true,
    };

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers['xi-api-key']).toBe('xi-test-key');

      if (url.endsWith('/speech-to-text')) {
        return jsonResponse({
          language_code: 'en',
          text: 'Hello SubFlow',
          words: [
            { text: 'Hello', start: 0.2, end: 0.5, type: 'word', speaker_id: 0 },
            { text: ' ', start: 0.5, end: 0.55, type: 'spacing' },
            { text: 'SubFlow', start: 0.55, end: 1.0, type: 'word', speaker_id: 0 },
          ],
        });
      }
      if (url.endsWith('/single-use-token/realtime_scribe')) {
        return jsonResponse({ token: 'sut-123' });
      }
      return jsonResponse({ models: [] });
    });

    const provider = createAsrProvider(elProfile, {
      fetchImpl: fetchMock,
      WebSocketImpl: MockWebSocket as unknown as WebSocketLikeConstructor,
    });

    const batchRes = await provider.transcribeBatch!(new Uint8Array([1, 2, 3, 4]), {
      chunkStartMs: 5000,
    });
    expect(batchRes.timingPrecision).toBe('word');
    expect(batchRes.words).toHaveLength(2);
    expect(batchRes.words![0]).toMatchObject({
      text: 'Hello',
      startMs: 5200,
      endMs: 5500,
      speaker: 'S0',
    });
    expect(batchRes.words![1]).toMatchObject({
      text: 'SubFlow',
      startMs: 5550,
      endMs: 6000,
      hasLeadingSpace: true,
    });

    // Realtime streaming via single-use token
    const streamResults: AsrResult[] = [];
    const session = await provider.openStream!({
      onResult: (r) => streamResults.push(r),
      onError: () => {},
      onClose: () => {},
    });
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toContain('wss://api.elevenlabs.io/v1/speech-to-text/realtime');
    expect(ws.url).toContain('token=sut-123');

    session.send(new Int16Array([100, -100, 200, -200]));
    expect(JSON.parse(String(ws.sent[0]))).toMatchObject({
      message_type: 'input_audio_chunk',
      sample_rate: 16000,
    });

    ws.emitJson({
      message_type: 'committed_transcript_with_timestamps',
      text: 'Live stream works.',
      words: [
        { text: 'Live', start: 0.1, end: 0.3, type: 'word' },
        { text: 'stream', start: 0.35, end: 0.7, type: 'word' },
        { text: 'works.', start: 0.75, end: 1.1, type: 'word' },
      ],
    });
    expect(streamResults).toHaveLength(1);
    expect(streamResults[0].isFinal).toBe(true);
    expect(streamResults[0].words).toHaveLength(3);
    await session.close();
  });

  it('handles AssemblyAI upload -> transcript -> polling workflow and 401 auth errors', async () => {
    const aaiProfile: AsrProfile = {
      id: 'assemblyai',
      name: 'AssemblyAI',
      kind: 'assemblyai',
      baseUrl: 'https://api.assemblyai.com/v2',
      apiKey: 'aai-secret',
      model: 'universal-2',
      streaming: false,
      wordTimestamps: true,
      diarize: true,
    };

    let pollCount = 0;
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe('aai-secret');

      if (url.endsWith('/upload')) {
        return jsonResponse({ upload_url: 'https://cdn.assemblyai.com/upload/abc' });
      }
      if (url.endsWith('/transcript') && init?.method === 'POST') {
        return jsonResponse({ id: 'tr-99', status: 'queued' });
      }
      if (url.endsWith('/transcript/tr-99')) {
        pollCount++;
        if (pollCount === 1) {
          return jsonResponse({ id: 'tr-99', status: 'processing' });
        }
        return jsonResponse({
          id: 'tr-99',
          status: 'completed',
          language_code: 'en',
          text: 'Universal two ready.',
          words: [
            { text: 'Universal', start: 100, end: 480, confidence: 0.99, speaker: 'A' },
            { text: 'two', start: 510, end: 720, confidence: 0.98, speaker: 'A' },
            { text: 'ready.', start: 760, end: 1150, confidence: 0.99, speaker: 'A' },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const { AssemblyAiAsrProvider } = await import('@/providers/asr/assemblyai');
    const provider = new AssemblyAiAsrProvider(aaiProfile, {
      fetchImpl: fetchMock,
      pollIntervalMs: 1,
    });

    const res = await provider.transcribeBatch(new Uint8Array([9, 8, 7]), { chunkStartMs: 2000 });
    expect(pollCount).toBe(2);
    expect(res.text).toBe('Universal two ready.');
    expect(res.words![0]).toMatchObject({
      text: 'Universal',
      startMs: 2100,
      endMs: 2480,
      speaker: 'SA',
    });
  });

  it('handles DashScope Paraformer millisecond sentence/word format and 429 rate-limit mapping', async () => {
    const dsProfile: AsrProfile = {
      id: 'aliyun-dashscope',
      name: '阿里云百炼 Paraformer',
      kind: 'dashscope',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'mock-dashscope',
      model: 'paraformer-v2',
      streaming: false,
      wordTimestamps: true,
    };

    const okFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({
        output: {
          sentences: [
            {
              begin_time: 200,
              end_time: 1400,
              text: '百炼语音识别测试。',
              speaker_id: 1,
              words: [
                { begin_time: 200, end_time: 600, text: '百炼' },
                { begin_time: 600, end_time: 1050, text: '语音识别' },
                { begin_time: 1050, end_time: 1400, text: '测试', punctuation: '。' },
              ],
            },
          ],
        },
      }),
    );

    const provider = createAsrProvider(dsProfile, { fetchImpl: okFetch });
    const res = await provider.transcribeBatch!(new Uint8Array([1, 2]), { chunkStartMs: 10_000 });
    expect(res.timingPrecision).toBe('word');
    expect(res.words).toHaveLength(3);
    expect(res.words![0]).toMatchObject({ text: '百炼', startMs: 10_200, endMs: 10_600, speaker: 'S1' });
    expect(res.words![2].text).toBe('测试。');

    const rlFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({ error: 'Too many requests' }, 429),
    );
    const rlProvider = createAsrProvider(dsProfile, { fetchImpl: rlFetch });
    await expect(rlProvider.transcribeBatch!(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'ASR_RATE_LIMITED',
      retryable: true,
    });
  });
});
