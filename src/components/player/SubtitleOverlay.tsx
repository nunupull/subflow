import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { GripHorizontal, Loader2, Repeat } from 'lucide-react';
import { findActiveCue } from '@/core/utils/cue-search';
import { isTimeCovered } from '@/core/utils/ranges';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import {
  BLURAY_THEME_PALETTES,
  CINEMA_FONT_STACKS,
  DEFAULT_SETTINGS,
} from '@/shared/constants';
import type {
  ExtensionSettings,
  SubtitleCue,
  SubtitleDisplayPreset,
  SubtitleJobState,
  TimeRangeMs,
  WordToken,
} from '@/shared/types';
import type { WordLookupAnchor } from './WordPopover';
import { OVERLAY_COPY } from './copy';
import { clamp, hexToRgba } from './runtime';

export interface SubtitleOverlayProps {
  video: HTMLVideoElement;
  cues: ReadonlyArray<SubtitleCue>;
  coveredRanges: ReadonlyArray<TimeRangeMs>;
  jobState: SubtitleJobState;
  display: ExtensionSettings['display'];
  blurTranslation: boolean;
  hoverPause: boolean;
  loopCue: SubtitleCue | null;
  activeLookupWord?: string | null;
  isControlBarVisible: boolean;
  containerWidth: number;
  containerHeight: number;
  onCommitPosition: (positionXPercent: number, positionYPercent: number) => void;
  onResetPosition: () => void;
  onExitLoop: () => void;
  onWordClick: (anchor: WordLookupAnchor) => void;
}

const STRONG_OUTLINE_SHADOW =
  '0 1px 2px rgba(0,0,0,0.96), 0 -1px 2px rgba(0,0,0,0.96), 1px 0 2px rgba(0,0,0,0.96), -1px 0 2px rgba(0,0,0,0.96), 0 2px 10px rgba(0,0,0,0.92)';
const SUBTLE_SHADOW = '0 1px 3px rgba(0,0,0,0.72)';
const BLURAY_STROKE_COLOR = 'rgba(5, 7, 12, 0.96)';

function buildBlurayTextShadow(glowIntensity: number, isPrimary: boolean): string {
  const g = clamp(Number.isFinite(glowIntensity) ? glowIntensity : 0.85, 0, 1);
  const midBlur = (6 + g * 3.8).toFixed(1);
  const midAlpha = (0.7 + g * 0.15).toFixed(2);
  const wideBlur = (11 + g * 6.5).toFixed(1);
  const wideAlpha = (0.32 + g * 0.2).toFixed(2);
  const base = `0 1.5px 2px rgba(0, 0, 0, 0.96), 0 3px ${midBlur}px rgba(0, 0, 0, ${midAlpha}), 0 0 ${wideBlur}px rgba(0, 0, 0, ${wideAlpha})`;
  if (isPrimary && g > 0.25) {
    const lusterAlpha = (g * 0.11).toFixed(2);
    return `${base}, 0 0 6px rgba(255, 250, 240, ${lusterAlpha})`;
  }
  return base;
}

/** 低饱和高辨识度说话人色点调色板 */
const SPEAKER_DOT_COLORS = [
  '#818CF8', // S0 柔和靛紫
  '#34D399', // S1 柔和翠绿
  '#FBBF24', // S2 柔和琥珀
  '#38BDF8', // S3 柔和天青
  '#F472B6', // S4 柔和玫瑰
] as const;

function getSpeakerDotColor(speaker: string): string {
  const match = /(\d+)/.exec(speaker);
  if (match) {
    const idx = Number.parseInt(match[1], 10);
    if (Number.isFinite(idx)) {
      return SPEAKER_DOT_COLORS[Math.abs(idx) % SPEAKER_DOT_COLORS.length];
    }
  }
  let hash = 0;
  for (let i = 0; i < speaker.length; i++) {
    hash = (hash * 31 + speaker.charCodeAt(i)) | 0;
  }
  return SPEAKER_DOT_COLORS[Math.abs(hash) % SPEAKER_DOT_COLORS.length];
}

interface OriginalDisplaySegment {
  kind: 'text' | 'word';
  raw: string;
  startMs?: number;
  endMs?: number;
  wordIndex?: number;
}

function normalizeTokenForMatch(raw: string): string {
  return raw.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

const UNSPACED_SCRIPT_BASE_RE =
  /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff]/u;

const MULTILANG_WORD_TOKEN_RE =
  /((?![\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff])[\p{L}\p{M}\p{N}]+(?:['’\-](?![\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff])[\p{L}\p{M}\p{N}]+)*|[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff]\p{M}*)/gu;

function isAllUnspacedScript(raw: string): boolean {
  if (!raw) return false;
  for (const ch of raw) {
    if (/\p{M}/u.test(ch)) continue;
    if (!UNSPACED_SCRIPT_BASE_RE.test(ch)) return false;
  }
  return true;
}

/**
 * 无损原文分词对齐器（支持 34+ 语言 Unicode 全文字系统）：
 * 1. 完整保留法/德/西/越/土等重音变音词（如 français、élégant）、韩语空格分词（오늘 밤）、俄/阿/希/印/希伯来语词边界；
 * 2. CJK/日语假名/泰语默认按字素簇切分，当 cue.words 含有多字词素（如 YouTube/ASR 的「夜に」「駆ける」）时自动无损合并对齐；
 * 3. 100% 保留 cue.text 的大小写、空格与句中标点，供 60fps 卡拉 OK 扫光与点击查词共用。
 */
function buildOriginalDisplaySegments(
  text: string,
  words: ReadonlyArray<WordToken> | undefined,
  cueStartMs: number,
  cueEndMs: number,
  stripPeriod = false,
): OriginalDisplaySegment[] {
  const sourceText = stripPeriod ? stripTrailingSentencePeriod(text) : text;
  if (!sourceText) return [];
  MULTILANG_WORD_TOKEN_RE.lastIndex = 0;
  const initialPieces: Array<{ kind: 'text' | 'word'; raw: string }> = [];
  let lastIndex = 0;
  let match = MULTILANG_WORD_TOKEN_RE.exec(sourceText);

  while (match !== null) {
    if (match.index > lastIndex) {
      initialPieces.push({ kind: 'text', raw: sourceText.slice(lastIndex, match.index) });
    }
    initialPieces.push({ kind: 'word', raw: match[0] });
    lastIndex = match.index + match[0].length;
    match = MULTILANG_WORD_TOKEN_RE.exec(sourceText);
  }
  if (lastIndex < sourceText.length) {
    initialPieces.push({ kind: 'text', raw: sourceText.slice(lastIndex) });
  }

  // 防御式二次剥离：确保末尾最后一个片段绝不残留孤立句号
  if (stripPeriod && initialPieces.length > 0) {
    const tail = initialPieces[initialPieces.length - 1];
    const strippedTail = stripTrailingSentencePeriod(tail.raw);
    if (strippedTail !== tail.raw) {
      if (strippedTail.length === 0 && tail.kind === 'text') {
        initialPieces.pop();
      } else {
        tail.raw = strippedTail;
      }
    }
  }

  // 若 cue.words 提供多字 CJK/日语/泰语词素（如 ["夜に", "駆ける"]），将相邻无空格单字片段无损合并为词素级 token
  const rawPieces: Array<{ kind: 'text' | 'word'; raw: string; wordIdx?: number }> = [];
  let wordCounter = 0;
  if (words && words.length > 0) {
    const totalWordPieces = initialPieces.filter((p) => p.kind === 'word').length;
    let pIdx = 0;
    let wHint = 0;
    while (pIdx < initialPieces.length) {
      const piece = initialPieces[pIdx];
      if (piece.kind !== 'word') {
        rawPieces.push({ kind: 'text', raw: piece.raw });
        pIdx += 1;
        continue;
      }

      let merged = false;
      if (isAllUnspacedScript(piece.raw) && wHint < words.length) {
        const maxHint = Math.min(words.length - 1, wHint + 4);
        for (let wk = wHint; wk <= maxHint; wk++) {
          const candNorm = normalizeTokenForMatch(words[wk].text);
          // 排除整句只塞进 1 个超长 WordToken 的退化情况，保留真实 2..10 字词素合并
          const isWholeCueSingleToken =
            words.length === 1 && totalWordPieces >= 5 && candNorm.length >= totalWordPieces;
          if (
            !candNorm ||
            candNorm.length <= piece.raw.length ||
            candNorm.length > 10 ||
            isWholeCueSingleToken
          ) {
            continue;
          }
          let accRaw = piece.raw;
          let accNorm = normalizeTokenForMatch(piece.raw);
          let scan = pIdx + 1;
          while (
            scan < initialPieces.length &&
            initialPieces[scan].kind === 'word' &&
            isAllUnspacedScript(initialPieces[scan].raw) &&
            accNorm.length < candNorm.length
          ) {
            const nextRaw = accRaw + initialPieces[scan].raw;
            const nextNorm = normalizeTokenForMatch(nextRaw);
            if (!candNorm.startsWith(nextNorm)) break;
            accRaw = nextRaw;
            accNorm = nextNorm;
            scan += 1;
          }
          if (accNorm === candNorm && scan > pIdx + 1) {
            rawPieces.push({ kind: 'word', raw: accRaw, wordIdx: wordCounter++ });
            pIdx = scan;
            wHint = wk + 1;
            merged = true;
            break;
          }
        }
      }

      if (!merged) {
        const pNorm = normalizeTokenForMatch(piece.raw);
        if (wHint < words.length && pNorm && normalizeTokenForMatch(words[wHint].text) === pNorm) {
          wHint += 1;
        }
        rawPieces.push({ kind: 'word', raw: piece.raw, wordIdx: wordCounter++ });
        pIdx += 1;
      }
    }
  } else {
    for (const piece of initialPieces) {
      if (piece.kind === 'word') {
        rawPieces.push({ kind: 'word', raw: piece.raw, wordIdx: wordCounter++ });
      } else {
        rawPieces.push({ kind: 'text', raw: piece.raw });
      }
    }
  }

  if (!words || words.length === 0 || wordCounter === 0) {
    return rawPieces.map((p) => ({
      kind: p.kind,
      raw: p.raw,
      wordIndex: p.wordIdx,
    }));
  }

  // 将展示词贪心前向对齐至 cue.words 时间轴（支持 1:1 词素与 1:N 多字短语比例插值）
  const timings = new Array<{ startMs: number; endMs: number }>(wordCounter);
  let wCursor = 0;
  const wordPieces = rawPieces.filter((p) => p.kind === 'word');

  let i = 0;
  while (i < wordPieces.length) {
    const targetNorm = normalizeTokenForMatch(wordPieces[i].raw);
    let matchedIdx = -1;
    const maxLookahead = Math.min(words.length - 1, wCursor + 4);
    for (let k = wCursor; k <= maxLookahead; k++) {
      const candidateNorm = normalizeTokenForMatch(words[k].text);
      if (
        candidateNorm &&
        targetNorm &&
        (candidateNorm === targetNorm ||
          candidateNorm.startsWith(targetNorm) ||
          targetNorm.startsWith(candidateNorm))
      ) {
        matchedIdx = k;
        break;
      }
    }

    if (matchedIdx !== -1) {
      const tok = words[matchedIdx];
      const candNorm = normalizeTokenForMatch(tok.text);
      // 若单个 tok 覆盖连续多个单字展示片段，按字符权重平滑拆分时间片
      let spanCount = 1;
      if (candNorm.length > targetNorm.length && candNorm.startsWith(targetNorm)) {
        let acc = targetNorm;
        while (i + spanCount < wordPieces.length && acc.length < candNorm.length) {
          const nextNorm = normalizeTokenForMatch(wordPieces[i + spanCount].raw);
          if (!nextNorm || !candNorm.startsWith(acc + nextNorm)) break;
          acc += nextNorm;
          spanCount += 1;
        }
      }

      if (spanCount > 1) {
        const tokStart = tok.startMs;
        const tokEnd = Math.max(tokStart + 40 * spanCount, tok.endMs);
        const totalDur = tokEnd - tokStart;
        const weights = wordPieces
          .slice(i, i + spanCount)
          .map((wp) => Math.max(1, Array.from(wp.raw).length));
        const weightSum = weights.reduce((acc, v) => acc + v, 0);
        let cursorMs = tokStart;
        for (let s = 0; s < spanCount; s++) {
          const sliceDur =
            s === spanCount - 1
              ? Math.max(30, tokEnd - cursorMs)
              : Math.max(30, Math.round((totalDur * weights[s]) / weightSum));
          const endSlice = Math.min(tokEnd, cursorMs + sliceDur);
          timings[i + s] = { startMs: cursorMs, endMs: Math.max(cursorMs + 30, endSlice) };
          cursorMs = timings[i + s].endMs;
        }
        wCursor = matchedIdx + 1;
        i += spanCount;
        continue;
      }

      timings[i] = { startMs: tok.startMs, endMs: Math.max(tok.startMs + 40, tok.endMs) };
      wCursor = matchedIdx + 1;
    } else {
      const prevEnd = i > 0 ? timings[i - 1].endMs : cueStartMs;
      const nextStart = wCursor < words.length ? words[wCursor].startMs : cueEndMs;
      const safeStart = Math.max(cueStartMs, prevEnd);
      const safeEnd = Math.max(safeStart + 60, nextStart);
      timings[i] = { startMs: safeStart, endMs: safeEnd };
    }
    i += 1;
  }

  return rawPieces.map((p) => {
    if (p.kind !== 'word' || p.wordIdx === undefined) {
      return { kind: 'text', raw: p.raw };
    }
    const t = timings[p.wordIdx];
    return {
      kind: 'word',
      raw: p.raw,
      wordIndex: p.wordIdx,
      startMs: t?.startMs,
      endMs: t?.endMs,
    };
  });
}

/**
 * 仅在「活跃词索引或词状态（pre / active / done）」跃迁时返回不同 key（~2–3 Hz），
 * 绝不把 60fps 帧内扫光百分比 pct5 混入 React state，彻底消除每秒 60 次 Virtual-DOM 重渲染。
 */
function computeKaraokeTransitionKey(
  segments: ReadonlyArray<OriginalDisplaySegment>,
  adjustedTimeMs: number,
): string {
  let lastStartedIdx = -1;
  let activeIdx = -1;
  let doneCount = 0;
  let hasTimedWord = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind !== 'word' || seg.startMs === undefined || seg.endMs === undefined) continue;
    hasTimedWord = true;
    const wIdx = seg.wordIndex ?? i;
    if (adjustedTimeMs >= seg.endMs) {
      lastStartedIdx = wIdx;
      doneCount += 1;
    } else if (adjustedTimeMs >= seg.startMs) {
      lastStartedIdx = wIdx;
      activeIdx = wIdx;
    }
  }
  if (!hasTimedWord) return 'off';
  if (lastStartedIdx < 0) return 'pre';
  if (activeIdx >= 0) return `w:${activeIdx}:active:${doneCount}`;
  return `w:${lastStartedIdx}:done:${doneCount}`;
}

/**
 * 60fps 纯 DOM 光学扫光直写：直接更新当前活跃词的 linear-gradient 与 data-karaoke-pct，零 React 开销。
 */
function updateActiveKaraokeSweepDom(root: HTMLElement | null, adjustedTimeMs: number): void {
  if (!root) return;
  const sweepNodes = root.querySelectorAll<HTMLElement>('[data-karaoke-sweep="1"]');
  for (let i = 0; i < sweepNodes.length; i++) {
    const el = sweepNodes[i];
    const startMs = Number(el.dataset.segStart);
    const endMs = Number(el.dataset.segEnd);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const span = Math.max(40, endMs - startMs);
    const ratio = Math.min(1, Math.max(0, (adjustedTimeMs - startMs) / span));
    const pctExact = ratio * 100;
    const pct5 = Math.min(100, Math.max(0, Math.round(ratio * 20) * 5));
    const sweepColor = el.dataset.sweepColor || '#FFE08A';
    const baseColor = el.dataset.baseColor || '#F5C45E';
    const leadStop = Math.min(100, pctExact + 10);
    el.style.backgroundImage = `linear-gradient(90deg, #FFFFFF 0%, ${sweepColor} ${pctExact.toFixed(1)}%, ${baseColor} ${leadStop.toFixed(1)}%, ${baseColor} 100%)`;
    const parent = el.parentElement;
    if (parent) {
      parent.dataset.karaokePct = String(pct5);
    }
  }
}

interface SyncSnapshot {
  cue: SubtitleCue | null;
  seekingUncovered: boolean;
  adjustedTimeMs: number;
}

export function SubtitleOverlay(props: SubtitleOverlayProps): React.ReactElement | null {
  const {
    video,
    cues,
    coveredRanges,
    jobState,
    display,
    blurTranslation,
    hoverPause,
    loopCue,
    activeLookupWord,
    isControlBarVisible,
    containerWidth,
    containerHeight,
    onCommitPosition,
    onResetPosition,
    onExitLoop,
    onWordClick,
  } = props;

  const [snapshot, setSnapshot] = useState<SyncSnapshot>({
    cue: null,
    seekingUncovered: false,
    adjustedTimeMs: 0,
  });
  const [boxHovered, setBoxHovered] = useState(false);
  const [hoveredWordIdx, setHoveredWordIdx] = useState<number | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number; snappedX: boolean } | null>(null);

  const overlayRootRef = useRef<HTMLDivElement | null>(null);
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const rangesRef = useRef(coveredRanges);
  rangesRef.current = coveredRanges;
  const offsetRef = useRef(display.offsetMs);
  offsetRef.current = display.offsetMs;
  const karaokeRef = useRef(display.karaokeHighlight);
  karaokeRef.current = display.karaokeHighlight;
  const phaseRef = useRef(jobState.uiPhase);
  phaseRef.current = jobState.uiPhase;
  const modeRef = useRef(jobState.mode);
  modeRef.current = jobState.mode;
  const shouldStripPeriod = display.stripTrailingPeriod ?? true;
  const stripPeriodRef = useRef(shouldStripPeriod);
  stripPeriodRef.current = shouldStripPeriod;
  const syncRef = useRef<(() => void) | null>(null);
  const segmentCacheRef = useRef<{ key: string; segments: OriginalDisplaySegment[] }>({
    key: '',
    segments: [],
  });
  const lastKeyRef = useRef('');
  const pausedByHoverRef = useRef(false);
  const dragStartRef = useRef<{
    pointerX: number;
    pointerY: number;
    startX: number;
    startY: number;
  } | null>(null);

  const getCachedSegments = (
    targetCue: SubtitleCue,
    stripPeriodFlag: boolean,
  ): OriginalDisplaySegment[] => {
    const firstWordText = targetCue.words?.[0]?.text ?? '';
    const cacheKey = `${targetCue.id}|${targetCue.text}|${targetCue.words?.length ?? 0}:${firstWordText}|${targetCue.startMs}|${targetCue.endMs}|${stripPeriodFlag ? 1 : 0}`;
    if (segmentCacheRef.current.key === cacheKey) {
      return segmentCacheRef.current.segments;
    }
    const built = buildOriginalDisplaySegments(
      targetCue.text,
      targetCue.words,
      targetCue.startMs,
      targetCue.endMs,
      stripPeriodFlag,
    );
    segmentCacheRef.current = { key: cacheKey, segments: built };
    return built;
  };

  const shouldRender =
    display.visible && (jobState.uiPhase === 'ready' || jobState.uiPhase === 'partial_ready');

  // 基于 video.currentTime（rAF + 媒体事件）配合 O(log N) 二分查找同步句与词边界，60fps 帧内扫光走纯 DOM 直写
  useEffect(() => {
    if (!shouldRender) {
      syncRef.current = null;
      lastKeyRef.current = '';
      setSnapshot({ cue: null, seekingUncovered: false, adjustedTimeMs: 0 });
      return;
    }

    let rafId = 0;
    const sync = () => {
      const currentMs = Math.max(0, (video.currentTime || 0) * 1000);
      const offset = offsetRef.current || 0;
      const adjustedMs = currentMs - offset;
      const found = findActiveCue(cuesRef.current, currentMs, offset) ?? null;
      const isPartialBatch =
        phaseRef.current === 'partial_ready' && modeRef.current !== 'stream';
      const seekingUncovered =
        !found &&
        isPartialBatch &&
        rangesRef.current.length > 0 &&
        !isTimeCovered(rangesRef.current, currentMs);

      const wordBucket =
        found && karaokeRef.current && found.words && found.words.length > 0
          ? computeKaraokeTransitionKey(
              getCachedSegments(found, stripPeriodRef.current),
              adjustedMs,
            )
          : 'none';

      const key = found
        ? `${found.id}|${found.text}|${found.translation ?? ''}|${found.status}|${found.stability}|${found.translationStatus}|${wordBucket}`
        : seekingUncovered
          ? '__seeking__'
          : '__empty__';

      if (key !== lastKeyRef.current) {
        lastKeyRef.current = key;
        setSnapshot({ cue: found, seekingUncovered, adjustedTimeMs: adjustedMs });
      } else if (found && karaokeRef.current) {
        updateActiveKaraokeSweepDom(overlayRootRef.current, adjustedMs);
      }
    };

    syncRef.current = sync;

    const tick = () => {
      sync();
      if (!video.paused && !video.ended) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };

    const onPlay = () => {
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    };
    const onStopOrSeek = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      sync();
    };

    sync();
    if (!video.paused && !video.ended) {
      rafId = window.requestAnimationFrame(tick);
    }

    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlay);
    video.addEventListener('pause', onStopOrSeek);
    video.addEventListener('ended', onStopOrSeek);
    video.addEventListener('seeked', sync);
    video.addEventListener('timeupdate', sync);

    return () => {
      syncRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlay);
      video.removeEventListener('pause', onStopOrSeek);
      video.removeEventListener('ended', onStopOrSeek);
      video.removeEventListener('seeked', sync);
      video.removeEventListener('timeupdate', sync);
    };
  }, [
    shouldRender,
    video,
    display.offsetMs,
    display.karaokeHighlight,
    jobState.uiPhase,
  ]);

  // CUES_UPDATED 新分块到达时仅轻量触发一次即时同步，绝不拆毁重建 rAF 与 <video> 监听器
  useEffect(() => {
    syncRef.current?.();
  }, [cues, coveredRanges]);

  // 当活跃词挂载新的 [data-karaoke-sweep="1"] 节点后，立即对齐当前精确毫秒进度
  useEffect(() => {
    if (!shouldRender || !display.karaokeHighlight) return;
    const currentMs = Math.max(0, (video.currentTime || 0) * 1000);
    const adjustedMs = currentMs - (display.offsetMs || 0);
    updateActiveKaraokeSweepDom(overlayRootRef.current, adjustedMs);
  }, [display.karaokeHighlight, display.offsetMs, shouldRender, snapshot, video]);

  // 组件卸载或关闭悬停暂停时确保释放自动暂停标志
  useEffect(() => {
    if (!hoverPause && pausedByHoverRef.current) {
      pausedByHoverRef.current = false;
    }
    return () => {
      if (pausedByHoverRef.current) {
        pausedByHoverRef.current = false;
        void video.play().catch(() => undefined);
      }
    };
  }, [hoverPause, video]);

  const activeCue = snapshot.cue ?? loopCue;
  const displayOriginalText = useMemo(() => {
    if (!activeCue) return '';
    return shouldStripPeriod
      ? stripTrailingSentencePeriod(activeCue.text)
      : activeCue.text;
  }, [activeCue, shouldStripPeriod]);

  const displayTranslationText = useMemo(() => {
    if (!activeCue?.translation) return '';
    return shouldStripPeriod
      ? stripTrailingSentencePeriod(activeCue.translation)
      : activeCue.translation;
  }, [activeCue?.translation, shouldStripPeriod]);

  const originalSegments = useMemo(() => {
    if (!activeCue) return [];
    return getCachedSegments(activeCue, shouldStripPeriod);
  }, [activeCue, shouldStripPeriod]);

  if (!shouldRender) return null;

  const { seekingUncovered, adjustedTimeMs } = snapshot;
  const cue = activeCue;

  const isExternalBar = display.preset === 'external-bar';
  const isBluray = display.preset === 'bluray';
  const isOutline =
    !isExternalBar &&
    !isBluray &&
    (display.preset === 'outline' || display.backgroundOpacity <= 0.02);
  const isCapsule = !isExternalBar && !isBluray && !isOutline;
  const resolvedPreset: SubtitleDisplayPreset = isExternalBar
    ? 'external-bar'
    : isBluray
      ? 'bluray'
      : isOutline
        ? 'outline'
        : display.preset === 'soft'
          ? 'soft'
          : 'capsule';

  const storedX = Number.isFinite(display.positionXPercent) ? display.positionXPercent : 50;
  const effectiveX = clamp(dragPos?.x ?? storedX, 12, 88);
  const effectiveY = clamp(dragPos?.y ?? display.positionYPercent, 14, 96);
  const liftY =
    !isExternalBar && isControlBarVisible && dragPos === null && effectiveY >= 74 ? -54 : 0;

  const responsiveScale = clamp((containerWidth || 960) / 960, 0.72, 1.55);
  const primarySizePx = Math.round(clamp(display.primaryFontSizePx * responsiveScale, 13, 52));
  const secondarySizePx = Math.round(clamp(display.secondaryFontSizePx * responsiveScale, 11, 40));

  const primaryStrokePx = Number(clamp(primarySizePx * 0.145, 2.5, 5.0).toFixed(2));
  const secondaryStrokePx = Number(clamp(secondarySizePx * 0.14, 2.0, 3.8).toFixed(2));
  const blurayPalette = BLURAY_THEME_PALETTES[display.blurayTheme ?? 'classic-gold'];
  const cinemaFontCss = CINEMA_FONT_STACKS[display.cinemaFontStyle ?? 'sans'].css;
  const glowIntensity = display.blurayGlowIntensity ?? 0.85;

  const textShadowValue = isOutline
    ? STRONG_OUTLINE_SHADOW
    : display.textShadow
      ? SUBTLE_SHADOW
      : 'none';

  const handleBoxEnter = () => {
    setBoxHovered(true);
    if (hoverPause && !video.paused && !video.ended) {
      pausedByHoverRef.current = true;
      video.pause();
    }
  };

  const handleBoxLeave = () => {
    setBoxHovered(false);
    setHoveredWordIdx(null);
    if (pausedByHoverRef.current) {
      pausedByHoverRef.current = false;
      void video.play().catch(() => undefined);
    }
  };

  const handleDragPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (isExternalBar) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX: effectiveX,
      startY: effectiveY,
    };
    setDragPos({
      x: effectiveX,
      y: effectiveY,
      snappedX: Math.abs(effectiveX - 50) < 0.2,
    });
  };

  const handleDragPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    event.preventDefault();
    event.stopPropagation();
    const width = Math.max(containerWidth || 640, 220);
    const height = Math.max(containerHeight || 400, 180);
    const deltaXPercent = ((event.clientX - start.pointerX) / width) * 100;
    const deltaYPercent = ((event.clientY - start.pointerY) / height) * 100;

    const rawX = start.startX + deltaXPercent;
    const distFromCenterPx = Math.abs(((rawX - 50) / 100) * width);
    const shouldSnapCenter = distFromCenterPx <= 12;
    const nextX = shouldSnapCenter ? 50 : clamp(Math.round(rawX * 10) / 10, 12, 88);
    const nextY = clamp(Math.round((start.startY + deltaYPercent) * 10) / 10, 14, 96);

    setDragPos({ x: nextX, y: nextY, snappedX: shouldSnapCenter });
  };

  const handleDragPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略
    }
    dragStartRef.current = null;
    if (dragPos !== null) {
      onCommitPosition(Math.round(dragPos.x * 10) / 10, Math.round(dragPos.y));
    }
    setDragPos(null);
  };

  const handleDoubleClick = (event: React.MouseEvent) => {
    event.stopPropagation();
    setDragPos(null);
    const defaultX = DEFAULT_SETTINGS.display.positionXPercent ?? 50;
    const defaultY = DEFAULT_SETTINGS.display.positionYPercent;
    if (
      Math.abs(storedX - defaultX) > 0.2 ||
      display.positionYPercent !== defaultY
    ) {
      onCommitPosition(defaultX, defaultY);
    }
    onResetPosition();
  };

  if (!cue && !seekingUncovered) {
    return null;
  }

  const isDraft =
    display.showDraftStatus &&
    cue !== null &&
    (cue.status === 'tentative' || cue.stability === 'tentative');
  const isPending =
    display.showDraftStatus && cue !== null && cue.stability === 'pending';
  const draftOpacity = isDraft ? 0.72 : isPending ? 0.86 : 1;

  const hasTranslation = Boolean(cue?.translation && cue.translation.trim().length > 0);
  const showOriginal =
    cue !== null &&
    (display.mode === 'original-only' ||
      display.mode === 'bilingual-trans-top' ||
      display.mode === 'bilingual-orig-top' ||
      (display.mode === 'translation-only' && !hasTranslation));
  const showTranslation =
    cue !== null &&
    hasTranslation &&
    (display.mode === 'translation-only' ||
      display.mode === 'bilingual-trans-top' ||
      display.mode === 'bilingual-orig-top');
  const translationOnTop = display.mode !== 'bilingual-orig-top';
  const shouldBlurTrans = blurTranslation && !boxHovered;

  const showSpeakerPill =
    Boolean(display.showSpeakerLabel ?? display.showSpeaker) &&
    Boolean(cue?.speaker && cue.speaker.trim().length > 0);

  const speakerBadgeNode = showSpeakerPill && cue?.speaker && (
    <span
      data-testid="sf-speaker-badge"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        height: '20px',
        padding: '0 8px',
        borderRadius: '9999px',
        backgroundColor: 'rgba(255, 255, 255, 0.09)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        color: 'rgba(245, 246, 250, 0.9)',
        fontSize: '11px',
        fontWeight: 500,
        lineHeight: '16px',
        fontStyle: 'normal',
        userSelect: 'none',
        flexShrink: 0,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: '6px',
          height: '6px',
          borderRadius: '9999px',
          backgroundColor: getSpeakerDotColor(cue.speaker),
          flexShrink: 0,
        }}
      />
      <span>{cue.speaker}</span>
    </span>
  );

  const hasKaraoke = Boolean(
    display.karaokeHighlight && cue && cue.words && cue.words.length > 0,
  );
  const canLookupWord = Boolean(display.interactiveWordLookup);

  const isTranslationPrimary = translationOnTop || display.mode === 'translation-only';
  const isOriginalPrimary =
    !translationOnTop || display.mode === 'original-only' || !showTranslation;

  const transBaseColor = isBluray
    ? isTranslationPrimary
      ? blurayPalette.primaryColor
      : blurayPalette.secondaryColor
    : isTranslationPrimary
      ? display.primaryColor
      : display.secondaryColor;

  const origBaseColor = isBluray
    ? isOriginalPrimary
      ? blurayPalette.primaryColor
      : blurayPalette.secondaryColor
    : isOriginalPrimary
      ? display.primaryColor
      : display.secondaryColor;

  const transStrokePx = isTranslationPrimary ? primaryStrokePx : secondaryStrokePx;
  const origStrokePx = isOriginalPrimary ? primaryStrokePx : secondaryStrokePx;
  const transTextShadow = isBluray
    ? buildBlurayTextShadow(glowIntensity, isTranslationPrimary)
    : textShadowValue;
  const origTextShadow = isBluray
    ? buildBlurayTextShadow(glowIntensity, isOriginalPrimary)
    : textShadowValue;
  const effectiveFontFamily =
    isBluray || display.cinemaFontStyle === 'serif' ? cinemaFontCss : undefined;

  const handleTokenClick = (
    rawWord: string,
    targetCue: SubtitleCue,
    event: React.MouseEvent<HTMLSpanElement>,
  ) => {
    if (!canLookupWord) return;
    event.preventDefault();
    event.stopPropagation();
    const cleaned = rawWord.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
    if (!cleaned) return;
    const rootRect = overlayRootRef.current?.getBoundingClientRect();
    const wordRect = event.currentTarget.getBoundingClientRect();
    const subtitleBoxEl = event.currentTarget.closest('[data-testid="sf-subtitle-box"]');
    const boxRect = subtitleBoxEl?.getBoundingClientRect();
    const topEdge = boxRect ? Math.min(wordRect.top, boxRect.top) : wordRect.top;
    const bottomEdge = boxRect ? Math.max(wordRect.bottom, boxRect.bottom) : wordRect.bottom;

    const anchorX = rootRect
      ? wordRect.left - rootRect.left + wordRect.width / 2
      : containerWidth / 2;
    const anchorTop = rootRect ? topEdge - rootRect.top : containerHeight * 0.72;
    const anchorBottom = rootRect ? bottomEdge - rootRect.top : containerHeight * 0.86;

    onWordClick({
      word: cleaned,
      contextText: targetCue.text,
      contextTranslation: targetCue.translation,
      cueId: targetCue.id,
      anchorX,
      anchorTop,
      anchorBottom,
    });
  };

  const renderOriginalContent = (targetCue: SubtitleCue): React.ReactNode => {
    if (!hasKaraoke && !canLookupWord) {
      return displayOriginalText;
    }

    return originalSegments.map((seg, idx) => {
      if (seg.kind !== 'word') {
        return <span key={`t-${idx}`}>{seg.raw}</span>;
      }

      const wIdx = seg.wordIndex ?? idx;
      const isHoveredWord = canLookupWord && hoveredWordIdx === wIdx;
      const isSelectedWord =
        canLookupWord &&
        Boolean(activeLookupWord) &&
        activeLookupWord?.toLowerCase() === seg.raw.toLowerCase();

      let karaokeState: 'past' | 'active' | 'upcoming' | undefined;
      let wordColor = origBaseColor;
      let wordOpacity = 1;
      let kfProgressPct = 0;

      if (hasKaraoke && seg.startMs !== undefined && seg.endMs !== undefined) {
        if (adjustedTimeMs >= seg.endMs) {
          karaokeState = 'past';
          wordColor = isBluray
            ? isOriginalPrimary
              ? '#FFFFFF'
              : blurayPalette.karaokeSweepColor
            : isOriginalPrimary
              ? '#FFFFFF'
              : '#F1F5F9';
          wordOpacity = isBluray ? 1 : 0.96;
          kfProgressPct = 100;
        } else if (adjustedTimeMs >= seg.startMs) {
          karaokeState = 'active';
          const span = Math.max(40, seg.endMs - seg.startMs);
          kfProgressPct = Math.min(
            100,
            Math.max(0, Math.round(((adjustedTimeMs - seg.startMs) / span) * 20) * 5),
          );
          wordColor = isBluray ? origBaseColor : '#C7D2FE';
          wordOpacity = 1;
        } else {
          karaokeState = 'upcoming';
          wordColor = origBaseColor;
          wordOpacity = isBluray ? 1 : 0.62;
        }
      }

      const useBlurayKfSweep =
        isBluray && karaokeState === 'active' && !isSelectedWord && !isHoveredWord;
      const kfGradient = useBlurayKfSweep
        ? `linear-gradient(90deg, #FFFFFF 0%, ${blurayPalette.karaokeSweepColor} ${kfProgressPct}%, ${origBaseColor} ${Math.min(100, kfProgressPct + 10)}%, ${origBaseColor} 100%)`
        : undefined;

      return (
        <span
          key={`w-${idx}`}
          data-testid={hasKaraoke ? 'sf-karaoke-word' : undefined}
          data-karaoke-state={karaokeState}
          data-karaoke-pct={useBlurayKfSweep ? String(kfProgressPct) : undefined}
          data-word-token={canLookupWord ? 'true' : undefined}
          title={canLookupWord ? OVERLAY_COPY.wordClickHint : undefined}
          onMouseEnter={canLookupWord ? () => setHoveredWordIdx(wIdx) : undefined}
          onMouseLeave={
            canLookupWord
              ? () => setHoveredWordIdx((prev) => (prev === wIdx ? null : prev))
              : undefined
          }
          onClick={
            canLookupWord ? (e) => handleTokenClick(seg.raw, targetCue, e) : undefined
          }
          style={
            {
              color: isSelectedWord || isHoveredWord ? '#FFFFFF' : wordColor,
              opacity: isSelectedWord || isHoveredWord ? 1 : wordOpacity,
              backgroundColor: isSelectedWord
                ? 'rgba(129, 140, 248, 0.3)'
                : isHoveredWord
                  ? 'rgba(129, 140, 248, 0.2)'
                  : 'transparent',
              borderRadius: '3px',
              padding: '0px',
              cursor: canLookupWord ? 'pointer' : 'text',
              textDecoration: isHoveredWord ? 'underline' : 'none',
              textDecorationColor: isBluray
                ? 'rgba(245, 196, 94, 0.82)'
                : 'rgba(165, 180, 252, 0.72)',
              textUnderlineOffset: '3px',
              ...(isBluray && !useBlurayKfSweep
                ? {
                    paintOrder: 'stroke fill',
                    WebkitTextStroke: `${origStrokePx}px ${BLURAY_STROKE_COLOR}`,
                    strokeLinejoin: 'round',
                  }
                : isBluray
                  ? {
                      position: 'relative',
                      display: 'inline-block',
                      WebkitTextStroke: '0px transparent',
                      textShadow: 'none',
                    }
                  : {}),
              transition: hasKaraoke
                ? 'background-color 120ms ease-out'
                : 'color 120ms ease-out, opacity 120ms ease-out, background-color 120ms ease-out',
            } as React.CSSProperties
          }
        >
          {useBlurayKfSweep ? (
            <>
              <span
                aria-hidden="true"
                data-sf-stroke-text={seg.raw}
                style={
                  {
                    position: 'absolute',
                    left: '0px',
                    top: '0px',
                    pointerEvents: 'none',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                    whiteSpace: 'pre',
                    color: origBaseColor,
                    textShadow: origTextShadow,
                    paintOrder: 'stroke fill',
                    WebkitTextStroke: `${origStrokePx}px ${BLURAY_STROKE_COLOR}`,
                    strokeLinejoin: 'round',
                  } as React.CSSProperties
                }
              />
              <span
                data-karaoke-sweep="1"
                data-seg-start={seg.startMs}
                data-seg-end={seg.endMs}
                data-sweep-color={blurayPalette.karaokeSweepColor}
                data-base-color={origBaseColor}
                style={
                  {
                    position: 'relative',
                    zIndex: 1,
                    WebkitTextStroke: '0px transparent',
                    textShadow: 'none',
                    backgroundImage: kfGradient,
                    WebkitBackgroundClip: 'text',
                    backgroundClip: 'text',
                    WebkitTextFillColor: 'transparent',
                    color: 'transparent',
                  } as React.CSSProperties
                }
              >
                {seg.raw}
              </span>
            </>
          ) : (
            seg.raw
          )}
        </span>
      );
    });
  };

  const translationNode = showTranslation && cue && (
    <div
      data-testid="sf-subtitle-translated"
      dir="auto"
      style={
        {
          fontFamily: effectiveFontFamily,
          fontSize: `${isTranslationPrimary ? primarySizePx : secondarySizePx}px`,
          fontWeight: isBluray ? 600 : isTranslationPrimary ? 600 : 400,
          color: transBaseColor,
          lineHeight: display.lineHeight,
          textShadow: transTextShadow,
          filter: shouldBlurTrans ? 'blur(6px)' : 'none',
          transition: 'filter 160ms ease-out',
          letterSpacing: isBluray ? '0.045em' : '0.01em',
          textWrap: 'balance',
          unicodeBidi: 'plaintext',
          ...(isBluray
            ? {
                paintOrder: 'stroke fill',
                WebkitTextStroke: `${transStrokePx}px ${BLURAY_STROKE_COLOR}`,
                strokeLinejoin: 'round',
              }
            : {}),
        } as React.CSSProperties
      }
      title={shouldBlurTrans ? OVERLAY_COPY.blurHint : undefined}
    >
      {displayTranslationText}
    </div>
  );

  const originalNode = showOriginal && cue && (
    <div
      data-testid="sf-subtitle-original"
      dir="auto"
      style={
        {
          fontFamily: effectiveFontFamily,
          fontSize: `${isOriginalPrimary ? primarySizePx : secondarySizePx}px`,
          fontWeight: isBluray ? 500 : isOriginalPrimary ? 500 : 400,
          color: origBaseColor,
          lineHeight: Math.max(1.22, display.lineHeight - 0.06),
          textShadow: origTextShadow,
          letterSpacing: isBluray ? '0.018em' : '0.005em',
          textWrap: 'balance',
          unicodeBidi: 'plaintext',
          ...(isBluray
            ? {
                paintOrder: 'stroke fill',
                WebkitTextStroke: `${origStrokePx}px ${BLURAY_STROKE_COLOR}`,
                strokeLinejoin: 'round',
              }
            : {}),
        } as React.CSSProperties
      }
    >
      {renderOriginalContent(cue)}
    </div>
  );

  const loopBadgeNode = loopCue && (
    <button
      type="button"
      data-testid="sf-loop-badge"
      onClick={(e) => {
        e.stopPropagation();
        onExitLoop();
      }}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        height: '22px',
        padding: '0 10px',
        marginBottom: '5px',
        borderRadius: '9999px',
        backgroundColor: 'rgba(20, 22, 34, 0.9)',
        border: '1px solid rgba(129, 140, 248, 0.42)',
        boxShadow: '0 4px 12px rgba(0, 0, 0, 0.36)',
        color: '#E0E7FF',
        fontSize: '11px',
        fontWeight: 500,
        lineHeight: '16px',
        cursor: 'pointer',
        pointerEvents: 'auto',
        userSelect: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      <Repeat size={11} style={{ color: '#818CF8', flexShrink: 0 }} />
      <span>{OVERLAY_COPY.loopBadgeText}</span>
    </button>
  );

  const topLineWithSpeaker = (lineNode: React.ReactNode) =>
    speakerBadgeNode ? (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexWrap: 'wrap',
          gap: '7px',
        }}
      >
        {speakerBadgeNode}
        {lineNode}
      </div>
    ) : (
      lineNode
    );

  // ==================== 外置底栏模式（external-bar / 硬字幕遮罩栏） ====================
  if (isExternalBar) {
    const barBottomPx = isControlBarVisible ? 48 : 0;
    return (
      <div
        ref={overlayRootRef}
        data-testid="sf-subtitle-overlay"
        data-preset="external-bar"
        data-dragging="false"
        style={{
          position: 'absolute',
          inset: '0px',
          pointerEvents: 'none',
          zIndex: 10,
        }}
      >
        <style>{'[data-sf-stroke-text]::before{content:attr(data-sf-stroke-text);}'}</style>
        <div
          onMouseEnter={handleBoxEnter}
          onMouseLeave={handleBoxLeave}
          style={{
            position: 'absolute',
            left: '0px',
            right: '0px',
            bottom: `${barBottomPx}px`,
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            pointerEvents: 'none',
            transition: 'bottom 180ms ease-out',
          }}
        >
          {loopBadgeNode}

          {seekingUncovered && !cue ? (
            <div
              data-testid="sf-subtitle-seeking"
              role="status"
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                padding: '10px 20px',
                backgroundColor: 'rgba(10, 10, 14, 0.92)',
                borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                color: 'rgba(245, 246, 250, 0.86)',
                fontSize: '12px',
              }}
            >
              <Loader2 size={12} className="sf-spin" style={{ color: '#818CF8' }} />
              <span>{OVERLAY_COPY.seekingSegment}</span>
            </div>
          ) : (
            cue && (
              <div
                data-testid="sf-subtitle-box"
                data-preset="external-bar"
                data-cue-id={cue.id}
                data-cue-status={cue.status}
                title={isDraft ? OVERLAY_COPY.tentativeTitle : undefined}
                onClick={(e) => e.stopPropagation()}
                style={{
                  width: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '4px',
                  padding: '10px 24px 12px',
                  background:
                    'linear-gradient(180deg, rgba(10, 10, 14, 0.9) 0%, rgba(10, 10, 14, 0.95) 100%)',
                  backgroundColor: 'rgba(10, 10, 14, 0.92)',
                  backdropFilter: 'blur(10px)',
                  WebkitBackdropFilter: 'blur(10px)',
                  borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                  textAlign: 'center',
                  wordBreak: 'break-word',
                  whiteSpace: 'pre-wrap',
                  userSelect: 'text',
                  WebkitUserSelect: 'text',
                  pointerEvents: 'auto',
                  cursor: 'text',
                  opacity: draftOpacity,
                  fontStyle: isDraft ? 'italic' : 'normal',
                  transition: 'opacity 180ms ease-out',
                }}
              >
                <div
                  style={{
                    maxWidth: '92%',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  {translationOnTop ? (
                    <>
                      {topLineWithSpeaker(translationNode ?? originalNode)}
                      {translationNode ? originalNode : null}
                    </>
                  ) : (
                    <>
                      {topLineWithSpeaker(originalNode ?? translationNode)}
                      {originalNode ? translationNode : null}
                    </>
                  )}
                </div>
              </div>
            )
          )}
        </div>
      </div>
    );
  }

  // ==================== 蓝光原盘特效 / 沉浸胶囊 / 影院描边模式（支持 2D 自由拖拽 + 居中磁吸） ====================
  const isDragging = dragPos !== null;

  return (
    <div
      ref={overlayRootRef}
      data-testid="sf-subtitle-overlay"
      data-preset={resolvedPreset}
      data-bluray-theme={isBluray ? (display.blurayTheme ?? 'classic-gold') : undefined}
      data-dragging={isDragging ? 'true' : 'false'}
      style={{
        position: 'absolute',
        inset: '0px',
        pointerEvents: 'none',
        zIndex: 10,
      }}
    >
      <style>{'[data-sf-stroke-text]::before{content:attr(data-sf-stroke-text);}'}</style>
      {/* 2D 拖拽辅助线：接近水平正中心 ±12px 时高亮柔和垂直居中磁吸虚线 */}
      {isDragging && (
        <>
          <div
            data-testid="sf-snap-guide-x"
            data-snapped={dragPos.snappedX ? 'true' : 'false'}
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: '50%',
              top: '0px',
              bottom: '0px',
              width: '1px',
              borderLeft: dragPos.snappedX
                ? '1px dashed rgba(129, 140, 248, 0.72)'
                : '1px dashed rgba(255, 255, 255, 0.18)',
              pointerEvents: 'none',
            }}
          />
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: '16px',
              right: '16px',
              top: `${effectiveY}%`,
              height: '1px',
              borderTop: '1px dashed rgba(255, 255, 255, 0.22)',
              pointerEvents: 'none',
            }}
          />
        </>
      )}

      {/* 底部锚定容器，防止多行增高或草稿->定稿切换时向下抖动 */}
      <div
        onMouseEnter={handleBoxEnter}
        onMouseLeave={handleBoxLeave}
        style={{
          position: 'absolute',
          left: `${effectiveX}%`,
          top: `${effectiveY}%`,
          transform: `translate(-50%, -100%) translateY(${liftY}px)`,
          maxWidth: `${clamp(display.maxWidthPercent, 45, 96)}%`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          pointerEvents: 'none',
          transition: isDragging ? 'none' : 'transform 180ms ease-out',
        }}
      >
        {loopBadgeNode}

        {seekingUncovered && !cue ? (
          <div
            data-testid="sf-subtitle-seeking"
            role="status"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 12px',
              borderRadius: '9999px',
              backgroundColor: 'rgba(14, 15, 20, 0.8)',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              color: 'rgba(245, 246, 250, 0.86)',
              fontSize: '12px',
              lineHeight: '16px',
              whiteSpace: 'nowrap',
            }}
          >
            <Loader2 size={12} className="sf-spin" style={{ color: '#818CF8' }} />
            <span>{OVERLAY_COPY.seekingSegment}</span>
          </div>
        ) : (
          cue && (
            <>
              {/* 2D 拖拽柔和抓手（仅悬停或拖拽时出现，保证字幕文本可直接划选与点击查词） */}
              <div
                data-testid="sf-subtitle-drag"
                title={OVERLAY_COPY.dragHandleTitle}
                onPointerDown={handleDragPointerDown}
                onPointerMove={handleDragPointerMove}
                onPointerUp={handleDragPointerUp}
                onPointerCancel={handleDragPointerUp}
                onDoubleClick={handleDoubleClick}
                onClick={(e) => e.stopPropagation()}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '4px',
                  height: '18px',
                  padding: '0 8px',
                  marginBottom: '4px',
                  borderRadius: '9999px',
                  backgroundColor: 'rgba(16, 17, 22, 0.78)',
                  border: '1px solid rgba(255, 255, 255, 0.14)',
                  color: 'rgba(245, 246, 250, 0.72)',
                  fontSize: '10px',
                  cursor: isDragging ? 'grabbing' : 'grab',
                  pointerEvents: 'auto',
                  opacity: boxHovered || isDragging ? 1 : 0,
                  userSelect: 'none',
                  transition: 'opacity 160ms ease-out',
                }}
              >
                <GripHorizontal size={13} />
                {isDragging && (
                  <span>
                    {dragPos.snappedX ? '居中' : `${Math.round(dragPos.x)}%`} ·{' '}
                    {Math.round(dragPos.y)}%
                  </span>
                )}
              </div>

              {/* 蓝光原盘无框光学描边 / 双语共用底框 / 影院描边字幕块 */}
              <div
                style={{
                  position: 'relative',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  maxWidth: '100%',
                }}
              >
                {isBluray && (
                  <div
                    aria-hidden="true"
                    data-testid="sf-bluray-scrim"
                    style={{
                      position: 'absolute',
                      inset: '-28px -60px',
                      borderRadius: '9999px',
                      background:
                        'radial-gradient(ellipse closest-side at 50% 50%, rgba(4, 6, 12, 0.28) 0%, rgba(4, 6, 12, 0.14) 46%, rgba(4, 6, 12, 0.04) 74%, rgba(4, 6, 12, 0) 100%)',
                      pointerEvents: 'none',
                      zIndex: 0,
                    }}
                  />
                )}

                <div
                  data-testid="sf-subtitle-box"
                  data-preset={resolvedPreset}
                  data-cue-id={cue.id}
                  data-cue-status={cue.status}
                  title={isDraft ? OVERLAY_COPY.tentativeTitle : undefined}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={handleDoubleClick}
                  style={{
                    position: 'relative',
                    zIndex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: isBluray ? '2px' : '4px',
                    padding: isBluray ? '4px 10px' : isCapsule ? '7px 14px' : '2px 6px',
                    borderRadius: isCapsule ? `${clamp(display.borderRadiusPx, 0, 20)}px` : '0px',
                    backgroundColor: isCapsule
                      ? hexToRgba(display.backgroundColor, display.backgroundOpacity)
                      : 'transparent',
                    border: 'none',
                    backdropFilter: 'none',
                    WebkitBackdropFilter: 'none',
                    textAlign: 'center',
                    wordBreak: 'break-word',
                    whiteSpace: 'pre-wrap',
                    userSelect: 'text',
                    WebkitUserSelect: 'text',
                    pointerEvents: 'auto',
                    cursor: 'text',
                    opacity: draftOpacity,
                    fontStyle: isDraft ? 'italic' : 'normal',
                    transition: 'opacity 180ms ease-out, background-color 180ms ease-out',
                  }}
                >
                  <div
                    key={isBluray ? cue.id : 'static'}
                    className={isBluray ? 'sf-bluray-cue-in' : undefined}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: isBluray ? '2px' : '4px',
                      width: '100%',
                    }}
                  >
                    {translationOnTop ? (
                      <>
                        {topLineWithSpeaker(translationNode ?? originalNode)}
                        {translationNode ? originalNode : null}
                      </>
                    ) : (
                      <>
                        {topLineWithSpeaker(originalNode ?? translationNode)}
                        {originalNode ? translationNode : null}
                      </>
                    )}
                  </div>
                </div>
              </div>
            </>
          )
        )}
      </div>
    </div>
  );
}
