// ============================================================
// SubFlow AI 字幕 v1.0 — Anthropic Claude 原生 Messages API 适配器
// POST {baseUrl}/messages
// Headers: x-api-key, anthropic-version: 2023-06-01, anthropic-dangerous-direct-browser-access: true
// 支持 System Prompt Ephemeral Caching、单次硬超时与推理标签剥离
// ============================================================

import { stripReasoningBlocks } from '../../core/utils/text';
import type {
  HealthCheckResult,
  LlmCompleteOptions,
  LlmCompleteResult,
  LlmProfile,
  LlmProvider,
} from '../../shared/types';
import {
  ProviderError,
  isLocalEndpoint,
  mapLlmHttpError,
  safeReadErrorBody,
  trimTrailingSlash,
} from '../errors';
import {
  DEFAULT_LLM_COMPLETE_TIMEOUT_MS,
  DEFAULT_LLM_HEALTHCHECK_TIMEOUT_MS,
  executeWithLlmHardTimeout,
} from './request-guard';

export const ANTHROPIC_API_VERSION = '2023-06-01';

export interface AnthropicLlmDeps {
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
  healthCheckTimeoutMs?: number;
}

export type AnthropicCompleteOptions = LlmCompleteOptions & {
  timeoutMs?: number;
};

interface AnthropicContentBlock {
  type?: string;
  text?: string;
}

interface AnthropicMessagesResponse {
  id?: string;
  content?: AnthropicContentBlock[];
  stop_reason?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

export class AnthropicLlmProvider implements LlmProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'anthropic' as const;
  private readonly profile: LlmProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly healthCheckTimeoutMs: number;

  constructor(profile: LlmProfile, deps: AnthropicLlmDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_LLM_COMPLETE_TIMEOUT_MS;
    this.healthCheckTimeoutMs = deps.healthCheckTimeoutMs ?? DEFAULT_LLM_HEALTHCHECK_TIMEOUT_MS;
  }

  private getEndpoint(): string {
    const rawBase = trimTrailingSlash(this.profile.baseUrl) || 'https://api.anthropic.com/v1';
    if (rawBase.endsWith('/messages')) return rawBase;
    if (/\/v\d+$/i.test(rawBase)) return `${rawBase}/messages`;
    return `${rawBase}/v1/messages`;
  }

  private assertConfigured(model: string): void {
    const base = trimTrailingSlash(this.profile.baseUrl) || 'https://api.anthropic.com/v1';
    if (!model.trim()) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'Anthropic Claude model is missing.',
      });
    }
    if (!this.profile.apiKey.trim() && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'Anthropic API key is required.',
      });
    }
  }

  public async complete(options: AnthropicCompleteOptions): Promise<LlmCompleteResult> {
    const model = (options.model ?? this.profile.model).trim();
    this.assertConfigured(model);

    const url = this.getEndpoint();
    const apiKey = this.profile.apiKey.trim();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_API_VERSION,
      'anthropic-dangerous-direct-browser-access': 'true',
      ...(this.profile.extraHeaders ?? {}),
    };
    if (apiKey) {
      headers['x-api-key'] = apiKey;
    }

    const systemMessages = options.messages.filter(
      (m) => m.role === 'system' && m.content.trim().length > 0,
    );

    // 合并相邻同角色消息，确保符合 Anthropic user/assistant 交替规范
    const chatMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const m of options.messages) {
      if (m.role === 'system') continue;
      const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
      const last = chatMessages[chatMessages.length - 1];
      if (last && last.role === role) {
        last.content = `${last.content}\n\n${m.content}`;
      } else {
        chatMessages.push({ role, content: m.content });
      }
    }

    if (chatMessages.length === 0) {
      chatMessages.push({ role: 'user', content: 'Continue.' });
    } else if (chatMessages[0].role !== 'user') {
      chatMessages.unshift({ role: 'user', content: 'Begin.' });
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens:
        typeof options.maxTokens === 'number' && options.maxTokens > 0
          ? options.maxTokens
          : 4096,
      temperature: options.temperature ?? 0.2,
      messages: chatMessages,
    };

    if (systemMessages.length > 0) {
      body.system = systemMessages.map((m, idx) => ({
        type: 'text',
        text: m.content,
        ...(m.cacheable || idx === systemMessages.length - 1
          ? { cache_control: { type: 'ephemeral' } }
          : {}),
      }));
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return executeWithLlmHardTimeout({
      timeoutMs,
      callerSignal: options.signal,
      networkErrorMessage: 'Network error while calling Anthropic Claude endpoint.',
      run: async (signal) => {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });

        if (!response.ok) {
          const detail = await safeReadErrorBody(response);
          throw mapLlmHttpError(response, detail);
        }

        let data: AnthropicMessagesResponse;
        try {
          data = (await response.json()) as AnthropicMessagesResponse;
        } catch (err) {
          throw new ProviderError({
            code: 'LLM_ERROR',
            message: 'Anthropic returned invalid JSON response.',
            retryable: true,
            detail: err instanceof Error ? err.message : String(err),
          });
        }

        const rawText = (data.content ?? [])
          .filter((b) => !b.type || b.type === 'text')
          .map((b) => (typeof b.text === 'string' ? b.text : ''))
          .join('');
        const text = stripReasoningBlocks(rawText);

        const usage = data.usage;
        const uncachedInput = usage?.input_tokens ?? 0;
        const cacheCreate = usage?.cache_creation_input_tokens ?? 0;
        const cacheRead = usage?.cache_read_input_tokens ?? 0;
        const totalInputTokens = uncachedInput + cacheCreate + cacheRead;

        return {
          text,
          finishReason: data.stop_reason ?? undefined,
          ...(usage
            ? {
                usage: {
                  inputTokens: totalInputTokens,
                  outputTokens: usage.output_tokens ?? 0,
                  ...(usage.cache_read_input_tokens !== undefined
                    ? { cachedInputTokens: cacheRead }
                    : {}),
                },
              }
            : {}),
        };
      },
    });
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      await this.complete({
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 8,
        temperature: 0,
        jsonMode: false,
        signal,
        timeoutMs: this.healthCheckTimeoutMs,
      });
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `Connected to ${this.profile.name} (${this.profile.model})`,
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      if (err instanceof ProviderError) {
        return {
          ok: false,
          latencyMs,
          errorCode: err.code,
          error: err.detail ? `${err.message}: ${err.detail}` : err.message,
        };
      }
      return {
        ok: false,
        latencyMs,
        errorCode: 'UNKNOWN',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
