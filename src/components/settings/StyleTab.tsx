import type React from 'react';
import { useState } from 'react';
import {
  Maximize2,
  Palette,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  Sun,
  Type,
  Volume2,
} from 'lucide-react';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import type {
  BilingualDisplayMode,
  BlurayTheme,
  CinemaFontStyle,
  DeepPartial,
  ExtensionSettings,
} from '@/shared/types';
import {
  BLURAY_THEME_PALETTES,
  CINEMA_FONT_STACKS,
  DEFAULT_SETTINGS,
} from '@/shared/constants';
import { hexToRgba } from './runtime';
import {
  SectionCard,
  SegmentedControl,
  SettingRow,
  SliderField,
  StatusBadge,
  Switch,
} from './ui';

interface StyleTabProps {
  settings: ExtensionSettings;
  onPatchSettings: (patch: DeepPartial<ExtensionSettings>, silent?: boolean) => Promise<boolean>;
  onNotify: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

const PRIMARY_SWATCHES = ['#F8FAFC', '#FDE68A', '#E0E7FF', '#A7F3D0', '#F1F5F9'] as const;
const SECONDARY_SWATCHES = ['#CBD5E1', '#94A3B8', '#F8FAFC', '#FDE68A', '#C7D2FE'] as const;
const BG_SWATCHES = ['#090B10', '#000000', '#111827', '#1E1B4B', '#18181B'] as const;

const SAMPLES = {
  en: {
    title: 'How Distributed Systems Stay Consistent · 04:18 / 12:40',
    speaker: 'Speaker 1',
    original: 'Good subtitles follow the rhythm of thought, not awkward line breaks.',
    translated: '优秀的字幕遵循思维的节奏，而不是生硬的断行。',
    draftOriginal: 'When the model streams each phrase live, you can read right away…',
    draftTranslated: '当模型实时流式输出每个短语时，你可以立刻跟读……',
    nativeMock: 'good subtitles follow the rhythm of',
  },
  ja: {
    title: '建築と光のデザイン講義 · 08:05 / 21:15',
    speaker: '講師',
    original: '余白を丁寧に設計することで、言葉そのものが静かに際立ちます。',
    translated: '通过细致地设计留白，文字本身便会安静地凸显出来。',
    draftOriginal: '画面の邪魔をしない字幕は、映像への没入感を守ってくれます…',
    draftTranslated: '不打扰画面的字幕，能够守护对影像本身的沉浸感……',
    nativeMock: '余白を丁寧に設計することで言葉そのものが',
  },
} as const;

const OUTLINE_SHADOW =
  '0 1px 3px rgba(0, 0, 0, 0.96), 0 0 8px rgba(0, 0, 0, 0.85), 1px 1px 0 rgba(0, 0, 0, 0.95), -1px -1px 0 rgba(0, 0, 0, 0.95)';
const SOFT_SHADOW = '0 1px 3px rgba(0, 0, 0, 0.72), 0 0 2px rgba(0, 0, 0, 0.6)';
const BLURAY_STROKE_COLOR = 'rgba(5, 7, 12, 0.96)';

const STYLE_TAB_BLURAY_CSS = `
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

function getBaseMode(mode: BilingualDisplayMode): 'bilingual' | 'translation-only' | 'original-only' {
  if (mode === 'translation-only') return 'translation-only';
  if (mode === 'original-only') return 'original-only';
  return 'bilingual';
}

function ColorPickerRow({
  label,
  value,
  swatches,
  onChange,
  testId,
}: {
  label: string;
  value: string;
  swatches: readonly string[];
  onChange: (hex: string) => void;
  testId: string;
}) {
  return (
    <div className="flex items-center justify-between gap-[12px] py-[8px]">
      <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
        {label}
      </span>
      <div className="flex items-center gap-[6px]">
        {swatches.map((hex) => {
          const active = value.toLowerCase() === hex.toLowerCase();
          return (
            <button
              key={hex}
              type="button"
              aria-label={`${label} ${hex}`}
              title={hex}
              onClick={() => onChange(hex)}
              className="w-[22px] h-[22px] rounded-full cursor-pointer transition-transform hover:scale-110 p-0"
              style={{
                backgroundColor: hex,
                border: active
                  ? '2px solid var(--sf-accent)'
                  : '1px solid rgba(255, 255, 255, 0.28)',
                boxShadow: active ? '0 0 0 2px rgba(129, 140, 248, 0.3)' : 'none',
              }}
            />
          );
        })}
        <input
          type="color"
          data-testid={testId}
          aria-label={`自定义${label}`}
          className="sf-color-picker ml-[2px]"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </div>
  );
}

export function StyleTab({ settings, onPatchSettings, onNotify }: StyleTabProps) {
  const { display } = settings;
  const [previewDraft, setPreviewDraft] = useState(false);
  const [sampleLang, setSampleLang] = useState<'en' | 'ja'>('en');
  const [previewBg, setPreviewBg] = useState<'dark' | 'bright'>('dark');
  const [showControlBar, setShowControlBar] = useState(false);
  const [previewHovered, setPreviewHovered] = useState(false);

  const patchDisplay = (patch: Partial<ExtensionSettings['display']>) => {
    void onPatchSettings({ display: patch }, true);
  };

  const baseMode = getBaseMode(display.mode);
  const order: 'trans-top' | 'orig-top' =
    display.mode === 'bilingual-orig-top' ? 'orig-top' : 'trans-top';

  const ratio = Math.max(
    0.65,
    Math.min(1, Number((display.secondaryFontSizePx / Math.max(1, display.primaryFontSizePx)).toFixed(2))),
  );
  const bottomPercent = Math.max(4, Math.min(45, Math.round(100 - display.positionYPercent)));

  const sample = SAMPLES[sampleLang];
  const shouldStripPeriod = display.stripTrailingPeriod ?? true;
  const rawOriginalText = previewDraft ? sample.draftOriginal : sample.original;
  const rawTranslatedText = previewDraft ? sample.draftTranslated : sample.translated;
  const originalText = shouldStripPeriod
    ? stripTrailingSentencePeriod(rawOriginalText)
    : rawOriginalText;
  const translatedText = shouldStripPeriod
    ? stripTrailingSentencePeriod(rawTranslatedText)
    : rawTranslatedText;
  const applyDraftVisual = previewDraft && display.showDraftStatus;

  const isExternalBarPreset = display.preset === 'external-bar';
  const isBlurayPreset = display.preset === 'bluray';
  const isCapsulePreset =
    !isExternalBarPreset &&
    !isBlurayPreset &&
    (display.preset === 'capsule' ||
      (display.preset !== 'outline' &&
        display.preset !== 'soft' &&
        display.backgroundOpacity >= 0.65 &&
        display.borderRadiusPx >= 6));
  const isOutlinePreset =
    !isExternalBarPreset &&
    !isBlurayPreset &&
    (display.preset === 'outline' || (display.backgroundOpacity <= 0.02 && display.textShadow));
  const isSoftPreset =
    !isExternalBarPreset &&
    !isBlurayPreset &&
    (display.preset === 'soft' ||
      (display.backgroundOpacity > 0.3 &&
        display.backgroundOpacity < 0.62 &&
        display.borderRadiusPx >= 8));

  const blurayPalette = BLURAY_THEME_PALETTES[display.blurayTheme ?? 'classic-gold'];
  const cinemaFontCss = CINEMA_FONT_STACKS[display.cinemaFontStyle ?? 'sans'].css;
  const glowIntensity = display.blurayGlowIntensity ?? 0.85;
  const effectiveFontFamily =
    isBlurayPreset || display.cinemaFontStyle === 'serif' ? cinemaFontCss : undefined;
  const primaryStrokePx = Number(
    clampVal(display.primaryFontSizePx * 0.145, 2.5, 5.0).toFixed(2),
  );
  const secondaryStrokePx = Number(
    clampVal(display.secondaryFontSizePx * 0.14, 2.0, 3.8).toFixed(2),
  );

  const textShadowCss = isExternalBarPreset
    ? 'none'
    : display.textShadow
      ? display.backgroundOpacity <= 0.08
        ? OUTLINE_SHADOW
        : SOFT_SHADOW
      : 'none';

  const handleResetStyle = async () => {
    const ok = await onPatchSettings({ display: { ...DEFAULT_SETTINGS.display } }, true);
    if (ok) onNotify('已恢复默认字幕样式', 'success');
  };

  const showTrans = baseMode === 'bilingual' || baseMode === 'translation-only';
  const showOrig = baseMode === 'bilingual' || baseMode === 'original-only';
  const speakerEnabled = Boolean(display.showSpeakerLabel ?? display.showSpeaker);
  const isTransPrimary = baseMode === 'translation-only' || order === 'trans-top';
  const isOrigPrimary = baseMode === 'original-only' || order === 'orig-top';

  const transBaseColor = isBlurayPreset
    ? isTransPrimary
      ? blurayPalette.primaryColor
      : blurayPalette.secondaryColor
    : isTransPrimary
      ? display.primaryColor
      : display.secondaryColor;

  const origBaseColor = isBlurayPreset
    ? isOrigPrimary
      ? blurayPalette.primaryColor
      : blurayPalette.secondaryColor
    : isOrigPrimary
      ? display.primaryColor
      : display.secondaryColor;

  const transStrokePx = isTransPrimary ? primaryStrokePx : secondaryStrokePx;
  const origStrokePx = isOrigPrimary ? primaryStrokePx : secondaryStrokePx;

  const transEl = showTrans ? (
    <div
      data-testid="sf-preview-translated"
      className="transition-all duration-150"
      style={
        {
          fontFamily: effectiveFontFamily,
          fontSize: `${isTransPrimary ? display.primaryFontSizePx : display.secondaryFontSizePx}px`,
          color: transBaseColor,
          fontWeight: isBlurayPreset ? 600 : isTransPrimary ? 500 : 400,
          lineHeight: display.lineHeight,
          letterSpacing: isBlurayPreset ? '0.045em' : '0.01em',
          textShadow: isBlurayPreset
            ? buildBlurayTextShadow(glowIntensity, isTransPrimary)
            : textShadowCss,
          filter: display.blurTranslation && !previewHovered ? 'blur(5px)' : 'none',
          ...(isBlurayPreset
            ? {
                paintOrder: 'stroke fill',
                WebkitTextStroke: `${transStrokePx}px ${BLURAY_STROKE_COLOR}`,
                strokeLinejoin: 'round',
              }
            : {}),
        } as React.CSSProperties
      }
    >
      {speakerEnabled && (order === 'trans-top' || baseMode === 'translation-only') && (
        <span
          className="inline-block mr-[6px] px-[6px] py-[1px] rounded-[9999px] text-[11px] font-medium align-middle"
          style={{
            backgroundColor: 'rgba(15, 23, 42, 0.72)',
            border: '1px solid rgba(255, 255, 255, 0.18)',
            color: '#e0e7ff',
            WebkitTextStroke: '0px transparent',
            textShadow: 'none',
          }}
        >
          {sample.speaker}
        </span>
      )}
      {translatedText}
    </div>
  ) : null;

  const renderPreviewOriginalWords = (text: string, baseColor: string) => {
    if (!display.karaokeHighlight || sampleLang !== 'en') {
      return text;
    }
    const tokens = text.split(/\s+/).filter(Boolean);
    const activeIdx = Math.min(4, Math.max(0, tokens.length - 1));
    return tokens.map((tok, idx) => {
      const isCurrent = idx === activeIdx;
      const isPassed = idx < activeIdx;
      const punctMatch = /^(.+?)([,;:!?…]+)?$/.exec(tok);
      const wordCore = punctMatch ? punctMatch[1] : tok;
      const trailingPunct = punctMatch?.[2] ?? '';
      const useBlurayKf = isBlurayPreset && isCurrent;
      const kfGradient = useBlurayKf
        ? `linear-gradient(90deg, #FFFFFF 0%, ${blurayPalette.karaokeSweepColor} 58%, ${baseColor} 68%, ${baseColor} 100%)`
        : undefined;

      return (
        <span key={`${tok}-${idx}`}>
          {idx > 0 ? ' ' : ''}
          <span
            data-testid="sf-karaoke-word"
            data-karaoke-state={isCurrent ? 'active' : isPassed ? 'passed' : 'upcoming'}
            className={
              display.interactiveWordLookup
                ? 'rounded-[3px] transition-colors hover:bg-indigo-400/25 cursor-pointer'
                : undefined
            }
            style={
              {
                color: isCurrent
                  ? isBlurayPreset
                    ? baseColor
                    : '#c7d2fe'
                  : isPassed
                    ? isBlurayPreset
                      ? isOrigPrimary
                        ? '#FFFFFF'
                        : blurayPalette.karaokeSweepColor
                      : '#f8fafc'
                    : baseColor,
                padding: '0px',
                textDecoration:
                  isCurrent && !isBlurayPreset
                    ? 'underline solid rgba(165, 180, 252, 0.7)'
                    : 'none',
                textUnderlineOffset: '3px',
                ...(isBlurayPreset && !useBlurayKf
                  ? {
                      paintOrder: 'stroke fill',
                      WebkitTextStroke: `${origStrokePx}px ${BLURAY_STROKE_COLOR}`,
                      strokeLinejoin: 'round',
                    }
                  : isBlurayPreset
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
                      textShadow: buildBlurayTextShadow(glowIntensity, isOrigPrimary),
                      paintOrder: 'stroke fill',
                      WebkitTextStroke: `${origStrokePx}px ${BLURAY_STROKE_COLOR}`,
                      strokeLinejoin: 'round',
                    } as React.CSSProperties
                  }
                >
                  {wordCore}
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
                  {wordCore}
                </span>
              </>
            ) : (
              wordCore
            )}
          </span>
          {trailingPunct}
        </span>
      );
    });
  };

  const origEl = showOrig ? (
    <div
      data-testid="sf-preview-original"
      style={
        {
          fontFamily: effectiveFontFamily,
          fontSize: `${isOrigPrimary ? display.primaryFontSizePx : display.secondaryFontSizePx}px`,
          color: origBaseColor,
          fontWeight: isBlurayPreset ? 500 : isOrigPrimary ? 500 : 400,
          lineHeight: Math.max(1.18, Number((display.lineHeight - 0.06).toFixed(2))),
          letterSpacing: isBlurayPreset ? '0.018em' : '0.005em',
          textShadow: isBlurayPreset
            ? buildBlurayTextShadow(glowIntensity, isOrigPrimary)
            : textShadowCss,
          ...(isBlurayPreset
            ? {
                paintOrder: 'stroke fill',
                WebkitTextStroke: `${origStrokePx}px ${BLURAY_STROKE_COLOR}`,
                strokeLinejoin: 'round',
              }
            : {}),
        } as React.CSSProperties
      }
    >
      {speakerEnabled && (order === 'orig-top' || baseMode === 'original-only') && (
        <span
          className="inline-block mr-[6px] px-[6px] py-[1px] rounded-[9999px] text-[11px] font-medium align-middle"
          style={{
            backgroundColor: 'rgba(15, 23, 42, 0.72)',
            border: '1px solid rgba(255, 255, 255, 0.18)',
            color: '#e0e7ff',
            WebkitTextStroke: '0px transparent',
            textShadow: 'none',
          }}
        >
          {sample.speaker}
        </span>
      )}
      {renderPreviewOriginalWords(originalText, origBaseColor)}
    </div>
  ) : null;

  return (
    <div className="flex flex-col gap-[18px]">
      <style>{STYLE_TAB_BLURAY_CSS}</style>
      {/* Sticky Live 16:9 Cinema Preview */}
      <div
        className="sticky top-[16px] z-10 rounded-[14px] overflow-hidden"
        style={{
          backgroundColor: 'var(--sf-surface-1)',
          border: '1px solid var(--sf-border)',
          boxShadow: 'var(--sf-shadow-float)',
        }}
      >
        <div
          className="flex items-center justify-between gap-[8px] px-[14px] py-[10px] flex-wrap"
          style={{ borderBottom: '1px solid var(--sf-border-subtle)' }}
        >
          <div className="flex items-center gap-[8px] flex-wrap">
            <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              实时样式预览
            </span>
            {isBlurayPreset && (
              <StatusBadge tone="warn">
                蓝光原盘 · {blurayPalette.label}
              </StatusBadge>
            )}
            <StatusBadge tone={previewDraft ? 'live' : 'neutral'} dot={previewDraft} pulse={previewDraft}>
              {previewDraft ? '流式草稿态' : '定稿态'}
            </StatusBadge>
          </div>
          <div className="flex items-center gap-[8px] flex-wrap">
            <SegmentedControl
              size="sm"
              testId="sf-preview-bg-toggle"
              value={previewBg}
              onChange={setPreviewBg}
              options={[
                { value: 'dark', label: '暗场夜景', testId: 'sf-preview-bg-dark' },
                { value: 'bright', label: '高亮雪景', testId: 'sf-preview-bg-bright' },
              ]}
            />
            <SegmentedControl
              size="sm"
              testId="sf-preview-state-toggle"
              value={previewDraft ? 'draft' : 'final'}
              onChange={(v) => setPreviewDraft(v === 'draft')}
              options={[
                { value: 'final', label: '定稿态', testId: 'sf-preview-final' },
                { value: 'draft', label: '流式草稿态', testId: 'sf-preview-draft' },
              ]}
            />
            <SegmentedControl
              size="sm"
              value={sampleLang}
              onChange={setSampleLang}
              options={[
                { value: 'en', label: '英 / 中' },
                { value: 'ja', label: '日 / 中' },
              ]}
            />
            <button
              type="button"
              className={`sf-btn-sm ${showControlBar ? 'sf-btn-secondary' : 'sf-btn-ghost'}`}
              onClick={() => setShowControlBar((prev) => !prev)}
              title="模拟播放器底部控制栏升起时的字幕避让"
            >
              控制栏{showControlBar ? '开' : '关'}
            </button>
          </div>
        </div>

        {/* 16:9 Stage */}
        <div
          data-testid="sf-style-preview"
          data-preview-bg={previewBg}
          className={`${previewBg === 'dark' ? 'sf-cinema-stage' : ''} relative w-full select-none overflow-hidden transition-colors duration-200`}
          style={{
            aspectRatio: '16 / 9',
            maxHeight: '340px',
            ...(previewBg === 'bright'
              ? {
                  background:
                    'linear-gradient(180deg, #C7DDF6 0%, #E4EFFA 38%, #F6F9FD 70%, #FFFFFF 100%)',
                }
              : {}),
          }}
        >
          {previewBg === 'bright' ? (
            <>
              {/* 高亮雪山日照天空与雪坡高光（检验蓝光外扩描边在极端纯白亮场下的可读性） */}
              <div
                className="absolute inset-0 pointer-events-none"
                style={{
                  background:
                    'radial-gradient(circle at 76% 18%, rgba(255, 255, 255, 0.96) 0%, rgba(255, 255, 255, 0.4) 26%, transparent 56%), radial-gradient(ellipse 85% 48% at 50% 86%, rgba(255, 255, 255, 0.98) 0%, rgba(242, 247, 253, 0.92) 62%, rgba(226, 236, 248, 0.8) 100%)',
                }}
              />
              <svg
                aria-hidden="true"
                viewBox="0 0 960 540"
                preserveAspectRatio="none"
                className="absolute inset-0 w-full h-full pointer-events-none"
              >
                <polygon
                  points="0,390 190,220 370,335 560,185 770,325 960,235 960,540 0,540"
                  fill="rgba(218, 231, 246, 0.72)"
                />
                <polygon
                  points="0,435 245,305 460,400 690,280 960,395 960,540 0,540"
                  fill="rgba(248, 251, 255, 0.96)"
                />
              </svg>
            </>
          ) : (
            <>
              {/* Subtle cinema horizon / geometric depth without neon */}
              <div
                className="absolute inset-0 pointer-events-none"
                style={{
                  background:
                    'radial-gradient(circle at 22% 28%, rgba(255,255,255,0.05) 0%, transparent 40%), radial-gradient(circle at 78% 24%, rgba(129,140,248,0.07) 0%, transparent 44%)',
                }}
              />
              <div
                className="absolute inset-x-0 bottom-0 h-[90px] pointer-events-none"
                style={{
                  background: 'linear-gradient(to top, rgba(0,0,0,0.62) 0%, transparent 100%)',
                }}
              />
            </>
          )}

          {/* Top-left mock title */}
          <div
            className="absolute top-[12px] left-[16px] text-[12px] font-medium truncate max-w-[70%] inline-flex items-center gap-[6px]"
            style={{
              color:
                previewBg === 'bright'
                  ? 'rgba(15, 23, 42, 0.72)'
                  : 'rgba(245, 246, 250, 0.55)',
            }}
          >
            {previewBg === 'bright' && <Sun className="w-[13px] h-[13px] shrink-0" />}
            <span>
              {sample.title}
              {previewBg === 'bright' ? ' · 高亮雪景对比度测试' : ''}
            </span>
          </div>

          {/* Faint mock native caption when hideNativeCaptions is OFF, OR mock burned-in hard subtitle in external-bar mode */}
          {isExternalBarPreset ? (
            <div
              className="absolute left-1/2 -translate-x-1/2 px-[10px] py-[3px] rounded-[4px] text-[12px] pointer-events-none whitespace-nowrap"
              style={{
                bottom: showControlBar ? '46px' : '16px',
                backgroundColor: 'rgba(0, 0, 0, 0.45)',
                border: '1px dashed rgba(255, 255, 255, 0.16)',
                color: 'rgba(245, 246, 250, 0.56)',
                transition: 'bottom 180ms ease-out',
              }}
            >
              [原片内嵌硬字幕区域 · 零遮挡] {sample.nativeMock}
            </div>
          ) : (
            !display.hideNativeCaptions && (
              <div
                className="absolute left-1/2 -translate-x-1/2 px-[8px] py-[2px] rounded-[4px] text-[13px] pointer-events-none"
                style={{
                  bottom: showControlBar ? '52px' : '12px',
                  backgroundColor: 'rgba(0, 0, 0, 0.65)',
                  color: 'rgba(255, 255, 255, 0.52)',
                  transition: 'bottom 180ms ease-out',
                }}
              >
                {sample.nativeMock}（原生字幕未隐藏）
              </div>
            )
          )}

          {/* Live Subtitle Box (In-canvas when not external-bar) */}
          {!isExternalBarPreset && (
            <div
              className="absolute left-1/2 flex justify-center px-[12px]"
              style={{
                bottom: `${bottomPercent}%`,
                width: '100%',
                transform: `translate(-50%, ${showControlBar ? '-44px' : '0px'})`,
                transition: 'bottom 120ms ease-out, transform 180ms ease-out',
              }}
            >
              <div
                className="relative flex justify-center"
                style={{ maxWidth: `${display.maxWidthPercent}%` }}
              >
                {isBlurayPreset && (
                  <div
                    aria-hidden="true"
                    data-testid="sf-bluray-scrim"
                    style={{
                      position: 'absolute',
                      inset: '-26px -56px',
                      borderRadius: '9999px',
                      background:
                        'radial-gradient(ellipse closest-side at 50% 50%, rgba(4, 6, 12, 0.28) 0%, rgba(4, 6, 12, 0.14) 46%, rgba(4, 6, 12, 0.04) 74%, rgba(4, 6, 12, 0) 100%)',
                      pointerEvents: 'none',
                      zIndex: 0,
                    }}
                  />
                )}
                <div
                  key={
                    isBlurayPreset
                      ? `${sampleLang}-${previewDraft}-${display.blurayTheme ?? 'classic-gold'}`
                      : 'preview-static'
                  }
                  data-testid="sf-style-preview-box"
                  data-preset={display.preset}
                  onMouseEnter={() => setPreviewHovered(true)}
                  onMouseLeave={() => setPreviewHovered(false)}
                  className={`${isBlurayPreset ? 'sf-bluray-cue-in ' : ''}relative z-10 text-center flex flex-col transition-all duration-150`}
                  style={{
                    gap: isBlurayPreset ? '2px' : '4px',
                    backgroundColor:
                      !isBlurayPreset && display.backgroundOpacity > 0.005
                        ? hexToRgba(display.backgroundColor, display.backgroundOpacity)
                        : 'transparent',
                    padding: isBlurayPreset
                      ? '4px 10px'
                      : display.backgroundOpacity > 0.005
                        ? '7px 14px'
                        : '2px 6px',
                    borderRadius: isBlurayPreset ? '0px' : `${display.borderRadiusPx}px`,
                    opacity: applyDraftVisual ? 0.72 : 1,
                    fontStyle: applyDraftVisual ? 'italic' : 'normal',
                    border: isBlurayPreset
                      ? 'none'
                      : applyDraftVisual && display.backgroundOpacity > 0.05
                        ? '1px dashed rgba(129, 140, 248, 0.4)'
                        : '1px solid transparent',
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
                  {applyDraftVisual && (
                    <div
                      className="text-[10px] not-italic tracking-wide"
                      style={{
                        color:
                          previewBg === 'bright'
                            ? 'rgba(30, 41, 59, 0.86)'
                            : 'rgba(199, 210, 254, 0.8)',
                      }}
                    >
                      实时识别草稿（定稿后自动平滑替换）
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Mock bottom player control bar */}
          <div
            className="absolute inset-x-0 bottom-0 px-[16px] pb-[10px] pt-[6px] flex flex-col gap-[6px] transition-opacity duration-150"
            style={{
              opacity: showControlBar ? 0.95 : previewBg === 'bright' ? 0.65 : 0.35,
              background:
                previewBg === 'bright'
                  ? 'linear-gradient(to top, rgba(15, 23, 42, 0.42) 0%, transparent 100%)'
                  : undefined,
            }}
          >
            <div className="w-full h-[3px] rounded-full bg-white/20 overflow-hidden">
              <div className="h-full w-[34%] rounded-full" style={{ backgroundColor: 'var(--sf-accent)' }} />
            </div>
            <div className="flex items-center justify-between text-white/80">
              <div className="flex items-center gap-[12px]">
                <Play className="w-[13px] h-[13px] fill-current" />
                <Volume2 className="w-[13px] h-[13px]" />
                <span className="sf-mono text-[11px] text-white/60">04:18 / 12:40</span>
              </div>
              <div className="flex items-center gap-[12px]">
                <Subtitles className="w-[14px] h-[14px]" style={{ color: 'var(--sf-accent)' }} />
                <Maximize2 className="w-[12px] h-[12px]" />
              </div>
            </div>
          </div>
        </div>

        {/* External Cinema Bar Dock (Rendered below 16:9 video canvas when external-bar is active) */}
        {isExternalBarPreset && (
          <div
            data-testid="sf-style-preview-external-bar"
            onMouseEnter={() => setPreviewHovered(true)}
            onMouseLeave={() => setPreviewHovered(false)}
            className="w-full px-[18px] py-[12px] flex flex-col items-center justify-center"
            style={{
              backgroundColor: 'rgba(10, 10, 14, 0.95)',
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <div
              data-testid="sf-style-preview-box"
              className="text-center flex flex-col gap-[4px] w-full"
              style={{
                maxWidth: `${display.maxWidthPercent}%`,
                opacity: applyDraftVisual ? 0.72 : 1,
                fontStyle: applyDraftVisual ? 'italic' : 'normal',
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
        )}
      </div>

      {/* Presets + Reset */}
      <SectionCard
        icon={<Subtitles className="w-[16px] h-[16px]" />}
        title="样式预设"
        description="快速切换常用观影风格，或按需微调下方参数。"
        action={
          <button
            type="button"
            data-testid="sf-reset-style"
            className="sf-btn-ghost sf-btn-sm"
            onClick={() => void handleResetStyle()}
          >
            <RotateCcw className="w-[12px] h-[12px]" />
            恢复默认样式
          </button>
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-[10px]">
          <button
            type="button"
            data-testid="sf-preset-bluray"
            onClick={() =>
              patchDisplay({
                preset: 'bluray',
                textShadow: true,
              })
            }
            className="p-[12px] rounded-[10px] text-left cursor-pointer transition-all flex flex-col gap-[4px]"
            style={{
              backgroundColor: isBlurayPreset
                ? 'rgba(245, 196, 94, 0.14)'
                : 'var(--sf-surface-2)',
              border: isBlurayPreset
                ? '1px solid rgba(245, 196, 94, 0.58)'
                : '1px solid var(--sf-border-subtle)',
              boxShadow: isBlurayPreset
                ? '0 0 0 1px rgba(245, 196, 94, 0.16)'
                : 'none',
            }}
          >
            <span className="inline-flex items-center gap-[5px] text-[13px] font-semibold" style={{ color: isBlurayPreset ? '#FDE68A' : 'var(--sf-text-1)' }}>
              <Sparkles className="w-[13px] h-[13px] shrink-0" style={{ color: '#F5C45E' }} />
              蓝光原盘特效（推荐）
            </span>
            <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
              无黑框矢量外扩描边 + 光学景深阴影 + 经典压制组双语色，亮雪与暗夜皆通透锐利。
            </span>
          </button>

          <button
            type="button"
            data-testid="sf-preset-capsule"
            onClick={() =>
              patchDisplay({
                preset: 'capsule',
                backgroundColor: '#090B10',
                backgroundOpacity: 0.72,
                borderRadiusPx: 10,
                textShadow: true,
              })
            }
            className="p-[12px] rounded-[10px] text-left cursor-pointer transition-all flex flex-col gap-[4px]"
            style={{
              backgroundColor: isCapsulePreset ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
              border: isCapsulePreset
                ? '1px solid rgba(129, 140, 248, 0.55)'
                : '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              沉浸胶囊
            </span>
            <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
              双语共用 72% 深色圆角底框，任何画面亮度下都稳健易读。
            </span>
          </button>

          <button
            type="button"
            data-testid="sf-preset-outline"
            onClick={() =>
              patchDisplay({
                preset: 'outline',
                backgroundOpacity: 0,
                borderRadiusPx: 0,
                textShadow: true,
              })
            }
            className="p-[12px] rounded-[10px] text-left cursor-pointer transition-all flex flex-col gap-[4px]"
            style={{
              backgroundColor: isOutlinePreset ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
              border: isOutlinePreset
                ? '1px solid rgba(129, 140, 248, 0.55)'
                : '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              影院描边
            </span>
            <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
              透明无底框配基础阴影描边，保留原始视频画面感。
            </span>
          </button>

          <button
            type="button"
            data-testid="sf-preset-external-bar"
            onClick={() =>
              patchDisplay({
                preset: 'external-bar',
                backgroundColor: '#090B10',
                backgroundOpacity: 0.92,
                textShadow: false,
              })
            }
            className="p-[12px] rounded-[10px] text-left cursor-pointer transition-all flex flex-col gap-[4px]"
            style={{
              backgroundColor: isExternalBarPreset ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
              border: isExternalBarPreset
                ? '1px solid rgba(129, 140, 248, 0.55)'
                : '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              外置底栏（不遮硬字幕）
            </span>
            <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
              独立沉稳底栏承载双语字幕，彻底解决原视频内嵌硬字幕叠字遮挡。
            </span>
          </button>

          <button
            type="button"
            data-testid="sf-preset-soft"
            onClick={() =>
              patchDisplay({
                preset: 'soft',
                backgroundColor: '#090B10',
                backgroundOpacity: 0.48,
                borderRadiusPx: 12,
                textShadow: true,
              })
            }
            className="p-[12px] rounded-[10px] text-left cursor-pointer transition-all flex flex-col gap-[4px]"
            style={{
              backgroundColor: isSoftPreset ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
              border: isSoftPreset
                ? '1px solid rgba(129, 140, 248, 0.55)'
                : '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              柔雾轻底
            </span>
            <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
              48% 通透半透明底框，兼顾轻盈观感与文字对比度。
            </span>
          </button>
        </div>

        {/* 蓝光原盘光学工作室（配色主题 / 影院字型 / 柔光强度 / 影视去句尾句号） */}
        <div
          className="rounded-[12px] p-[14px] flex flex-col gap-[14px]"
          style={{
            backgroundColor: 'rgba(255, 255, 255, 0.025)',
            border: isBlurayPreset
              ? '1px solid rgba(245, 196, 94, 0.26)'
              : '1px solid var(--sf-border-subtle)',
          }}
        >
          <div className="flex flex-col gap-[8px]">
            <div className="flex items-center justify-between gap-[8px] flex-wrap">
              <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                蓝光原盘经典双语配色
              </span>
              <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
                点击任一主题即刻切换蓝光原盘光学渲染
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-[8px]">
              {(
                [
                  {
                    key: 'classic-gold' as BlurayTheme,
                    title: '黑金经典 · 压制组招牌',
                    desc: '珍珠白中文 + 暖琥珀金英文 (#F5C45E)',
                    testId: 'sf-bluray-theme-classic-gold',
                  },
                  {
                    key: 'imax-ice' as BlurayTheme,
                    title: 'IMAX 冰川 · 科幻/演讲',
                    desc: '清透银白中文 + 冰川冷青银 (#9AC5F4)',
                    testId: 'sf-bluray-theme-imax-ice',
                  },
                  {
                    key: 'uhd-pure' as BlurayTheme,
                    title: '原盘纯白 · 4K UHD PGS',
                    desc: 'HDR 护眼象牙白 + 细腻雾银 (#D6DCE8)',
                    testId: 'sf-bluray-theme-uhd-pure',
                  },
                ] as const
              ).map((item) => {
                const pal = BLURAY_THEME_PALETTES[item.key];
                const active =
                  isBlurayPreset && (display.blurayTheme ?? 'classic-gold') === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid={item.testId}
                    aria-pressed={active}
                    onClick={() =>
                      patchDisplay({
                        preset: 'bluray',
                        blurayTheme: item.key,
                        textShadow: true,
                      })
                    }
                    className="px-[12px] py-[9px] rounded-[9px] text-left cursor-pointer transition-all flex items-center justify-between gap-[10px]"
                    style={{
                      backgroundColor: active
                        ? 'rgba(245, 196, 94, 0.13)'
                        : 'var(--sf-surface-2)',
                      border: active
                        ? '1px solid rgba(245, 196, 94, 0.5)'
                        : '1px solid var(--sf-border-subtle)',
                    }}
                  >
                    <div className="flex flex-col gap-[2px] min-w-0">
                      <span className="text-[12px] font-semibold truncate" style={{ color: 'var(--sf-text-1)' }}>
                        {item.title}
                      </span>
                      <span className="text-[11px] truncate" style={{ color: 'var(--sf-text-3)' }}>
                        {item.desc}
                      </span>
                    </div>
                    <div className="flex items-center gap-[4px] shrink-0">
                      <span
                        className="w-[12px] h-[12px] rounded-full"
                        style={{
                          backgroundColor: pal.primaryColor,
                          border: '1px solid rgba(0, 0, 0, 0.45)',
                        }}
                      />
                      <span
                        className="w-[12px] h-[12px] rounded-full"
                        style={{
                          backgroundColor: pal.secondaryColor,
                          border: '1px solid rgba(0, 0, 0, 0.45)',
                        }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-[24px] gap-y-[12px] items-center">
            <div className="flex items-center justify-between gap-[12px]">
              <div className="flex flex-col gap-[2px]">
                <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                  影院字型风格
                </span>
                <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
                  现代清晰思源黑体 vs 纪录片/剧情片人文楷宋
                </span>
              </div>
              <SegmentedControl<CinemaFontStyle>
                size="sm"
                testId="sf-style-cinema-font"
                value={display.cinemaFontStyle ?? 'sans'}
                onChange={(cinemaFontStyle) => patchDisplay({ cinemaFontStyle })}
                options={[
                  { value: 'sans', label: '影院黑体', testId: 'sf-cinema-font-sans' },
                  { value: 'serif', label: '文艺楷宋', testId: 'sf-cinema-font-serif' },
                ]}
              />
            </div>

            <SliderField
              label="光学柔光与景深强度"
              testId="sf-style-bluray-glow"
              valueLabel={`${Math.round((display.blurayGlowIntensity ?? 0.85) * 100)}%`}
              value={Math.round((display.blurayGlowIntensity ?? 0.85) * 100)}
              min={0}
              max={100}
              step={5}
              onChange={(pct) =>
                patchDisplay({ blurayGlowIntensity: Number((pct / 100).toFixed(2)) })
              }
            />
          </div>

          <div
            className="pt-[10px]"
            style={{ borderTop: '1px solid var(--sf-border-subtle)' }}
          >
            <SettingRow
              label="自动去除每句句尾句号"
              description="遵循蓝光原盘与 Netflix 影视字幕标点规范，自动剥离每句末尾的中文「。」与英文「.」，完整保留问号、感叹号、省略号与句内逗号。"
              bordered={false}
            >
              <Switch
                checked={display.stripTrailingPeriod ?? true}
                ariaLabel="自动去除每句句尾句号"
                testId="sf-style-strip-period"
                onChange={(stripTrailingPeriod) => patchDisplay({ stripTrailingPeriod })}
              />
            </SettingRow>
          </div>
        </div>
      </SectionCard>

      {/* Typography & Layout */}
      <SectionCard icon={<Type className="w-[16px] h-[16px]" />} title="显示与排版">
        <div className="flex flex-col">
          <SettingRow label="显示模式" description="决定字幕区呈现双语对照还是单语。">
            <SegmentedControl
              size="sm"
              testId="sf-style-mode"
              value={baseMode}
              onChange={(next) => {
                if (next === 'bilingual') {
                  patchDisplay({
                    mode: order === 'orig-top' ? 'bilingual-orig-top' : 'bilingual-trans-top',
                  });
                } else {
                  patchDisplay({ mode: next });
                }
              }}
              options={[
                { value: 'bilingual', label: '双语' },
                { value: 'translation-only', label: '仅译文' },
                { value: 'original-only', label: '仅原文' },
              ]}
            />
          </SettingRow>
          <SettingRow label="双语上下序" description="仅在双语模式下生效。">
            <SegmentedControl
              size="sm"
              disabled={baseMode !== 'bilingual'}
              testId="sf-style-order"
              value={order}
              onChange={(next) =>
                patchDisplay({
                  mode: next === 'orig-top' ? 'bilingual-orig-top' : 'bilingual-trans-top',
                })
              }
              options={[
                { value: 'trans-top', label: '译上原下' },
                { value: 'orig-top', label: '原上译下' },
              ]}
            />
          </SettingRow>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-[24px] gap-y-[16px] pt-[4px]">
          <SliderField
            label="主行字号"
            testId="sf-style-font-size"
            valueLabel={`${display.primaryFontSizePx} px`}
            value={display.primaryFontSizePx}
            min={14}
            max={36}
            step={1}
            onChange={(primaryFontSizePx) => {
              const secondaryFontSizePx = Math.max(10, Math.round(primaryFontSizePx * ratio));
              patchDisplay({ primaryFontSizePx, secondaryFontSizePx });
            }}
          />
          <SliderField
            label="副行（原文）缩放比例"
            testId="sf-style-secondary-ratio"
            valueLabel={`${Math.round(ratio * 100)}% · ${display.secondaryFontSizePx} px`}
            value={ratio}
            min={0.65}
            max={1}
            step={0.01}
            onChange={(nextRatio) => {
              const secondaryFontSizePx = Math.max(
                10,
                Math.round(display.primaryFontSizePx * nextRatio),
              );
              patchDisplay({ secondaryFontSizePx });
            }}
          />
          <SliderField
            label="行距"
            testId="sf-style-line-height"
            valueLabel={display.lineHeight.toFixed(2)}
            value={display.lineHeight}
            min={1.1}
            max={1.8}
            step={0.02}
            onChange={(lineHeight) => patchDisplay({ lineHeight })}
          />
          <SliderField
            label="默认距底位置"
            testId="sf-style-bottom-percent"
            valueLabel={`${bottomPercent}%`}
            value={bottomPercent}
            min={4}
            max={45}
            step={1}
            hint="播放器内也可直接拖动字幕微调垂直位置。"
            onChange={(nextBottom) => patchDisplay({ positionYPercent: 100 - nextBottom })}
          />
          <SliderField
            label="字幕最大宽度"
            valueLabel={`${display.maxWidthPercent}%`}
            value={display.maxWidthPercent}
            min={50}
            max={96}
            step={2}
            onChange={(maxWidthPercent) => patchDisplay({ maxWidthPercent })}
          />
          <SliderField
            label="默认时间轴偏移"
            valueLabel={`${display.offsetMs >= 0 ? '+' : ''}${(display.offsetMs / 1000).toFixed(2)} s`}
            value={display.offsetMs}
            min={-2000}
            max={2000}
            step={100}
            hint="正值延后显示，负值提前显示。"
            onChange={(offsetMs) => patchDisplay({ offsetMs })}
          />
        </div>
      </SectionCard>

      {/* Background & Colors */}
      <SectionCard icon={<Palette className="w-[16px] h-[16px]" />} title="背景与色彩">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-[24px] gap-y-[16px]">
          <SliderField
            label="背景透明度"
            testId="sf-style-bg-opacity"
            valueLabel={`${Math.round(display.backgroundOpacity * 100)}%`}
            value={Math.round(display.backgroundOpacity * 100)}
            min={0}
            max={100}
            step={1}
            onChange={(pct) => patchDisplay({ backgroundOpacity: Number((pct / 100).toFixed(2)) })}
          />
          <SliderField
            label="底框圆角"
            valueLabel={`${display.borderRadiusPx} px`}
            value={display.borderRadiusPx}
            min={0}
            max={20}
            step={1}
            disabled={display.backgroundOpacity <= 0.005}
            onChange={(borderRadiusPx) => patchDisplay({ borderRadiusPx })}
          />
        </div>

        <div className="sf-divider my-[2px]" />

        <div className="flex flex-col">
          <ColorPickerRow
            label="主行文字颜色"
            testId="sf-style-primary-color"
            value={display.primaryColor}
            swatches={PRIMARY_SWATCHES}
            onChange={(primaryColor) => patchDisplay({ primaryColor })}
          />
          <ColorPickerRow
            label="副行文字颜色"
            testId="sf-style-secondary-color"
            value={display.secondaryColor}
            swatches={SECONDARY_SWATCHES}
            onChange={(secondaryColor) => patchDisplay({ secondaryColor })}
          />
          <ColorPickerRow
            label="底框背景颜色"
            testId="sf-style-bg-color"
            value={display.backgroundColor}
            swatches={BG_SWATCHES}
            onChange={(backgroundColor) => patchDisplay({ backgroundColor })}
          />
          <SettingRow
            label="文字阴影 / 描边"
            description="增强在明亮视频画面上的可读性；透明底框下自动切换为强描边。"
            bordered={false}
          >
            <Switch
              checked={display.textShadow}
              ariaLabel="文字阴影描边"
              onChange={(textShadow) => patchDisplay({ textShadow })}
            />
          </SettingRow>
        </div>
      </SectionCard>

      {/* Player Behavior & Display Details */}
      <SectionCard icon={<SlidersHorizontal className="w-[16px] h-[16px]" />} title="播放器显示与精听交互">
        <div className="flex flex-col">
          <SettingRow
            label="逐词卡拉 OK 高亮"
            description="当轨道具备词级时间戳时，随音频进度平滑点亮当前发音单词（不改变字宽，零排版抖动）。"
          >
            <Switch
              checked={display.karaokeHighlight}
              ariaLabel="逐词卡拉 OK 高亮"
              testId="sf-style-karaoke"
              onChange={(karaokeHighlight) => patchDisplay({ karaokeHighlight })}
            />
          </SettingRow>
          <SettingRow
            label="点击单词 AI 语境释义"
            description="点击原文字幕中的任意单词弹出当前句精准语境释义微卡片，并支持一键加入视频术语表。"
          >
            <Switch
              checked={display.interactiveWordLookup}
              ariaLabel="点击单词 AI 释义"
              testId="sf-style-word-lookup"
              onChange={(interactiveWordLookup) => patchDisplay({ interactiveWordLookup })}
            />
          </SettingRow>
          <SettingRow
            label="显示说话人标签"
            description="当字幕轨或 ASR（如 Deepgram / ElevenLabs / AssemblyAI Diarize）包含说话人信息时在句首标注。"
          >
            <Switch
              checked={speakerEnabled}
              ariaLabel="显示说话人标签"
              testId="sf-style-speaker"
              onChange={(next) => patchDisplay({ showSpeakerLabel: next, showSpeaker: next })}
            />
          </SettingRow>
          <SettingRow
            label="译文模糊（悬停显示）"
            description="盲听训练模式：默认将中文译文柔化模糊，鼠标移入字幕区域时清晰显现。"
          >
            <Switch
              checked={display.blurTranslation}
              ariaLabel="译文模糊悬停显示"
              testId="sf-style-blur-translation"
              onChange={(blurTranslation) => patchDisplay({ blurTranslation })}
            />
          </SettingRow>
          <SettingRow
            label="悬停字幕自动暂停"
            description="鼠标移入字幕阅读或准备查词时自动暂停视频，移出后平滑恢复播放。"
          >
            <Switch
              checked={display.hoverPause}
              ariaLabel="悬停字幕自动暂停"
              testId="sf-style-hover-pause"
              onChange={(hoverPause) => patchDisplay({ hoverPause })}
            />
          </SettingRow>
          <SettingRow
            label="隐藏宿主原生 CC 字幕"
            description="仅在视觉层非破坏性隐藏（不关闭平台 CC 开关），以免中断字幕轨加载；关闭扩展字幕时自动恢复。"
          >
            <Switch
              checked={display.hideNativeCaptions}
              ariaLabel="隐藏原生 CC 字幕"
              testId="sf-style-hide-native"
              onChange={(hideNativeCaptions) => patchDisplay({ hideNativeCaptions })}
            />
          </SettingRow>
          <SettingRow
            label="显示流式草稿态"
            description="实时语音识别尚未定稿的句子以低透明度微斜体先行展示，定稿后平滑替换。"
          >
            <Switch
              checked={display.showDraftStatus}
              ariaLabel="显示流式草稿态"
              testId="sf-style-show-draft"
              onChange={(showDraftStatus) => patchDisplay({ showDraftStatus })}
            />
          </SettingRow>
          <SettingRow
            label="请求胶囊静止后自动淡出"
            description="鼠标在播放器内静止约 3.5 秒后降低胶囊不透明度，悬停时恢复。"
          >
            <Switch
              checked={display.autoHidePill}
              ariaLabel="胶囊静止自动淡出"
              testId="sf-style-auto-hide-pill"
              onChange={(autoHidePill) => patchDisplay({ autoHidePill })}
            />
          </SettingRow>
          <SettingRow
            label="字幕就绪后默认展开侧边栏"
            description="适合精听学习场景；默认关闭以保持宽屏观影。"
          >
            <Switch
              checked={display.sidebarOpenByDefault}
              ariaLabel="默认展开侧边字幕栏"
              onChange={(sidebarOpenByDefault) => patchDisplay({ sidebarOpenByDefault })}
            />
          </SettingRow>
          <SettingRow
            label="侧边字幕栏自动跟随播放"
            description="手动滚动浏览其他段落时会自动暂停跟随，可点击「回到当前句」恢复。"
            bordered={false}
          >
            <Switch
              checked={display.sidebarAutoScroll}
              ariaLabel="侧边栏自动跟随播放"
              onChange={(sidebarAutoScroll) => patchDisplay({ sidebarAutoScroll })}
            />
          </SettingRow>
        </div>
      </SectionCard>
    </div>
  );
}
