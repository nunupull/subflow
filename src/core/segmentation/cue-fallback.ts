// 无词级时间戳时的短句级回退断句器（适用于 B 站 AI 字幕、普通 SRT/VTT、SiliconFlow VAD 粗对齐）

import { GRANULARITY_PRESETS } from '../../shared/constants';
import type {
  GlossaryEntry,
  GlossaryItem,
  LlmProvider,
  LlmUsage,
  RawCue,
  SegmentMode,
  SegmentedCue,
  SegmentationGranularity,
  TimingPrecision,
  VideoGlossary,
  WordToken,
} from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  isCjkDominant,
  isCjkLanguage,
  joinTokensText,
  measureDisplayWidth,
} from '../utils/text';
import { segmentWordsWithLlm } from './llm-segmenter';
import { applyReadabilityPostProcess } from './readability';

export interface CueFallbackOptions {
  mode: SegmentMode;
  llmProvider?: LlmProvider;
  model?: string;
  language?: string;
  title?: string;
  granularity?: SegmentationGranularity;
  pauseSplitMs?: number;
  maxCharsLatin?: number;
  maxCharsCjk?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
  minGapMs?: number;
  targetCpsLatin?: number;
  targetCpsCjk?: number;
  baseTimingPrecision?: TimingPrecision;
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

const EDGE_SNAP_THRESHOLD_MS = 650;

/** 将 RawCue 直接转为未经 AI 重断句的原始基线 SegmentedCue（供「原始字幕」对比 Tab） */
export function rawCuesToNativeSegmented(
  rawCues: ReadonlyArray<RawCue>,
  timingPrecision: TimingPrecision = 'cue',
): SegmentedCue[] {
  const valid = rawCues
    .filter((c) => c && c.text.trim().length > 0 && Number.isFinite(c.startMs) && Number.isFinite(c.endMs))
    .slice()
    .sort((a, b) => a.startMs - b.startMs);

  return valid.map((c, idx) => {
    const startMs = Math.max(0, Math.round(c.startMs));
    const endMs = Math.max(startMs + 100, Math.round(c.endMs));
    const text = c.text.trim();
    return {
      id: c.id || `nat-${idx}-${shortHashSync(`${startMs}:${text}`, 8)}`,
      index: idx,
      startMs,
      endMs,
      rawText: text,
      text,
      ...(c.words ? { words: c.words } : {}),
      ...(c.speaker ? { speaker: c.speaker } : {}),
      timingPrecision: c.words && c.words.length > 0 ? 'word' : timingPrecision,
      stability: 'finalized',
      segmentedBy: 'native',
    };
  });
}

/** 规则合并短句级碎片（例如 B 站无标点短句） */
function mergeRawCuesByRules(
  rawCues: ReadonlyArray<RawCue>,
  cjkMode: boolean,
  maxChars: number,
  maxDurationMs: number,
  basePrecision: TimingPrecision,
): SegmentedCue[] {
  const sorted = rawCues
    .filter((c) => c && c.text.trim().length > 0)
    .slice()
    .sort((a, b) => a.startMs - b.startMs);
  if (sorted.length === 0) return [];

  const merged: SegmentedCue[] = [];
  for (const cue of sorted) {
    const text = cue.text.trim();
    const startMs = Math.max(0, Math.round(cue.startMs));
    const endMs = Math.max(startMs + 100, Math.round(cue.endMs));
    const prev = merged[merged.length - 1];

    if (prev) {
      const gap = startMs - prev.endMs;
      const sameSpeaker = !prev.speaker || !cue.speaker || prev.speaker === cue.speaker;
      const prevStrong =
        STRONG_PUNCT_END_RE.test(prev.text) && !LATIN_ABBREV_RE.test(prev.text);
      const combinedText = joinTokensText([{ text: prev.text }, { text }]);
      const combinedW = measureDisplayWidth(combinedText, cjkMode);
      const combinedDur = endMs - prev.startMs;

      if (
        sameSpeaker &&
        gap <= 550 &&
        !prevStrong &&
        combinedW <= maxChars &&
        combinedDur <= maxDurationMs
      ) {
        prev.text = combinedText;
        prev.rawText = combinedText;
        prev.endMs = Math.max(prev.endMs, endMs);
        continue;
      }
    }

    merged.push({
      id: `cf-${merged.length}-${shortHashSync(`${startMs}:${text}`, 8)}`,
      index: merged.length,
      startMs,
      endMs,
      rawText: text,
      text,
      ...(cue.speaker ? { speaker: cue.speaker } : {}),
      timingPrecision: basePrecision,
      stability: 'finalized',
      segmentedBy: 'rule',
    });
  }

  return merged;
}

/** 将插值切点吸附回临近的原始 RawCue 真实边界，降低估算漂移 */
function snapTimestampsToRawBoundaries(
  cues: SegmentedCue[],
  rawBoundaries: ReadonlyArray<number>,
  basePrecision: TimingPrecision,
): SegmentedCue[] {
  if (rawBoundaries.length === 0) return cues;
  const findNearest = (t: number): number | undefined => {
    let best: number | undefined;
    let bestDist = EDGE_SNAP_THRESHOLD_MS + 1;
    for (const b of rawBoundaries) {
      const d = Math.abs(b - t);
      if (d < bestDist) {
        bestDist = d;
        best = b;
      }
      if (b > t + EDGE_SNAP_THRESHOLD_MS) break;
    }
    return best;
  };

  return cues.map((cue) => {
    if (cue.timingPrecision !== 'interpolated') return cue;
    const snappedStart = findNearest(cue.startMs);
    const snappedEnd = findNearest(cue.endMs);
    const startMs = snappedStart ?? cue.startMs;
    const endMs = snappedEnd ?? cue.endMs;
    if (endMs - startMs >= 350 && snappedStart !== undefined && snappedEnd !== undefined) {
      return {
        ...cue,
        startMs,
        endMs,
        timingPrecision: basePrecision,
      };
    }
    return cue;
  });
}

/** 对无词级时间戳的 RawCue[] 执行断句（native / rule / llm） */
export async function segmentRawCues(
  rawCues: ReadonlyArray<RawCue>,
  options: CueFallbackOptions,
): Promise<{ cues: SegmentedCue[]; usedLlm: boolean; usage?: LlmUsage }> {
  const basePrecision = options.baseTimingPrecision ?? 'cue';
  if (rawCues.length === 0) return { cues: [], usedLlm: false };

  if (options.mode === 'native') {
    const native = rawCuesToNativeSegmented(rawCues, basePrecision);
    const cleaned = applyReadabilityPostProcess(native, {
      language: options.language,
      allowResplit: false,
      minGapMs: 0,
      maxTrailingPadMs: 0,
    });
    options.onBatch?.(cleaned, 1, cleaned);
    return { cues: cleaned, usedLlm: false };
  }

  const sample = rawCues
    .slice(0, 30)
    .map((c) => c.text)
    .join(' ');
  const cjkMode =
    options.language && options.language !== 'auto' && options.language !== 'multi'
      ? isCjkLanguage(options.language)
      : isCjkDominant(sample);

  const preset = GRANULARITY_PRESETS[options.granularity ?? 'standard'];
  const maxChars = cjkMode
    ? (options.maxCharsCjk ?? preset.maxCharsCjk)
    : (options.maxCharsLatin ?? preset.maxCharsLatin);
  const maxDurationMs = options.maxDurationMs ?? preset.maxDurationMs;

  if (options.mode === 'llm' && options.llmProvider) {
    // 把每条 RawCue 当作粗粒度 token（diff-align 内部按发音权重展开子词）
    const sorted = rawCues
      .filter((c) => c && c.text.trim().length > 0)
      .slice()
      .sort((a, b) => a.startMs - b.startMs);

    const pseudoTokens: WordToken[] = sorted.map((c) => ({
      text: c.text.trim(),
      startMs: Math.max(0, Math.round(c.startMs)),
      endMs: Math.max(Math.round(c.startMs) + 100, Math.round(c.endMs)),
      ...(c.speaker ? { speaker: c.speaker } : {}),
    }));

    const boundarySet = new Set<number>();
    for (const c of pseudoTokens) {
      boundarySet.add(c.startMs);
      boundarySet.add(c.endMs);
    }
    const boundaries = Array.from(boundarySet).sort((a, b) => a - b);

    const result = await segmentWordsWithLlm(pseudoTokens, {
      llmProvider: options.llmProvider,
      model: options.model,
      language: options.language,
      title: options.title,
      granularity: options.granularity,
      pauseSplitMs: options.pauseSplitMs ?? preset.pauseSplitMs,
      maxCharsCjk: options.maxCharsCjk,
      maxCharsLatin: options.maxCharsLatin,
      minDurationMs: options.minDurationMs,
      maxDurationMs,
      minGapMs: options.minGapMs,
      targetCpsCjk: options.targetCpsCjk,
      targetCpsLatin: options.targetCpsLatin,
      enablePauseHints: options.enablePauseHints ?? true,
      minSimilarityThreshold: options.minSimilarityThreshold ?? 0.8,
      maxRetries: options.maxRetries ?? 1,
      cleanDisfluencies: options.cleanDisfluencies,
      homophoneCorrection: options.homophoneCorrection,
      glossary: options.glossary,
      videoGlossary: options.videoGlossary,
      baseTimingPrecision: basePrecision,
      onBatch: options.onBatch
        ? (batch, progress, all) => {
            const snapped = snapTimestampsToRawBoundaries(batch, boundaries, basePrecision);
            options.onBatch?.(snapped, progress, all);
          }
        : undefined,
      signal: options.signal,
    });

    const snapped = applyReadabilityPostProcess(
      snapTimestampsToRawBoundaries(result.cues, boundaries, basePrecision),
      {
        language: options.language,
        granularity: options.granularity,
        maxCharsCjk: options.maxCharsCjk,
        maxCharsLatin: options.maxCharsLatin,
        minDurationMs: options.minDurationMs,
        maxDurationMs,
        minGapMs: options.minGapMs,
        targetCpsCjk: options.targetCpsCjk,
        targetCpsLatin: options.targetCpsLatin,
      },
    );

    return { cues: snapped, usedLlm: result.llmSucceededWindows > 0, usage: result.usage };
  }

  // 规则式回退
  const merged = mergeRawCuesByRules(rawCues, cjkMode, maxChars, maxDurationMs, basePrecision);
  const processed = applyReadabilityPostProcess(merged, {
    language: options.language,
    granularity: options.granularity,
    maxCharsCjk: options.maxCharsCjk,
    maxCharsLatin: options.maxCharsLatin,
    minDurationMs: options.minDurationMs,
    maxDurationMs,
    minGapMs: options.minGapMs,
    targetCpsCjk: options.targetCpsCjk,
    targetCpsLatin: options.targetCpsLatin,
  });
  options.onBatch?.(processed, 1, processed);
  return { cues: processed, usedLlm: false };
}
