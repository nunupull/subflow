import React, { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  scope?: string;
}

interface State {
  hasError: boolean;
  message: string;
  copied: boolean;
}

function redactText(raw: string): string {
  return raw
    .replace(/\b(?:sk-proj-|sk-svcacct-|sk-ant-|sk-)[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:gsk_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"':]+/gi, '<USER_HOME>')
    .replace(/\/Users\/[^/\s"':]+/g, '<USER_HOME>');
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { hasError: false, message: '', copied: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return {
      hasError: true,
      message: redactText(error?.message || '界面渲染出现异常'),
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const detail = [
      `Scope: ${this.props.scope ?? 'SubFlow'}`,
      `Time: ${new Date().toISOString()}`,
      `Error: ${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
      info?.componentStack ? `ComponentStack:${info.componentStack}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    this.setState({ message: redactText(detail) });
  }

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div style={{ padding: '20px', fontFamily: 'system-ui, sans-serif', maxWidth: '480px', margin: '0 auto' }}>
        <h3 style={{ margin: '0 0 8px', fontSize: '15px', fontWeight: 600 }}>界面渲染出现异常</h3>
        <p style={{ margin: '0 0 12px', fontSize: '13px', opacity: 0.8 }}>
          已保存的字幕缓存与接口配置未受影响。你可以重新加载界面或复制脱敏诊断信息用于排查。
        </p>
        <pre
          style={{
            padding: '10px',
            borderRadius: '6px',
            background: 'rgba(128,128,128,0.12)',
            fontSize: '12px',
            overflow: 'auto',
            maxHeight: '160px',
          }}
        >
          {this.state.message}
        </pre>
        <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, message: '', copied: false })}
            style={{ padding: '6px 12px', fontSize: '13px', cursor: 'pointer' }}
          >
            重新加载
          </button>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard
                ?.writeText(this.state.message)
                .then(() => this.setState({ copied: true }))
                .catch(() => {});
            }}
            style={{ padding: '6px 12px', fontSize: '13px', cursor: 'pointer' }}
          >
            {this.state.copied ? '已复制脱敏诊断信息' : '复制脱敏诊断信息'}
          </button>
        </div>
      </div>
    );
  }
}
