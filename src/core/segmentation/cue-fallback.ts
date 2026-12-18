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
  TranscriptInput,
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
  normalizeForAlignment,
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

/** 为缺少词级时间戳的单条 RawCue 在 [startMs, endMs] 区间内按字符权重合成词/句 Token */
export function synthesizeWordsForRawCue(cue: RawCue): WordToken[] {
  const cleaned = cue.text.trim();
  if (!cleaned) return [];
  const cueStart = Math.max(0, Math.round(cue.startMs));
  const cueEnd = Math.max(cueStart + 80, Math.round(cue.endMs));
  const span = cueEnd - cueStart;

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) {
    return [
      {
        text: cleaned,
        startMs: cueStart,
        endMs: cueEnd,
        ...(cue.speaker ? { speaker: cue.speaker } : {}),
      },
    ];
  }

  const weights = parts.map((p) => Math.max(1, p.length));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  let cumWeight = 0;
  const out: WordToken[] = [];

  for (let i = 0; i < parts.length; i++) {
    const ws = Math.round(cueStart + (span * cumWeight) / totalWeight);
    cumWeight += weights[i];
    const rawEnd =
      i === parts.length - 1
        ? cueEnd
        : Math.round(cueStart + (span * cumWeight) / totalWeight);
    const we = Math.max(ws + 40, Math.min(cueEnd, rawEnd));
    out.push({
      text: parts[i],
      startMs: ws,
      endMs: we,
      hasLeadingSpace: i > 0,
      ...(cue.speaker ? { speaker: cue.speaker } : {}),
    });
  }
  return out;
}

/**
 * 解析并补齐混合字幕轨的词级 Token 流：
 * - 若整轨为纯词级且所有 RawCue 已被 input.words 覆盖，零拷贝原样返回 input.words；
 * - 若为混合轨（部分 RawCue 含词级时间戳、部分普通 RawCue 无 words），自动为缺失词级的 RawCue 在其时间区间内合成 Token，绝不漏句。
 */
export function resolveHybridWordTokens(input: TranscriptInput): WordToken[] | undefined {
  if (input.timingPrecision !== 'word') return undefined;
  const rawWords = input.words ?? [];
  const validCues =
    input.cues && input.cues.length > 0
      ? input.cues
          .filter(
            (c) =>
              c &&
              c.text.trim().length > 0 &&
              Number.isFinite(c.startMs) &&
              Number.isFinite(c.endMs),
          )
          .slice()
          .sort((a, b) => a.startMs - b.startMs)
      : [];

  if (validCues.length === 0) {
    return rawWords.length > 0 ? rawWords : undefined;
  }

  const anyCueHasWords = validCues.some((c) => c.words && c.words.length > 0);
  if (rawWords.length === 0 && !anyCueHasWords) {
    return undefined;
  }

  const usedWordIndices = new Set<number>();
  const perCueTokens: WordToken[][] = [];
  let hasUncoveredCue = false;

  for (let ci = 0; ci < validCues.length; ci++) {
    const cue = validCues[ci];
    const nextCue = validCues[ci + 1];
    const cueStart = Math.max(0, Math.round(cue.startMs));
    const cueEnd = Math.max(cueStart + 80, Math.round(cue.endMs));
    const cueNorm = normalizeForAlignment(cue.text);

    const matched: WordToken[] = [];
    const matchedIdx: number[] = [];
    for (let wi = 0; wi < rawWords.length; wi++) {
      if (usedWordIndices.has(wi)) continue;
      const w = rawWords[wi];
      const inBounds =
        w.startMs >= cueStart - 5 &&
        (w.startMs < cueEnd ||
          (w.startMs === cueEnd && (!nextCue || nextCue.startMs > cueEnd)));
      if (inBounds) {
        matched.push(w);
        matchedIdx.push(wi);
      }
    }

    const coveredNorm = normalizeForAlignment(matched.map((w) => w.text).join(' '));
    const isCovered =
      matched.length > 0 &&
      (!cueNorm ||
        coveredNorm === cueNorm ||
        (coveredNorm.length > 0 && coveredNorm.includes(cueNorm)));

    if (isCovered) {
      for (const idx of matchedIdx) usedWordIndices.add(idx);
      perCueTokens.push(matched);
    } else {
      hasUncoveredCue = true;
      if (cue.words && cue.words.length > 0) {
        perCueTokens.push(cue.words.slice());
      } else {
        perCueTokens.push(synthesizeWordsForRawCue(cue));
      }
    }
  }

  if (!hasUncoveredCue && rawWords.length > 0) {
    return rawWords;
  }

  const combined: WordToken[] = [];
  for (let wi = 0; wi < rawWords.length; wi++) {
    if (!usedWordIndices.has(wi)) {
      combined.push(rawWords[wi]);
    }
  }
  for (const group of perCueTokens) {
    combined.push(...group);
  }
  combined.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return combined.length > 0 ? combined : undefined;
}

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
