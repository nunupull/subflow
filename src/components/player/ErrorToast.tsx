import type React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import type { JobError } from '@/shared/types';
import { TOAST_COPY, getErrorCopy, type CopyActionId, type CopySeverity } from './copy';

export interface TransientNotice {
  id: number;
  message: string;
  severity: CopySeverity | 'success';
}

export interface ErrorToastProps {
  jobError?: JobError;
  showErrorCard: boolean;
  notice: TransientNotice | null;
  onAction: (action: CopyActionId, error?: JobError) => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
}

export function ErrorToast(props: ErrorToastProps): React.ReactElement | null {
  const {
    jobError,
    showErrorCard,
    notice,
    onAction,
    onDismissError,
    onDismissNotice,
  } = props;

  const hasError = Boolean(showErrorCard && jobError);
  if (!hasError && !notice) return null;

  const entry = hasError && jobError ? getErrorCopy(jobError.code, jobError.message) : null;

  const severityColor =
    entry?.severity === 'error'
      ? '#F87171'
      : entry?.severity === 'warning'
        ? '#FBBF24'
        : '#818CF8';
  const severityBg =
    entry?.severity === 'error'
      ? 'rgba(248, 113, 113, 0.14)'
      : entry?.severity === 'warning'
        ? 'rgba(251, 191, 36, 0.14)'
        : 'rgba(129, 140, 248, 0.14)';
  const severityBorder =
    entry?.severity === 'error'
      ? 'rgba(248, 113, 113, 0.34)'
      : entry?.severity === 'warning'
        ? 'rgba(251, 191, 36, 0.32)'
        : 'rgba(129, 140, 248, 0.3)';

  return (
    <>
      {hasError && jobError && entry && (
        <div
          data-testid="sf-error-toast"
          role="alert"
          aria-live="assertive"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            top: '58px',
            right: '16px',
            width: 'min(348px, calc(100% - 32px))',
            padding: '13px 14px',
            borderRadius: '12px',
            backgroundColor: 'rgba(16, 17, 22, 0.94)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            border: `1px solid ${severityBorder}`,
            boxShadow: '0 14px 36px rgba(0, 0, 0, 0.56)',
            color: '#F5F6FA',
            pointerEvents: 'auto',
            zIndex: 50,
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
                  width: '24px',
                  height: '24px',
                  borderRadius: '7px',
                  backgroundColor: severityBg,
                  color: severityColor,
                  flexShrink: 0,
                }}
              >
                {entry.severity === 'error' ? (
                  <AlertCircle size={14} />
                ) : entry.severity === 'warning' ? (
                  <AlertTriangle size={14} />
                ) : (
                  <Info size={14} />
                )}
              </span>
              <span style={{ fontSize: '13px', fontWeight: 600, color: '#F5F6FA' }}>
                {entry.title}
              </span>
            </div>
            <button
              type="button"
              data-testid="sf-error-dismiss"
              aria-label={TOAST_COPY.closeAriaLabel}
              onClick={onDismissError}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '22px',
                height: '22px',
                borderRadius: '6px',
                border: 'none',
                backgroundColor: 'transparent',
                color: 'rgba(245, 246, 250, 0.55)',
                cursor: 'pointer',
                padding: '0px',
                flexShrink: 0,
              }}
            >
              <X size={13} />
            </button>
          </div>

          <div
            style={{
              marginTop: '8px',
              fontSize: '12px',
              lineHeight: '18px',
              color: 'rgba(245, 246, 250, 0.8)',
            }}
          >
            {entry.message}
          </div>

          {jobError.detail && (
            <div
              style={{
                marginTop: '6px',
                padding: '5px 8px',
                borderRadius: '6px',
                backgroundColor: 'rgba(255, 255, 255, 0.05)',
                fontSize: '11px',
                lineHeight: '15px',
                color: 'rgba(245, 246, 250, 0.52)',
                wordBreak: 'break-word',
              }}
            >
              {jobError.detail}
            </div>
          )}

          <div
            style={{
              marginTop: '11px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              data-testid="sf-error-primary"
              onClick={() => onAction(entry.primaryAction.id, jobError)}
              style={{
                height: '28px',
                padding: '0 11px',
                borderRadius: '7px',
                border: 'none',
                backgroundColor: '#6366F1',
                color: '#FFFFFF',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              {entry.primaryAction.label}
            </button>
            {entry.secondaryAction && (
              <button
                type="button"
                data-testid="sf-error-secondary"
                onClick={() => onAction(entry.secondaryAction!.id, jobError)}
                style={{
                  height: '28px',
                  padding: '0 11px',
                  borderRadius: '7px',
                  border: '1px solid rgba(255, 255, 255, 0.14)',
                  backgroundColor: 'rgba(255, 255, 255, 0.07)',
                  color: 'rgba(245, 246, 250, 0.88)',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                {entry.secondaryAction.label}
              </button>
            )}
          </div>
        </div>
      )}

      {notice && (
        <div
          key={notice.id}
          data-testid="sf-notice-toast"
          role="status"
          aria-live="polite"
          onClick={(e) => {
            e.stopPropagation();
            onDismissNotice();
          }}
          style={{
            position: 'absolute',
            top: '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '7px',
            maxWidth: 'min(360px, calc(100% - 40px))',
            padding: '7px 12px',
            borderRadius: '9999px',
            backgroundColor: 'rgba(14, 15, 20, 0.92)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
            color: '#F5F6FA',
            fontSize: '12px',
            lineHeight: '16px',
            pointerEvents: 'auto',
            cursor: 'pointer',
            zIndex: 50,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {notice.severity === 'success' ? (
            <CheckCircle2 size={14} style={{ color: '#34D399', flexShrink: 0 }} />
          ) : notice.severity === 'warning' ? (
            <AlertTriangle size={14} style={{ color: '#FBBF24', flexShrink: 0 }} />
          ) : notice.severity === 'error' ? (
            <AlertCircle size={14} style={{ color: '#F87171', flexShrink: 0 }} />
          ) : (
            <Info size={14} style={{ color: '#818CF8', flexShrink: 0 }} />
          )}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{notice.message}</span>
        </div>
      )}
    </>
  );
}
