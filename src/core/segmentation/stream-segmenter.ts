// 实时流式三态（tentative / pending / finalized）增量断句管理器
// 支持 epochId Seek 重置、词级 overlap 去重、停顿/长度触发闭合定稿

import type {
  AsrResult,
  LlmProvider,
  SegmentedCue,
  SegmentationGranularity,
  TimeRangeMs,
  TimingPrecision,
  WordToken,
} from '../../shared/types';
import { shortHashSync } from '../utils/hash';
import { addRange } from '../utils/ranges';
import {
  LATIN_ABBREV_RE,
  STRONG_PUNCT_END_RE,
  isCjkDominant,
  isCjkLanguage,
  measureSpeechWeight,
  normalizeForAlignment,
} from '../utils/text';
import { segmentWordsWithLlm } from './llm-segmenter';
import { applyReadabilityPostProcess } from './readability';
import { segmentWordsByRules } from './rule-segmenter';

export interface StreamSegmenterOptions {
  language?: string;
  granularity?: SegmentationGranularity;
  pauseSplitMs?: number;
  maxCharsLatin?: number;
  maxCharsCjk?: number;
  minGapMs?: number;
  /** 累积多少词/字时触发增量闭合（默认英文 12 词 / CJK 20 字） */
  maxPendingUnits?: number;
  /** 累积时长超过多少 ms 触发增量闭合（默认 4800ms） */
  maxPendingSpanMs?: number;
  /** 增量闭合（非停顿）时保留的尾部词数，避免拦腰切断正在说的话 */
  tailReserveTokens?: number;
  /** 词级重叠去重允许的最大时间差（ms） */
  overlapTimeToleranceMs?: number;
}

export interface StreamSegmenterSnapshot {
  epochId: number;
  finalized: SegmentedCue[];
  pending: SegmentedCue[];
  tentative: SegmentedCue | null;
  /** 已按 startMs 合并的视图（供直接推送 UI 渲染） */
  allCues: SegmentedCue[];
  coveredRanges: TimeRangeMs[];
  pendingTokenCount: number;
  shouldFlush: boolean;
  flushReason?: 'speech-final' | 'pause' | 'length' | 'duration';
}

export interface StreamFlushOptions {
  forceAll?: boolean;
  llmProvider?: LlmProvider;
  model?: string;
  title?: string;
  useLlm?: boolean;
  /** 流式 LLM 断句硬超时毫秒，默认 3800ms（超时后 1ms 规则断句无缝兜底，绝不卡死直播字幕） */
  llmTimeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_STREAM_FLUSH_LLM_TIMEOUT_MS = 3_800;

/** 词级重叠去重：去除 incoming 头部与 existingTail 尾部时间与文本均匹配的重复词 */
export function dedupeOverlapTokens(
  existing: ReadonlyArray<WordToken>,
  incoming: ReadonlyArray<WordToken>,
  timeToleranceMs = 850,
): WordToken[] {
  if (existing.length === 0 || incoming.length === 0) {
    return incoming.slice();
  }

  const tailStart = Math.max(0, existing.length - 16);
  const tail = existing.slice(tailStart);
  const maxOverlap = Math.min(tail.length, incoming.length, 16);

  // 1. 寻找最长的连续规范化词匹配（且时间差在容差内）
  for (let len = maxOverlap; len >= 1; len--) {
    let matched = true;
    for (let k = 0; k < len; k++) {
      const a = tail[tail.length - len + k];
      const b = incoming[k];
      const na = normalizeForAlignment(a.text);
      const nb = normalizeForAlignment(b.text);
      if (!na || na !== nb || Math.abs(a.startMs - b.startMs) > timeToleranceMs) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return incoming.slice(len);
    }
  }

  // 2. 若无精确文本匹配但 incoming 头部时间明显早于 existing 最后一个词的结束时间，按中点丢弃
  const lastExisting = tail[tail.length - 1];
  const firstIncoming = incoming[0];
  if (firstIncoming.startMs < lastExisting.endMs - 150) {
    const cutoff = Math.round((lastExisting.endMs + firstIncoming.startMs) / 2);
    return incoming.filter((w) => w.endMs > cutoff && w.startMs >= lastExisting.startMs - 50);
  }

  return incoming.slice();
}

export class StreamSegmenter {
  private epochId = 0;
  private finalizedCues: SegmentedCue[] = [];
  private pendingTokens: WordToken[] = [];
  private pendingPrecision: TimingPrecision = 'word';
  private tentativeCue: SegmentedCue | null = null;
  private inFlightFlushes = new Map<number, { epochId: number; cues: SegmentedCue[] }>();
  private coveredRanges: TimeRangeMs[] = [];
  private options: StreamSegmenterOptions;
  private seqCounter = 0;

  constructor(options: StreamSegmenterOptions = {}) {
    this.options = { ...options };
  }

  public updateOptions(patch: Partial<StreamSegmenterOptions>): void {
    this.options = { ...this.options, ...patch };
  }

  public getEpochId(): number {
    return this.epochId;
  }

  public hydrate(finalized: ReadonlyArray<SegmentedCue>, coveredRanges: ReadonlyArray<TimeRangeMs>): void {
    this.finalizedCues = finalized.map((c) => ({ ...c })).sort((a, b) => a.startMs - b.startMs);
    this.coveredRanges = coveredRanges.map((r) => [r[0], r[1]]);
    this.reindexFinalized();
  }

  /** Seek 跳转时递增/切换 epochId，清空未定稿缓冲（不销毁已 finalized 的历史区间） */
  public resetEpoch(newEpochId?: number): StreamSegmenterSnapshot {
    this.epochId = newEpochId ?? this.epochId + 1;
    this.pendingTokens = [];
    this.tentativeCue = null;
    return this.getSnapshot(false);
  }

  /** 吞入一条来自流式 WS 或分段 HTTP ASR 的识别结果 */
  public ingestResult(result: AsrResult): StreamSegmenterSnapshot {
    if (result.epochId !== undefined && result.epochId !== this.epochId) {
      return this.getSnapshot(false);
    }

    const trimmedText = (result.text ?? '').trim();

    if (!result.isFinal) {
      if (!trimmedText) {
        this.tentativeCue = null;
        return this.getSnapshot(false);
      }
      const startMs =
        result.words && result.words.length > 0
          ? result.words[0].startMs
          : (result.chunkStartMs ?? this.getNextExpectedStartMs());
      const endMs =
        result.words && result.words.length > 0
          ? result.words[result.words.length - 1].endMs
          : (result.chunkEndMs ?? startMs + 1500);

      this.tentativeCue = {
        id: `tent-${this.epochId}`,
        index: this.finalizedCues.length,
        startMs: Math.max(0, Math.round(startMs)),
        endMs: Math.max(Math.round(startMs) + 200, Math.round(endMs)),
        rawText: trimmedText,
        text: trimmedText,
        timingPrecision: result.timingPrecision ?? (result.words?.length ? 'word' : 'vad-chunk'),
        stability: 'tentative',
        segmentedBy: 'native',
      };
      return this.getSnapshot(false);
    }

    // isFinal === true
    this.tentativeCue = null;
    const incomingTokens = this.extractTokens(result);
    if (incomingTokens.length > 0) {
      if (result.timingPrecision) {
        this.pendingPrecision = result.timingPrecision;
      } else if (!result.words || result.words.length === 0) {
        this.pendingPrecision = 'vad-chunk';
      } else {
        this.pendingPrecision = 'word';
      }

      const prevLast = this.pendingTokens[this.pendingTokens.length - 1];
      const hasPauseGap =
        prevLast !== undefined &&
        incomingTokens[0].startMs - prevLast.endMs >= (this.options.pauseSplitMs ?? 900);

      const deduped = dedupeOverlapTokens(
        this.pendingTokens,
        incomingTokens,
        this.options.overlapTimeToleranceMs ?? 850,
      );
      this.pendingTokens.push(...deduped);

      return this.getSnapshot(Boolean(result.speechFinal), hasPauseGap);
    }

    return this.getSnapshot(Boolean(result.speechFinal), false);
  }

  /** 将 pending 缓冲区闭合为 finalized 字幕（可选调用 LLM 增量断句，否则规则断句） */
  public async flush(options: StreamFlushOptions = {}): Promise<{
    newlyFinalized: SegmentedCue[];
    snapshot: StreamSegmenterSnapshot;
  }> {
    if (options.forceAll) {
      this.tentativeCue = null;
    }
    if (this.pendingTokens.length === 0) {
      return { newlyFinalized: [], snapshot: this.getSnapshot(false) };
    }

    const flushEpoch = this.epochId;
    const forceAll = options.forceAll ?? true;
    const reserve = forceAll ? 0 : (this.options.tailReserveTokens ?? 4);
    let commitCount = this.pendingTokens.length;

    if (!forceAll && this.pendingTokens.length > reserve + 4) {
      const searchEnd = this.pendingTokens.length - reserve;
      // 优先在强标点或明显停顿处闭合
      let bestBreak = -1;
      for (let i = searchEnd; i >= Math.max(3, Math.floor(searchEnd * 0.4)); i--) {
        const prev = this.pendingTokens[i - 1];
        const curr = this.pendingTokens[i];
        const text = prev.text.trim();
        if (
          (STRONG_PUNCT_END_RE.test(text) && !LATIN_ABBREV_RE.test(text)) ||
          curr.startMs - prev.endMs >= 450
        ) {
          bestBreak = i;
          break;
        }
      }
      commitCount = bestBreak > 0 ? bestBreak : searchEnd;
    }

    const toCommit = this.pendingTokens.slice(0, commitCount);
    const remaining = this.pendingTokens.slice(commitCount);
    if (toCommit.length === 0) {
      return { newlyFinalized: [], snapshot: this.getSnapshot(false) };
    }

    // 先消费缓冲区，避免并发 flush 重复提交；同时挂载 1ms 规则预断句占位快照，消除异步 LLM 断句期间的屏幕字幕真空黑洞
    this.pendingTokens = remaining;
    const precision = this.pendingPrecision;
    const seq = ++this.seqCounter;
    const inFlightPlaceholder = this.ruleSegmentSlice(
      toCommit,
      precision,
      'pending',
      `flushing-${flushEpoch}-${seq}`,
    );
    this.inFlightFlushes.set(seq, { epochId: flushEpoch, cues: inFlightPlaceholder });

    let committedCues: SegmentedCue[];
    const shouldUseLlm =
      Boolean(options.useLlm && options.llmProvider) && toCommit.length >= 4;

    try {
      if (shouldUseLlm && options.llmProvider) {
        const flushTimeoutMs = Math.max(100, options.llmTimeoutMs ?? DEFAULT_STREAM_FLUSH_LLM_TIMEOUT_MS);
        const flushAbort = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onOuterAbort: (() => void) | undefined;

        const timeoutRace = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new DOMException('Stream flush LLM segmentation timeout', 'TimeoutError');
            flushAbort.abort(timeoutErr);
            reject(timeoutErr);
          }, flushTimeoutMs);

          if (options.signal) {
            if (options.signal.aborted) {
              if (timer !== undefined) clearTimeout(timer);
              const abortErr = new DOMException('Aborted', 'AbortError');
              flushAbort.abort(abortErr);
              reject(abortErr);
              return;
            }
            onOuterAbort = () => {
              if (timer !== undefined) clearTimeout(timer);
              const abortErr = new DOMException('Aborted', 'AbortError');
              flushAbort.abort(abortErr);
              reject(abortErr);
            };
            options.signal.addEventListener('abort', onOuterAbort, { once: true });
          }
        });

        try {
          const recentContext = this.finalizedCues.slice(-2).map((c) => c.text);
          const res = await Promise.race([
            segmentWordsWithLlm(toCommit, {
              llmProvider: options.llmProvider,
              model: options.model,
              language: this.options.language,
              title: options.title,
              granularity: this.options.granularity,
              pauseSplitMs: this.options.pauseSplitMs,
              maxCharsCjk: this.options.maxCharsCjk,
              maxCharsLatin: this.options.maxCharsLatin,
              minGapMs: this.options.minGapMs,
              baseTimingPrecision: precision,
              previousContext: recentContext,
              maxRetries: 0, // 流式低延迟：失败或超时立即 1ms 降级规则断句
              signal: flushAbort.signal,
            }),
            timeoutRace,
          ]);
          committedCues = res.cues;
        } catch {
          committedCues = this.ruleSegmentSlice(toCommit, precision, 'finalized', `sf${seq}`);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          if (options.signal && onOuterAbort) {
            options.signal.removeEventListener('abort', onOuterAbort);
          }
        }
      } else {
        committedCues = this.ruleSegmentSlice(toCommit, precision, 'finalized', `sf${seq}`);
      }

      // 原时间戳属于有效识别结果，只要非空即可安全归档，并在同一同步微任务内原子卸载 inFlight 占位句
      const normalized = applyReadabilityPostProcess(committedCues, {
        language: this.options.language,
        granularity: this.options.granularity,
        maxCharsCjk: this.options.maxCharsCjk,
        maxCharsLatin: this.options.maxCharsLatin,
        minGapMs: this.options.minGapMs,
      }).map((c, idx) => ({
        ...c,
        id: `st-${flushEpoch}-${seq}-${idx}-${shortHashSync(`${c.startMs}:${c.text}`, 6)}`,
        stability: 'finalized' as const,
      }));

      this.inFlightFlushes.delete(seq);

      if (normalized.length > 0) {
        this.finalizedCues.push(...normalized);
        this.finalizedCues.sort((a, b) => a.startMs - b.startMs);
        this.reindexFinalized();
        this.coveredRanges = addRange(
          this.coveredRanges,
          [toCommit[0].startMs, toCommit[toCommit.length - 1].endMs],
          500,
        );
      }

      return {
        newlyFinalized: normalized,
        snapshot: this.getSnapshot(false),
      };
    } finally {
      this.inFlightFlushes.delete(seq);
    }
  }

  public getSnapshot(speechFinal = false, hasPauseGap = false): StreamSegmenterSnapshot {
    const pending =
      this.pendingTokens.length > 0
        ? this.ruleSegmentSlice(
            this.pendingTokens,
            this.pendingPrecision,
            'pending',
            `pend-${this.epochId}`,
          )
        : [];

    const inFlightSameEpochCues: SegmentedCue[] = [];
    for (const item of this.inFlightFlushes.values()) {
      if (item.epochId === this.epochId) {
        for (const c of item.cues) {
          inFlightSameEpochCues.push({ ...c });
        }
      }
    }

    const allCues: SegmentedCue[] = [
      ...this.finalizedCues,
      ...inFlightSameEpochCues,
      ...pending,
    ];
    if (this.tentativeCue) {
      allCues.push({ ...this.tentativeCue });
    }
    allCues.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < allCues.length; i++) {
      allCues[i].index = i;
    }

    const trigger = this.evaluateFlushTrigger(speechFinal, hasPauseGap);

    return {
      epochId: this.epochId,
      finalized: this.finalizedCues.map((c) => ({ ...c })),
      pending,
      tentative: this.tentativeCue ? { ...this.tentativeCue } : null,
      allCues,
      coveredRanges: this.coveredRanges.map((r) => [r[0], r[1]]),
      pendingTokenCount: this.pendingTokens.length,
      shouldFlush: trigger.shouldFlush,
      ...(trigger.reason ? { flushReason: trigger.reason } : {}),
    };
  }

  private evaluateFlushTrigger(
    speechFinal: boolean,
    hasPauseGap: boolean,
  ): { shouldFlush: boolean; reason?: StreamSegmenterSnapshot['flushReason'] } {
    if (this.pendingTokens.length === 0) return { shouldFlush: false };
    if (speechFinal) return { shouldFlush: true, reason: 'speech-final' };
    if (hasPauseGap) return { shouldFlush: true, reason: 'pause' };

    const sample = this.pendingTokens.map((t) => t.text).join(' ');
    const cjkMode =
      this.options.language && this.options.language !== 'auto' && this.options.language !== 'multi'
        ? isCjkLanguage(this.options.language)
        : isCjkDominant(sample);

    const maxUnits = this.options.maxPendingUnits ?? (cjkMode ? 20 : 12);
    const units = cjkMode
      ? Math.round(measureSpeechWeight(sample))
      : this.pendingTokens.length;
    if (units >= maxUnits) return { shouldFlush: true, reason: 'length' };

    const spanMs =
      this.pendingTokens[this.pendingTokens.length - 1].endMs - this.pendingTokens[0].startMs;
    if (spanMs >= (this.options.maxPendingSpanMs ?? 4_800)) {
      return { shouldFlush: true, reason: 'duration' };
    }
    return { shouldFlush: false };
  }

  private extractTokens(result: AsrResult): WordToken[] {
    if (result.words && result.words.length > 0) {
      return result.words
        .filter((w) => w.text.trim().length > 0)
        .map((w) => ({
          ...w,
          startMs: Math.max(0, Math.round(w.startMs)),
          endMs: Math.max(Math.round(w.startMs) + 40, Math.round(w.endMs)),
        }));
    }
    const text = (result.text ?? '').trim();
    if (!text) return [];
    const startMs = Math.max(0, Math.round(result.chunkStartMs ?? this.getNextExpectedStartMs()));
    const endMs = Math.max(startMs + 400, Math.round(result.chunkEndMs ?? startMs + 2500));
    return [{ text, startMs, endMs }];
  }

  private getNextExpectedStartMs(): number {
    if (this.pendingTokens.length > 0) {
      return this.pendingTokens[this.pendingTokens.length - 1].endMs;
    }
    if (this.finalizedCues.length > 0) {
      return this.finalizedCues[this.finalizedCues.length - 1].endMs;
    }
    return 0;
  }

  private ruleSegmentSlice(
    tokens: ReadonlyArray<WordToken>,
    precision: TimingPrecision,
    stability: 'pending' | 'finalized',
    idPrefix: string,
  ): SegmentedCue[] {
    return segmentWordsByRules(tokens, {
      language: this.options.language,
      granularity: this.options.granularity,
      maxCharsCjk: this.options.maxCharsCjk,
      maxCharsLatin: this.options.maxCharsLatin,
      pauseSplitMs: this.options.pauseSplitMs,
      timingPrecision: precision,
      stability,
      idPrefix,
    });
  }

  private reindexFinalized(): void {
    for (let i = 0; i < this.finalizedCues.length; i++) {
      this.finalizedCues[i].index = i;
    }
  }
}
