// ============================================================
// SubFlow AI 字幕 v1.0 — 2026 主流 LLM 与 ASR 成本纯函数估算器
// 零外部依赖，供后台 Telemetry 与设置页预估成本看板共用
// ============================================================

import type { LlmUsage } from '../../shared/types';

export interface LlmPricingRate {
  /** 每百万未命中缓存输入 Token 价格（USD） */
  inputPer1M: number;
  /** 每百万缓存命中输入 Token 价格（USD） */
  cachedInputPer1M: number;
  /** 每百万输出 Token 价格（USD） */
  outputPer1M: number;
}

export interface EstimateLlmCostParams {
  model?: string;
  providerId?: string;
  usage?: LlmUsage;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface EstimateAsrCostParams {
  model?: string;
  providerId?: string;
  durationSeconds: number;
  minBillableSeconds?: number;
}

const DEFAULT_LLM_RATE: LlmPricingRate = {
  inputPer1M: 0.3,
  cachedInputPer1M: 0.075,
  outputPer1M: 1.2,
};

/**
 * 根据模型名或服务商 ID 返回 2026 主流单价（USD / 1M tokens）
 */
export function getLlmPricingRate(modelOrProvider: string): LlmPricingRate {
  const key = modelOrProvider.trim().toLowerCase();
  if (!key) return DEFAULT_LLM_RATE;

  if (
    key.includes('ollama') ||
    key.includes('127.0.0.1') ||
    key.includes('localhost') ||
    key.startsWith('local')
  ) {
    return { inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 };
  }

  // Google Gemini 2.5
  if (key.includes('gemini-2.5-flash-lite') || key.includes('flash-lite')) {
    return { inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 };
  }
  if (key.includes('gemini-2.5-flash') || key.includes('gemini')) {
    return { inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 };
  }

  // DeepSeek
  if (key.includes('deepseek')) {
    if (key.includes('reasoner') || key.includes('r1') || key.includes('pro')) {
      return { inputPer1M: 0.55, cachedInputPer1M: 0.14, outputPer1M: 2.19 };
    }
    return { inputPer1M: 0.27, cachedInputPer1M: 0.07, outputPer1M: 1.1 };
  }

  // OpenAI GPT-5 mini / GPT-4.1 mini / GPT-5
  if (key.includes('gpt-5-mini') || key.includes('gpt-4.1-mini') || key.includes('gpt-4o-mini')) {
    return { inputPer1M: 0.25, cachedInputPer1M: 0.025, outputPer1M: 2.0 };
  }
  if (key.includes('gpt-5') || key.includes('gpt-4.1') || key.includes('gpt-4o')) {
    return { inputPer1M: 1.25, cachedInputPer1M: 0.125, outputPer1M: 10.0 };
  }

  // Anthropic Claude 4.5
  if (key.includes('claude-haiku') || key.includes('haiku')) {
    return { inputPer1M: 1.0, cachedInputPer1M: 0.1, outputPer1M: 5.0 };
  }
  if (key.includes('claude-sonnet') || key.includes('sonnet') || key.includes('anthropic')) {
    return { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 };
  }

  // Qwen / Llama / Groq / SiliconFlow
  if (
    key.includes('qwen') ||
    key.includes('llama') ||
    key.includes('groq') ||
    key.includes('siliconflow')
  ) {
    return { inputPer1M: 0.2, cachedInputPer1M: 0.05, outputPer1M: 0.6 };
  }

  return DEFAULT_LLM_RATE;
}

/**
 * 纯函数估算单次 LLM 调用 USD 成本（精确区分缓存命中与未命中输入 Token）
 */
export function estimateLlmCostUsd(params: EstimateLlmCostParams): number {
  const totalInput = Math.max(
    0,
    params.usage?.inputTokens ?? params.inputTokens ?? 0,
  );
  const output = Math.max(
    0,
    params.usage?.outputTokens ?? params.outputTokens ?? 0,
  );
  const cached = Math.min(
    totalInput,
    Math.max(0, params.usage?.cachedInputTokens ?? params.cachedInputTokens ?? 0),
  );
  if (totalInput === 0 && output === 0) return 0;

  const lookupKey = `${params.model ?? ''} ${params.providerId ?? ''}`.trim();
  const rate = getLlmPricingRate(lookupKey);
  const uncachedInput = Math.max(0, totalInput - cached);

  const cost =
    (uncachedInput * rate.inputPer1M +
      cached * rate.cachedInputPer1M +
      output * rate.outputPer1M) /
    1_000_000;

  return Number.isFinite(cost) && cost > 0 ? Number(cost.toFixed(8)) : 0;
}

/**
 * 返回 2026 主流 ASR 每分钟单价（USD / minute）
 */
export function getAsrCostPerMinuteUsd(modelOrProvider: string): number {
  const key = modelOrProvider.trim().toLowerCase();
  if (!key) return 0.004;

  // 免费或本地模型
  if (
    key.includes('sensevoice') ||
    key.includes('telespeech') ||
    key.includes('siliconflow') ||
    key.includes('companion') ||
    key.includes('faster-whisper') ||
    key.includes('whisper.cpp') ||
    key.includes('127.0.0.1') ||
    key.includes('localhost') ||
    key.startsWith('local')
  ) {
    return 0;
  }

  // Groq Whisper
  if (key.includes('whisper-large-v3-turbo') || key.includes('groq')) {
    return 0.04 / 60; // $0.04 / hour
  }
  if (key.includes('whisper-large-v3')) {
    return 0.111 / 60; // $0.111 / hour
  }

  // Deepgram Nova-3 / Nova-2
  if (key.includes('deepgram') || key.includes('nova-3') || key.includes('nova-2')) {
    return 0.0077;
  }

  // ElevenLabs Scribe
  if (key.includes('elevenlabs') || key.includes('scribe')) {
    return 0.4 / 60; // $0.40 / hour
  }

  // AssemblyAI Universal-2 / Nano
  if (key.includes('assemblyai') || key.includes('universal-2')) {
    return 0.15 / 60; // $0.15 / hour
  }
  if (key.includes('nano')) {
    return 0.05 / 60;
  }

  // 阿里云百炼 DashScope / Paraformer
  if (key.includes('dashscope') || key.includes('aliyun') || key.includes('paraformer') || key.includes('qwen-audio')) {
    return 0.0024;
  }

  return 0.004;
}

/**
 * 纯函数估算单次 ASR 音频识别 USD 成本
 */
export function estimateAsrCostUsd(params: EstimateAsrCostParams): number {
  const rawSeconds = Number.isFinite(params.durationSeconds)
    ? Math.max(0, params.durationSeconds)
    : 0;
  if (rawSeconds <= 0) return 0;

  const lookupKey = `${params.model ?? ''} ${params.providerId ?? ''}`.trim();
  const perMinute = getAsrCostPerMinuteUsd(lookupKey);
  if (perMinute <= 0) return 0;

  let effectiveMinBillable = params.minBillableSeconds ?? 0;
  if (!effectiveMinBillable && lookupKey.toLowerCase().includes('groq')) {
    effectiveMinBillable = 10;
  }

  const billableSeconds = Math.max(rawSeconds, effectiveMinBillable);
  const cost = (billableSeconds / 60) * perMinute;
  return Number.isFinite(cost) && cost > 0 ? Number(cost.toFixed(8)) : 0;
}
