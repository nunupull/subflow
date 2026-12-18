import { useEffect, useState, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';

export type BadgeTone = 'neutral' | 'accent' | 'live' | 'warn' | 'error';

const BADGE_STYLES: Record<BadgeTone, { bg: string; color: string; dot: string; border: string }> = {
  neutral: {
    bg: 'rgba(255, 255, 255, 0.07)',
    color: 'rgba(245, 246, 250, 0.76)',
    dot: 'rgba(245, 246, 250, 0.48)',
    border: 'rgba(255, 255, 255, 0.08)',
  },
  accent: {
    bg: 'rgba(129, 140, 248, 0.16)',
    color: '#c7d2fe',
    dot: '#818cf8',
    border: 'rgba(129, 140, 248, 0.28)',
  },
  live: {
    bg: 'rgba(52, 211, 153, 0.14)',
    color: '#6ee7b7',
    dot: '#34d399',
    border: 'rgba(52, 211, 153, 0.26)',
  },
  warn: {
    bg: 'rgba(251, 191, 36, 0.14)',
    color: '#fcd34d',
    dot: '#fbbf24',
    border: 'rgba(251, 191, 36, 0.26)',
  },
  error: {
    bg: 'rgba(248, 113, 113, 0.15)',
    color: '#fca5a5',
    dot: '#f87171',
    border: 'rgba(248, 113, 113, 0.28)',
  },
};

export function StatusBadge({
  tone = 'neutral',
  dot = false,
  pulse = false,
  children,
  testId,
  className = '',
}: {
  tone?: BadgeTone;
  dot?: boolean;
  pulse?: boolean;
  children: ReactNode;
  testId?: string;
  className?: string;
}) {
  const s = BADGE_STYLES[tone];
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-[5px] px-[8px] py-[2px] rounded-full text-[11px] font-medium leading-[16px] whitespace-nowrap ${className}`}
      style={{
        backgroundColor: s.bg,
        color: s.color,
        border: `1px solid ${s.border}`,
      }}
    >
      {dot && (
        <span
          className={`w-[6px] h-[6px] rounded-full shrink-0 ${pulse ? 'sf-animate-pulse' : ''}`}
          style={{ backgroundColor: s.dot }}
        />
      )}
      {children}
    </span>
  );
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  testId,
  title,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
  testId?: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      title={title}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative inline-flex shrink-0 items-center rounded-full border-0 p-0 transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
      style={{
        width: '34px',
        height: '18px',
        backgroundColor: checked ? 'var(--sf-accent-solid)' : 'rgba(255, 255, 255, 0.18)',
      }}
    >
      <span
        className="inline-block rounded-full bg-white shadow transition-transform duration-150"
        style={{
          width: '14px',
          height: '14px',
          transform: checked ? 'translateX(18px)' : 'translateX(2px)',
        }}
      />
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  testId?: string;
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  fullWidth = false,
  size = 'md',
  testId,
  disabled = false,
}: {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  fullWidth?: boolean;
  size?: 'sm' | 'md';
  testId?: string;
  disabled?: boolean;
}) {
  const height = size === 'sm' ? '26px' : '30px';
  const fontSize = size === 'sm' ? '12px' : '13px';
  return (
    <div
      data-testid={testId}
      role="radiogroup"
      className={`inline-flex items-center p-[2px] rounded-[8px] ${fullWidth ? 'w-full' : ''}`}
      style={{
        backgroundColor: 'rgba(255, 255, 255, 0.06)',
        border: '1px solid var(--sf-border-subtle)',
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const itemDisabled = disabled || opt.disabled;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={itemDisabled}
            data-testid={opt.testId}
            onClick={() => onChange(opt.value)}
            className={`${fullWidth ? 'flex-1' : ''} inline-flex items-center justify-center px-[10px] rounded-[6px] border-0 font-medium whitespace-nowrap transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed`}
            style={{
              height,
              fontSize,
              backgroundColor: active ? 'rgba(255, 255, 255, 0.14)' : 'transparent',
              color: active ? 'var(--sf-text-1)' : 'var(--sf-text-2)',
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SliderField({
  label,
  valueLabel,
  value,
  min,
  max,
  step = 1,
  onChange,
  disabled = false,
  hint,
  testId,
}: {
  label: string;
  valueLabel: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (next: number) => void;
  disabled?: boolean;
  hint?: string;
  testId?: string;
}) {
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <div className="flex flex-col gap-[6px]">
      <div className="flex items-center justify-between gap-[8px]">
        <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
          {label}
        </span>
        <span className="sf-mono text-[12px]" style={{ color: 'var(--sf-text-2)' }}>
          {valueLabel}
        </span>
      </div>
      <input
        type="range"
        className="sf-slider"
        data-testid={testId}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{
          background: `linear-gradient(to right, var(--sf-accent-solid) 0%, var(--sf-accent-solid) ${pct}%, rgba(255,255,255,0.14) ${pct}%, rgba(255,255,255,0.14) 100%)`,
        }}
      />
      {hint && (
        <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
          {hint}
        </span>
      )}
    </div>
  );
}

export function SectionCard({
  title,
  description,
  icon,
  action,
  children,
  id,
  testId,
  className = '',
}: {
  title: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  id?: string;
  testId?: string;
  className?: string;
}) {
  return (
    <section
      id={id}
      data-testid={testId}
      className={`sf-card p-[20px] flex flex-col gap-[16px] ${className}`}
    >
      <div className="flex items-start justify-between gap-[12px]">
        <div className="flex items-start gap-[10px] min-w-0">
          {icon && (
            <div
              className="w-[30px] h-[30px] rounded-[8px] flex items-center justify-center shrink-0 mt-[1px]"
              style={{
                backgroundColor: 'var(--sf-accent-soft)',
                color: 'var(--sf-accent)',
              }}
            >
              {icon}
            </div>
          )}
          <div className="min-w-0">
            <h2
              className="m-0 text-[15px] font-semibold leading-[22px]"
              style={{ color: 'var(--sf-text-1)' }}
            >
              {title}
            </h2>
            {description && (
              <p
                className="m-0 mt-[2px] text-[12px] leading-[18px]"
                style={{ color: 'var(--sf-text-2)' }}
              >
                {description}
              </p>
            )}
          </div>
        </div>
        {action && <div className="shrink-0 flex items-center gap-[8px]">{action}</div>}
      </div>
      {children}
    </section>
  );
}

export function SettingRow({
  label,
  description,
  badge,
  children,
  bordered = true,
}: {
  label: string;
  description?: string;
  badge?: ReactNode;
  children: ReactNode;
  bordered?: boolean;
}) {
  return (
    <div
      className="flex items-center justify-between gap-[16px] py-[11px] first:pt-0 last:pb-0"
      style={bordered ? { borderBottom: '1px solid var(--sf-border-subtle)' } : undefined}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-[8px] flex-wrap">
          <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
            {label}
          </span>
          {badge}
        </div>
        {description && (
          <p
            className="m-0 mt-[2px] text-[12px] leading-[17px]"
            style={{ color: 'var(--sf-text-3)' }}
          >
            {description}
          </p>
        )}
      </div>
      <div className="shrink-0 flex items-center gap-[8px]">{children}</div>
    </div>
  );
}

export function Field({
  label,
  hint,
  htmlFor,
  children,
  rightLabel,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  rightLabel?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-[5px]">
      <div className="flex items-center justify-between gap-[8px]">
        <label
          htmlFor={htmlFor}
          className="text-[12px] font-medium"
          style={{ color: 'var(--sf-text-2)' }}
        >
          {label}
        </label>
        {rightLabel}
      </div>
      {children}
      {hint && (
        <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
          {hint}
        </span>
      )}
    </div>
  );
}

export function PasswordInput({
  id,
  value,
  onChange,
  onBlur,
  placeholder,
  disabled = false,
  testId,
  autoComplete = 'off',
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: (e: React.FocusEvent<HTMLInputElement>) => void;
  placeholder?: string;
  disabled?: boolean;
  testId?: string;
  autoComplete?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative flex items-center">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        className="sf-input pr-[36px] sf-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        placeholder={placeholder}
        disabled={disabled}
        data-testid={testId}
        autoComplete={autoComplete}
        spellCheck={false}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        disabled={disabled}
        aria-label={visible ? '隐藏密钥' : '显示密钥'}
        title={visible ? '隐藏密钥' : '显示密钥'}
        className="absolute right-[4px] w-[26px] h-[26px] inline-flex items-center justify-center rounded-[6px] border-0 bg-transparent cursor-pointer transition-colors hover:bg-white/10"
        style={{ color: 'var(--sf-text-3)' }}
      >
        {visible ? <EyeOff className="w-[14px] h-[14px]" /> : <Eye className="w-[14px] h-[14px]" />}
      </button>
    </div>
  );
}

export function ConfirmActionButton({
  label,
  confirmLabel = '再次点击确认',
  onConfirm,
  disabled = false,
  variant = 'danger',
  size = 'sm',
  icon,
  testId,
}: {
  label: string;
  confirmLabel?: string;
  onConfirm: () => void | Promise<void>;
  disabled?: boolean;
  variant?: 'danger' | 'secondary' | 'ghost';
  size?: 'sm' | 'md';
  icon?: ReactNode;
  testId?: string;
}) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3800);
    return () => window.clearTimeout(timer);
  }, [armed]);

  const baseClass =
    variant === 'danger'
      ? 'sf-btn-danger'
      : variant === 'secondary'
        ? 'sf-btn-secondary'
        : 'sf-btn-ghost';
  const sizeClass = size === 'sm' ? 'sf-btn-sm' : '';

  return (
    <span className="inline-flex items-center gap-[4px]">
      <button
        type="button"
        data-testid={testId}
        disabled={disabled}
        className={`${armed ? 'sf-btn-danger' : baseClass} ${sizeClass}`}
        onClick={() => {
          if (!armed) {
            setArmed(true);
            return;
          }
          setArmed(false);
          void onConfirm();
        }}
      >
        {!armed && icon}
        {armed ? confirmLabel : label}
      </button>
      {armed && (
        <button
          type="button"
          className="sf-btn-ghost sf-btn-sm"
          onClick={() => setArmed(false)}
        >
          取消
        </button>
      )}
    </span>
  );
}
