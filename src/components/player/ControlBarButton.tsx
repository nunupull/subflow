import type React from 'react';
import { useState } from 'react';
import { Sparkles, Subtitles } from 'lucide-react';
import type { SubtitleJobState } from '@/shared/types';
import { CONTROL_BAR_COPY } from './copy';

export interface ControlBarButtonProps {
  jobState: SubtitleJobState;
  subtitlesVisible: boolean;
  popoverOpen: boolean;
  variant: 'inline' | 'floating';
  isUserActive: boolean;
  onClick: () => void;
  onQuickToggle: () => void;
}

export function ControlBarButton(props: ControlBarButtonProps): React.ReactElement {
  const {
    jobState,
    subtitlesVisible,
    popoverOpen,
    variant,
    isUserActive,
    onClick,
    onQuickToggle,
  } = props;
  const [hovered, setHovered] = useState(false);
  const { uiPhase, mode, cached } = jobState;

  const isLoading =
    uiPhase === 'fetching_source' ||
    uiPhase === 'queued_transcribing' ||
    uiPhase === 'segmenting_translating';
  const isStreaming =
    mode === 'stream' && (uiPhase === 'queued_transcribing' || uiPhase === 'partial_ready');
  const isActive =
    (uiPhase === 'ready' || uiPhase === 'partial_ready') && subtitlesVisible;
  const isPaused = uiPhase === 'paused_or_hidden' || ((uiPhase === 'ready' || uiPhase === 'partial_ready') && !subtitlesVisible);
  const isError = uiPhase === 'error';
  const isAwaiting = uiPhase === 'awaiting_permission';

  let title: string = CONTROL_BAR_COPY.idle;
  if (isError) title = CONTROL_BAR_COPY.error;
  else if (isAwaiting) title = CONTROL_BAR_COPY.awaiting;
  else if (isStreaming) title = CONTROL_BAR_COPY.streaming;
  else if (isLoading) title = CONTROL_BAR_COPY.loading;
  else if (isPaused) title = CONTROL_BAR_COPY.paused;
  else if (isActive) title = cached ? CONTROL_BAR_COPY.readyCached : CONTROL_BAR_COPY.ready;

  let dotColor: string | null = null;
  if (isError) dotColor = '#F87171';
  else if (isAwaiting) dotColor = '#FBBF24';
  else if (isStreaming || (isActive && cached) || (uiPhase === 'idle' && cached)) {
    dotColor = '#34D399';
  } else if (isLoading || isActive) {
    dotColor = '#818CF8';
  }

  const iconColor = isError
    ? '#FCA5A5'
    : isActive || popoverOpen
      ? '#A5B4FC'
      : isLoading || isAwaiting
        ? '#C7D2FE'
        : '#F5F6FA';

  const isInline = variant === 'inline';

  return (
    <button
      type="button"
      data-testid="sf-control-btn"
      data-variant={variant}
      data-phase={uiPhase}
      title={title}
      aria-label={title}
      aria-expanded={popoverOpen}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onQuickToggle();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      style={
        isInline
          ? {
              position: 'relative',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '40px',
              height: '36px',
              padding: '0px',
              margin: '0px',
              border: 'none',
              borderRadius: '8px',
              backgroundColor:
                hovered || popoverOpen ? 'rgba(255, 255, 255, 0.12)' : 'transparent',
              color: iconColor,
              opacity: isPaused && !hovered && !popoverOpen ? 0.58 : 0.96,
              cursor: 'pointer',
              outline: 'none',
              verticalAlign: 'middle',
              transition: 'background-color 180ms ease-out, color 180ms ease-out, opacity 180ms ease-out',
            }
          : {
              position: 'absolute',
              right: '16px',
              bottom: '56px',
              zIndex: 20,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '34px',
              height: '34px',
              padding: '0px',
              borderRadius: '9999px',
              border: `1px solid ${
                popoverOpen || hovered
                  ? 'rgba(255, 255, 255, 0.24)'
                  : 'rgba(255, 255, 255, 0.12)'
              }`,
              backgroundColor: 'rgba(20, 21, 26, 0.84)',
              backdropFilter: 'blur(12px)',
              WebkitBackdropFilter: 'blur(12px)',
              boxShadow: '0 4px 14px rgba(0, 0, 0, 0.36)',
              color: iconColor,
              opacity: hovered || popoverOpen || isUserActive || isError ? 1 : 0.28,
              cursor: 'pointer',
              pointerEvents: 'auto',
              outline: 'none',
              transition: 'opacity 180ms ease-out, border-color 180ms ease-out',
            }
      }
    >
      <span
        style={{
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '20px',
          height: '20px',
        }}
      >
        <Subtitles size={18} strokeWidth={1.9} />
        <Sparkles
          size={9}
          strokeWidth={2.4}
          style={{
            position: 'absolute',
            top: '-2px',
            right: '-3px',
            color: isActive || isLoading ? '#818CF8' : '#E2E4F0',
          }}
        />
      </span>

      {dotColor && (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            bottom: isInline ? '5px' : '4px',
            right: isInline ? '7px' : '4px',
            width: '6px',
            height: '6px',
            borderRadius: '9999px',
            backgroundColor: dotColor,
            boxShadow: '0 0 0 1.5px rgba(12, 13, 18, 0.9)',
          }}
        />
      )}
    </button>
  );
}
