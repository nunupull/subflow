// LLM 智能语义断句器：注入轻量 ` / ` 声学停顿提示 -> Diff 对齐 -> 自检重试 -> 规则降级
// 支持分批渐进回调 onBatch 实现首批先出，严禁 LLM 生成或改写时间戳。

import { GRANULARITY_PRESETS } from '../../shared/constants';
import type {
  GlossaryEntry,
  GlossaryItem,
  LlmMessage,
  LlmProvider,
  LlmUsage,
  SegmentedCue,
  SegmentationGranularity,
  TimingPrecision,
  VideoGlossary,
  WordToken,
} from '../../shared/types';
import { mergeGlossaries } from '../intelligence/auto-glossary';
import { routeAiExpertHeuristic } from '../refine/router';
import {
  isCjkDominant,
  isCjkLanguage,
  joinTokensText,
} from '../utils/text';
import { alignSegmentedTextToWords, type AlignmentResult } from './diff-align';
import { packTokenWindows } from './pre-split';
import { applyReadabilityPostProcess } from './readability';
import { segmentWordsByRules } from './rule-segmenter';
import { isSyntaxLockedBoundary } from './syntax-guard';

export interface LlmSegmentOptions {
  llmProvider: LlmProvider;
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
  windowWordLimit?: number;
  windowOverlapWords?: number;
  enablePauseHints?: boolean;
  pauseHintThresholdMs?: number;
  minSimilarityThreshold?: number;
  maxRetries?: number;
  baseTimingPrecision?: TimingPrecision;
  cleanDisfluencies?: boolean;
  homophoneCorrection?: boolean;
  glossary?: ReadonlyArray<GlossaryItem>;
  videoGlossary?: VideoGlossary | ReadonlyArray<GlossaryEntry>;
  /** 可选只读前文（如流式增量断句时携带最近 2 句已完成字幕） */
  previousContext?: ReadonlyArray<string>;
  /** 分批完成回调（每批产出已后处理并定稿的 cues 与 0..1 进度） */
  onBatch?: (batchCues: SegmentedCue[], progress: number, allCuesSoFar: SegmentedCue[]) => void;
  signal?: AbortSignal;
}

export interface LlmSegmentResult {
  cues: SegmentedCue[];
  totalWindows: number;
  llmSucceededWindows: number;
  fallbackWindows: number;
  retryCount: number;
  usage: LlmUsage;
}

const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]/g;

function countSpeechUnits(text: string, cjkMode: boolean): number {
  const trimmed = text.trim();
  if (!trimmed) return 1;
  if (cjkMode) {
    const matches = trimmed.match(CJK_CHAR_RE);
    return Math.max(1, matches ? matches.length : Array.from(trimmed).length);
  }
  return Math.max(1, trimmed.split(/\s+/).filter(Boolean).length);
}

/**
 * 判断词流是否属于歌唱/慢速抒情/现场演出等持续发声节奏（而非常规快速口语演讲），
 * 用于自适应抬高声学停顿提示阈值并指导 LLM 按单乐句断行，避免跨多小节合句造成提前剧透。
 */
export function detectSustainedVocalStream(
  tokens: ReadonlyArray<WordToken>,
  title?: string,
): boolean {
  if (title) {
    const routed = routeAiExpertHeuristic({ title, surface: 'subtitle' });
    if (routed.expertId === 'music-lyrics') return true;
  }
  if (tokens.length < 12) return false;

  const sampleText = tokens
    .slice(0, 60)
    .map((t) => t.text)
    .join(' ');
  const cjkMode = isCjkDominant(sampleText);

  const unitDurs: number[] = [];
  let gapCount = 0;
  let gapGe380 = 0;
  let longRestCount = 0;
  let totalUnits = 0;
  let activeSpanMs = 0;

  for (let i = 0; i < tokens.length; i++) {
    const curr = tokens[i];
    const units = countSpeechUnits(curr.text, cjkMode);
    totalUnits += units;
    const dur = Math.max(0, curr.endMs - curr.startMs);
    if (dur > 0) {
      unitDurs.push(dur / units);
    }
    if (i > 0) {
      const prev = tokens[i - 1];
      const gap = Math.max(0, curr.startMs - prev.endMs);
      gapCount++;
      if (gap >= 380) gapGe380++;
      if (gap >= 1000) longRestCount++;
      // 剔除 > 8s 器乐纯间奏后统计人声活跃速率
      activeSpanMs += dur + Math.min(gap, 4000);
    } else {
      activeSpanMs += dur;
    }
  }

  unitDurs.sort((a, b) => a - b);
  const medianUnitDur = unitDurs.length > 0 ? unitDurs[unitDurs.length >>> 1] : 0;
  const pauseFrac380 = gapCount > 0 ? gapGe380 / gapCount : 0;
  const activeRate = activeSpanMs > 0 ? totalUnits / (activeSpanMs / 1000) : 99;

  if (medianUnitDur >= (cjkMode ? 300 : 380) && pauseFrac380 >= 0.22) {
    return true;
  }
  if (longRestCount >= 3 && activeRate <= (cjkMode ? 4.4 : 1.6)) {
    return true;
  }
  return false;
}

/** 构造带轻量 ` / ` 声学停顿提示的输入文本（不暴露数字时间戳，防止 LLM 幻觉） */
export function buildPauseHintedText(
  tokens: ReadonlyArray<WordToken>,
  enablePauseHints = true,
  pauseHintThresholdMs?: number,
): string {
  if (tokens.length === 0) return '';
  if (!enablePauseHints) return joinTokensText(tokens);

  const sampleText = tokens
    .slice(0, 60)
    .map((t) => t.text)
    .join(' ');
  const cjkSample = isCjkDominant(sampleText);
  const effectiveThreshold =
    pauseHintThresholdMs ?? (detectSustainedVocalStream(tokens) ? 920 : 450);

  const pieces: Array<{ text: string; hasLeadingSpace?: boolean }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const curr = tokens[i];
    if (i > 0) {
      const prev = tokens[i - 1];
      const gap = curr.startMs - prev.endMs;
      const speakerSwitched = Boolean(curr.speaker && prev.speaker && curr.speaker !== prev.speaker);
      const lockedSyntax =
        !speakerSwitched &&
        gap < 1350 &&
        isSyntaxLockedBoundary(prev, curr, i >= 2 ? tokens[i - 2] : undefined, cjkSample);
      if ((gap >= effectiveThreshold && !lockedSyntax) || speakerSwitched) {
        pieces.push({ text: ' / ', hasLeadingSpace: true });
      }
    }
    pieces.push(curr);
  }
  return joinTokensText(pieces)
    .replace(/\s*\/\s*/g, ' / ')
    .trim();
}

export function buildSegmentationMessages(params: {
  inputText: string;
  cjkMode: boolean;
  maxChars: number;
  enablePauseHints: boolean;
  lyricMode?: boolean;
  cleanDisfluencies?: boolean;
  homophoneCorrection?: boolean;
  glossaryTerms?: ReadonlyArray<string>;
  title?: string;
  previousContext?: ReadonlyArray<string>;
  feedback?: string;
  previousBadOutput?: string;
}): LlmMessage[] {
  const { cjkMode, maxChars, enablePauseHints } = params;
  const isLyricMode =
    params.lyricMode ??
    Boolean(
      params.title &&
        routeAiExpertHeuristic({ title: params.title, surface: 'subtitle' }).expertId ===
          'music-lyrics',
    );
  const idealMin = isLyricMode
    ? cjkMode
      ? 6
      : 20
    : cjkMode
      ? Math.max(10, Math.round(maxChars * 0.44))
      : Math.max(32, Math.round(maxChars * 0.54));
  const effectiveMax = isLyricMode ? (cjkMode ? Math.min(maxChars, 22) : Math.min(maxChars, 56)) : maxChars;
  const idealMax = isLyricMode
    ? cjkMode
      ? Math.min(effectiveMax, 18)
      : Math.min(effectiveMax, 46)
    : Math.round(maxChars * 0.96);
  const langRule = isLyricMode
    ? cjkMode
      ? `This is a sung song / live vocal track. Keep each line time-locked to ONE sung musical phrase (<= ${effectiveMax} chars, ideal ${idealMin}-${idealMax} chars). NEVER merge two sung bars separated by \` / \` into one long sentence, or future lyrics will appear seconds before they are sung.`
      : `This is a sung song / live vocal track. Keep each line time-locked to ONE sung musical phrase (<= ${effectiveMax} chars, ideal 4-10 words). NEVER merge two sung bars separated by \` / \` into one long line.`
    : cjkMode
      ? `Keep each subtitle line <= ${maxChars} full-width characters (ideal ${idealMin}-${idealMax} chars, typically 14-32 Chinese characters forming a complete clause or sentence).`
      : `Keep each subtitle line <= ${maxChars} characters (ideal ${idealMin}-${idealMax} chars / 8-16 words forming a complete sentence or self-contained clause).`;

  const pauseRule = enablePauseHints
    ? isLyricMode
      ? ' The marker ` / ` marks a vocal rest between sung musical phrases; ALWAYS place `<br>` at every ` / ` boundary and remove every ` / ` in your output.'
      : ' The marker ` / ` indicates a real acoustic speaker pause or speaker turn (a strong natural clause boundary); ALWAYS remove every ` / ` in your output.'
    : '';

  const rule1 = params.cleanDisfluencies
    ? '1. Preserve all meaningful spoken words in exact order. You MAY remove pure spoken filler sounds/hesitations (e.g. "um", "uh", "er", "hmm", "呃", "额") and accidental immediate word stutters, NEVER paraphrase or summarize.'
    : '1. NEVER add, delete, translate, paraphrase, summarize, or reorder any spoken word/character.';

  const extraRules: string[] = [];
  if (params.homophoneCorrection) {
    const termHint =
      params.glossaryTerms && params.glossaryTerms.length > 0
        ? ` Preferred domain terms: ${params.glossaryTerms.slice(0, 25).join(', ')}.`
        : '';
    extraRules.push(
      `6. If an obvious ASR homophone typo of a technical/proper noun appears, gently restore its canonical spelling without adding or deleting words.${termHint}`,
    );
  }

  const exampleLines = cjkMode
    ? [
        'EXAMPLES:',
        '- BAD: 如果你觉得自己在 Claude 方面<br>落后于人不用担心',
        '- GOOD: 如果你觉得自己在 Claude 方面落后于人，不用担心。',
      ]
    : [
        'EXAMPLES:',
        "- BAD: like you're behind the curve when it<br>comes to claude",
        "- GOOD: Feel like you're behind the curve when it comes to Claude?",
      ];

  const systemPrompt = [
    'You are a professional subtitle segmentation editor.',
    'Split the input speech transcript into grammatically and semantically complete subtitle lines by inserting `<br>` between lines.',
    `ALWAYS restore proper capitalization and natural punctuation when missing from raw ASR transcripts.${pauseRule}`,
    '',
    'STRICT RULES:',
    rule1,
    '2. COMPLETE CLAUSES ONLY: Every `<br>`-separated line MUST be a complete sentence or a complete independent/subordinate clause. NEVER cut inside tightly coupled phrases such as subject + verb ("it | comes", "you | build"), subordinator + subject ("when | it", "if | you"), fixed idioms/phrasal verbs ("when it comes to", "feel like", "going to", "in order to"), auxiliary/modal/negation + verb ("don\'t | worry", "will | change"), or preposition/article/determiner + noun ("behind | the curve", "to | Claude").',
    `3. ${langRule} Prefer one complete, natural thought per cue over chopping a sentence into fragments.`,
    '4. RESTORE CAPITALIZATION & PUNCTUATION: Capitalize sentence starts, the pronoun "I", and proper nouns / brand names / numbered labels (e.g. "Claude", "Claude Code", "YouTube", "Tip #9"). Add accurate sentence-ending (`.`, `?`, `!`) and clause-separating (`,`, `—`) punctuation.',
    '5. Output ONLY the segmented text separated by `<br>`. No markdown fences, no numbering, no timestamps, no explanations.',
    ...extraRules,
    '',
    ...exampleLines,
    ...(params.title ? [`\nVideo context (reference only, do not include): ${params.title}`] : []),
  ].join('\n');

  const userParts: string[] = [];
  if (params.previousContext && params.previousContext.length > 0) {
    userParts.push(
      `Previous lines (context only, DO NOT output or repeat):\n${params.previousContext.join('\n')}\n`,
    );
  }
  userParts.push(`Transcript to segment:\n${params.inputText}`);

  const messages: LlmMessage[] = [
    { role: 'system', content: systemPrompt, cacheable: true },
    { role: 'user', content: userParts.join('\n') },
  ];

  if (params.feedback && params.previousBadOutput) {
    messages.push({ role: 'assistant', content: params.previousBadOutput });
    messages.push({
      role: 'user',
      content: `Fix these issues and output ONLY the corrected \`<br>\`-separated text without altering any original words:\n${params.feedback}`,
    });
  }

  return messages;
}

function evaluateAlignment(
  alignment: AlignmentResult,
  baseThreshold: number,
  options?: { homophoneCorrection?: boolean; cleanDisfluencies?: boolean },
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  let effectiveThreshold =
    alignment.totalSourceAtoms < 20
      ? Math.max(0.55, baseThreshold - 0.18)
      : baseThreshold;
  if (options?.homophoneCorrection) {
    effectiveThreshold = Math.min(effectiveThreshold, Math.max(0.56, baseThreshold - 0.2));
  } else if (options?.cleanDisfluencies) {
    effectiveThreshold = Math.min(effectiveThreshold, Math.max(0.68, baseThreshold - 0.08));
  }

  if (alignment.exceededEditLimit || alignment.cues.length === 0) {
    reasons.push('Output deviated drastically from the original transcript or was empty.');
    return { ok: false, reasons };
  }

  if (alignment.similarity < effectiveThreshold) {
    reasons.push(
      `Text fidelity too low (${(alignment.similarity * 100).toFixed(1)}% < ${(effectiveThreshold * 100).toFixed(0)}%). Do NOT add, drop, or rewrite any words.`,
    );
  }

  // 仅当整个窗口 >= 55 个词/字却只输出 1 行完全没断句时才判为未断句；单句偏长交由 readability 保格式切分
  if (alignment.cues.length <= 1 && alignment.totalSourceAtoms >= 55) {
    reasons.push(
      'The entire transcript was returned as a single unsegmented line. Insert `<br>` breaks between complete sentences or clauses.',
    );
  }

  return { ok: reasons.length === 0, reasons };
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ABORTED') {
    return true;
  }
  return false;
}

/** 对 WordToken[] 执行滑动窗口 LLM 断句，失败自动重试并平滑降级至规则断句 */
export async function segmentWordsWithLlm(
  tokens: ReadonlyArray<WordToken>,
  options: LlmSegmentOptions,
): Promise<LlmSegmentResult> {
  if (tokens.length === 0) {
    return {
      cues: [],
      totalWindows: 0,
      llmSucceededWindows: 0,
      fallbackWindows: 0,
      retryCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    };
  }

  const sampleText = tokens
    .slice(0, 80)
    .map((t) => t.text)
    .join(' ');
  const cjkMode =
    options.language && options.language !== 'auto' && options.language !== 'multi'
      ? isCjkLanguage(options.language)
      : isCjkDominant(sampleText);

  const preset = GRANULARITY_PRESETS[options.granularity ?? 'standard'];
  const maxChars = cjkMode
    ? (options.maxCharsCjk ?? preset.maxCharsCjk)
    : (options.maxCharsLatin ?? preset.maxCharsLatin);
  const pauseSplitMs = options.pauseSplitMs ?? preset.pauseSplitMs;
  const enablePauseHints = options.enablePauseHints ?? true;
  const pauseHintThresholdMs = options.pauseHintThresholdMs;
  const minSimilarity = options.minSimilarityThreshold ?? 0.8;
  const maxRetries = Math.max(0, options.maxRetries ?? 1);
  const basePrecision = options.baseTimingPrecision ?? 'word';
  const cleanDisfluencies = options.cleanDisfluencies ?? false;
  const homophoneCorrection = options.homophoneCorrection ?? false;
  const mergedGlossary = mergeGlossaries(options.glossary, options.videoGlossary);
  const glossaryTerms = mergedGlossary.map((g) => g.source);

  const windows = packTokenWindows(tokens, {
    pauseSplitMs,
    windowWordLimit: options.windowWordLimit ?? (cjkMode ? 480 : 360),
    windowOverlapWords: options.windowOverlapWords ?? (cjkMode ? 55 : 45),
    isCjk: cjkMode,
  });

  const allCues: SegmentedCue[] = [];
  let carryTokens: WordToken[] = [];
  let llmSucceededWindows = 0;
  let fallbackWindows = 0;
  let retryCount = 0;
  const totalUsage: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const rollingContext: string[] = [...(options.previousContext ?? [])].slice(-2);

  for (let wi = 0; wi < windows.length; wi++) {
    if (options.signal?.aborted) {
      throw new DOMException('Segmentation aborted', 'AbortError');
    }

    const win = windows[wi];
    const windowTokens = carryTokens.length > 0 ? [...carryTokens, ...win.tokens] : win.tokens;
    const carryLen = carryTokens.length;
    carryTokens = [];

    const localCommitEnd = win.hasRightOverlap
      ? carryLen + (win.commitEndIndex - win.startIndex)
      : windowTokens.length;

    const inputText = buildPauseHintedText(windowTokens, enablePauseHints, pauseHintThresholdMs);
    const windowLyricMode = detectSustainedVocalStream(windowTokens, options.title);
    let chosenAlignment: AlignmentResult | null = null;
    let lastBadOutput: string | undefined;
    let lastFeedback: string | undefined;
    let usedLlm = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (options.signal?.aborted) {
        throw new DOMException('Segmentation aborted', 'AbortError');
      }
      if (attempt > 0) retryCount++;

      try {
        const messages = buildSegmentationMessages({
          inputText,
          cjkMode,
          maxChars,
          enablePauseHints,
          lyricMode: windowLyricMode,
          cleanDisfluencies,
          homophoneCorrection,
          glossaryTerms,
          title: options.title,
          previousContext: rollingContext,
          feedback: lastFeedback,
          previousBadOutput: lastBadOutput,
        });
        const response = await options.llmProvider.complete({
          model: options.model,
          messages,
          temperature: 0.1,
          signal: options.signal,
        });
        if (response.usage) {
          totalUsage.inputTokens += response.usage.inputTokens;
          totalUsage.outputTokens += response.usage.outputTokens;
          totalUsage.cachedInputTokens =
            (totalUsage.cachedInputTokens ?? 0) + (response.usage.cachedInputTokens ?? 0);
        }
        const alignment = alignSegmentedTextToWords(windowTokens, response.text, {
          baseTimingPrecision: basePrecision,
          segmentedBy: 'llm',
          idPrefix: `w${wi}`,
          enableSoftMatch: homophoneCorrection || cleanDisfluencies || true,
          cleanDisfluencies,
          homophoneCorrection,
        });
        const check = evaluateAlignment(alignment, minSimilarity, {
          homophoneCorrection,
          cleanDisfluencies,
        });
        if (check.ok) {
          chosenAlignment = alignment;
          usedLlm = true;
          break;
        }
        lastBadOutput = response.text;
        lastFeedback = check.reasons.join(' ');
      } catch (err) {
        if (isAbortError(err)) throw err;
        lastFeedback = err instanceof Error ? err.message : 'LLM call failed';
        // 网络/鉴权错误不消耗额外重试，直接跳出降级
        break;
      }
    }

    let rawWindowCues: SegmentedCue[];
    if (usedLlm && chosenAlignment) {
      llmSucceededWindows++;
      if (win.hasRightOverlap && chosenAlignment.spans.length > 1) {
        // 仅提交完全落在 commitEnd 之前的句子，将未闭合尾巴留给下一窗口（避免拦腰截断）
        let lastCommittedSpanIdx = -1;
        for (let si = 0; si < chosenAlignment.spans.length; si++) {
          if (chosenAlignment.spans[si].lastTokenIndex < localCommitEnd) {
            lastCommittedSpanIdx = si;
          } else {
            break;
          }
        }
        if (lastCommittedSpanIdx >= 0) {
          rawWindowCues = chosenAlignment.spans
            .slice(0, lastCommittedSpanIdx + 1)
            .map((s) => s.cue);
          const consumedEnd = chosenAlignment.spans[lastCommittedSpanIdx].lastTokenIndex + 1;
          // 下一窗口本就会从 win.commitEndIndex 开始，仅携带尚未覆盖的 [consumedEnd, localCommitEnd)
          if (consumedEnd < localCommitEnd) {
            carryTokens = windowTokens.slice(consumedEnd, localCommitEnd);
          }
        } else {
          // 整段只断成极少行且跨越边界：按 localCommitEnd 降级切分提交
          rawWindowCues = segmentWordsByRules(windowTokens.slice(0, localCommitEnd), {
            language: options.language,
            granularity: options.granularity,
            maxCharsCjk: options.maxCharsCjk,
            maxCharsLatin: options.maxCharsLatin,
            pauseSplitMs,
            maxDurationMs: options.maxDurationMs,
            timingPrecision: basePrecision,
            idPrefix: `w${wi}r`,
          });
        }
      } else {
        rawWindowCues = chosenAlignment.cues;
      }
    } else {
      fallbackWindows++;
      const fallbackSlice = win.hasRightOverlap
        ? windowTokens.slice(0, localCommitEnd)
        : windowTokens;
      rawWindowCues = segmentWordsByRules(fallbackSlice, {
        language: options.language,
        granularity: options.granularity,
        maxCharsCjk: options.maxCharsCjk,
        maxCharsLatin: options.maxCharsLatin,
        pauseSplitMs,
        maxDurationMs: options.maxDurationMs,
        timingPrecision: basePrecision,
        idPrefix: `w${wi}f`,
      });
    }

    const processedBatch = applyReadabilityPostProcess(rawWindowCues, {
      language: options.language,
      granularity: options.granularity,
      maxCharsCjk: options.maxCharsCjk,
      maxCharsLatin: options.maxCharsLatin,
      minDurationMs: options.minDurationMs,
      maxDurationMs: options.maxDurationMs,
      minGapMs: options.minGapMs,
      targetCpsCjk: options.targetCpsCjk,
      targetCpsLatin: options.targetCpsLatin,
    });

    // 与上一批次尾部做防重叠微调（入场发声时刻优先，裁剪前句尾部，绝不将下句起始时刻向后推迟）
    if (allCues.length > 0 && processedBatch.length > 0) {
      const prevLast = allCues[allCues.length - 1];
      const nextFirst = processedBatch[0];
      const minGap = options.minGapMs ?? 80;
      if (nextFirst.startMs < prevLast.endMs + minGap) {
        if (nextFirst.startMs - minGap >= prevLast.startMs + 160) {
          prevLast.endMs = nextFirst.startMs - minGap;
        } else if (prevLast.endMs > nextFirst.startMs) {
          const trimmedEnd = Math.max(prevLast.startMs + 120, nextFirst.startMs - 20);
          prevLast.endMs = trimmedEnd;
          if (nextFirst.startMs < prevLast.endMs) {
            nextFirst.startMs = prevLast.endMs;
          }
          if (nextFirst.endMs <= nextFirst.startMs) {
            nextFirst.endMs = nextFirst.startMs + 120;
          }
        }
      }
    }

    const startOffset = allCues.length;
    for (let bi = 0; bi < processedBatch.length; bi++) {
      processedBatch[bi].index = startOffset + bi;
      allCues.push(processedBatch[bi]);
    }

    if (processedBatch.length > 0) {
      const tailTexts = processedBatch.slice(-2).map((c) => c.text);
      rollingContext.splice(0, rollingContext.length, ...tailTexts);
    }

    options.onBatch?.(processedBatch, (wi + 1) / windows.length, allCues);
  }

  return {
    cues: allCues,
    totalWindows: windows.length,
    llmSucceededWindows,
    fallbackWindows,
    retryCount,
    usage: totalUsage,
  };
}
