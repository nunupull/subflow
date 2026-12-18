// OpenAI 兼容 LLM 适配器（覆盖 DeepSeek / OpenAI / 硅基流动 / Groq / Ollama / 自定义 / 本地 stub）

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

export interface OpenAiCompatLlmDeps {
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
  healthCheckTimeoutMs?: number;
}

export type OpenAiCompatCompleteOptions = LlmCompleteOptions & {
  timeoutMs?: number;
};

interface OpenAiChatResponse {
  choices?: Array<{
    message?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/** 识别 Qwen3 系列且未显式指定 thinking 后缀的模型 */
export function isQwen3NonThinkingModel(model: string): boolean {
  return /qwen3/i.test(model) && !/thinking/i.test(model);
}

/** 识别 OpenAI o1 / o3 / o4 / gpt-5 系列推理模型 */
export function isOpenAiReasoningModel(model: string): boolean {
  return /^(?:openai\/)?(o1|o3|o4|gpt-5)/i.test(model.trim());
}

export class OpenAiCompatLlmProvider implements LlmProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'openai-compatible' as const;
  private readonly profile: LlmProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly healthCheckTimeoutMs: number;

  constructor(profile: LlmProfile, deps: OpenAiCompatLlmDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_LLM_COMPLETE_TIMEOUT_MS;
    this.healthCheckTimeoutMs = deps.healthCheckTimeoutMs ?? DEFAULT_LLM_HEALTHCHECK_TIMEOUT_MS;
  }

  private getEndpoint(): string {
    const base = trimTrailingSlash(this.profile.baseUrl);
    if (!base) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'LLM base URL is empty.',
      });
    }
    if (base.endsWith('/chat/completions')) return base;
    return `${base}/chat/completions`;
  }

  private assertConfigured(model: string): void {
    const base = trimTrailingSlash(this.profile.baseUrl);
    if (!base || !model.trim()) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'LLM base URL or model is missing.',
      });
    }
    if (!this.profile.apiKey.trim() && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'LLM API key is required for non-local endpoints.',
      });
    }
  }

  public async complete(options: OpenAiCompatCompleteOptions): Promise<LlmCompleteResult> {
    const model = (options.model ?? this.profile.model).trim();
    this.assertConfigured(model);

    const url = this.getEndpoint();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.profile.extraHeaders ?? {}),
    };
    if (this.profile.apiKey.trim()) {
      headers.Authorization = `Bearer ${this.profile.apiKey.trim()}`;
    }

    const isReasoning = isOpenAiReasoningModel(model);
    const isQwen3Fast = isQwen3NonThinkingModel(model);

    const body: Record<string, unknown> = {
      model,
      messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
    };

    if (isReasoning) {
      // OpenAI o1 / o3 / o4 / gpt-5 推理模型不接受非 1 的 temperature，且使用 max_completion_tokens
      if (options.temperature === 1) {
        body.temperature = 1;
      }
      if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
        body.max_completion_tokens = options.maxTokens;
      }
      body.reasoning_effort = 'low';
    } else {
      body.temperature = options.temperature ?? 0.2;
      if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
        body.max_tokens = options.maxTokens;
      }
    }

    if (isQwen3Fast) {
      body.enable_thinking = false;
    }

    if (options.jsonMode && this.profile.supportsJsonMode !== false) {
      body.response_format = { type: 'json_object' };
    }

    const hadExtensionFields =
      'enable_thinking' in body || 'reasoning_effort' in body || 'response_format' in body;

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return executeWithLlmHardTimeout({
      timeoutMs,
      callerSignal: options.signal,
      networkErrorMessage: 'Network error while calling LLM endpoint.',
      run: async (signal) => {
        let response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });

        // 400 容错兜底：若第三方网关/中转不识别 enable_thinking / reasoning_effort / response_format，自动剥离重试 1 次
        if (response.status === 400 && hadExtensionFields) {
          const firstDetail = await safeReadErrorBody(response);
          const fallbackBody: Record<string, unknown> = { ...body };
          delete fallbackBody.enable_thinking;
          delete fallbackBody.reasoning_effort;
          delete fallbackBody.response_format;
          if (
            'max_completion_tokens' in fallbackBody &&
            /max_completion_tokens/i.test(firstDetail)
          ) {
            fallbackBody.max_tokens = fallbackBody.max_completion_tokens;
            delete fallbackBody.max_completion_tokens;
          }
          response = await this.fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(fallbackBody),
            signal,
          });
        }

        if (!response.ok) {
          const detail = await safeReadErrorBody(response);
          throw mapLlmHttpError(response, detail);
        }

        let data: OpenAiChatResponse;
        try {
          data = (await response.json()) as OpenAiChatResponse;
        } catch (err) {
          throw new ProviderError({
            code: 'LLM_ERROR',
            message: 'LLM returned invalid JSON response.',
            retryable: true,
            detail: err instanceof Error ? err.message : String(err),
          });
        }

        const choice = data.choices?.[0];
        const rawText = typeof choice?.message?.content === 'string' ? choice.message.content : '';
        const text = stripReasoningBlocks(rawText);
        const cachedTokens =
          data.usage?.prompt_tokens_details?.cached_tokens ?? data.usage?.prompt_cache_hit_tokens;

        return {
          text,
          finishReason: choice?.finish_reason ?? undefined,
          ...(data.usage
            ? {
                usage: {
                  inputTokens: data.usage.prompt_tokens ?? 0,
                  outputTokens: data.usage.completion_tokens ?? 0,
                  ...(cachedTokens !== undefined ? { cachedInputTokens: cachedTokens } : {}),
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
        maxTokens: 16,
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
