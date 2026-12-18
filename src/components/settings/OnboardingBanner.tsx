import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Cpu,
  Mic,
  Sparkles,
} from 'lucide-react';
import { openStudioTab } from './runtime';
import { StatusBadge } from './ui';

interface OnboardingBannerProps {
  llmReady: boolean;
  asrReady: boolean;
  llmName?: string;
  asrName?: string;
  onJumpToProviderSection: (section: 'llm' | 'asr') => void;
}

export function OnboardingBanner({
  llmReady,
  asrReady,
  llmName,
  asrName,
  onJumpToProviderSection,
}: OnboardingBannerProps) {
  // 统一延迟 480ms 更新 settledLlmReady 与折叠态，确保点击按钮期间零高度跳变、零单行折行
  const [expanded, setExpanded] = useState(!llmReady);
  const [settledLlmReady, setSettledLlmReady] = useState(llmReady);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSettledLlmReady(llmReady);
      setExpanded(!llmReady);
    }, 480);
    return () => window.clearTimeout(timer);
  }, [llmReady]);

  return (
    <section
      data-testid="sf-onboarding-card"
      className="rounded-[14px] px-[16px] py-[13px] flex flex-col gap-[12px]"
      style={{
        background:
          'linear-gradient(135deg, rgba(99, 102, 241, 0.12) 0%, rgba(22, 24, 32, 0.95) 58%, rgba(16, 185, 129, 0.06) 100%)',
        border: settledLlmReady
          ? '1px solid var(--sf-border-subtle)'
          : '1px solid rgba(129, 140, 248, 0.36)',
      }}
    >
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-[10px] md:flex-nowrap">
        <div className="flex items-center gap-[10px] min-w-0 flex-1">
          <div
            className="w-[28px] h-[28px] rounded-[8px] flex items-center justify-center shrink-0"
            style={{
              backgroundColor: settledLlmReady ? 'var(--sf-live-soft)' : 'var(--sf-accent-soft)',
              color: settledLlmReady ? 'var(--sf-live)' : 'var(--sf-accent)',
            }}
          >
            {settledLlmReady ? (
              <CheckCircle2 className="w-[15px] h-[15px]" />
            ) : (
              <Sparkles className="w-[15px] h-[15px]" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-[8px] min-w-0">
              <span
                className="text-[13px] font-semibold whitespace-nowrap shrink-0"
                style={{ color: 'var(--sf-text-1)' }}
              >
                {settledLlmReady ? '双语引擎已就绪' : '2 步极速上手 SubFlow'}
              </span>
              <StatusBadge
                tone={settledLlmReady ? 'live' : 'accent'}
                className="max-w-[200px] truncate"
              >
                {settledLlmReady ? `${llmName ?? 'LLM 已配置'}` : '纯本地 BYOK · 零中转'}
              </StatusBadge>
            </div>
            {!expanded && (
              <p
                className="m-0 mt-[1px] text-[11px] truncate"
                style={{ color: 'var(--sf-text-3)' }}
                title={
                  asrReady
                    ? `语音识别已就绪（${asrName ?? 'ASR'}），网页视频与本地工作台均可全功能使用。`
                    : '有字幕视频已可 AI 断句与双语翻译；无字幕识别可按需配置 ASR 或体验免 Key 互动演示。'
                }
              >
                {asrReady
                  ? `语音识别已就绪（${asrName ?? 'ASR'}），网页视频与本地工作台可全功能使用`
                  : '有字幕视频已可 AI 断句与翻译 · 无字幕可按需选配 ASR 或打开免 Key 演示'}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-[6px] shrink-0">
          <button
            type="button"
            data-testid="sf-open-demo"
            onClick={() => void openStudioTab(true)}
            className={settledLlmReady ? 'sf-btn-secondary sf-btn-sm' : 'sf-btn-primary sf-btn-sm'}
          >
            <Sparkles className="w-[12px] h-[12px]" />
            免 Key 互动演示
          </button>
          <button
            type="button"
            data-testid="sf-open-studio"
            onClick={() => void openStudioTab(false)}
            className="sf-btn-secondary sf-btn-sm"
          >
            <Clapperboard className="w-[12px] h-[12px]" />
            本地视频工作台
          </button>
          <button
            type="button"
            data-testid="sf-onboarding-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="sf-btn-ghost sf-btn-sm px-[7px]"
            title={expanded ? '收起新手引导' : '展开 2 步配置向导'}
          >
            {expanded ? (
              <ChevronUp className="w-[14px] h-[14px]" />
            ) : (
              <ChevronDown className="w-[14px] h-[14px]" />
            )}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-[10px]">
          {/* Step 1: Primary LLM */}
          <div
            className="rounded-[10px] p-[12px] flex flex-col justify-between gap-[10px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.62)',
              border: settledLlmReady
                ? '1px solid rgba(52, 211, 153, 0.32)'
                : '1px solid rgba(129, 140, 248, 0.28)',
            }}
          >
            <div className="flex flex-col gap-[4px]">
              <div className="flex items-center justify-between gap-[8px]">
                <span
                  className="inline-flex items-center gap-[6px] text-[13px] font-semibold"
                  style={{ color: 'var(--sf-text-1)' }}
                >
                  <Cpu className="w-[14px] h-[14px]" style={{ color: 'var(--sf-accent)' }} />
                  ① 选择主力 LLM（必选）
                </span>
                <StatusBadge tone={settledLlmReady ? 'live' : 'warn'} dot>
                  {settledLlmReady ? '已就绪' : '待填 Key'}
                </StatusBadge>
              </div>
              <p className="m-0 text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-2)' }}>
                推荐 DeepSeek、Google Gemini、Anthropic Claude 或本机免 Key Ollama。配置后即可为所有带字幕视频开启 AI 语义重断句、双语翻译、查词与章节导读。
              </p>
            </div>
            <div className="flex items-center justify-between gap-[8px]">
              <span className="text-[11px] truncate" style={{ color: 'var(--sf-text-3)' }}>
                当前选择：{llmName ?? 'DeepSeek'}
              </span>
              <button
                type="button"
                onClick={() => onJumpToProviderSection('llm')}
                className="sf-btn-secondary sf-btn-sm shrink-0"
              >
                {settledLlmReady ? '查看 LLM 配置' : '去填写 LLM Key'}
              </button>
            </div>
          </div>

          {/* Step 2: Optional ASR */}
          <div
            className="rounded-[10px] p-[12px] flex flex-col justify-between gap-[10px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.62)',
              border: asrReady
                ? '1px solid rgba(52, 211, 153, 0.32)'
                : '1px solid var(--sf-border-subtle)',
            }}
          >
            <div className="flex flex-col gap-[4px]">
              <div className="flex items-center justify-between gap-[8px]">
                <span
                  className="inline-flex items-center gap-[6px] text-[13px] font-semibold"
                  style={{ color: 'var(--sf-text-1)' }}
                >
                  <Mic className="w-[14px] h-[14px]" style={{ color: 'var(--sf-live)' }} />
                  ② 配置无字幕语音识别（可选）
                </span>
                <StatusBadge tone={asrReady ? 'live' : 'neutral'} dot>
                  {asrReady ? '已就绪' : '按需选配'}
                </StatusBadge>
              </div>
              <p className="m-0 text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-2)' }}>
                仅用于无原生字幕的网页视频实时流式识别（如 Deepgram / ElevenLabs）或本地工作台全片转写（如 Groq Whisper / 阿里云百炼 / 硅基免费模型）。
              </p>
            </div>
            <div className="flex items-center justify-between gap-[8px]">
              <span className="text-[11px] truncate" style={{ color: 'var(--sf-text-3)' }}>
                暂无密钥可点右上角「免 Key 互动演示」
              </span>
              <button
                type="button"
                onClick={() => onJumpToProviderSection('asr')}
                className="sf-btn-secondary sf-btn-sm shrink-0"
              >
                {asrReady ? '查看 ASR 配置' : '选配 ASR'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
