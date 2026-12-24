import type React from 'react';
import { ArrowUpRight, MonitorPlay, Radio, X } from 'lucide-react';
import { PERMISSION_BUBBLE_COPY } from './copy';

export interface PermissionBubbleProps {
  visible: boolean;
  isFullscreen: boolean;
  companionEnabled: boolean;
  onUseDisplayMedia: () => void;
  onOpenSettings: () => void;
  onCancel: () => void;
}

export function PermissionBubble(props: PermissionBubbleProps): React.ReactElement | null {
  const {
    visible,
    isFullscreen,
    companionEnabled,
    onUseDisplayMedia,
    onOpenSettings,
    onCancel,
  } = props;

  if (!visible) return null;

  return (
    <div
      data-testid="sf-permission-bubble"
      role="dialog"
      aria-label={
        isFullscreen ? PERMISSION_BUBBLE_COPY.fullscreenTitle : PERMISSION_BUBBLE_COPY.title
      }
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        top: '58px',
        right: '16px',
        width: 'min(308px, calc(100% - 32px))',
        padding: '14px',
        borderRadius: '12px',
        backgroundColor: 'rgba(16, 17, 22, 0.94)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        border: '1px solid rgba(251, 191, 36, 0.28)',
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.54)',
        color: '#F5F6FA',
        fontSize: '13px',
        lineHeight: '19px',
        pointerEvents: 'auto',
        zIndex: 40,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '8px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '26px',
              height: '26px',
              borderRadius: '8px',
              backgroundColor: 'rgba(251, 191, 36, 0.14)',
              color: '#FBBF24',
              flexShrink: 0,
            }}
          >
            {isFullscreen ? <MonitorPlay size={15} /> : <Radio size={15} className="sf-pulse" />}
          </span>
          <div style={{ fontSize: '13px', fontWeight: 600, color: '#F5F6FA' }}>
            {isFullscreen ? PERMISSION_BUBBLE_COPY.fullscreenTitle : PERMISSION_BUBBLE_COPY.title}
          </div>
        </div>
        <button
          type="button"
          aria-label={PERMISSION_BUBBLE_COPY.cancel}
          onClick={onCancel}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '24px',
            height: '24px',
            borderRadius: '6px',
            border: 'none',
            backgroundColor: 'transparent',
            color: 'rgba(245, 246, 250, 0.6)',
            cursor: 'pointer',
            padding: '0px',
            flexShrink: 0,
          }}
        >
          <X size={14} />
        </button>
      </div>

      <div
        style={{
          marginTop: '10px',
          fontSize: '12px',
          lineHeight: '18px',
          color: 'rgba(245, 246, 250, 0.8)',
        }}
      >
        {isFullscreen ? (
          PERMISSION_BUBBLE_COPY.fullscreenBody
        ) : (
          <>
            {PERMISSION_BUBBLE_COPY.desktopBodyPrefix}
            <strong style={{ color: '#FFFFFF', fontWeight: 600 }}>
              {PERMISSION_BUBBLE_COPY.desktopBodyHighlight}
            </strong>
            <ArrowUpRight
              size={13}
              style={{
                display: 'inline',
                verticalAlign: '-2px',
                marginLeft: '1px',
                color: '#FBBF24',
              }}
            />
            {PERMISSION_BUBBLE_COPY.desktopBodySuffix}
          </>
        )}
      </div>

      {!isFullscreen && (
        <div
          style={{
            marginTop: '8px',
            display: 'inline-flex',
            alignItems: 'center',
            padding: '4px 8px',
            borderRadius: '6px',
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
            fontSize: '12px',
            color: 'rgba(245, 246, 250, 0.72)',
          }}
        >
          {PERMISSION_BUBBLE_COPY.shortcutHint}
        </div>
      )}

      <div
        style={{
          marginTop: '12px',
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '8px',
        }}
      >
        <button
          type="button"
          data-testid="sf-permission-display-media"
          onClick={onUseDisplayMedia}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            height: '30px',
            padding: '0 10px',
            borderRadius: '8px',
            border: isFullscreen ? 'none' : '1px solid rgba(255, 255, 255, 0.14)',
            backgroundColor: isFullscreen ? '#059669' : 'rgba(255, 255, 255, 0.08)',
            color: '#FFFFFF',
            fontSize: '12px',
            fontWeight: 500,
            cursor: 'pointer',
            flex: isFullscreen ? '1 1 auto' : '0 1 auto',
          }}
        >
          <MonitorPlay size={13} />
          <span>
            {isFullscreen
              ? PERMISSION_BUBBLE_COPY.fullscreenPrimary
              : PERMISSION_BUBBLE_COPY.desktopFallbackButton}
          </span>
        </button>

        {companionEnabled && (
          <button
            type="button"
            onClick={onOpenSettings}
            style={{
              height: '30px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              backgroundColor: 'transparent',
              color: 'rgba(245, 246, 250, 0.8)',
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            {PERMISSION_BUBBLE_COPY.useCompanion}
          </button>
        )}

        <button
          type="button"
          data-testid="sf-permission-cancel"
          onClick={onCancel}
          style={{
            height: '30px',
            padding: '0 10px',
            borderRadius: '8px',
            border: 'none',
            backgroundColor: 'transparent',
            color: 'rgba(245, 246, 250, 0.65)',
            fontSize: '12px',
            cursor: 'pointer',
            marginLeft: 'auto',
          }}
        >
          {PERMISSION_BUBBLE_COPY.cancel}
        </button>
      </div>

      <div
        style={{
          marginTop: '10px',
          paddingTop: '8px',
          borderTop: '1px solid rgba(255, 255, 255, 0.07)',
          fontSize: '12px',
          lineHeight: '15px',
          color: 'rgba(245, 246, 250, 0.48)',
        }}
      >
        {PERMISSION_BUBBLE_COPY.audioKeepAliveNote}
      </div>
    </div>
  );
}
