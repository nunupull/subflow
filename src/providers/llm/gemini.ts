// Google Gemini 原生 API 适配器（POST /v1beta/models/{model}:generateContent）
// 支持 Gemini 2.5/3 thinkingBudget 自适应、400 自动剥离重试、硬超时与 <think> 过滤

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

export interface GeminiLlmDeps {
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
  healthCheckTimeoutMs?: number;
}

export type GeminiCompleteOptions = LlmCompleteOptions & {
  timeoutMs?: number;
};

interface GeminiPart {
  text?: string;
  thought?: boolean;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

/** 仅 Gemini 2.5 / 3 系列支持 thinkingConfig（Gemini 1.5 / 2.0 传入会报 400） */
export function supportsGeminiThinkingConfig(model: string): boolean {
  return /gemini-(2\.5|3)/i.test(model);
}

export class GeminiLlmProvider implements LlmProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind = 'gemini' as const;
  private readonly profile: LlmProfile;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly healthCheckTimeoutMs: number;

  constructor(profile: LlmProfile, deps: GeminiLlmDeps = {}) {
    this.profile = profile;
    this.id = profile.id;
    this.name = profile.name;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_LLM_COMPLETE_TIMEOUT_MS;
    this.healthCheckTimeoutMs = deps.healthCheckTimeoutMs ?? DEFAULT_LLM_HEALTHCHECK_TIMEOUT_MS;
  }

  private buildUrl(model: string): string {
    const rawBase =
      trimTrailingSlash(this.profile.baseUrl) || 'https://generativelanguage.googleapis.com/v1beta';
    const hasVersion = /\/v1(?:beta|alpha)?$/i.test(rawBase);
    const base = hasVersion ? rawBase : `${rawBase}/v1beta`;
    return `${base}/models/${encodeURIComponent(model)}:generateContent`;
  }

  private assertConfigured(model: string): void {
    const base =
      trimTrailingSlash(this.profile.baseUrl) || 'https://generativelanguage.googleapis.com/v1beta';
    if (!model.trim()) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'Gemini model is missing.',
      });
    }
    if (!this.profile.apiKey.trim() && !isLocalEndpoint(base)) {
      throw new ProviderError({
        code: 'LLM_NOT_CONFIGURED',
        message: 'Gemini API key is required.',
      });
    }
  }

  public async complete(options: GeminiCompleteOptions): Promise<LlmCompleteResult> {
    const model = (options.model ?? this.profile.model).trim();
    this.assertConfigured(model);

    const url = this.buildUrl(model);
    const systemTexts = options.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content.trim())
      .filter(Boolean);
    const contents = options.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    if (contents.length === 0) {
      contents.push({ role: 'user', parts: [{ text: '' }] });
    }

    const generationConfig: Record<string, unknown> = {
      temperature: options.temperature ?? 0.2,
    };
    if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
      generationConfig.maxOutputTokens = options.maxTokens;
    }
    if (options.jsonMode) {
      generationConfig.responseMimeType = 'application/json';
    }
    if (
      supportsGeminiThinkingConfig(model) &&
      typeof this.profile.thinkingBudget === 'number' &&
      Number.isFinite(this.profile.thinkingBudget)
    ) {
      generationConfig.thinkingConfig = {
        thinkingBudget: Math.max(0, Math.round(this.profile.thinkingBudget)),
      };
    }

    const body: Record<string, unknown> = {
      contents,
      generationConfig,
    };
    if (systemTexts.length > 0) {
      body.systemInstruction = {
        parts: [{ text: systemTexts.join('\n\n') }],
      };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.profile.extraHeaders ?? {}),
    };
    if (this.profile.apiKey.trim()) {
      headers['x-goog-api-key'] = this.profile.apiKey.trim();
    }

    const hadThinkingConfig = 'thinkingConfig' in generationConfig;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return executeWithLlmHardTimeout({
      timeoutMs,
      callerSignal: options.signal,
      networkErrorMessage: 'Network error while calling Gemini endpoint.',
      run: async (signal) => {
        let response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });

        // 若目标模型（如部分实验版或 2.5-pro 强制思考模型）对 thinkingConfig 返回 400，自动剥离重试 1 次
        if (response.status === 400 && hadThinkingConfig) {
          await safeReadErrorBody(response);
          const fallbackGenConfig: Record<string, unknown> = { ...generationConfig };
          delete fallbackGenConfig.thinkingConfig;
          const fallbackBody: Record<string, unknown> = {
            ...body,
            generationConfig: fallbackGenConfig,
          };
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

        let data: GeminiResponse;
        try {
          data = (await response.json()) as GeminiResponse;
        } catch (err) {
          throw new ProviderError({
            code: 'LLM_ERROR',
            message: 'Gemini returned invalid JSON response.',
            retryable: true,
            detail: err instanceof Error ? err.message : String(err),
          });
        }

        const candidate = data.candidates?.[0];
        const rawText = (candidate?.content?.parts ?? [])
          .filter((p) => !p.thought)
          .map((p) => (typeof p.text === 'string' ? p.text : ''))
          .join('');
        const text = stripReasoningBlocks(rawText);

        return {
          text,
          finishReason: candidate?.finishReason,
          ...(data.usageMetadata
            ? {
                usage: {
                  inputTokens: data.usageMetadata.promptTokenCount ?? 0,
                  outputTokens: data.usageMetadata.candidatesTokenCount ?? 0,
                  ...(data.usageMetadata.cachedContentTokenCount !== undefined
                    ? { cachedInputTokens: data.usageMetadata.cachedContentTokenCount }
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
        message: `Connected to Gemini (${this.profile.model})`,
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
