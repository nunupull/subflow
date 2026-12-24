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
} from '@/shared/types';
import type { WordLookupAnchor } from './WordPopover';
import { OVERLAY_COPY } from './copy';
import {
  buildBlurayTextShadow,
  buildOriginalDisplaySegments,
  computeKaraokeTransitionKey,
  getSpeakerDotColor,
  updateActiveKaraokeSweepDom,
  type OriginalDisplaySegment,
} from './karaoke-dom';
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
  isAdPlaying?: () => boolean;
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
    isAdPlaying,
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
  const isAdPlayingRef = useRef(isAdPlaying);
  isAdPlayingRef.current = isAdPlaying;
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
      if (isAdPlayingRef.current?.()) {
        if (lastKeyRef.current !== '__ad__') {
          lastKeyRef.current = '__ad__';
          setSnapshot({ cue: null, seekingUncovered: false, adjustedTimeMs: 0 });
        }
        return;
      }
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
