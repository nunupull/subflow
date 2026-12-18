import type React from 'react';
import { useMemo, useState } from 'react';
import {
  BUILTIN_AI_EXPERTS,
  formatAiExpertDisplayLabel,
  type AiExpertPreset,
} from '@/core/refine/experts';
import type {
  AiExpertId,
  CustomAiExpert,
  DeepPartial,
  ExtensionSettings,
  LlmProfile,
} from '@/shared/types';

export type BuiltinExpertMeta = AiExpertPreset;

export const BUILTIN_EXPERT_OPTIONS: readonly AiExpertPreset[] = BUILTIN_AI_EXPERTS;

export const REFINE_TOOLTIP_COPY =
  '开启后，翻译时 AI 会自动关联上下文，深度理解当前语境，翻译质量更优。';

export function inferDomainBadgeFromHostname(hostname?: string | null): string | undefined {
  if (!hostname) return undefined;
  const h = hostname.trim().toLowerCase();
  if (!h) return undefined;
  if (
    h.includes('github.com') ||
    h.includes('stackoverflow.com') ||
    h.includes('developer.mozilla.org') ||
    h.includes('npmjs.com') ||
    h.includes('crates.io') ||
    h.includes('pypi.org') ||
    h.includes('huggingface.co') ||
    h.startsWith('docs.')
  ) {
    return '编程技术';
  }
  if (
    h.includes('arxiv.org') ||
    h.includes('openreview.net') ||
    h.includes('nature.com') ||
    h.includes('science.org') ||
    h.includes('ieee.org') ||
    h.includes('acm.org') ||
    h.includes('sciencedirect.com')
  ) {
    return '学术论文';
  }
  if (
    h.includes('bloomberg.com') ||
    h.includes('wsj.com') ||
    h.includes('ft.com') ||
    h.includes('cnbc.com') ||
    h.includes('coindesk.com') ||
    h.includes('seekingalpha.com')
  ) {
    return '财经商业';
  }
  if (
    h === 'x.com' ||
    h.endsWith('.x.com') ||
    h.includes('twitter.com') ||
    h.includes('reddit.com') ||
    h.includes('bsky.app')
  ) {
    return '推文社交';
  }
  if (
    h.includes('nytimes.com') ||
    h.includes('bbc.com') ||
    h.includes('reuters.com') ||
    h.includes('theguardian.com')
  ) {
    return '新闻资讯';
  }
  if (
    h.includes('steampowered.com') ||
    h.includes('ign.com') ||
    h.includes('gamespot.com')
  ) {
    return '游戏电竞';
  }
  if (h.includes('ncbi.nlm.nih.gov') || h.includes('mayoclinic.org')) {
    return '医学健康';
  }
  if (h.includes('law.cornell.edu')) {
    return '法律合规';
  }
  if (h.includes('gutenberg.org') || h.includes('archiveofourown.org')) {
    return '文学叙事';
  }
  if (h.includes('amazon.') || h.includes('ebay.')) {
    return '跨境电商';
  }
  return undefined;
}

function formatProviderShortName(profile: LlmProfile): string {
  const byId: Record<string, string> = {
    deepseek: 'DeepSeek',
    openai: 'OpenAI',
    gemini: 'Google Gemini',
    'anthropic-claude': 'Anthropic Claude',
    siliconflow: 'SiliconFlow',
    'groq-llm': 'Groq',
    ollama: 'Ollama',
    'custom-llm': 'OpenAI 兼容',
  };
  return byId[profile.id] ?? (profile.name.split('（')[0]?.trim() || profile.name);
}

function ProviderBadgeIcon({ profile }: { profile: LlmProfile | undefined }): React.ReactElement {
  const id = profile?.id ?? 'deepseek';
  const kind = profile?.kind ?? 'openai-compatible';

  // DeepSeek 经典蓝色小鲸鱼徽标（1:1 复刻截图白色圆底托蓝鲸）
  if (id === 'deepseek' || /deepseek/i.test(profile?.baseUrl ?? '')) {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M4.2 13.6C4.2 9.4 7.7 6.3 12.3 6.3C16.2 6.3 19.2 8.6 20.1 11.8C20.9 11.3 21.8 10.4 22.2 9.4C22.3 11.5 21.4 13.3 19.9 14.3C18.8 17.2 15.8 19.1 12.1 19.1C8.3 19.1 5.3 17.1 4.4 14.3L2.2 15.5C2.5 14.1 3.2 13.3 4.2 13.6Z"
          fill="#4D6BFE"
        />
        <path
          d="M7.6 15.2C9.4 16.5 12.5 16.7 15.3 15.4"
          stroke="#FFFFFF"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle cx="15.7" cy="11.2" r="1.25" fill="#FFFFFF" />
      </svg>
    );
  }

  // OpenAI 几何花结徽标
  if (id === 'openai' || /openai\.com/i.test(profile?.baseUrl ?? '')) {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 3.5C14.3 3.5 16.2 5.1 16.6 7.2C18.6 7.9 19.9 9.8 19.9 12C19.9 14.2 18.6 16.1 16.6 16.8C16.2 18.9 14.3 20.5 12 20.5C9.7 20.5 7.8 18.9 7.4 16.8C5.4 16.1 4.1 14.2 4.1 12C4.1 9.8 5.4 7.9 7.4 7.2C7.8 5.1 9.7 3.5 12 3.5Z"
          stroke="#10A37F"
          strokeWidth="2"
        />
        <circle cx="12" cy="12" r="2.6" fill="#10A37F" />
      </svg>
    );
  }

  // Google Gemini 四芒星徽标
  if (id === 'gemini' || kind === 'gemini') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 2.5C12.7 7.6 16.4 11.3 21.5 12C16.4 12.7 12.7 16.4 12 21.5C11.3 16.4 7.6 12.7 2.5 12C7.6 11.3 11.3 7.6 12 2.5Z"
          fill="#4F86F7"
        />
      </svg>
    );
  }

  // Anthropic Claude 暖陶色星芒徽标
  if (id === 'anthropic-claude' || kind === 'anthropic') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 3.5V20.5M4.6 7.7L19.4 16.3M19.4 7.7L4.6 16.3M7.7 4.6L16.3 19.4M16.3 4.6L7.7 19.4"
          stroke="#D97757"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // SiliconFlow 硅基流动紫晶波纹徽标
  if (id === 'siliconflow') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M5 9.5C7.2 6.8 10.6 6.8 12.4 9.5C14.2 12.2 17 12.2 19 9.5M5 14.8C7.2 12.1 10.6 12.1 12.4 14.8C14.2 17.5 17 17.5 19 14.8"
          stroke="#7C3AED"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // Groq 极速闪电徽标
  if (id === 'groq-llm') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M13.4 3.2L5.8 13.1H11.7L10.6 20.8L18.2 10.9H12.3L13.4 3.2Z"
          fill="#F55036"
        />
      </svg>
    );
  }

  // Ollama 本地终端徽标
  if (id === 'ollama') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="5" width="16" height="14" rx="3.5" stroke="#18181B" strokeWidth="2.1" />
        <path
          d="M8 10L10.8 12L8 14M12.6 14H16"
          stroke="#18181B"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  // 自定义 OpenAI 兼容网关徽标
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3.6L19.2 7.8V16.2L12 20.4L4.8 16.2V7.8L12 3.6Z"
        stroke="#6366F1"
        strokeWidth="2.1"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="2.4" fill="#6366F1" />
    </svg>
  );
}

function SelectChevron(): React.ReactElement {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      style={{
        position: 'absolute',
        right: '11px',
        top: '50%',
        transform: 'translateY(-50%)',
        pointerEvents: 'none',
        flexShrink: 0,
      }}
    >
      <path d="M2.6 4.4L6 8L9.4 4.4" fill="#8F8F99" />
    </svg>
  );
}

export interface AiRefineControlCardProps {
  settings: ExtensionSettings;
  onUpdateSettings: (patch: DeepPartial<ExtensionSettings>) => void;
  /** 当前实时命中的 AI 专家短标签（如 "编程技术" | "音乐歌词" | "学术论文" | "影视口语"） */
  resolvedExpertBadge?: string;
  /** 当前已锁定的动态术语数量 */
  termCount?: number;
  /** 当前页面域名（用于在未启动任务前提供零延迟启发式预览标签） */
  hostname?: string | null;
  /** 播放器内嵌紧凑尺寸模式（保留完整三行控制结构，全 px 安全） */
  compact?: boolean;
  /** 自定义测试 ID（默认 sf-refine-card） */
  testId?: string;
}

export function AiRefineControlCard(props: AiRefineControlCardProps): React.ReactElement {
  const {
    settings,
    onUpdateSettings,
    resolvedExpertBadge,
    termCount,
    hostname,
    compact = false,
    testId = 'sf-refine-card',
  } = props;

  const [tooltipOpen, setTooltipOpen] = useState(false);

  const refine = settings.refine ?? {
    enabled: true,
    expertId: 'auto' as AiExpertId,
    customExperts: [] as CustomAiExpert[],
  };

  const profiles = settings.llm.profiles;
  const activeProfile =
    profiles.find((p) => p.id === settings.llm.activeProfileId) ?? profiles[0];
  const activeProfileId = activeProfile?.id ?? settings.llm.activeProfileId;

  const customExperts = refine.customExperts ?? [];
  const selectedExpertId = refine.expertId || 'auto';

  const effectiveAutoBadge = useMemo(() => {
    const live = resolvedExpertBadge?.trim();
    if (live) return live;
    const hostHint = inferDomainBadgeFromHostname(hostname);
    if (hostHint) return hostHint;
    return '通用';
  }, [hostname, resolvedExpertBadge]);

  const expertOptions = useMemo(() => {
    const builtinItems = BUILTIN_EXPERT_OPTIONS.map((item) => ({
      id: item.id as string,
      label:
        item.id === 'auto'
          ? formatAiExpertDisplayLabel('auto', customExperts, effectiveAutoBadge)
          : item.name,
    }));
    const customItems = customExperts.map((item) => ({
      id: item.id,
      label: item.badge && item.badge !== item.name ? `${item.name} (${item.badge})` : item.name,
    }));
    return [...builtinItems, ...customItems];
  }, [customExperts, effectiveAutoBadge]);

  const normalizedSelectedExpertId = expertOptions.some((opt) => opt.id === selectedExpertId)
    ? selectedExpertId
    : 'auto';

  const rowFontPx = compact ? '12.5px' : '13.5px';
  const valueFontPx = compact ? '13px' : '14px';
  const badgeSizePx = compact ? '22px' : '24px';

  return (
    <div
      data-testid={testId}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        padding: compact ? '6px 8px' : '8px 10px',
        borderRadius: '12px',
        backgroundColor: '#202024',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        boxSizing: 'border-box',
        flexShrink: 0,
        color: '#F4F4F6',
        fontFamily:
          "'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, -apple-system, sans-serif",
      }}
    >
      {/* Row 1: 翻译服务（内嵌高亮胶囊子卡片 + 24px 纯白圆底品牌徽标 + 引擎切换下拉） */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: compact ? '7px' : '9px',
          padding: compact ? '6px 10px' : '8px 12px',
          borderRadius: '10px',
          backgroundColor: '#2A2A30',
          minHeight: compact ? '34px' : '40px',
          boxSizing: 'border-box',
        }}
      >
        <span
          title="当前 AI 翻译与断句使用的大模型服务"
          style={{
            fontSize: rowFontPx,
            lineHeight: '18px',
            color: '#9E9EA8',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          翻译服务:
        </span>

        <div
          aria-hidden="true"
          style={{
            width: badgeSizePx,
            height: badgeSizePx,
            borderRadius: '9999px',
            backgroundColor: '#FFFFFF',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.28)',
          }}
        >
          <ProviderBadgeIcon profile={activeProfile} />
        </div>

        <select
          data-testid="sf-refine-provider-select"
          aria-label="翻译服务"
          value={activeProfileId}
          onChange={(e) => {
            onUpdateSettings({ llm: { activeProfileId: e.target.value } });
          }}
          style={{
            flex: 1,
            minWidth: 0,
            appearance: 'none',
            WebkitAppearance: 'none',
            backgroundColor: 'transparent',
            border: 'none',
            outline: 'none',
            color: '#F4F4F6',
            fontSize: valueFontPx,
            fontWeight: 500,
            lineHeight: '20px',
            padding: '1px 20px 1px 0px',
            margin: '0px',
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          {profiles.map((profile) => (
            <option
              key={profile.id}
              value={profile.id}
              style={{
                backgroundColor: '#1E1E24',
                color: '#F4F4F6',
              }}
            >
              {formatProviderShortName(profile)}
            </option>
          ))}
        </select>

        <SelectChevron />
      </div>

      {/* Row 2: AI 专家（动态回显 智能选择 (<activeBadge>) + 16 内置专家与自定义专家下拉） */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: compact ? '6px' : '8px',
          padding: compact ? '7px 10px' : '9px 12px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
          minHeight: compact ? '34px' : '39px',
          boxSizing: 'border-box',
        }}
      >
        <span
          title="领域翻译策略与语域路由"
          style={{
            fontSize: rowFontPx,
            lineHeight: '18px',
            color: '#9E9EA8',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          AI 专家:
        </span>

        <select
          data-testid="sf-refine-expert-select"
          aria-label="AI 专家"
          value={normalizedSelectedExpertId}
          onChange={(e) => {
            onUpdateSettings({
              refine: {
                expertId: e.target.value as AiExpertId,
              },
            });
          }}
          style={{
            flex: 1,
            minWidth: 0,
            appearance: 'none',
            WebkitAppearance: 'none',
            backgroundColor: 'transparent',
            border: 'none',
            outline: 'none',
            color: '#F4F4F6',
            fontSize: valueFontPx,
            fontWeight: 500,
            lineHeight: '20px',
            padding: '1px 20px 1px 0px',
            margin: '0px',
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          {expertOptions.map((opt) => (
            <option
              key={opt.id}
              value={opt.id}
              style={{
                backgroundColor: '#1E1E24',
                color: '#F4F4F6',
              }}
            >
              {opt.label}
            </option>
          ))}
        </select>

        <SelectChevron />
      </div>

      {/* Row 3: 启用 AI 精翻 + 蓝紫渐变 Pro 胶囊 + (?) 帮助触发器 + 36×20px 开关（BYOK 100% 免费解锁） */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: compact ? '7px 10px 5px' : '9px 12px 7px',
          minHeight: compact ? '34px' : '38px',
          boxSizing: 'border-box',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '7px',
            minWidth: 0,
          }}
        >
          <span
            title={REFINE_TOOLTIP_COPY}
            style={{
              fontSize: rowFontPx,
              lineHeight: '18px',
              fontWeight: 500,
              color: refine.enabled ? '#ECECF2' : '#B2B2BC',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              transition: 'color 150ms ease-out',
            }}
          >
            启用 AI 精翻
          </span>

          <span
            title="BYOK 自有密钥已免费解锁全部 Pro 语境精翻能力"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '18px',
              padding: '0 6px',
              borderRadius: '4.5px',
              background: 'linear-gradient(135deg, #A78BFA 0%, #7C83F7 48%, #60A5FA 100%)',
              boxShadow:
                'inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 1px 3px rgba(96, 165, 250, 0.2)',
              color: '#FFFFFF',
              fontSize: '11px',
              fontWeight: 700,
              lineHeight: '18px',
              letterSpacing: '0.01em',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              userSelect: 'none',
            }}
          >
            Pro
          </span>

          <button
            type="button"
            data-testid="sf-refine-help"
            aria-label="了解启用 AI 精翻"
            aria-expanded={tooltipOpen}
            onMouseEnter={() => setTooltipOpen(true)}
            onMouseLeave={() => setTooltipOpen(false)}
            onFocus={() => setTooltipOpen(true)}
            onBlur={() => setTooltipOpen(false)}
            onClick={(e) => {
              e.stopPropagation();
              setTooltipOpen((prev) => !prev);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '16px',
              height: '16px',
              padding: '0px',
              margin: '0px',
              borderRadius: '9999px',
              border: '1.3px solid rgba(255, 255, 255, 0.56)',
              backgroundColor: 'transparent',
              color: 'rgba(255, 255, 255, 0.82)',
              fontSize: '11px',
              fontWeight: 600,
              lineHeight: '1',
              cursor: 'help',
              flexShrink: 0,
            }}
          >
            ?
          </button>
        </div>

        <button
          type="button"
          role="switch"
          data-testid="sf-refine-toggle"
          aria-checked={refine.enabled}
          aria-label="启用 AI 精翻"
          title={refine.enabled ? '已启用 AI 精翻（BYOK 免费解锁）' : '点击启用 AI 精翻'}
          onClick={() => {
            onUpdateSettings({
              refine: {
                enabled: !refine.enabled,
              },
            });
          }}
          style={{
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            width: '36px',
            height: '20px',
            padding: '0px',
            margin: '0px',
            borderRadius: '9999px',
            border: 'none',
            background: refine.enabled
              ? 'linear-gradient(135deg, #8B5CF6 0%, #6366F1 100%)'
              : '#63636B',
            cursor: 'pointer',
            flexShrink: 0,
            transition: 'background 160ms ease-out',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: '2px',
              left: refine.enabled ? '18px' : '2px',
              width: '16px',
              height: '16px',
              borderRadius: '9999px',
              backgroundColor: '#FFFFFF',
              boxShadow: '0 1px 3px rgba(0, 0, 0, 0.38)',
              transition: 'left 160ms ease-out',
            }}
          />
        </button>
      </div>

      {/* 激活态下的轻量 BYOK 术语锁定回显（不占主开关视线） */}
      {refine.enabled && typeof termCount === 'number' && termCount > 0 && (
        <div
          title={`已启用 BYOK 本地语境预读 · 已锁定 ${termCount} 项专业术语`}
          style={{
            padding: compact ? '2px 10px 3px' : '2px 12px 4px',
            fontSize: '11px',
            lineHeight: '15px',
            color: '#A5B4FC',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          已启用 BYOK 本地语境预读 · 已锁定 {termCount} 项术语
        </div>
      )}

      {/* 悬浮 / 聚焦 (?) 浮层卡片（1:1 复刻截图 2 纯黑圆角浮窗，锚定在 (?) 正上方且绝不越界裁剪） */}
      {tooltipOpen && (
        <div
          role="tooltip"
          data-testid="sf-refine-tooltip"
          onMouseEnter={() => setTooltipOpen(true)}
          onMouseLeave={() => setTooltipOpen(false)}
          style={{
            position: 'absolute',
            left: compact ? '14px' : '24px',
            right: compact ? '14px' : '24px',
            bottom: refine.enabled && typeof termCount === 'number' && termCount > 0 ? '58px' : '40px',
            zIndex: 30,
            padding: '10px 14px',
            borderRadius: '10px',
            backgroundColor: '#0B0B0E',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            boxShadow: '0 10px 28px rgba(0, 0, 0, 0.72)',
            color: '#FFFFFF',
            fontSize: compact ? '12px' : '12.5px',
            lineHeight: '19px',
            fontWeight: 400,
            textAlign: 'left',
            pointerEvents: 'auto',
          }}
        >
          {REFINE_TOOLTIP_COPY}
        </div>
      )}
    </div>
  );
}
