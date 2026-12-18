import { describe, expect, it, vi } from 'vitest';
import type { LlmMessage, LlmProvider, SegmentedCue } from '@/shared/types';
import { buildNumberedSlots, parseJsonIdMap, translateCues } from '@/core/translation';
import { ProviderError } from '@/providers/errors';

function makeCues(texts: string[]): SegmentedCue[] {
  return texts.map((text, idx) => ({
    id: `cue-${idx + 1}`,
    index: idx,
    startMs: idx * 2000,
    endMs: idx * 2000 + 1800,
    rawText: text,
    text,
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  }));
}

describe('json-map parsing & validation', () => {
  it('strips markdown fences, handles nested wrapper, and reports missing/extra/untranslated IDs', () => {
    const { payload } = buildNumberedSlots([
      { id: 'c1', text: 'Welcome to this video.' },
      { id: 'c2', text: 'This sentence should be translated to Chinese.' },
      { id: 'c3', text: 'Goodbye.' },
    ]);

    const fenced = 'Here you go:\n```json\n{"translations": {"1": "欢迎观看本期视频。", "2": "This sentence should be translated to Chinese.", "99": "多余"}}\n```';
    const res = parseJsonIdMap(fenced, ['1', '2', '3'], {
      sourceTexts: payload,
      sourceLang: 'en',
      targetLang: 'zh-CN',
    });
    expect(res.parsedVia).toBe('json');
    expect(res.translations).toEqual({ '1': '欢迎观看本期视频。' });
    expect(res.extraIds).toEqual(['99']);
    expect(res.untranslatedIds).toEqual(['2']);
    expect(res.missingIds).toEqual(['2', '3']);
  });

  it('falls back to regex parsing for bracketed numbered lines', () => {
    const res = parseJsonIdMap('[1] 第一句\n[2] 第二句', ['1', '2']);
    expect(res.parsedVia).toBe('regex');
    expect(res.translations).toEqual({ '1': '第一句', '2': '第二句' });
    expect(res.missingIds).toEqual([]);
  });
});

describe('context-translator', () => {
  it('injects title & previous translated context across sequential batches', async () => {
    const seenMessages: LlmMessage[][] = [];
    const llm: LlmProvider = {
      id: 'mock',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete({ messages }) {
        seenMessages.push(messages);
        if (seenMessages.length === 1) {
          return { text: JSON.stringify({ '1': '你好', '2': '世界' }) };
        }
        return { text: JSON.stringify({ '1': '继续', '2': '学习' }) };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const cues = makeCues(['Hello', 'World', 'Keep', 'Learning']);
    const res = await translateCues(cues, {
      llmProvider: llm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      title: 'SubFlow Demo',
      batchSize: 2,
      concurrency: 1,
      contextWindowSize: 2,
    });

    expect(res.succeededCount).toBe(4);
    expect(seenMessages[0][0].content).toContain('SubFlow Demo');
    expect(seenMessages[1][1].content).toContain('PREVIOUS CONTEXT');
    expect(seenMessages[1][1].content).toContain('Hello => 你好');
  });

  it('performs binary-split retry on missing lines and isolates permanent single-cue failures', async () => {
    let calls = 0;
    const llm: LlmProvider = {
      id: 'mock',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete({ messages }) {
        calls++;
        const user = messages[messages.length - 1].content;
        const targetBlock = user.split('TRANSLATE THIS JSON OBJECT:')[1]?.split('UPCOMING CONTEXT')[0] ?? user;
        // First call returns only key 1 (75% missing -> triggers binary split on [2, 3, 4])
        if (calls === 1) {
          return { text: JSON.stringify({ '1': '一' }) };
        }
        if (targetBlock.includes('"Two"') && targetBlock.includes('"Three"')) {
          return { text: JSON.stringify({ '1': '二', '2': '三' }) };
        }
        // Single cue "Four" permanently returns malformed text
        if (targetBlock.includes('"Four"')) {
          return { text: 'not valid output' };
        }
        return { text: '{}' };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const cues = makeCues(['One', 'Two', 'Three', 'Four']);
    const res = await translateCues(cues, {
      llmProvider: llm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      batchSize: 4,
      concurrency: 1,
    });

    expect(res.entries['cue-1']).toMatchObject({ status: 'done', text: '一' });
    expect(res.entries['cue-2']).toMatchObject({ status: 'done', text: '二' });
    expect(res.entries['cue-3']).toMatchObject({ status: 'done', text: '三' });
    expect(res.entries['cue-4'].status).toBe('failed');
    expect(res.succeededCount).toBe(3);
    expect(res.failedCount).toBe(1);
  });

  it('backs off on 429 using retryAfterMs and aborts immediately on auth failure', async () => {
    const delays: number[] = [];
    let attempt = 0;
    const rateLimitedLlm: LlmProvider = {
      id: 'mock',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete() {
        attempt++;
        if (attempt < 3) {
          throw new ProviderError({
            code: 'LLM_RATE_LIMITED',
            message: '429',
            status: 429,
            retryable: true,
            retryAfterMs: 12,
          });
        }
        return { text: JSON.stringify({ '1': '成功' }) };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const res = await translateCues(makeCues(['Success']), {
      llmProvider: rateLimitedLlm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      maxRateLimitRetries: 3,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(delays).toEqual([12, 12]);
    expect(res.entries['cue-1'].text).toBe('成功');

    const authFailSpy = vi.fn().mockRejectedValue(
      new ProviderError({ code: 'LLM_AUTH_FAILED', message: '401', status: 401 }),
    );
    const badLlm: LlmProvider = {
      id: 'bad',
      name: 'Bad',
      kind: 'openai-compatible',
      complete: authFailSpy,
      healthCheck: async () => ({ ok: false }),
    };
    await expect(
      translateCues(makeCues(['A', 'B', 'C', 'D']), {
        llmProvider: badLlm,
        sourceLang: 'en',
        targetLang: 'zh-CN',
        batchSize: 1,
        concurrency: 1,
      }),
    ).rejects.toThrow();
    expect(authFailSpy).toHaveBeenCalledTimes(1);
  });

  it('respects existingEntries and supports priorityTimeMs ordering', async () => {
    const order: string[] = [];
    const llm: LlmProvider = {
      id: 'mock',
      name: 'Mock',
      kind: 'openai-compatible',
      async complete({ messages }) {
        const user = messages[messages.length - 1].content;
        const targetBlock = user.split('TRANSLATE THIS JSON OBJECT:')[1]?.split('UPCOMING CONTEXT')[0] ?? user;
        if (targetBlock.includes('"First"')) {
          order.push('First');
          return { text: '{"1":"一"}' };
        }
        if (targetBlock.includes('"Second"')) {
          order.push('Second');
          return { text: '{"1":"二"}' };
        }
        order.push('Third');
        return { text: '{"1":"三"}' };
      },
      healthCheck: async () => ({ ok: true }),
    };

    const cues = makeCues(['First', 'Second', 'Third']);
    await translateCues(cues, {
      llmProvider: llm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      batchSize: 1,
      concurrency: 1,
      priorityTimeMs: 4200, // cue-3 (4000..5800)
      existingEntries: {
        'cue-2': { cueId: 'cue-2', text: '已有二', status: 'done' },
      },
    });
    expect(order).toEqual(['Third', 'First']);
  });
});
