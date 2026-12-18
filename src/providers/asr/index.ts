export * from './assemblyai';
export * from './companion';
export * from './dashscope';
export * from './deepgram';
export * from './elevenlabs';
export * from './openai-compat';
export * from './siliconflow';

import type { AsrProfile, AsrProvider } from '../../shared/types';
import { AssemblyAiAsrProvider } from './assemblyai';
import { DashScopeAsrProvider } from './dashscope';
import { DeepgramAsrProvider, type WebSocketLikeConstructor } from './deepgram';
import { ElevenLabsAsrProvider } from './elevenlabs';
import { OpenAiCompatAsrProvider } from './openai-compat';
import { SiliconFlowAsrProvider } from './siliconflow';

export interface CreateAsrProviderDeps {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: WebSocketLikeConstructor;
}

export function createAsrProvider(
  profile: AsrProfile,
  deps?: CreateAsrProviderDeps,
): AsrProvider {
  switch (profile.kind) {
    case 'deepgram':
      return new DeepgramAsrProvider(profile, deps);
    case 'siliconflow':
      return new SiliconFlowAsrProvider(profile, deps);
    case 'elevenlabs-scribe':
      return new ElevenLabsAsrProvider(profile, deps);
    case 'assemblyai':
      return new AssemblyAiAsrProvider(profile, deps);
    case 'dashscope':
      return new DashScopeAsrProvider(profile, deps);
    case 'openai-compatible':
    case 'companion':
    default:
      return new OpenAiCompatAsrProvider(profile, deps);
  }
}
