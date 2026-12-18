import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { BookPlus, Check, Copy, Loader2, Repeat, Sparkles, X } from 'lucide-react';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import { BLURAY_THEME_PALETTES, CINEMA_FONT_STACKS } from '@/shared/constants';
import type {
  BilingualDisplayMode,
  ExtensionSettings,
  SubtitleCue,
  WordLookupResult,
  WordToken,
} from '@/shared/types';
import { hexToRgba } from '@/components/settings/runtime';

const OUTLINE_SHADOW =
  '0 1px 3px rgba(0, 0, 0, 0.96), 0 0 8px rgba(0, 0, 0, 0.85), 1px 1px 0 rgba(0, 0, 0, 0.95), -1px -1px 0 rgba(0, 0, 0, 0.95)';
const SOFT_SHADOW = '0 1px 3px rgba(0, 0, 0, 0.72), 0 0 2px rgba(0, 0, 0, 0.6)';
const BLURAY_STROKE_COLOR = 'rgba(5, 7, 12, 0.96)';

const STUDIO_BLURAY_CSS = `
@keyframes sf-bluray-cue-in {
  0% { opacity: 0.04; transform: translateY(3px); filter: blur(1.2px); }
  100% { opacity: 1; transform: translateY(0px); filter: blur(0px); }
}
.sf-bluray-cue-in {
  animation: sf-bluray-cue-in 145ms cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-bluray-kf-active {
  position: relative;
  display: inline-block;
}
.sf-bluray-kf-active::after {
  content: attr(data-kf-text);
  position: absolute;
  left: 0px;
  top: 0px;
  right: 0px;
  bottom: 0px;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-text-stroke: 0px transparent;
  text-shadow: none;
  background-image: var(--sf-kf-gradient);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}
@media (prefers-reduced-motion: reduce) {
  .sf-bluray-cue-in { animation: none; }
}
`;

function clampVal(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function buildBlurayTextShadow(glowIntensity: number, isPrimary: boolean): string {
  const g = clampVal(Number.isFinite(glowIntensity) ? glowIntensity : 0.85, 0, 1);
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

interface StudioDisplaySegment {
  kind: 'text' | 'word';
  raw: string;
  startMs?: number;
  endMs?: number;
}

function normalizeWordForMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, '');
}

function buildStudioOriginalSegments(
  displayText: string,
  words: ReadonlyArray<WordToken> | undefined,
  cueStartMs: number,
  cueEndMs: number,
): StudioDisplaySegment[] {
  if (!displayText) return [];
  const tokenRe = /([A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/g;
  const rawPieces: Array<{ kind: 'text' | 'word'; raw: string; wordIdx?: number }> = [];
  let lastIndex = 0;
  let wordCounter = 0;
  let match = tokenRe.exec(displayText);

  while (match !== null) {
    if (match.index > lastIndex) {
      rawPieces.push({ kind: 'text', raw: displayText.slice(lastIndex, match.index) });
    }
    rawPieces.push({ kind: 'word', raw: match[0], wordIdx: wordCounter++ });
    lastIndex = match.index + match[0].length;
    match = tokenRe.exec(displayText);
  }
  if (lastIndex < displayText.length) {
    rawPieces.push({ kind: 'text', raw: displayText.slice(lastIndex) });
  }

  if (!words || words.length === 0 || wordCounter === 0) {
    return rawPieces.map((p) => ({ kind: p.kind, raw: p.raw }));
  }

  const timings = new Array<{ startMs: number; endMs: number }>(wordCounter);
  let wCursor = 0;
  const wordPieces = rawPieces.filter((p) => p.kind === 'word');

  for (let i = 0; i < wordPieces.length; i++) {
    const targetNorm = normalizeWordForMatch(wordPieces[i].raw);
    let matchedIdx = -1;
    const maxLookahead = Math.min(words.length - 1, wCursor + 4);
    for (let k = wCursor; k <= maxLookahead; k++) {
      const candidateNorm = normalizeWordForMatch(words[k].text);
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
      timings[i] = { startMs: tok.startMs, endMs: Math.max(tok.startMs + 40, tok.endMs) };
      wCursor = matchedIdx + 1;
    } else {
      const prevEnd = i > 0 ? timings[i - 1].endMs : cueStartMs;
      const nextStart = wCursor < words.length ? words[wCursor].startMs : cueEndMs;
      const safeStart = Math.max(cueStartMs, prevEnd);
      const safeEnd = Math.max(safeStart + 60, nextStart);
      timings[i] = { startMs: safeStart, endMs: safeEnd };
    }
  }

  return rawPieces.map((p) => {
    if (p.kind !== 'word' || p.wordIdx === undefined) {
      return { kind: 'text', raw: p.raw };
    }
    const t = timings[p.wordIdx];
    return {
      kind: 'word',
      raw: p.raw,
      startMs: t?.startMs,
      endMs: t?.endMs,
    };
  });
}

const SPEAKER_DOT_COLORS = ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8'] as const;

function getSpeakerDotColor(speaker: string): string {
  let hash = 0;
  for (let i = 0; i < speaker.length; i++) {
    hash = (hash * 31 + speaker.charCodeAt(i)) >>> 0;
  }
  return SPEAKER_DOT_COLORS[hash % SPEAKER_DOT_COLORS.length];
}

function getBaseMode(
  mode: BilingualDisplayMode,
): 'bilingual' | 'translation-only' | 'original-only' {
  if (mode === 'translation-only') return 'translation-only';
  if (mode === 'original-only') return 'original-only';
  return 'bilingual';
}

function tokenizeFallbackWords(text: string, startMs: number, endMs: number): WordToken[] {
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return [];
  const step = Math.max(40, (endMs - startMs) / parts.length);
  return parts.map((part, idx) => ({
    text: part,
    startMs: Math.round(startMs + idx * step),
    endMs: Math.round(startMs + (idx + 1) * step),
    hasLeadingSpace: idx > 0,
  }));
}

interface StudioSubtitleViewProps {
  cue: SubtitleCue | undefined;
  currentTimeMs: number;
  display: ExtensionSettings['display'];
  placement: 'overlay' | 'external-bar';
  loopActive: boolean;
  onExitLoop: () => void;
  onHoverChange?: (hovering: boolean) => void;
  onLookupWord: (word: string, cue: SubtitleCue) => Promise<WordLookupResult>;
  onAddWordToGlossary: (word: string, target: string) => Promise<void> | void;
}

export function StudioSubtitleView({
  cue,
  currentTimeMs,
  display,
  placement,
  loopActive,
  onExitLoop,
  onHoverChange,
  onLookupWord,
  onAddWordToGlossary,
}: StudioSubtitleViewProps) {
  const [hovered, setHovered] = useState(false);
  const [selectedWord, setSelectedWord] = useState<string | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<WordLookupResult | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [addedGlossary, setAddedGlossary] = useState(false);
  const [copiedWord, setCopiedWord] = useState(false);

  useEffect(() => {
    if (!selectedWord) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedWord(null);
        setLookupResult(null);
        setLookupError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedWord]);

  const shouldStripPeriod = display.stripTrailingPeriod ?? true;
  const displayOriginalText = useMemo(() => {
    if (!cue) return '';
    return shouldStripPeriod ? stripTrailingSentencePeriod(cue.text) : cue.text;
  }, [cue, shouldStripPeriod]);

  const displayTranslationText = useMemo(() => {
    if (!cue?.translation) return '';
    return shouldStripPeriod ? stripTrailingSentencePeriod(cue.translation) : cue.translation;
  }, [cue?.translation, shouldStripPeriod]);

  if (!display.visible) return null;

  const isExternalBar = placement === 'external-bar';
  const isBluray = !isExternalBar && display.preset === 'bluray';
  const baseMode = getBaseMode(display.mode);
  const order: 'trans-top' | 'orig-top' =
    display.mode === 'bilingual-orig-top' ? 'orig-top' : 'trans-top';

  const showTrans = baseMode === 'bilingual' || baseMode === 'translation-only';
  const showOrig = baseMode === 'bilingual' || baseMode === 'original-only';
  const showSpeaker = Boolean((display.showSpeakerLabel ?? display.showSpeaker) && cue?.speaker);

  const effectiveTimeMs = currentTimeMs - display.offsetMs;
  const blurayPalette = BLURAY_THEME_PALETTES[display.blurayTheme ?? 'classic-gold'];
  const cinemaFontCss = CINEMA_FONT_STACKS[display.cinemaFontStyle ?? 'sans'].css;
  const glowIntensity = display.blurayGlowIntensity ?? 0.85;
  const effectiveFontFamily =
    isBluray || display.cinemaFontStyle === 'serif' ? cinemaFontCss : undefined;

  const primaryFontSize = Math.min(24, display.primaryFontSizePx);
  const secondaryFontSize = Math.min(20, display.secondaryFontSizePx);
  const primaryStrokePx = Number(clampVal(primaryFontSize * 0.145, 2.5, 5.0).toFixed(2));
  const secondaryStrokePx = Number(clampVal(secondaryFontSize * 0.14, 2.0, 3.8).toFixed(2));

  const textShadowCss = isExternalBar
    ? 'none'
    : display.textShadow
      ? display.preset === 'outline' || display.backgroundOpacity <= 0.08
        ? OUTLINE_SHADOW
        : SOFT_SHADOW
      : 'none';

  const handleWordClick = async (rawToken: string, targetCue: SubtitleCue) => {
    if (!display.interactiveWordLookup) return;
    const cleaned = rawToken.replace(/^[^a-zA-Z0-9\u4e00-\u9fff]+|[^a-zA-Z0-9\u4e00-\u9fff-]+$/g, '');
    if (!cleaned) return;
    setSelectedWord(cleaned);
    setLookupLoading(true);
    setLookupError(null);
    setLookupResult(null);
    setAddedGlossary(false);
    setCopiedWord(false);

    try {
      const res = await onLookupWord(cleaned, targetCue);
      setLookupResult(res);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : '查词请求失败');
    } finally {
      setLookupLoading(false);
    }
  };

  const renderSpeakerTag = (speaker: string) => (
    <span
      data-testid="sf-speaker-badge"
      className="inline-flex items-center gap-[5px] mr-[7px] px-[7px] py-[1px] rounded-full text-[11px] font-medium align-middle"
      style={{
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        color: '#e2e8f0',
      }}
    >
      <span
        className="w-[6px] h-[6px] rounded-full shrink-0"
        style={{ backgroundColor: getSpeakerDotColor(speaker) }}
      />
      {speaker}
    </span>
  );

  const renderOriginalContent = (activeCue: SubtitleCue, isPrimaryRow: boolean) => {
    const hasRealWords = Boolean(activeCue.words && activeCue.words.length > 0);
    const words = hasRealWords
      ? activeCue.words
      : display.interactiveWordLookup
        ? tokenizeFallbackWords(displayOriginalText, activeCue.startMs, activeCue.endMs)
        : undefined;

    const baseColor = isBluray
      ? isPrimaryRow
        ? blurayPalette.primaryColor
        : blurayPalette.secondaryColor
      : isPrimaryRow
        ? display.primaryColor
        : display.secondaryColor;
    const strokePx = isPrimaryRow ? primaryStrokePx : secondaryStrokePx;

    if (!words || words.length === 0) {
      return <span>{displayOriginalText}</span>;
    }

    const segments = buildStudioOriginalSegments(
      displayOriginalText,
      words,
      activeCue.startMs,
      activeCue.endMs,
    );

    return segments.map((seg, idx) => {
      if (seg.kind !== 'word') {
        return <span key={`st-${idx}`}>{seg.raw}</span>;
      }

      const hasTiming = seg.startMs !== undefined && seg.endMs !== undefined;
      const isCurrentWord =
        display.karaokeHighlight &&
        hasRealWords &&
        hasTiming &&
        effectiveTimeMs >= (seg.startMs as number) &&
        effectiveTimeMs <= (seg.endMs as number) + 60;
      const isPassedWord =
        display.karaokeHighlight &&
        hasRealWords &&
        hasTiming &&
        effectiveTimeMs > (seg.endMs as number) + 60;

      const isSelected =
        Boolean(selectedWord) &&
        seg.raw.toLowerCase() === selectedWord?.toLowerCase();

      const wordColor = isCurrentWord
        ? isBluray
          ? baseColor
          : '#c7d2fe'
        : isPassedWord
          ? isBluray
            ? isPrimaryRow
              ? '#FFFFFF'
              : blurayPalette.karaokeSweepColor
            : '#f8fafc'
          : baseColor;

      let kfProgressPct = 0;
      if (isCurrentWord && hasTiming) {
        const span = Math.max(40, (seg.endMs as number) - (seg.startMs as number));
        kfProgressPct = Math.min(
          100,
          Math.max(0, Math.round(((effectiveTimeMs - (seg.startMs as number)) / span) * 20) * 5),
        );
      }

      const useBlurayKf = isBluray && isCurrentWord && !isSelected;
      const kfGradient = useBlurayKf
        ? `linear-gradient(90deg, #FFFFFF 0%, ${blurayPalette.karaokeSweepColor} ${kfProgressPct}%, ${baseColor} ${Math.min(100, kfProgressPct + 10)}%, ${baseColor} 100%)`
        : undefined;

      return (
        <span
          key={`sw-${idx}`}
          data-testid={display.karaokeHighlight && hasRealWords ? 'sf-karaoke-word' : undefined}
          data-karaoke-state={
            isCurrentWord ? 'active' : isPassedWord ? 'passed' : 'upcoming'
          }
          onClick={(e) => {
            if (!display.interactiveWordLookup) return;
            e.stopPropagation();
            void handleWordClick(seg.raw, activeCue);
          }}
          className={
            display.interactiveWordLookup
              ? 'rounded-[3px] cursor-pointer transition-colors duration-100 hover:bg-indigo-400/25'
              : 'transition-colors duration-100'
          }
          style={
            {
              color: isSelected ? '#FFFFFF' : wordColor,
              padding: '0px',
              textDecoration: isSelected
                ? 'underline solid #818cf8'
                : isCurrentWord && !isBluray
                  ? 'underline solid rgba(165, 180, 252, 0.65)'
                  : 'none',
              textUnderlineOffset: '3px',
              ...(isBluray && !useBlurayKf
                ? {
                    paintOrder: 'stroke fill',
                    WebkitTextStroke: `${strokePx}px ${BLURAY_STROKE_COLOR}`,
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
            } as React.CSSProperties
          }
        >
          {useBlurayKf ? (
            <>
              <span
                aria-hidden="true"
                style={
                  {
                    position: 'absolute',
                    left: '0px',
                    top: '0px',
                    pointerEvents: 'none',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                    whiteSpace: 'pre',
                    color: baseColor,
                    textShadow: buildBlurayTextShadow(glowIntensity, isPrimaryRow),
                    paintOrder: 'stroke fill',
                    WebkitTextStroke: `${strokePx}px ${BLURAY_STROKE_COLOR}`,
                    strokeLinejoin: 'round',
                  } as React.CSSProperties
                }
              >
                {seg.raw}
              </span>
              <span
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

  const isTransPrimary = baseMode === 'translation-only' || order === 'trans-top';
  const isOrigPrimary = baseMode === 'original-only' || order === 'orig-top';

  const transEl =
    cue && showTrans && (cue.translation || cue.translationStatus === 'pending') ? (
      <div
        data-testid="sf-subtitle-translated"
        className="transition-all duration-150"
        style={
          {
            fontFamily: effectiveFontFamily,
            fontSize: `${isTransPrimary ? primaryFontSize : secondaryFontSize}px`,
            color: isBluray
              ? isTransPrimary
                ? blurayPalette.primaryColor
                : blurayPalette.secondaryColor
              : isTransPrimary
                ? display.primaryColor
                : display.secondaryColor,
            fontWeight: isBluray ? 600 : isTransPrimary ? 500 : 400,
            lineHeight: display.lineHeight,
            letterSpacing: isBluray ? '0.045em' : '0.01em',
            textShadow: isBluray
              ? buildBlurayTextShadow(glowIntensity, isTransPrimary)
              : textShadowCss,
            filter: display.blurTranslation && !hovered ? 'blur(5px)' : 'none',
            textWrap: 'balance',
            ...(isBluray
              ? {
                  paintOrder: 'stroke fill',
                  WebkitTextStroke: `${isTransPrimary ? primaryStrokePx : secondaryStrokePx}px ${BLURAY_STROKE_COLOR}`,
                  strokeLinejoin: 'round',
                }
              : {}),
          } as React.CSSProperties
        }
      >
        {showSpeaker &&
          cue.speaker &&
          (order === 'trans-top' || baseMode === 'translation-only') &&
          renderSpeakerTag(cue.speaker)}
        {displayTranslationText || '翻译生成中…'}
      </div>
    ) : null;

  const origEl =
    cue && showOrig ? (
      <div
        data-testid="sf-subtitle-original"
        style={
          {
            fontFamily: effectiveFontFamily,
            fontSize: `${
              isOrigPrimary
                ? Math.min(22, display.primaryFontSizePx)
                : Math.min(18, display.secondaryFontSizePx)
            }px`,
            color: isBluray
              ? isOrigPrimary
                ? blurayPalette.primaryColor
                : blurayPalette.secondaryColor
              : isOrigPrimary
                ? display.primaryColor
                : display.secondaryColor,
            fontWeight: isBluray ? 500 : isOrigPrimary ? 500 : 400,
            lineHeight: Math.max(1.2, Number((display.lineHeight - 0.05).toFixed(2))),
            letterSpacing: isBluray ? '0.018em' : '0.005em',
            textShadow: isBluray
              ? buildBlurayTextShadow(glowIntensity, isOrigPrimary)
              : textShadowCss,
            textWrap: 'balance',
            ...(isBluray
              ? {
                  paintOrder: 'stroke fill',
                  WebkitTextStroke: `${isOrigPrimary ? primaryStrokePx : secondaryStrokePx}px ${BLURAY_STROKE_COLOR}`,
                  strokeLinejoin: 'round',
                }
              : {}),
          } as React.CSSProperties
        }
      >
        {showSpeaker &&
          cue.speaker &&
          (order === 'orig-top' || baseMode === 'original-only') &&
          renderSpeakerTag(cue.speaker)}
        {renderOriginalContent(cue, isOrigPrimary)}
      </div>
    ) : null;

  const wordPopoverEl = selectedWord ? (
    <div
      data-testid="sf-word-popover"
      onClick={(e) => e.stopPropagation()}
      className="w-[288px] rounded-[12px] p-[12px] text-left flex flex-col gap-[8px] pointer-events-auto z-40"
      style={{
        backgroundColor: 'var(--sf-glass-strong)',
        backdropFilter: 'blur(16px)',
        border: '1px solid var(--sf-border-hover)',
        boxShadow: 'var(--sf-shadow-float)',
      }}
    >
      <div className="flex items-start justify-between gap-[8px]">
        <div className="flex items-baseline gap-[6px] flex-wrap min-w-0">
          <span className="text-[15px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
            {lookupResult?.word || selectedWord}
          </span>
          {lookupResult?.phonetic && (
            <span className="sf-mono text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
              {lookupResult.phonetic}
            </span>
          )}
          {lookupResult?.pos && (
            <span
              className="px-[6px] py-[1px] rounded-[4px] text-[10px] font-medium"
              style={{
                backgroundColor: 'var(--sf-accent-soft)',
                color: '#c7d2fe',
              }}
            >
              {lookupResult.pos}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label="关闭释义卡"
          onClick={() => {
            setSelectedWord(null);
            setLookupResult(null);
          }}
          className="w-[22px] h-[22px] rounded-[6px] inline-flex items-center justify-center border-0 bg-transparent cursor-pointer hover:bg-white/10"
          style={{ color: 'var(--sf-text-3)' }}
        >
          <X className="w-[13px] h-[13px]" />
        </button>
      </div>

      {lookupLoading ? (
        <div
          className="py-[10px] flex items-center gap-[6px] text-[12px]"
          style={{ color: 'var(--sf-text-2)' }}
        >
          <Loader2 className="w-[13px] h-[13px] animate-spin" style={{ color: 'var(--sf-accent)' }} />
          正在结合当前句分析语境释义…
        </div>
      ) : lookupError ? (
        <div className="text-[12px]" style={{ color: '#fca5a5' }}>
          {lookupError}
        </div>
      ) : lookupResult ? (
        <>
          <div
            className="rounded-[8px] px-[9px] py-[7px] flex flex-col gap-[3px]"
            style={{
              backgroundColor: 'rgba(129, 140, 248, 0.1)',
              border: '1px solid rgba(129, 140, 248, 0.22)',
            }}
          >
            <span
              className="inline-flex items-center gap-[4px] text-[10px] font-medium"
              style={{ color: '#c7d2fe' }}
            >
              <Sparkles className="w-[10px] h-[10px]" />
              当前句精准语境
            </span>
            <span className="text-[12px] leading-[17px]" style={{ color: 'var(--sf-text-1)' }}>
              {lookupResult.meaningInContext}
            </span>
          </div>

          <div className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-2)' }}>
            通用释义：{lookupResult.generalMeaning}
          </div>

          <div className="flex items-center gap-[6px] pt-[2px]">
            <button
              type="button"
              data-testid="sf-word-add-glossary"
              disabled={addedGlossary}
              onClick={async () => {
                const quoted = /「([^」]{1,24})」/.exec(lookupResult.meaningInContext)?.[1];
                const conciseTarget =
                  quoted ||
                  lookupResult.meaningInContext.split(/[；;，,。]/)[0]?.trim() ||
                  lookupResult.meaningInContext;
                await onAddWordToGlossary(
                  lookupResult.lemma || lookupResult.word,
                  conciseTarget,
                );
                setAddedGlossary(true);
              }}
              className="sf-btn-secondary sf-btn-sm flex-1"
            >
              {addedGlossary ? (
                <>
                  <Check className="w-[12px] h-[12px]" style={{ color: 'var(--sf-live)' }} />
                  已加入术语表
                </>
              ) : (
                <>
                  <BookPlus className="w-[12px] h-[12px]" />
                  + 加入术语表
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(
                  `${lookupResult.word}: ${lookupResult.meaningInContext}`,
                );
                setCopiedWord(true);
              }}
              className="sf-btn-ghost sf-btn-sm px-[8px]"
              title="复制词条与释义"
            >
              {copiedWord ? (
                <Check className="w-[12px] h-[12px]" style={{ color: 'var(--sf-live)' }} />
              ) : (
                <Copy className="w-[12px] h-[12px]" />
              )}
            </button>
          </div>
        </>
      ) : null}
    </div>
  ) : null;

  const loopBadgeEl = loopActive ? (
    <button
      type="button"
      data-testid="sf-loop-badge"
      onClick={onExitLoop}
      className="inline-flex items-center gap-[5px] px-[10px] py-[3px] rounded-full text-[11px] font-medium cursor-pointer pointer-events-auto transition-colors hover:bg-indigo-500/30"
      style={{
        backgroundColor: 'rgba(99, 102, 241, 0.22)',
        border: '1px solid rgba(129, 140, 248, 0.45)',
        color: '#e0e7ff',
      }}
    >
      <Repeat className="w-[11px] h-[11px]" />
      单句循环中 · 点击或按 Alt+L 退出
    </button>
  ) : null;

  if (isExternalBar) {
    return (
      <div
        data-testid="sf-studio-external-bar"
        onMouseEnter={() => {
          setHovered(true);
          onHoverChange?.(true);
        }}
        onMouseLeave={() => {
          setHovered(false);
          onHoverChange?.(false);
        }}
        className="relative w-full min-h-[76px] px-[18px] py-[10px] flex flex-col items-center justify-center gap-[5px] select-text"
        style={{
          backgroundColor: 'rgba(10, 11, 15, 0.96)',
          borderTop: '1px solid rgba(255, 255, 255, 0.08)',
        }}
      >
        {selectedWord && (
          <div className="absolute bottom-full mb-[8px] left-1/2 -translate-x-1/2 z-40">
            {wordPopoverEl}
          </div>
        )}
        {loopBadgeEl}
        {cue ? (
          <div
            data-testid="sf-subtitle-box"
            className="w-full text-center flex flex-col gap-[3px]"
            style={{ maxWidth: `${display.maxWidthPercent}%` }}
          >
            {order === 'trans-top' ? (
              <>
                {transEl}
                {origEl}
              </>
            ) : (
              <>
                {origEl}
                {transEl}
              </>
            )}
          </div>
        ) : (
          <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
            外置影院底栏已就绪 · 字幕在此呈现，绝不遮挡视频画布与内嵌硬字幕
          </span>
        )}
      </div>
    );
  }

  // 画面内叠加层（蓝光原盘特效 / 沉浸胶囊 / 影院描边 / 柔雾轻底）
  const bottomPercent = Math.max(5, Math.min(45, 100 - display.positionYPercent));
  const bgOpacity =
    isBluray || display.preset === 'outline'
      ? 0
      : display.preset === 'soft'
        ? Math.min(0.5, display.backgroundOpacity || 0.48)
        : display.backgroundOpacity;

  return (
    <div
      data-testid="sf-subtitle-overlay"
      data-preset={display.preset}
      className="absolute inset-x-0 flex flex-col items-center gap-[6px] px-[16px] pointer-events-none z-20"
      style={{
        bottom: `${bottomPercent}%`,
      }}
    >
      <style>{STUDIO_BLURAY_CSS}</style>
      {wordPopoverEl}
      {loopBadgeEl}
      {cue && (
        <div
          className="relative flex flex-col items-center"
          style={{ maxWidth: `${display.maxWidthPercent}%` }}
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
            data-preset={display.preset}
            onMouseEnter={() => {
              setHovered(true);
              onHoverChange?.(true);
            }}
            onMouseLeave={() => {
              setHovered(false);
              onHoverChange?.(false);
            }}
            className="relative z-10 text-center flex flex-col pointer-events-auto select-text transition-all duration-150"
            style={{
              gap: isBluray ? '2px' : '4px',
              backgroundColor:
                !isBluray && bgOpacity > 0.005
                  ? hexToRgba(display.backgroundColor, bgOpacity)
                  : 'transparent',
              border: 'none',
              backdropFilter: 'none',
              padding: isBluray ? '4px 10px' : bgOpacity > 0.005 ? '7px 14px' : '2px 6px',
              borderRadius: `${isBluray || display.preset === 'outline' ? 0 : display.borderRadiusPx}px`,
              opacity: cue.status === 'tentative' && display.showDraftStatus ? 0.76 : 1,
            }}
          >
            <div
              key={isBluray ? cue.id : 'static'}
              className={isBluray ? 'sf-bluray-cue-in' : undefined}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: isBluray ? '2px' : '4px',
              }}
            >
              {order === 'trans-top' ? (
                <>
                  {transEl}
                  {origEl}
                </>
              ) : (
                <>
                  {origEl}
                  {transEl}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
