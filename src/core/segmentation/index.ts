export * from './cue-fallback';
export * from './diff-align';
export * from './llm-segmenter';
export * from './pre-split';
export * from './readability';
export * from './rule-segmenter';
export * from './stream-segmenter';

import type {
  GlossaryEntry,
  GlossaryItem,
  LlmProvider,
  LlmUsage,
  SegmentMode,
  SegmentedCue,
  SegmentationGranularity,
  TranscriptInput,
  VideoGlossary,
} from '../../shared/types';
import {
  rawCuesToNativeSegmented,
  resolveHybridWordTokens,
  segmentRawCues,
} from './cue-fallback';
import { segmentWordsWithLlm } from './llm-segmenter';
import { applyReadabilityPostProcess } from './readability';
import { segmentWordsByRules } from './rule-segmenter';

export interface SegmentTranscriptOptions {
  mode: SegmentMode;
  llmProvider?: LlmProvider;
  model?: string;
  granularity?: SegmentationGranularity;
  pauseSplitMs?: number;
  maxCharsLatin?: number;
  maxCharsCjk?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
  minGapMs?: number;
  targetCpsLatin?: number;
  targetCpsCjk?: number;
  windowWordLimit?: number;
  windowOverlapWords?: number;
  enablePauseHints?: boolean;
  minSimilarityThreshold?: number;
  maxRetries?: number;
  cleanDisfluencies?: boolean;
  homophoneCorrection?: boolean;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>;
  onBatch?: (batchCues: SegmentedCue[], progress: number, allCuesSoFar: SegmentedCue[]) => void;
  signal?: AbortSignal;
}

export interface SegmentTranscriptResult {
  cues: SegmentedCue[];
  effectiveMode: SegmentMode;
  fallbackCount: number;
  usage?: LlmUsage;
}

/** 统一断句入口：自动根据词级/短句级精度与 LLM 可用性选择最优断句路径 */
export async function segmentTranscript(
  input: TranscriptInput,
  options: SegmentTranscriptOptions,
): Promise<SegmentTranscriptResult> {
  const effectiveWords = resolveHybridWordTokens(input);
  const hasWords = Boolean(effectiveWords && effectiveWords.length > 0);
  const hasCues = Boolean(input.cues && input.cues.length > 0);

  if (options.mode === 'native') {
    if (hasCues) {
      const res = await segmentRawCues(input.cues!, {
        mode: 'native',
        language: input.language,
        baseTimingPrecision: input.timingPrecision,
        onBatch: options.onBatch,
      });
      return { cues: res.cues, effectiveMode: 'native', fallbackCount: 0 };
    }
    if (hasWords) {
      const cues = segmentWordsByRules(effectiveWords!, {
        language: input.language,
        granularity: options.granularity,
        maxCharsCjk: options.maxCharsCjk,
        maxCharsLatin: options.maxCharsLatin,
      }).map((c) => ({ ...c, segmentedBy: 'native' as const }));
      options.onBatch?.(cues, 1, cues);
      return { cues, effectiveMode: 'native', fallbackCount: 0 };
    }
    return { cues: [], effectiveMode: 'native', fallbackCount: 0 };
  }

  if (hasWords) {
    if (options.mode === 'llm' && options.llmProvider) {
      const res = await segmentWordsWithLlm(effectiveWords!, {
        llmProvider: options.llmProvider,
        model: options.model,
        language: input.language,
        title: input.title,
        granularity: options.granularity,
        pauseSplitMs: options.pauseSplitMs,
        maxCharsCjk: options.maxCharsCjk,
        maxCharsLatin: options.maxCharsLatin,
        minDurationMs: options.minDurationMs,
        maxDurationMs: options.maxDurationMs,
        minGapMs: options.minGapMs,
        targetCpsCjk: options.targetCpsCjk,
        targetCpsLatin: options.targetCpsLatin,
        windowWordLimit: options.windowWordLimit,
        windowOverlapWords: options.windowOverlapWords,
        enablePauseHints: options.enablePauseHints,
        minSimilarityThreshold: options.minSimilarityThreshold,
        maxRetries: options.maxRetries,
        cleanDisfluencies: options.cleanDisfluencies,
        homophoneCorrection: options.homophoneCorrection,
        glossary: options.glossary,
        videoGlossary: options.videoGlossary,
        baseTimingPrecision: 'word',
        onBatch: options.onBatch,
        signal: options.signal,
      });
      return {
        cues: res.cues,
        effectiveMode: res.llmSucceededWindows > 0 ? 'llm' : 'rule',
        fallbackCount: res.fallbackWindows,
        usage: res.usage,
      };
    }

    const ruled = applyReadabilityPostProcess(
      segmentWordsByRules(effectiveWords!, {
        language: input.language,
        granularity: options.granularity,
        maxCharsCjk: options.maxCharsCjk,
        maxCharsLatin: options.maxCharsLatin,
        pauseSplitMs: options.pauseSplitMs,
        maxDurationMs: options.maxDurationMs,
        timingPrecision: 'word',
      }),
      {
        language: input.language,
        granularity: options.granularity,
        maxCharsCjk: options.maxCharsCjk,
        maxCharsLatin: options.maxCharsLatin,
        minDurationMs: options.minDurationMs,
        maxDurationMs: options.maxDurationMs,
        minGapMs: options.minGapMs,
        targetCpsCjk: options.targetCpsCjk,
        targetCpsLatin: options.targetCpsLatin,
      },
    );
    options.onBatch?.(ruled, 1, ruled);
    return { cues: ruled, effectiveMode: 'rule', fallbackCount: 0 };
  }

  if (hasCues) {
    const res = await segmentRawCues(input.cues!, {
      mode: options.mode,
      llmProvider: options.llmProvider,
      model: options.model,
      language: input.language,
      title: input.title,
      granularity: options.granularity,
      pauseSplitMs: options.pauseSplitMs,
      maxCharsCjk: options.maxCharsCjk,
      maxCharsLatin: options.maxCharsLatin,
      minDurationMs: options.minDurationMs,
      maxDurationMs: options.maxDurationMs,
      minGapMs: options.minGapMs,
      targetCpsCjk: options.targetCpsCjk,
      targetCpsLatin: options.targetCpsLatin,
      baseTimingPrecision: input.timingPrecision,
      enablePauseHints: options.enablePauseHints,
      minSimilarityThreshold: options.minSimilarityThreshold,
      maxRetries: options.maxRetries,
      cleanDisfluencies: options.cleanDisfluencies,
      homophoneCorrection: options.homophoneCorrection,
      glossary: options.glossary,
      videoGlossary: options.videoGlossary,
      onBatch: options.onBatch,
      signal: options.signal,
    });
    return {
      cues: res.cues,
      effectiveMode: res.usedLlm ? 'llm' : 'rule',
      fallbackCount: options.mode === 'llm' && !res.usedLlm ? 1 : 0,
      usage: res.usage,
    };
  }

  return { cues: rawCuesToNativeSegmented([]), effectiveMode: options.mode, fallbackCount: 0 };
}
