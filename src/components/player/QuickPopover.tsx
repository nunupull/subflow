import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpDown,
  Download,
  Loader2,
  Minus,
  PanelRight,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Settings,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import {
  BLURAY_THEME_PALETTES,
  DEFAULT_SETTINGS,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  formatTrackLabel,
  normalizeLanguageCode,
} from '@/shared/constants';
import { AiRefineControlCard } from '@/components/refine/AiRefineControlCard';
import type {
  BilingualDisplayMode,
  BlurayTheme,
  CinemaFontStyle,
  DeepPartial,
  ExtensionSettings,
  SubtitleDisplayPreset,
  SubtitleExportFormat,
  SubtitleJobState,
  TrackSummary,
} from '@/shared/types';
import { PHASE_LABELS, POPOVER_COPY, formatEta, formatPercent } from './copy';
import type { PlayerLocalPrefs } from './runtime';

export interface QuickPopoverProps {
  open: boolean;
  jobState: SubtitleJobState;
  settings: ExtensionSettings;
  localPrefs: PlayerLocalPrefs;
  sidebarOpen: boolean;
  isLoopingCue: boolean;
  isControlBarVisible: boolean;
  hasInlineControlSlot: boolean;
  onClose: () => void;
  onUpdateSettings: (patch: DeepPartial<ExtensionSettings>) => void;
  onUpdateLocalPrefs: (patch: Partial<PlayerLocalPrefs>) => void;
  onRequestSubtitle: (forceMode?: 'auto' | 'native' | 'stream' | 'batch') => void;
  onStopSubtitle: () => void;
  onSwitchTrack: (baseKey: string) => void;
  onRegenerate: () => void;
  onRetryFailedTranslations: () => void;
  onToggleLoopCue: () => void;
  onAdjustOffset: (deltaMs: number) => void;
  onResetOffset: () => void;
  onToggleSidebar: () => void;
  onExport: (format: SubtitleExportFormat) => void;
  onResetPosition: () => void;
  onOpenOptions: () => void;
}

const EXPORT_FORMATS: readonly SubtitleExportFormat[] = [
  'srt',
  'vtt',
  'ass',
  'md',
  'txt',
  'aisub-json',
];

function ToggleSwitch(props: {
  checked: boolean;
  onChange: (next: boolean) => void;
  testId?: string;
  ariaLabel: string;
}): React.ReactElement {
  const { checked, onChange, testId, ariaLabel } = props;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        width: '34px',
        height: '18px',
        padding: '0px',
        borderRadius: '9999px',
        border: 'none',
        backgroundColor: checked ? '#6366F1' : 'rgba(255, 255, 255, 0.18)',
        cursor: 'pointer',
        flexShrink: 0,
        transition: 'background-color 180ms ease-out',
      }}
    >
      <span
        style={{
          position: 'absolute',
          left: checked ? '18px' : '2px',
          width: '14px',
          height: '14px',
          borderRadius: '9999px',
          backgroundColor: '#FFFFFF',
          boxShadow: '0 1px 3px rgba(0,0,0,0.35)',
          transition: 'left 180ms ease-out',
        }}
      />
    </button>
  );
}

export function QuickPopover(props: QuickPopoverProps): React.ReactElement | null {
  const {
    open,
    jobState,
    settings,
    localPrefs,
    sidebarOpen,
    isLoopingCue,
    isControlBarVisible,
    hasInlineControlSlot,
    onClose,
    onUpdateSettings,
    onUpdateLocalPrefs,
    onRequestSubtitle,
    onStopSubtitle,
    onSwitchTrack,
    onRegenerate,
    onRetryFailedTranslations,
    onToggleLoopCue,
    onAdjustOffset,
    onResetOffset,
    onToggleSidebar,
    onExport,
    onResetPosition,
    onOpenOptions,
  } = props;

  const [exportOpen, setExportOpen] = useState(false);
  const lastOpacityRef = useRef<number>(
    settings.display.backgroundOpacity > 0.05 ? settings.display.backgroundOpacity : 0.72,
  );

  if (settings.display.backgroundOpacity > 0.05) {
    lastOpacityRef.current = settings.display.backgroundOpacity;
  }

  useEffect(() => {
    if (!open) {
      setExportOpen(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, open]);

  if (!open) return null;

  const { display } = settings;
  const { uiPhase, mode, cached, availableTracks, activeTrackBaseKey, failedTranslations } =
    jobState;

  const isBilingual =
    display.mode === 'bilingual-trans-top' || display.mode === 'bilingual-orig-top';
  const isTransTop = display.mode !== 'bilingual-orig-top';

  const activePreset: 'bluray' | 'capsule' | 'outline' | 'external-bar' =
    display.preset === 'external-bar'
      ? 'external-bar'
      : display.preset === 'bluray'
        ? 'bluray'
        : display.preset === 'outline' || display.backgroundOpacity <= 0.02
          ? 'outline'
          : 'capsule';

  const isStreamCapturing =
    mode === 'stream' && (uiPhase === 'queued_transcribing' || uiPhase === 'partial_ready');
  const isRunning =
    uiPhase === 'fetching_source' ||
    uiPhase === 'queued_transcribing' ||
    uiPhase === 'segmenting_translating' ||
    uiPhase === 'partial_ready';
  const hasDeterminateProgress =
    !isStreamCapturing && jobState.progress !== undefined && jobState.progress > 0;
  const progressPctText =
    !isStreamCapturing && jobState.progress !== undefined
      ? formatPercent(jobState.progress)
      : null;
  const etaText = formatEta(jobState.etaSeconds);
  const runningStageLabel =
    jobState.message?.trim() ||
    (uiPhase === 'partial_ready' && !isStreamCapturing
      ? POPOVER_COPY.generatingPartialStatus
      : PHASE_LABELS[uiPhase]);

  const aiTrack =
    availableTracks.find((t) => !t.isNativeBaseline && t.segmentMode === 'llm') ??
    availableTracks.find((t) => !t.isNativeBaseline);
  const rawTrack = availableTracks.find(
    (t) => t.isNativeBaseline || t.segmentMode === 'native',
  );
  const hasMultipleTracks = availableTracks.length > 0;
  const canExport = Boolean(activeTrackBaseKey || availableTracks.length > 0);

  const setSimpleMode = (kind: 'bilingual' | 'translated' | 'original') => {
    let next: BilingualDisplayMode;
    if (kind === 'bilingual') {
      next = isTransTop ? 'bilingual-trans-top' : 'bilingual-orig-top';
    } else if (kind === 'translated') {
      next = 'translation-only';
    } else {
      next = 'original-only';
    }
    onUpdateSettings({ display: { mode: next } });
  };

  const toggleOrder = () => {
    const next: BilingualDisplayMode = isTransTop
      ? 'bilingual-orig-top'
      : 'bilingual-trans-top';
    onUpdateSettings({ display: { mode: next } });
  };

  const handleFontSizeChange = (nextPrimary: number) => {
    const ratio =
      display.primaryFontSizePx > 0
        ? display.secondaryFontSizePx / display.primaryFontSizePx
        : 0.74;
    const nextSecondary = Math.max(12, Math.min(30, Math.round(nextPrimary * ratio)));
    onUpdateSettings({
      display: {
        primaryFontSizePx: nextPrimary,
        secondaryFontSizePx: nextSecondary,
      },
    });
  };

  const setPreset = (preset: SubtitleDisplayPreset) => {
    if (preset === 'bluray') {
      onUpdateSettings({
        display: {
          preset: 'bluray',
          textShadow: true,
        },
      });
    } else if (preset === 'capsule') {
      onUpdateSettings({
        display: {
          preset: 'capsule',
          backgroundOpacity: lastOpacityRef.current || 0.72,
          textShadow: true,
        },
      });
    } else if (preset === 'outline') {
      onUpdateSettings({
        display: {
          preset: 'outline',
          backgroundOpacity: 0,
          textShadow: true,
        },
      });
    } else if (preset === 'external-bar') {
      onUpdateSettings({
        display: {
          preset: 'external-bar',
          textShadow: true,
        },
      });
    }
  };

  const bottomOffset = hasInlineControlSlot
    ? isControlBarVisible
      ? '60px'
      : '20px'
    : '98px';

  const getTrackTestId = (track: TrackSummary): string | undefined => {
    if (aiTrack && track.baseKey === aiTrack.baseKey) return 'sf-track-ai';
    if (rawTrack && track.baseKey === rawTrack.baseKey) return 'sf-track-original';
    return undefined;
  };

  const offsetSeconds = (display.offsetMs || 0) / 1000;
  const formattedOffset = `${offsetSeconds > 0 ? '+' : ''}${offsetSeconds.toFixed(2)}s`;

  const effectiveBlur = display.blurTranslation || localPrefs.blurTranslation;
  const effectiveHoverPause = display.hoverPause || localPrefs.hoverPause;

  const normalizedSourceLang = (() => {
    const raw = settings.translation.sourceLang || 'auto';
    if (SOURCE_LANGUAGES.some((l) => l.code === raw)) return raw;
    const norm = normalizeLanguageCode(raw);
    return SOURCE_LANGUAGES.some((l) => l.code === norm) ? norm : 'auto';
  })();

  const normalizedTargetLang = (() => {
    const raw = settings.translation.targetLang || 'zh-CN';
    if (TARGET_LANGUAGES.some((l) => l.code === raw)) return raw;
    const norm = normalizeLanguageCode(raw);
    return TARGET_LANGUAGES.some((l) => l.code === norm) ? norm : 'zh-CN';
  })();

  return (
    <div
      data-testid="sf-quick-popover"
      role="dialog"
      aria-label={POPOVER_COPY.title}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        right: '16px',
        bottom: bottomOffset,
        width: 'min(302px, calc(100% - 32px))',
        maxHeight: 'min(480px, calc(100% - 76px))',
        overflowY: 'auto',
        padding: '12px',
        borderRadius: '12px',
        backgroundColor: 'rgba(16, 17, 22, 0.94)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        border: '1px solid rgba(255, 255, 255, 0.12)',
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.56)',
        color: '#F5F6FA',
        fontSize: '12px',
        pointerEvents: 'auto',
        zIndex: 40,
      }}
      className="sf-scroll"
    >
      {/* 头部：标题 + 状态徽章 + 主开关 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          paddingBottom: '10px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.07)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
          <Sparkles size={14} style={{ color: '#818CF8', flexShrink: 0 }} />
          <span style={{ fontSize: '13px', fontWeight: 600, color: '#F5F6FA' }}>
            {POPOVER_COPY.title}
          </span>
          <span
            style={{
              padding: '1px 6px',
              borderRadius: '9999px',
              backgroundColor:
                uiPhase === 'error'
                  ? 'rgba(248, 113, 113, 0.15)'
                  : cached
                    ? 'rgba(52, 211, 153, 0.14)'
                    : 'rgba(255, 255, 255, 0.08)',
              color:
                uiPhase === 'error'
                  ? '#FCA5A5'
                  : cached
                    ? '#34D399'
                    : 'rgba(245, 246, 250, 0.72)',
              fontSize: '11px',
              whiteSpace: 'nowrap',
            }}
          >
            {cached && uiPhase === 'ready'
              ? POPOVER_COPY.cachedTag
              : uiPhase === 'partial_ready' && progressPctText
                ? `${PHASE_LABELS[uiPhase]} · ${progressPctText}`
                : PHASE_LABELS[uiPhase]}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <ToggleSwitch
            checked={display.visible && uiPhase !== 'paused_or_hidden'}
            testId="sf-toggle-enabled"
            ariaLabel={POPOVER_COPY.enableSwitch}
            onChange={(next) => onUpdateSettings({ display: { visible: next } })}
          />
          <button
            type="button"
            aria-label={POPOVER_COPY.closeAriaLabel}
            onClick={onClose}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '22px',
              height: '22px',
              borderRadius: '6px',
              border: 'none',
              backgroundColor: 'transparent',
              color: 'rgba(245, 246, 250, 0.56)',
              cursor: 'pointer',
              padding: '0px',
            }}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* 未开启或后台生成进行中时的顶部实时状态栏与主操作 */}
      {(uiPhase === 'idle' || uiPhase === 'error' || isRunning) && (
        <div
          style={{
            marginTop: '10px',
          }}
        >
          {isRunning ? (
            <div
              data-testid="sf-popover-running-bar"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '7px',
                padding: '8px 10px',
                borderRadius: '8px',
                border: '1px solid rgba(129, 140, 248, 0.24)',
                backgroundColor: 'rgba(129, 140, 248, 0.08)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {isStreamCapturing ? (
                    <span
                      className="sf-live-dot"
                      style={{
                        width: '7px',
                        height: '7px',
                        borderRadius: '9999px',
                        backgroundColor: '#34D399',
                        flexShrink: 0,
                      }}
                    />
                  ) : (
                    <Loader2
                      size={12}
                      strokeWidth={2.2}
                      className="sf-spin"
                      style={{ color: '#818CF8', flexShrink: 0 }}
                    />
                  )}
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      minWidth: 0,
                    }}
                  >
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 500,
                        lineHeight: '15px',
                        color: '#E2E4F0',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {runningStageLabel}
                    </span>
                    {(progressPctText || etaText) && (
                      <span
                        style={{
                          fontSize: '11px',
                          lineHeight: '14px',
                          color: 'rgba(245, 246, 250, 0.6)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {[progressPctText, etaText].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="sf-popover-stop-btn"
                  title={
                    isStreamCapturing
                      ? POPOVER_COPY.stopCapture
                      : POPOVER_COPY.stopGeneratingTitle
                  }
                  onClick={onStopSubtitle}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '4px',
                    height: '26px',
                    padding: '0 9px',
                    borderRadius: '6px',
                    border: '1px solid rgba(248, 113, 113, 0.34)',
                    backgroundColor: 'rgba(248, 113, 113, 0.16)',
                    color: '#FCA5A5',
                    fontSize: '11px',
                    fontWeight: 500,
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                    flexShrink: 0,
                  }}
                >
                  <Square size={10} />
                  <span>{POPOVER_COPY.stopGenerating}</span>
                </button>
              </div>

              {/* 实时进度条 */}
              <div
                role="progressbar"
                aria-label={runningStageLabel}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={
                  hasDeterminateProgress && jobState.progress !== undefined
                    ? Math.round(Math.max(0, Math.min(1, jobState.progress)) * 100)
                    : undefined
                }
                style={{
                  position: 'relative',
                  width: '100%',
                  height: '5px',
                  borderRadius: '9999px',
                  backgroundColor: 'rgba(255, 255, 255, 0.1)',
                  overflow: 'hidden',
                }}
              >
                {hasDeterminateProgress ? (
                  <div
                    style={{
                      height: '100%',
                      width: formatPercent(Math.max(0.04, jobState.progress ?? 0)),
                      borderRadius: '9999px',
                      backgroundColor: '#818CF8',
                      transition: 'width 200ms ease-out',
                    }}
                  />
                ) : (
                  <div
                    className={isStreamCapturing ? 'sf-pulse' : 'sf-indeterminate'}
                    style={{
                      height: '100%',
                      width: isStreamCapturing ? '100%' : '40%',
                      borderRadius: '9999px',
                      backgroundColor: isStreamCapturing ? '#34D399' : '#818CF8',
                    }}
                  />
                )}
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                onClick={() => onRequestSubtitle('auto')}
                style={{
                  flex: 1,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '5px',
                  height: '30px',
                  borderRadius: '8px',
                  border: 'none',
                  backgroundColor: '#6366F1',
                  color: '#FFFFFF',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                <Sparkles size={12} />
                <span>{POPOVER_COPY.requestNow}</span>
              </button>
              <button
                type="button"
                title={POPOVER_COPY.requestStream}
                onClick={() => onRequestSubtitle('stream')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '4px',
                  height: '30px',
                  padding: '0 9px',
                  borderRadius: '8px',
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  backgroundColor: 'rgba(255, 255, 255, 0.06)',
                  color: 'rgba(245, 246, 250, 0.86)',
                  fontSize: '12px',
                  cursor: 'pointer',
                }}
              >
                <Radio size={12} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* 显示模式 Segmented + 上下序 */}
      <div style={{ marginTop: '12px' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '6px',
            fontSize: '11px',
            color: 'rgba(245, 246, 250, 0.56)',
          }}
        >
          <span>{POPOVER_COPY.displayModeLabel}</span>
          {isBilingual && (
            <button
              type="button"
              onClick={toggleOrder}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                border: 'none',
                backgroundColor: 'transparent',
                color: '#A5B4FC',
                fontSize: '11px',
                cursor: 'pointer',
                padding: '0px',
              }}
            >
              <ArrowUpDown size={11} />
              <span>
                {isTransTop
                  ? POPOVER_COPY.orderOptions.translationTop
                  : POPOVER_COPY.orderOptions.originalTop}
              </span>
            </button>
          )}
        </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: '2px',
            padding: '2px',
            borderRadius: '8px',
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
          }}
        >
          {(
            [
              {
                key: 'bilingual',
                label: POPOVER_COPY.modeButtons.bilingual,
                active: isBilingual,
                testId: 'sf-mode-bilingual',
              },
              {
                key: 'translated',
                label: POPOVER_COPY.modeButtons.translated,
                active: display.mode === 'translation-only',
                testId: 'sf-mode-translated',
              },
              {
                key: 'original',
                label: POPOVER_COPY.modeButtons.original,
                active: display.mode === 'original-only',
                testId: 'sf-mode-original',
              },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              data-testid={item.testId}
              aria-pressed={item.active}
              onClick={() => setSimpleMode(item.key)}
              style={{
                height: '26px',
                borderRadius: '6px',
                border: 'none',
                backgroundColor: item.active ? 'rgba(255, 255, 255, 0.14)' : 'transparent',
                color: item.active ? '#F5F6FA' : 'rgba(245, 246, 250, 0.64)',
                fontSize: '12px',
                fontWeight: item.active ? 500 : 400,
                cursor: 'pointer',
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* 34+ 语言双药丸选择器 + AI 专家 / 启用 AI 精翻 Pro 三行控制卡 */}
      <div
        style={{
          marginTop: '12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '7px',
        }}
      >
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
            alignItems: 'center',
            gap: '5px',
          }}
        >
          <div
            style={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              height: '30px',
              borderRadius: '9px',
              backgroundColor: '#202024',
              border: '1px solid rgba(255, 255, 255, 0.09)',
            }}
          >
            <select
              data-testid="sf-popover-source-lang"
              aria-label={POPOVER_COPY.sourceLangLabel}
              value={normalizedSourceLang}
              onChange={(e) =>
                onUpdateSettings({ translation: { sourceLang: e.target.value } })
              }
              style={{
                width: '100%',
                height: '100%',
                appearance: 'none',
                WebkitAppearance: 'none',
                backgroundColor: 'transparent',
                border: 'none',
                outline: 'none',
                color: '#F4F4F6',
                fontSize: '12px',
                fontWeight: 500,
                padding: '0 22px 0 9px',
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              {SOURCE_LANGUAGES.map((lang) => (
                <option
                  key={lang.code}
                  value={lang.code}
                  style={{ backgroundColor: '#1E1E24', color: '#F4F4F6' }}
                >
                  {lang.label}
                </option>
              ))}
            </select>
            <svg
              width="10"
              height="10"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
              style={{
                position: 'absolute',
                right: '8px',
                top: '50%',
                transform: 'translateY(-50%)',
                pointerEvents: 'none',
              }}
            >
              <path d="M2.6 4.4L6 8L9.4 4.4" fill="#8F8F99" />
            </svg>
          </div>

          <ArrowRight
            size={12}
            style={{ color: 'rgba(245, 246, 250, 0.42)', flexShrink: 0 }}
          />

          <div
            style={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              height: '30px',
              borderRadius: '9px',
              backgroundColor: '#202024',
              border: '1px solid rgba(255, 255, 255, 0.09)',
            }}
          >
            <select
              data-testid="sf-popover-target-lang"
              aria-label={POPOVER_COPY.targetLangLabel}
              value={normalizedTargetLang}
              onChange={(e) =>
                onUpdateSettings({ translation: { targetLang: e.target.value } })
              }
              style={{
                width: '100%',
                height: '100%',
                appearance: 'none',
                WebkitAppearance: 'none',
                backgroundColor: 'transparent',
                border: 'none',
                outline: 'none',
                color: '#F4F4F6',
                fontSize: '12px',
                fontWeight: 500,
                padding: '0 22px 0 9px',
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              {TARGET_LANGUAGES.map((lang) => (
                <option
                  key={lang.code}
                  value={lang.code}
                  style={{ backgroundColor: '#1E1E24', color: '#F4F4F6' }}
                >
                  {lang.label}
                </option>
              ))}
            </select>
            <svg
              width="10"
              height="10"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
              style={{
                position: 'absolute',
                right: '8px',
                top: '50%',
                transform: 'translateY(-50%)',
                pointerEvents: 'none',
              }}
            >
              <path d="M2.6 4.4L6 8L9.4 4.4" fill="#8F8F99" />
            </svg>
          </div>
        </div>

        <AiRefineControlCard
          settings={settings}
          onUpdateSettings={onUpdateSettings}
          resolvedExpertBadge={jobState.resolvedExpertBadge}
          termCount={jobState.refineTermCount}
          compact
        />
      </div>

      {/* 字幕轨道切换 + 重新生成 + 补译 */}
      <div style={{ marginTop: '12px' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '6px',
            fontSize: '11px',
            color: 'rgba(245, 246, 250, 0.56)',
          }}
        >
          <span>{POPOVER_COPY.trackSourceLabel}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {failedTranslations > 0 && (
              <button
                type="button"
                onClick={onRetryFailedTranslations}
                style={{
                  border: 'none',
                  backgroundColor: 'transparent',
                  color: '#FBBF24',
                  fontSize: '11px',
                  cursor: 'pointer',
                  padding: '0px',
                }}
              >
                {POPOVER_COPY.retryTranslations} ({failedTranslations})
              </button>
            )}
            <button
              type="button"
              data-testid="sf-btn-regenerate"
              title={POPOVER_COPY.regenerateTitle}
              onClick={onRegenerate}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                border: 'none',
                backgroundColor: 'transparent',
                color: 'rgba(245, 246, 250, 0.72)',
                fontSize: '11px',
                cursor: 'pointer',
                padding: '0px',
              }}
            >
              <RefreshCw size={11} />
              <span>{POPOVER_COPY.regenerate}</span>
            </button>
          </div>
        </div>
        {hasMultipleTracks ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {availableTracks.map((track) => {
              const active = track.baseKey === activeTrackBaseKey;
              const label = track.label || formatTrackLabel(track.origin, track.segmentMode);
              return (
                <button
                  key={track.baseKey}
                  type="button"
                  data-testid={getTrackTestId(track)}
                  onClick={() => onSwitchTrack(track.baseKey)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '6px',
                    width: '100%',
                    padding: '6px 8px',
                    borderRadius: '7px',
                    border: active
                      ? '1px solid rgba(129, 140, 248, 0.4)'
                      : '1px solid rgba(255, 255, 255, 0.06)',
                    backgroundColor: active
                      ? 'rgba(129, 140, 248, 0.14)'
                      : 'rgba(255, 255, 255, 0.04)',
                    color: active ? '#F5F6FA' : 'rgba(245, 246, 250, 0.74)',
                    fontSize: '12px',
                    textAlign: 'left',
                    cursor: 'pointer',
                  }}
                >
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {label}
                  </span>
                  <span
                    style={{
                      fontSize: '11px',
                      color: 'rgba(245, 246, 250, 0.48)',
                      fontVariantNumeric: 'tabular-nums',
                      flexShrink: 0,
                    }}
                  >
                    {track.cueCount}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div
            style={{
              padding: '6px 8px',
              borderRadius: '7px',
              backgroundColor: 'rgba(255, 255, 255, 0.03)',
              color: 'rgba(245, 246, 250, 0.44)',
              fontSize: '11px',
            }}
          >
            {POPOVER_COPY.trackEmpty}
          </div>
        )}
      </div>

      {/* 快捷样式与精听工具 */}
      <div
        style={{
          marginTop: '12px',
          paddingTop: '10px',
          borderTop: '1px solid rgba(255, 255, 255, 0.07)',
          display: 'flex',
          flexDirection: 'column',
          gap: '9px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '11px',
            color: 'rgba(245, 246, 250, 0.56)',
          }}
        >
          <span>{POPOVER_COPY.styleSectionLabel}</span>
          <button
            type="button"
            onClick={() => {
              onUpdateSettings({
                display: {
                  positionXPercent: DEFAULT_SETTINGS.display.positionXPercent ?? 50,
                  positionYPercent: DEFAULT_SETTINGS.display.positionYPercent,
                },
              });
              onResetPosition();
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '3px',
              border: 'none',
              backgroundColor: 'transparent',
              color: 'rgba(245, 246, 250, 0.64)',
              fontSize: '11px',
              cursor: 'pointer',
              padding: '0px',
            }}
          >
            <RotateCcw size={10} />
            <span>{POPOVER_COPY.resetPosition}</span>
          </button>
        </div>

        {/* 4 套视觉预设：蓝光特效 / 沉浸胶囊 / 影院描边 / 外置底栏 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: '2px',
            padding: '2px',
            borderRadius: '8px',
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
          }}
        >
          {(
            [
              {
                key: 'bluray',
                label: POPOVER_COPY.presets.bluray,
                testId: 'sf-preset-bluray',
              },
              {
                key: 'capsule',
                label: POPOVER_COPY.presets.capsule,
                testId: 'sf-preset-capsule',
              },
              {
                key: 'outline',
                label: POPOVER_COPY.presets.outline,
                testId: 'sf-preset-outline',
              },
              {
                key: 'external-bar',
                label: POPOVER_COPY.presets['external-bar'],
                testId: 'sf-preset-external-bar',
              },
            ] as const
          ).map((item) => {
            const active = activePreset === item.key;
            return (
              <button
                key={item.key}
                type="button"
                data-testid={item.testId}
                aria-pressed={active}
                onClick={() => setPreset(item.key)}
                style={{
                  height: '25px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: active
                    ? item.key === 'bluray'
                      ? 'rgba(245, 196, 94, 0.18)'
                      : 'rgba(255, 255, 255, 0.14)'
                    : 'transparent',
                  color: active
                    ? item.key === 'bluray'
                      ? '#FDE68A'
                      : '#F5F6FA'
                    : 'rgba(245, 246, 250, 0.62)',
                  fontSize: '11px',
                  fontWeight: active ? 600 : 400,
                  cursor: 'pointer',
                  padding: '0 2px',
                  whiteSpace: 'nowrap',
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* 蓝光特效专属主题快选与影院字型切换 */}
        {activePreset === 'bluray' && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              padding: '7px 8px',
              borderRadius: '8px',
              backgroundColor: 'rgba(255, 255, 255, 0.04)',
              border: '1px solid rgba(245, 196, 94, 0.16)',
            }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '4px' }}>
              {(
                [
                  {
                    key: 'classic-gold' as BlurayTheme,
                    label: POPOVER_COPY.blurayThemes['classic-gold'],
                    dot: BLURAY_THEME_PALETTES['classic-gold'].secondaryColor,
                    testId: 'sf-bluray-theme-classic-gold',
                  },
                  {
                    key: 'imax-ice' as BlurayTheme,
                    label: POPOVER_COPY.blurayThemes['imax-ice'],
                    dot: BLURAY_THEME_PALETTES['imax-ice'].secondaryColor,
                    testId: 'sf-bluray-theme-imax-ice',
                  },
                  {
                    key: 'uhd-pure' as BlurayTheme,
                    label: POPOVER_COPY.blurayThemes['uhd-pure'],
                    dot: BLURAY_THEME_PALETTES['uhd-pure'].secondaryColor,
                    testId: 'sf-bluray-theme-uhd-pure',
                  },
                ] as const
              ).map((t) => {
                const activeTheme = (display.blurayTheme ?? 'classic-gold') === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    data-testid={t.testId}
                    aria-pressed={activeTheme}
                    onClick={() =>
                      onUpdateSettings({
                        display: { preset: 'bluray', blurayTheme: t.key },
                      })
                    }
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '4px',
                      height: '24px',
                      padding: '0 4px',
                      borderRadius: '6px',
                      border: activeTheme
                        ? '1px solid rgba(245, 196, 94, 0.45)'
                        : '1px solid rgba(255, 255, 255, 0.08)',
                      backgroundColor: activeTheme
                        ? 'rgba(245, 196, 94, 0.14)'
                        : 'rgba(255, 255, 255, 0.04)',
                      color: activeTheme ? '#F8FAFC' : 'rgba(245, 246, 250, 0.68)',
                      fontSize: '10.5px',
                      fontWeight: activeTheme ? 600 : 400,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: '6px',
                        height: '6px',
                        borderRadius: '9999px',
                        backgroundColor: t.dot,
                        flexShrink: 0,
                      }}
                    />
                    <span>{t.label}</span>
                  </button>
                );
              })}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                fontSize: '11px',
                color: 'rgba(245, 246, 250, 0.68)',
              }}
            >
              <span>{POPOVER_COPY.cinemaFontLabel}</span>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '2px',
                  padding: '2px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(255, 255, 255, 0.06)',
                }}
              >
                {(
                  [
                    {
                      key: 'sans' as CinemaFontStyle,
                      label: POPOVER_COPY.cinemaFonts.sans,
                      testId: 'sf-bluray-font-sans',
                    },
                    {
                      key: 'serif' as CinemaFontStyle,
                      label: POPOVER_COPY.cinemaFonts.serif,
                      testId: 'sf-bluray-font-serif',
                    },
                  ] as const
                ).map((f) => {
                  const activeFont = (display.cinemaFontStyle ?? 'sans') === f.key;
                  return (
                    <button
                      key={f.key}
                      type="button"
                      data-testid={f.testId}
                      aria-pressed={activeFont}
                      onClick={() =>
                        onUpdateSettings({
                          display: { cinemaFontStyle: f.key },
                        })
                      }
                      style={{
                        height: '20px',
                        padding: '0 8px',
                        borderRadius: '4px',
                        border: 'none',
                        backgroundColor: activeFont
                          ? 'rgba(255, 255, 255, 0.16)'
                          : 'transparent',
                        color: activeFont ? '#F8FAFC' : 'rgba(245, 246, 250, 0.6)',
                        fontSize: '11px',
                        fontWeight: activeFont ? 600 : 400,
                        cursor: 'pointer',
                      }}
                    >
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* 字号滑块 */}
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span style={{ width: '56px', flexShrink: 0 }}>{POPOVER_COPY.fontScaleLabel}</span>
          <input
            type="range"
            min={14}
            max={36}
            step={1}
            value={display.primaryFontSizePx}
            onChange={(e) => handleFontSizeChange(Number(e.target.value))}
            className="sf-range"
            style={{ flex: 1 }}
          />
          <span
            style={{
              width: '34px',
              textAlign: 'right',
              fontSize: '11px',
              color: 'rgba(245, 246, 250, 0.56)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {display.primaryFontSizePx}px
          </span>
        </label>

        {/* 背景透明度滑块（仅沉浸胶囊显示） */}
        {activePreset === 'capsule' && (
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              fontSize: '12px',
              color: 'rgba(245, 246, 250, 0.78)',
            }}
          >
            <span style={{ width: '56px', flexShrink: 0 }}>透明度</span>
            <input
              type="range"
              min={10}
              max={95}
              step={5}
              value={Math.round(display.backgroundOpacity * 100)}
              onChange={(e) =>
                onUpdateSettings({
                  display: {
                    preset: 'capsule',
                    backgroundOpacity: Number(e.target.value) / 100,
                  },
                })
              }
              className="sf-range"
              style={{ flex: 1 }}
            />
            <span
              style={{
                width: '34px',
                textAlign: 'right',
                fontSize: '11px',
                color: 'rgba(245, 246, 250, 0.56)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {Math.round(display.backgroundOpacity * 100)}%
            </span>
          </label>
        )}

        {/* 时间轴偏移微调步进器 (-0.25s / 0.00s / +0.25s) */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span>{POPOVER_COPY.offsetLabel}</span>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '3px',
              padding: '2px',
              borderRadius: '7px',
              backgroundColor: 'rgba(255, 255, 255, 0.06)',
            }}
          >
            <button
              type="button"
              data-testid="sf-offset-minus"
              aria-label={POPOVER_COPY.offsetMinus}
              onClick={() => onAdjustOffset(-250)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '2px',
                height: '22px',
                padding: '0 6px',
                borderRadius: '5px',
                border: 'none',
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                color: '#F5F6FA',
                fontSize: '11px',
                cursor: 'pointer',
              }}
            >
              <Minus size={10} />
              <span>0.25s</span>
            </button>
            <button
              type="button"
              data-testid="sf-offset-reset"
              title={POPOVER_COPY.offsetResetTitle}
              onClick={onResetOffset}
              style={{
                height: '22px',
                minWidth: '46px',
                padding: '0 6px',
                borderRadius: '5px',
                border: 'none',
                backgroundColor:
                  (display.offsetMs || 0) !== 0 ? 'rgba(129, 140, 248, 0.18)' : 'transparent',
                color:
                  (display.offsetMs || 0) !== 0 ? '#C7D2FE' : 'rgba(245, 246, 250, 0.68)',
                fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                fontVariantNumeric: 'tabular-nums',
                fontSize: '11px',
                cursor: 'pointer',
              }}
            >
              {formattedOffset}
            </button>
            <button
              type="button"
              data-testid="sf-offset-plus"
              aria-label={POPOVER_COPY.offsetPlus}
              onClick={() => onAdjustOffset(250)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '2px',
                height: '22px',
                padding: '0 6px',
                borderRadius: '5px',
                border: 'none',
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                color: '#F5F6FA',
                fontSize: '11px',
                cursor: 'pointer',
              }}
            >
              <Plus size={10} />
              <span>0.25s</span>
            </button>
          </div>
        </div>

        {/* 单句 A-B 循环精听 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span>{POPOVER_COPY.loopCueLabel}</span>
          <ToggleSwitch
            checked={isLoopingCue}
            testId="sf-toggle-loop-cue"
            ariaLabel={POPOVER_COPY.loopCueLabel}
            onChange={() => onToggleLoopCue()}
          />
        </div>

        {/* 词级卡拉 OK 高亮 & 点击单词查词 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span>{POPOVER_COPY.karaokeLabel}</span>
          <ToggleSwitch
            checked={display.karaokeHighlight}
            testId="sf-toggle-karaoke"
            ariaLabel={POPOVER_COPY.karaokeLabel}
            onChange={(next) => onUpdateSettings({ display: { karaokeHighlight: next } })}
          />
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span>{POPOVER_COPY.wordLookupLabel}</span>
          <ToggleSwitch
            checked={display.interactiveWordLookup}
            testId="sf-toggle-word-lookup"
            ariaLabel={POPOVER_COPY.wordLookupLabel}
            onChange={(next) => onUpdateSettings({ display: { interactiveWordLookup: next } })}
          />
        </div>

        {/* 译文模糊与悬停自动暂停 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span>{POPOVER_COPY.blurTranslationLabel}</span>
          <ToggleSwitch
            checked={effectiveBlur}
            ariaLabel={POPOVER_COPY.blurTranslationLabel}
            onChange={(next) => {
              onUpdateLocalPrefs({ blurTranslation: next });
              onUpdateSettings({ display: { blurTranslation: next } });
            }}
          />
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.78)',
          }}
        >
          <span>{POPOVER_COPY.hoverPauseLabel}</span>
          <ToggleSwitch
            checked={effectiveHoverPause}
            ariaLabel={POPOVER_COPY.hoverPauseLabel}
            onChange={(next) => {
              onUpdateLocalPrefs({ hoverPause: next });
              onUpdateSettings({ display: { hoverPause: next } });
            }}
          />
        </div>
      </div>

      {/* 6 格式导出子菜单 */}
      {exportOpen && canExport && (
        <div
          data-testid="sf-export-menu"
          style={{
            marginTop: '10px',
            display: 'grid',
            gridTemplateColumns: 'repeat(2, 1fr)',
            gap: '5px',
            padding: '6px',
            borderRadius: '8px',
            backgroundColor: 'rgba(255, 255, 255, 0.05)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          {EXPORT_FORMATS.map((fmt) => (
            <button
              key={fmt}
              type="button"
              data-testid={`sf-export-${fmt}`}
              onClick={() => {
                onExport(fmt);
                setExportOpen(false);
              }}
              style={{
                height: '26px',
                borderRadius: '6px',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                backgroundColor: 'rgba(255, 255, 255, 0.05)',
                color: '#F5F6FA',
                fontSize: '11px',
                cursor: 'pointer',
              }}
            >
              {POPOVER_COPY.exportFormats[fmt]}
            </button>
          ))}
        </div>
      )}

      {/* 底部操作栏：侧边栏 / 导出 / 完整设置 */}
      <div
        style={{
          marginTop: '12px',
          paddingTop: '10px',
          borderTop: '1px solid rgba(255, 255, 255, 0.07)',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
        }}
      >
        <button
          type="button"
          data-testid="sf-btn-sidebar"
          onClick={() => {
            onToggleSidebar();
            onClose();
          }}
          style={{
            flex: 1,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '5px',
            height: '30px',
            borderRadius: '8px',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            backgroundColor: sidebarOpen
              ? 'rgba(129, 140, 248, 0.18)'
              : 'rgba(255, 255, 255, 0.06)',
            color: '#F5F6FA',
            fontSize: '12px',
            cursor: 'pointer',
          }}
        >
          <PanelRight size={13} />
          <span>{sidebarOpen ? POPOVER_COPY.closeSidebar : POPOVER_COPY.openSidebar}</span>
        </button>

        <button
          type="button"
          data-testid="sf-btn-export"
          disabled={!canExport}
          onClick={() => setExportOpen((prev) => !prev)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '4px',
            height: '30px',
            padding: '0 10px',
            borderRadius: '8px',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
            color: canExport ? '#F5F6FA' : 'rgba(245, 246, 250, 0.35)',
            fontSize: '12px',
            cursor: canExport ? 'pointer' : 'not-allowed',
          }}
        >
          <Download size={13} />
          <span>{POPOVER_COPY.exportLabel}</span>
        </button>

        <button
          type="button"
          data-testid="sf-btn-options"
          title={POPOVER_COPY.openSettings}
          aria-label={POPOVER_COPY.openSettings}
          onClick={() => {
            onOpenOptions();
            onClose();
          }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '30px',
            height: '30px',
            borderRadius: '8px',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
            color: '#F5F6FA',
            cursor: 'pointer',
            padding: '0px',
            flexShrink: 0,
          }}
        >
          <Settings size={13} />
        </button>
      </div>
    </div>
  );
}
