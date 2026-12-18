export * from './anthropic';
export * from './gemini';
export * from './openai-compat';
export * from './request-guard';

import type { LlmProfile, LlmProvider } from '../../shared/types';
import { AnthropicLlmProvider } from './anthropic';
import { GeminiLlmProvider } from './gemini';
import { OpenAiCompatLlmProvider } from './openai-compat';

export function createLlmProvider(
  profile: LlmProfile,
  deps?: {
    fetchImpl?: typeof fetch;
    defaultTimeoutMs?: number;
    healthCheckTimeoutMs?: number;
  },
): LlmProvider {
  switch (profile.kind) {
    case 'gemini':
      return new GeminiLlmProvider(profile, deps);
    case 'anthropic':
      return new AnthropicLlmProvider(profile, deps);
    case 'openai-compatible':
    default:
      return new OpenAiCompatLlmProvider(profile, deps);
  }
}
