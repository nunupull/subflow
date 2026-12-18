import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Loader2,
  Mic,
  Radio,
  Save,
  Server,
  ShieldCheck,
  Sparkles,
  Waves,
} from 'lucide-react';
import type {
  AsrProfile,
  DeepPartial,
  ExtensionSettings,
  HealthCheckResult,
  LlmProfile,
} from '@/shared/types';
import { SOURCE_LANGUAGES } from '@/shared/constants';
import {
  ensureHostPermissionInGesture,
  getActiveAsrProfile,
  getActiveLlmProfile,
  isAsrProfileConfigured,
  isLlmProfileConfigured,
  sendRuntimeMessage,
} from './runtime';
import {
  Field,
  PasswordInput,
  SectionCard,
  SegmentedControl,
  SettingRow,
  StatusBadge,
  Switch,
} from './ui';

interface ProvidersTabProps {
  settings: ExtensionSettings;
  resetCounter: number;
  onPatchSettings: (patch: DeepPartial<ExtensionSettings>, silent?: boolean) => Promise<boolean>;
  onNotify: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

const LLM_META: Record<string, { tag: string; note: string }> = {
  deepseek: { tag: '高性价比', note: '中文字幕断句与翻译表现均衡，OpenAI 兼容接口。' },
  openai: { tag: '通用稳定', note: '官方 GPT-5 Mini / 4.1 Mini，JSON 模式稳定。' },
  gemini: { tag: '原生接口', note: '长上下文强，支持将 thinkingBudget 设为 0 降本提速。' },
  'anthropic-claude': {
    tag: 'Prompt Caching',
    note: '原生 Anthropic /v1/messages 接口，自动启用系统提示词 Ephemeral Prompt Caching，长视频多批次翻译显著省费降延迟。',
  },
  siliconflow: { tag: '国内直连', note: '聚合 Qwen / DeepSeek 等开源大模型，访问延迟低。' },
  'groq-llm': { tag: '极速推理', note: 'LPU 超低延迟，适合流式字幕实时断句与翻译。' },
  ollama: { tag: '本地离线', note: '连接本机 Ollama（127.0.0.1:11434），无需 API Key。' },
  'custom-llm': { tag: '自定义', note: '任意 OpenAI / Gemini / Anthropic 兼容或自托管中转代理端点。' },
};

const ASR_META: Record<
  string,
  { badges: readonly { label: string; tone: 'live' | 'accent' | 'warn' | 'neutral' }[]; note: string }
> = {
  'deepgram-nova3': {
    badges: [
      { label: '实时流式 WS', tone: 'live' },
      { label: '词级时间戳', tone: 'accent' },
    ],
    note: 'WebSocket 浏览器直连，低延迟边播边出字，支持 multi 多语混合；参考成本约 $0.0043–$0.0077/分钟。',
  },
  'elevenlabs-scribe': {
    badges: [
      { label: '99 语种高精度', tone: 'live' },
      { label: '词级 + 说话人', tone: 'accent' },
    ],
    note: 'ElevenLabs Scribe v1 支持全片高精度词级时间戳、说话人分离及单次临时令牌实时 WebSocket 流式识别。',
  },
  assemblyai: {
    badges: [
      { label: 'Universal-2', tone: 'accent' },
      { label: '词级 + 说话人', tone: 'live' },
    ],
    note: 'AssemblyAI Universal-2 旗舰识别模型，支持异步全片词级对齐、说话人分离与实时流式转写。',
  },
  'groq-whisper-turbo': {
    badges: [
      { label: '极速推理', tone: 'accent' },
      { label: '词级时间戳', tone: 'live' },
    ],
    note: '分段 HTTP 速度极快且带词级时间戳；参考成本约 $0.04/小时（单次最小计费 10 秒，文件上限 25MB）。',
  },
  'aliyun-dashscope': {
    badges: [
      { label: '国内低延迟', tone: 'live' },
      { label: '中英混合优化', tone: 'accent' },
    ],
    note: '阿里云百炼 Paraformer-v2 / Qwen-Audio-ASR，针对中文、方言与中英混排技术分享优化，国内直连稳定。',
  },
  'siliconflow-sensevoice': {
    badges: [
      { label: '免费额度', tone: 'live' },
      { label: 'VAD 粗对齐', tone: 'warn' },
    ],
    note: 'SenseVoiceSmall 免费开放调用，不支持词级时间戳，将按 VAD 语音段边界粗对齐时间轴。',
  },
  'custom-asr': {
    badges: [
      { label: '自托管 / 代理', tone: 'neutral' },
      { label: 'OpenAI 兼容', tone: 'neutral' },
    ],
    note: '兼容 Speaches、faster-whisper-server、whisper.cpp 等 /v1/audio/transcriptions 接口。',
  },
};

function HealthFeedback({
  result,
  testing,
  testId,
}: {
  result: HealthCheckResult | null;
  testing: boolean;
  testId: string;
}) {
  if (testing) {
    return (
      <span
        data-testid={testId}
        className="inline-flex items-center gap-[6px] text-[12px]"
        style={{ color: 'var(--sf-text-2)' }}
      >
        <Loader2 className="w-[14px] h-[14px] animate-spin" style={{ color: 'var(--sf-accent)' }} />
        正在检测连接…
      </span>
    );
  }
  if (!result) return null;
  if (result.ok) {
    return (
      <span
        data-testid={testId}
        role="status"
        className="inline-flex items-center gap-[6px] px-[10px] py-[4px] rounded-full text-[12px] font-medium"
        style={{
          backgroundColor: 'var(--sf-live-soft)',
          color: '#6ee7b7',
          border: '1px solid rgba(52, 211, 153, 0.28)',
        }}
      >
        <CheckCircle2 className="w-[13px] h-[13px] shrink-0" />
        <span>
          连接成功
          {typeof result.latencyMs === 'number' ? ` · ${Math.round(result.latencyMs)} ms` : ''}
          {result.message ? `（${result.message}）` : ''}
        </span>
      </span>
    );
  }
  return (
    <span
      data-testid={testId}
      role="status"
      className="inline-flex items-start gap-[6px] px-[10px] py-[5px] rounded-[8px] text-[12px] leading-[17px]"
      style={{
        backgroundColor: 'var(--sf-error-soft)',
        color: '#fca5a5',
        border: '1px solid rgba(248, 113, 113, 0.28)',
      }}
    >
      <AlertCircle className="w-[14px] h-[14px] shrink-0 mt-[1px]" />
      <span>{result.error || result.message || result.errorCode || '连接失败，请检查配置。'}</span>
    </span>
  );
}

function replaceProfileById<T extends { id: string }>(profiles: readonly T[], updated: T): T[] {
  const exists = profiles.some((p) => p.id === updated.id);
  if (!exists) return [...profiles, updated];
  return profiles.map((p) => (p.id === updated.id ? updated : p));
}

export function ProvidersTab({
  settings,
  resetCounter,
  onPatchSettings,
  onNotify,
}: ProvidersTabProps) {
  const activeLlm = getActiveLlmProfile(settings)!;
  const activeAsr = getActiveAsrProfile(settings)!;

  const [llmDraft, setLlmDraft] = useState<LlmProfile>(activeLlm);
  const [asrDraft, setAsrDraft] = useState<AsrProfile>(activeAsr);
  const [companionDraft, setCompanionDraft] = useState(settings.companion);
  const [companionExpanded, setCompanionExpanded] = useState(settings.companion.enabled);

  const [llmTesting, setLlmTesting] = useState(false);
  const [llmResult, setLlmResult] = useState<HealthCheckResult | null>(null);
  const [asrTesting, setAsrTesting] = useState(false);
  const [asrResult, setAsrResult] = useState<HealthCheckResult | null>(null);
  const [companionTesting, setCompanionTesting] = useState(false);
  const [companionResult, setCompanionResult] = useState<HealthCheckResult | null>(null);

  const llmDirtyRef = useRef(false);
  const asrDirtyRef = useRef(false);
  const llmBlurTimerRef = useRef<number | null>(null);
  const asrBlurTimerRef = useRef<number | null>(null);
  const llmDraftRef = useRef(llmDraft);
  const asrDraftRef = useRef(asrDraft);
  const settingsRef = useRef(settings);

  llmDraftRef.current = llmDraft;
  asrDraftRef.current = asrDraft;
  settingsRef.current = settings;

  // Sync drafts when active profile changes or settings are reset/imported.
  useEffect(() => {
    setLlmDraft(activeLlm);
    llmDirtyRef.current = false;
    setLlmResult(null);
  }, [activeLlm.id, resetCounter]);

  useEffect(() => {
    setAsrDraft(activeAsr);
    asrDirtyRef.current = false;
    setAsrResult(null);
  }, [activeAsr.id, resetCounter]);

  useEffect(() => {
    setCompanionDraft(settings.companion);
    if (settings.companion.enabled) {
      setCompanionExpanded(true);
    }
  }, [resetCounter, settings.companion.enabled]);

  // Flush any pending unsaved text edits when switching tabs / unmounting.
  useEffect(() => {
    return () => {
      if (llmBlurTimerRef.current !== null) {
        window.clearTimeout(llmBlurTimerRef.current);
      }
      if (asrBlurTimerRef.current !== null) {
        window.clearTimeout(asrBlurTimerRef.current);
      }
      const patch: DeepPartial<ExtensionSettings> = {};
      if (llmDirtyRef.current) {
        patch.llm = {
          activeProfileId: llmDraftRef.current.id,
          profiles: replaceProfileById(settingsRef.current.llm.profiles, llmDraftRef.current),
        };
      }
      if (asrDirtyRef.current) {
        patch.asr = {
          activeProfileId: asrDraftRef.current.id,
          profiles: replaceProfileById(settingsRef.current.asr.profiles, asrDraftRef.current),
        };
      }
      if (patch.llm || patch.asr) {
        void onPatchSettings(patch, true);
      }
    };
  }, [onPatchSettings]);

  const updateLlmField = <K extends keyof LlmProfile>(key: K, value: LlmProfile[K]) => {
    llmDirtyRef.current = true;
    setLlmDraft((prev) => ({ ...prev, [key]: value }));
  };

  const updateAsrField = <K extends keyof AsrProfile>(key: K, value: AsrProfile[K]) => {
    asrDirtyRef.current = true;
    setAsrDraft((prev) => ({ ...prev, [key]: value }));
  };

  const clearLlmBlurTimer = () => {
    if (llmBlurTimerRef.current !== null) {
      window.clearTimeout(llmBlurTimerRef.current);
      llmBlurTimerRef.current = null;
    }
  };

  const clearAsrBlurTimer = () => {
    if (asrBlurTimerRef.current !== null) {
      window.clearTimeout(asrBlurTimerRef.current);
      asrBlurTimerRef.current = null;
    }
  };

  const handleLlmInputBlur = (e: React.FocusEvent<HTMLElement>) => {
    if (!llmDirtyRef.current) return;
    const related = e.relatedTarget as HTMLElement | null;
    if (
      related?.closest(
        '[data-testid="sf-test-llm"], [data-testid="sf-save-llm"], [data-testid^="sf-llm-preset-"]',
      )
    ) {
      return;
    }
    clearLlmBlurTimer();
    llmBlurTimerRef.current = window.setTimeout(() => {
      llmBlurTimerRef.current = null;
      if (llmDirtyRef.current) {
        void persistLlm(llmDraftRef.current, true);
      }
    }, 180);
  };

  const handleAsrInputBlur = (e: React.FocusEvent<HTMLElement>) => {
    if (!asrDirtyRef.current) return;
    const related = e.relatedTarget as HTMLElement | null;
    if (
      related?.closest(
        '[data-testid="sf-test-asr"], [data-testid="sf-save-asr"], [data-testid^="sf-asr-preset-"]',
      )
    ) {
      return;
    }
    clearAsrBlurTimer();
    asrBlurTimerRef.current = window.setTimeout(() => {
      asrBlurTimerRef.current = null;
      if (asrDirtyRef.current) {
        void persistAsr(asrDraftRef.current, true);
      }
    }, 180);
  };

  const persistLlm = async (draftToSave: LlmProfile = llmDraftRef.current, silent = false) => {
    clearLlmBlurTimer();
    const cleaned: LlmProfile = {
      ...draftToSave,
      baseUrl: draftToSave.baseUrl.trim(),
      apiKey: draftToSave.apiKey.trim(),
      model: draftToSave.model.trim(),
    };
    const nextProfiles = replaceProfileById(settingsRef.current.llm.profiles, cleaned);
    llmDirtyRef.current = false;
    const ok = await onPatchSettings(
      {
        onboardingCompleted: true,
        llm: {
          activeProfileId: cleaned.id,
          profiles: nextProfiles,
        },
      },
      silent,
    );
    return { ok, profile: cleaned };
  };

  const persistAsr = async (draftToSave: AsrProfile = asrDraftRef.current, silent = false) => {
    clearAsrBlurTimer();
    const cleaned: AsrProfile = {
      ...draftToSave,
      baseUrl: draftToSave.baseUrl.trim(),
      apiKey: draftToSave.apiKey.trim(),
      model: draftToSave.model.trim(),
    };
    const nextProfiles = replaceProfileById(settingsRef.current.asr.profiles, cleaned);
    asrDirtyRef.current = false;
    const ok = await onPatchSettings(
      {
        asr: {
          activeProfileId: cleaned.id,
          profiles: nextProfiles,
        },
      },
      silent,
    );
    return { ok, profile: cleaned };
  };

  const handleSelectLlmProfile = async (profileId: string) => {
    clearLlmBlurTimer();
    if (profileId === llmDraft.id) return;
    let profiles = settingsRef.current.llm.profiles;
    if (llmDirtyRef.current) {
      profiles = replaceProfileById(profiles, {
        ...llmDraftRef.current,
        baseUrl: llmDraftRef.current.baseUrl.trim(),
        apiKey: llmDraftRef.current.apiKey.trim(),
        model: llmDraftRef.current.model.trim(),
      });
      llmDirtyRef.current = false;
    }
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;
    setLlmDraft(target);
    setLlmResult(null);
    await onPatchSettings({ llm: { activeProfileId: profileId, profiles } }, true);
  };

  const handleSelectAsrProfile = async (profileId: string) => {
    clearAsrBlurTimer();
    if (profileId === asrDraft.id) return;
    let profiles = settingsRef.current.asr.profiles;
    if (asrDirtyRef.current) {
      profiles = replaceProfileById(profiles, {
        ...asrDraftRef.current,
        baseUrl: asrDraftRef.current.baseUrl.trim(),
        apiKey: asrDraftRef.current.apiKey.trim(),
        model: asrDraftRef.current.model.trim(),
      });
      asrDirtyRef.current = false;
    }
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;
    setAsrDraft(target);
    setAsrResult(null);
    await onPatchSettings({ asr: { activeProfileId: profileId, profiles } }, true);
  };

  const handleTestLlm = async () => {
    const current = llmDraftRef.current;
    setLlmResult(null);
    setLlmTesting(true);
    try {
      // Request optional host permission immediately inside the click gesture.
      const perm = await ensureHostPermissionInGesture(current.baseUrl);
      if (!perm.granted) {
        setLlmResult({
          ok: false,
          errorCode: 'HOST_PERMISSION_REQUIRED',
          error: perm.reason || '未授予访问该接口域名的权限。',
        });
        return;
      }
      const { ok, profile } = await persistLlm(current, true);
      if (!ok) {
        setLlmResult({ ok: false, error: '保存配置失败，请重试。' });
        return;
      }
      const res = await sendRuntimeMessage({ type: 'TEST_LLM', profile });
      if (!res.ok) {
        setLlmResult({ ok: false, errorCode: res.error.code, error: res.error.message });
        return;
      }
      setLlmResult(res.data);
      if (res.data.ok) {
        onNotify('LLM 配置已保存并测试通过', 'success');
      }
    } finally {
      setLlmTesting(false);
    }
  };

  const handleTestAsr = async () => {
    const current = asrDraftRef.current;
    setAsrResult(null);
    setAsrTesting(true);
    try {
      const perm = await ensureHostPermissionInGesture(current.baseUrl);
      if (!perm.granted) {
        setAsrResult({
          ok: false,
          errorCode: 'HOST_PERMISSION_REQUIRED',
          error: perm.reason || '未授予访问该接口域名的权限。',
        });
        return;
      }
      const { ok, profile } = await persistAsr(current, true);
      if (!ok) {
        setAsrResult({ ok: false, error: '保存配置失败，请重试。' });
        return;
      }
      const res = await sendRuntimeMessage({ type: 'TEST_ASR', profile });
      if (!res.ok) {
        setAsrResult({ ok: false, errorCode: res.error.code, error: res.error.message });
        return;
      }
      setAsrResult(res.data);
      if (res.data.ok) {
        onNotify('ASR 配置已保存并测试通过', 'success');
      }
    } finally {
      setAsrTesting(false);
    }
  };

  const handleToggleCompanion = async (enabled: boolean) => {
    const next = { ...companionDraft, enabled };
    setCompanionDraft(next);
    if (enabled) setCompanionExpanded(true);
    await onPatchSettings({ companion: next });
  };

  const handleSaveCompanion = async (next = companionDraft, silent = false) => {
    const cleaned = {
      ...next,
      baseUrl: next.baseUrl.trim(),
      apiKey: (next.apiKey ?? '').trim(),
    };
    setCompanionDraft(cleaned);
    await onPatchSettings({ companion: cleaned }, silent);
    return cleaned;
  };

  const handleTestCompanion = async () => {
    setCompanionResult(null);
    setCompanionTesting(true);
    try {
      const perm = await ensureHostPermissionInGesture(companionDraft.baseUrl);
      if (!perm.granted) {
        setCompanionResult({
          ok: false,
          errorCode: 'HOST_PERMISSION_REQUIRED',
          error: perm.reason || '未授予访问伴生服务地址的权限。',
        });
        return;
      }
      const cleaned = await handleSaveCompanion(companionDraft, true);
      const res = await sendRuntimeMessage({ type: 'TEST_COMPANION', config: cleaned });
      if (!res.ok) {
        setCompanionResult({ ok: false, errorCode: res.error.code, error: res.error.message });
        return;
      }
      setCompanionResult(res.data);
      if (res.data.ok) {
        onNotify('本地伴生服务连接正常', 'success');
      }
    } finally {
      setCompanionTesting(false);
    }
  };

  const streamAsrProfiles = settings.asr.profiles.filter((p) => p.streaming);
  const batchAsrProfiles = settings.asr.profiles.filter((p) => !p.streaming);
  const configuredStreamCount = streamAsrProfiles.filter((p) =>
    isAsrProfileConfigured(p.id === asrDraft.id ? asrDraft : p),
  ).length;
  const configuredBatchCount = batchAsrProfiles.filter((p) =>
    isAsrProfileConfigured(p.id === asrDraft.id ? asrDraft : p),
  ).length;

  const llmMeta = LLM_META[llmDraft.id];
  const asrMeta = ASR_META[asrDraft.id];

  return (
    <div className="flex flex-col gap-[18px]">
      {/* LLM Configuration */}
      <SectionCard
        testId="sf-llm-card"
        icon={<Cpu className="w-[16px] h-[16px]" />}
        title="大语言模型（LLM）"
        description="用于 AI 智能断句（标点恢复与完整语义分句）及上下文双语翻译。"
        action={
          isLlmProfileConfigured(llmDraft) ? (
            <StatusBadge tone="live" dot>
              已就绪
            </StatusBadge>
          ) : (
            <StatusBadge tone="warn" dot>
              待配置 Key
            </StatusBadge>
          )
        }
      >
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-[8px]" role="radiogroup" aria-label="选择 LLM 服务商">
          {settings.llm.profiles.map((profile) => {
            const effective = profile.id === llmDraft.id ? llmDraft : profile;
            const selected = profile.id === llmDraft.id;
            const configured = isLlmProfileConfigured(effective);
            const meta = LLM_META[profile.id];
            return (
              <button
                key={profile.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={`sf-llm-preset-${profile.id}`}
                onClick={() => void handleSelectLlmProfile(profile.id)}
                className="text-left p-[10px] rounded-[10px] cursor-pointer transition-all duration-150 flex flex-col gap-[4px] min-w-0"
                style={{
                  backgroundColor: selected ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
                  border: selected
                    ? '1px solid rgba(129, 140, 248, 0.55)'
                    : '1px solid var(--sf-border-subtle)',
                }}
              >
                <div className="flex items-center justify-between gap-[6px]">
                  <span
                    className="text-[12px] font-semibold truncate"
                    style={{ color: 'var(--sf-text-1)' }}
                  >
                    {profile.name}
                  </span>
                  {selected ? (
                    <Check className="w-[13px] h-[13px] shrink-0" style={{ color: 'var(--sf-accent)' }} />
                  ) : configured ? (
                    <span
                      className="w-[6px] h-[6px] rounded-full shrink-0"
                      style={{ backgroundColor: 'var(--sf-live)' }}
                      title="已配置"
                    />
                  ) : null}
                </div>
                <span className="text-[11px] truncate" style={{ color: 'var(--sf-text-3)' }}>
                  {meta?.tag ??
                    (profile.kind === 'gemini'
                      ? 'Gemini 原生'
                      : profile.kind === 'anthropic'
                        ? 'Claude 原生'
                        : 'OpenAI 兼容')}
                </span>
              </button>
            );
          })}
        </div>

        <div
          className="rounded-[12px] p-[14px] flex flex-col gap-[12px]"
          style={{
            backgroundColor: 'rgba(14, 15, 20, 0.55)',
            border: '1px solid var(--sf-border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-[8px] flex-wrap">
            <div className="flex items-center gap-[8px]">
              <Sparkles className="w-[14px] h-[14px]" style={{ color: 'var(--sf-accent)' }} />
              <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                {llmDraft.name}
              </span>
              <StatusBadge tone="neutral">
                {llmDraft.kind === 'gemini'
                  ? 'Google Gemini 原生'
                  : llmDraft.kind === 'anthropic'
                    ? 'Anthropic Claude 原生 · Prompt Caching'
                    : 'OpenAI 兼容'}
              </StatusBadge>
            </div>
            {llmDraft.id === 'custom-llm' && (
              <SegmentedControl
                size="sm"
                value={llmDraft.kind}
                onChange={(kind) => {
                  updateLlmField('kind', kind);
                  void persistLlm({ ...llmDraftRef.current, kind }, true);
                }}
                options={[
                  { value: 'openai-compatible', label: 'OpenAI 兼容' },
                  { value: 'gemini', label: 'Gemini 原生' },
                  { value: 'anthropic', label: 'Claude 原生' },
                ]}
              />
            )}
          </div>
          {llmMeta?.note && (
            <p className="m-0 text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              {llmMeta.note}
            </p>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
            <Field label="接口地址（Base URL）" htmlFor="sf-llm-base-url">
              <input
                id="sf-llm-base-url"
                data-testid="sf-llm-base-url"
                type="url"
                className="sf-input sf-mono"
                value={llmDraft.baseUrl}
                onChange={(e) => updateLlmField('baseUrl', e.target.value)}
                onBlur={handleLlmInputBlur}
                placeholder="https://api.openai.com/v1"
                spellCheck={false}
              />
            </Field>

            <Field
              label="API Key"
              htmlFor="sf-llm-api-key"
              hint={llmDraft.id === 'ollama' ? '本地 Ollama 通常无需密钥，可留空。' : undefined}
            >
              <PasswordInput
                id="sf-llm-api-key"
                testId="sf-llm-api-key"
                value={llmDraft.apiKey}
                onChange={(val) => updateLlmField('apiKey', val)}
                onBlur={handleLlmInputBlur}
                placeholder={llmDraft.id === 'ollama' ? '可选（本地免填）' : 'sk-...'}
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
            <Field label="模型名称（Model）" htmlFor="sf-llm-model">
              <input
                id="sf-llm-model"
                data-testid="sf-llm-model"
                type="text"
                className="sf-input sf-mono"
                value={llmDraft.model}
                onChange={(e) => updateLlmField('model', e.target.value)}
                onBlur={handleLlmInputBlur}
                placeholder="例如 deepseek-flash / gpt-5-mini"
                spellCheck={false}
              />
              {llmDraft.availableModels && llmDraft.availableModels.length > 0 && (
                <div className="flex flex-wrap gap-[6px] mt-[4px]">
                  {llmDraft.availableModels.map((modelName) => {
                    const active = llmDraft.model === modelName;
                    return (
                      <button
                        key={modelName}
                        type="button"
                        onClick={() => {
                          updateLlmField('model', modelName);
                          void persistLlm({ ...llmDraftRef.current, model: modelName }, true);
                        }}
                        className="px-[7px] py-[2px] rounded-[6px] text-[11px] sf-mono cursor-pointer transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
                          color: active ? '#c7d2fe' : 'var(--sf-text-3)',
                          border: active
                            ? '1px solid rgba(129, 140, 248, 0.4)'
                            : '1px solid var(--sf-border-subtle)',
                        }}
                      >
                        {modelName}
                      </button>
                    );
                  })}
                </div>
              )}
            </Field>

            {llmDraft.kind === 'gemini' ? (
              <Field
                label="思考预算（thinkingBudget）"
                htmlFor="sf-llm-thinking-budget"
                hint="Gemini 2.5 推荐设为 0，关闭深度思考可显著降低翻译延迟与费用。"
              >
                <input
                  id="sf-llm-thinking-budget"
                  data-testid="sf-llm-thinking-budget"
                  type="number"
                  min={0}
                  max={24576}
                  step={128}
                  className="sf-input sf-mono"
                  value={llmDraft.thinkingBudget ?? 0}
                  onChange={(e) =>
                    updateLlmField('thinkingBudget', Math.max(0, Number(e.target.value) || 0))
                  }
                  onBlur={handleLlmInputBlur}
                />
              </Field>
            ) : (
              <Field
                label="采样温度（Temperature）"
                htmlFor="sf-llm-temperature"
                hint="断句与字幕翻译建议使用较低值（0.0–0.3）以保证结构稳定。"
              >
                <input
                  id="sf-llm-temperature"
                  type="number"
                  min={0}
                  max={1.5}
                  step={0.05}
                  className="sf-input sf-mono"
                  value={settings.llm.temperature}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (!Number.isNaN(num)) {
                      void onPatchSettings(
                        { llm: { temperature: Math.max(0, Math.min(1.5, num)) } },
                        true,
                      );
                    }
                  }}
                />
              </Field>
            )}
          </div>

          <div className="flex items-center gap-[10px] flex-wrap pt-[4px]">
            <button
              type="button"
              data-testid="sf-test-llm"
              className="sf-btn-primary"
              disabled={llmTesting}
              onClick={() => void handleTestLlm()}
            >
              {llmTesting ? (
                <Loader2 className="w-[14px] h-[14px] animate-spin" />
              ) : (
                <CheckCircle2 className="w-[14px] h-[14px]" />
              )}
              保存并测试连接
            </button>
            <button
              type="button"
              data-testid="sf-save-llm"
              className="sf-btn-secondary"
              disabled={llmTesting}
              onClick={async () => {
                const { ok } = await persistLlm(llmDraftRef.current, false);
                if (ok) setLlmResult(null);
              }}
            >
              <Save className="w-[13px] h-[13px]" />
              仅保存
            </button>
            <HealthFeedback result={llmResult} testing={llmTesting} testId="sf-test-llm-result" />
          </div>
        </div>

        {/* Fallback LLM Failover Selector */}
        <div
          className="rounded-[10px] px-[14px] py-[11px] flex flex-col sm:flex-row sm:items-center justify-between gap-[12px]"
          style={{
            backgroundColor: 'rgba(255, 255, 255, 0.025)',
            border: '1px solid var(--sf-border-subtle)',
          }}
        >
          <div className="min-w-0 flex-1">
            <label
              htmlFor="sf-llm-fallback-select"
              className="text-[13px] font-medium block"
              style={{ color: 'var(--sf-text-1)' }}
            >
              备用故障转移模型（Fallback LLM）
            </label>
            <span className="text-[12px] leading-[17px]" style={{ color: 'var(--sf-text-3)' }}>
              当主模型遭遇 429 限流或 5xx 服务异常时，自动无缝切换至已配置密钥的备用模型继续完成断句与翻译。
            </span>
          </div>
          <div className="w-full sm:w-[236px] shrink-0">
            <select
              id="sf-llm-fallback-select"
              data-testid="sf-llm-fallback"
              className="sf-select"
              value={settings.llm.fallbackProfileId ?? ''}
              onChange={(e) =>
                void onPatchSettings({ llm: { fallbackProfileId: e.target.value } })
              }
            >
              <option value="">不启用备用故障转移</option>
              {settings.llm.profiles
                .filter((p) => p.id !== llmDraft.id)
                .map((p) => {
                  const ready = isLlmProfileConfigured(p);
                  return (
                    <option key={p.id} value={p.id}>
                      {p.name} ({ready ? '已就绪' : '待填 Key'})
                    </option>
                  );
                })}
            </select>
          </div>
        </div>
      </SectionCard>

      {/* ASR Configuration */}
      <SectionCard
        testId="sf-asr-card"
        icon={<Mic className="w-[16px] h-[16px]" />}
        title="语音识别（ASR）"
        description="仅用于无原生字幕视频的实时识别；有字幕视频不会产生 ASR 费用。"
        action={
          isAsrProfileConfigured(asrDraft) ? (
            <StatusBadge tone="live" dot>
              当前已就绪
            </StatusBadge>
          ) : (
            <StatusBadge tone="neutral" dot>
              未配置
            </StatusBadge>
          )
        }
      >
        <SettingRow
          label="偏好识别模式"
          description="可同时为「实时流式」与「分段 HTTP」分别保存 Key；当前选中的服务商将作为默认识别引擎。"
        >
          <SegmentedControl
            size="sm"
            testId="sf-asr-preferred-mode"
            value={settings.asr.preferredMode}
            onChange={(preferredMode) => void onPatchSettings({ asr: { preferredMode } })}
            options={[
              { value: 'auto', label: '自动', testId: 'sf-asr-mode-auto' },
              { value: 'stream', label: '实时流式', testId: 'sf-asr-mode-stream' },
              { value: 'batch', label: '分段 HTTP', testId: 'sf-asr-mode-batch' },
            ]}
          />
        </SettingRow>

        {/* Streaming group */}
        <div className="flex flex-col gap-[8px]">
          <div className="flex items-center justify-between">
            <span
              className="inline-flex items-center gap-[6px] text-[12px] font-medium"
              style={{ color: 'var(--sf-text-2)' }}
            >
              <Radio className="w-[13px] h-[13px]" style={{ color: 'var(--sf-live)' }} />
              实时流式首选（WebSocket）
            </span>
            <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
              已配置 {configuredStreamCount} / {streamAsrProfiles.length}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-[8px]">
            {streamAsrProfiles.map((profile) => {
              const effective = profile.id === asrDraft.id ? asrDraft : profile;
              const selected = profile.id === asrDraft.id;
              const configured = isAsrProfileConfigured(effective);
              const meta = ASR_META[profile.id];
              return (
                <button
                  key={profile.id}
                  type="button"
                  data-testid={`sf-asr-preset-${profile.id}`}
                  aria-pressed={selected}
                  onClick={() => void handleSelectAsrProfile(profile.id)}
                  className="text-left p-[12px] rounded-[10px] cursor-pointer transition-all duration-150 flex flex-col gap-[6px]"
                  style={{
                    backgroundColor: selected ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
                    border: selected
                      ? '1px solid rgba(129, 140, 248, 0.55)'
                      : '1px solid var(--sf-border-subtle)',
                  }}
                >
                  <div className="flex items-center justify-between gap-[8px] flex-wrap">
                    <div className="flex items-center gap-[8px] flex-wrap">
                      <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                        {profile.name}
                      </span>
                      {meta?.badges.map((b) => (
                        <StatusBadge key={b.label} tone={b.tone}>
                          {b.label}
                        </StatusBadge>
                      ))}
                    </div>
                    <div className="flex items-center gap-[6px]">
                      {configured && <StatusBadge tone="live" dot>已配置</StatusBadge>}
                      {selected && <StatusBadge tone="accent">当前启用</StatusBadge>}
                    </div>
                  </div>
                  {meta?.note && (
                    <p className="m-0 text-[12px] leading-[17px]" style={{ color: 'var(--sf-text-3)' }}>
                      {meta.note}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Batch HTTP group */}
        <div className="flex flex-col gap-[8px]">
          <div className="flex items-center justify-between">
            <span
              className="inline-flex items-center gap-[6px] text-[12px] font-medium"
              style={{ color: 'var(--sf-text-2)' }}
            >
              <Waves className="w-[13px] h-[13px]" style={{ color: 'var(--sf-accent)' }} />
              分段 HTTP 首选（VAD 静音切片）
            </span>
            <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
              已配置 {configuredBatchCount} / {batchAsrProfiles.length}
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-[8px]">
            {batchAsrProfiles.map((profile) => {
              const effective = profile.id === asrDraft.id ? asrDraft : profile;
              const selected = profile.id === asrDraft.id;
              const configured = isAsrProfileConfigured(effective);
              const meta = ASR_META[profile.id];
              return (
                <button
                  key={profile.id}
                  type="button"
                  data-testid={`sf-asr-preset-${profile.id}`}
                  aria-pressed={selected}
                  onClick={() => void handleSelectAsrProfile(profile.id)}
                  className="text-left p-[11px] rounded-[10px] cursor-pointer transition-all duration-150 flex flex-col gap-[6px]"
                  style={{
                    backgroundColor: selected ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
                    border: selected
                      ? '1px solid rgba(129, 140, 248, 0.55)'
                      : '1px solid var(--sf-border-subtle)',
                  }}
                >
                  <div className="flex items-start justify-between gap-[6px]">
                    <span className="text-[12px] font-semibold leading-[17px]" style={{ color: 'var(--sf-text-1)' }}>
                      {profile.name}
                    </span>
                    {selected ? (
                      <Check className="w-[13px] h-[13px] shrink-0 mt-[2px]" style={{ color: 'var(--sf-accent)' }} />
                    ) : configured ? (
                      <span
                        className="w-[6px] h-[6px] rounded-full shrink-0 mt-[5px]"
                        style={{ backgroundColor: 'var(--sf-live)' }}
                        title="已配置"
                      />
                    ) : null}
                  </div>
                  {meta?.badges && (
                    <div className="flex flex-wrap gap-[4px]">
                      {meta.badges.map((b) => (
                        <StatusBadge key={b.label} tone={b.tone}>
                          {b.label}
                        </StatusBadge>
                      ))}
                    </div>
                  )}
                  {meta?.note && (
                    <p className="m-0 text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
                      {meta.note}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Active ASR editor */}
        <div
          className="rounded-[12px] p-[14px] flex flex-col gap-[12px]"
          style={{
            backgroundColor: 'rgba(14, 15, 20, 0.55)',
            border: '1px solid var(--sf-border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-[8px] flex-wrap">
            <span className="text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              正在编辑：{asrDraft.name}
            </span>
            <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
              {asrDraft.streaming ? 'WebSocket 实时流式' : 'HTTP 分段转写'} ·{' '}
              {asrDraft.wordTimestamps ? '支持词级时间戳' : '段级/VAD 粗对齐'}
            </span>
          </div>
          {asrMeta?.note && (
            <p className="m-0 text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              {asrMeta.note}
            </p>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
            <Field label="接口地址（Base URL / WS URL）" htmlFor="sf-asr-base-url">
              <input
                id="sf-asr-base-url"
                data-testid="sf-asr-base-url"
                type="text"
                className="sf-input sf-mono"
                value={asrDraft.baseUrl}
                onChange={(e) => updateAsrField('baseUrl', e.target.value)}
                onBlur={handleAsrInputBlur}
                placeholder={
                  asrDraft.streaming
                    ? 'wss://api.deepgram.com/v1/listen'
                    : 'https://api.groq.com/openai/v1'
                }
                spellCheck={false}
              />
            </Field>

            <Field label="API Key" htmlFor="sf-asr-api-key">
              <PasswordInput
                id="sf-asr-api-key"
                testId="sf-asr-api-key"
                value={asrDraft.apiKey}
                onChange={(val) => updateAsrField('apiKey', val)}
                onBlur={handleAsrInputBlur}
                placeholder={asrDraft.id === 'custom-asr' ? '可选（本地自托管可留空）' : '输入 API Key'}
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
            <Field label="识别模型（Model）" htmlFor="sf-asr-model">
              <input
                id="sf-asr-model"
                data-testid="sf-asr-model"
                type="text"
                className="sf-input sf-mono"
                value={asrDraft.model}
                onChange={(e) => updateAsrField('model', e.target.value)}
                onBlur={handleAsrInputBlur}
                placeholder="例如 nova-3 / whisper-large-v3-turbo"
                spellCheck={false}
              />
              {asrDraft.availableModels && asrDraft.availableModels.length > 0 && (
                <div className="flex flex-wrap gap-[6px] mt-[4px]">
                  {asrDraft.availableModels.map((modelName) => {
                    const active = asrDraft.model === modelName;
                    return (
                      <button
                        key={modelName}
                        type="button"
                        onClick={() => {
                          updateAsrField('model', modelName);
                          void persistAsr({ ...asrDraftRef.current, model: modelName }, true);
                        }}
                        className="px-[7px] py-[2px] rounded-[6px] text-[11px] sf-mono cursor-pointer transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
                          color: active ? '#c7d2fe' : 'var(--sf-text-3)',
                          border: active
                            ? '1px solid rgba(129, 140, 248, 0.4)'
                            : '1px solid var(--sf-border-subtle)',
                        }}
                      >
                        {modelName}
                      </button>
                    );
                  })}
                </div>
              )}
            </Field>

            <Field label="默认识别语言" htmlFor="sf-asr-language">
              <select
                id="sf-asr-language"
                data-testid="sf-asr-language"
                className="sf-select"
                value={asrDraft.language ?? 'auto'}
                onChange={(e) => {
                  updateAsrField('language', e.target.value);
                  void persistAsr({ ...asrDraftRef.current, language: e.target.value }, true);
                }}
              >
                {SOURCE_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label} ({lang.code})
                  </option>
                ))}
              </select>
            </Field>
          </div>

          {(asrDraft.kind === 'deepgram' ||
            asrDraft.kind === 'elevenlabs-scribe' ||
            asrDraft.kind === 'assemblyai') && (
            <div className="pt-[2px]">
              <SettingRow
                label="说话人分离（Diarize）"
                description="尝试区分多位发言人，配合样式页「显示说话人标签」使用。"
                bordered={false}
              >
                <Switch
                  checked={Boolean(asrDraft.diarize)}
                  ariaLabel="说话人分离"
                  onChange={(diarize) => {
                    updateAsrField('diarize', diarize);
                    void persistAsr({ ...asrDraftRef.current, diarize }, true);
                  }}
                />
              </SettingRow>
            </div>
          )}

          <div className="flex items-center gap-[10px] flex-wrap pt-[4px]">
            <button
              type="button"
              data-testid="sf-test-asr"
              className="sf-btn-primary"
              disabled={asrTesting}
              onClick={() => void handleTestAsr()}
            >
              {asrTesting ? (
                <Loader2 className="w-[14px] h-[14px] animate-spin" />
              ) : (
                <CheckCircle2 className="w-[14px] h-[14px]" />
              )}
              保存并测试连接
            </button>
            <button
              type="button"
              data-testid="sf-save-asr"
              className="sf-btn-secondary"
              disabled={asrTesting}
              onClick={async () => {
                const { ok } = await persistAsr(asrDraftRef.current, false);
                if (ok) setAsrResult(null);
              }}
            >
              <Save className="w-[13px] h-[13px]" />
              仅保存
            </button>
            <HealthFeedback result={asrResult} testing={asrTesting} testId="sf-test-asr-result" />
          </div>
        </div>
      </SectionCard>

      {/* Optional Local Companion Service */}
      <section
        data-testid="sf-companion-card"
        className="sf-card p-[20px] flex flex-col gap-[14px]"
      >
        <div className="flex items-start justify-between gap-[12px]">
          <button
            type="button"
            onClick={() => setCompanionExpanded((prev) => !prev)}
            className="flex items-start gap-[10px] text-left bg-transparent border-0 p-0 cursor-pointer min-w-0 flex-1"
          >
            <div
              className="w-[30px] h-[30px] rounded-[8px] flex items-center justify-center shrink-0 mt-[1px]"
              style={{
                backgroundColor: 'rgba(255, 255, 255, 0.06)',
                color: 'var(--sf-text-2)',
              }}
            >
              <Server className="w-[15px] h-[15px]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-[8px] flex-wrap">
                <h2 className="m-0 text-[15px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                  可选本地伴生服务
                </h2>
                <StatusBadge tone="accent">Python 3.12+ 零依赖就绪</StatusBadge>
                {companionExpanded ? (
                  <ChevronDown className="w-[14px] h-[14px]" style={{ color: 'var(--sf-text-3)' }} />
                ) : (
                  <ChevronRight className="w-[14px] h-[14px]" style={{ color: 'var(--sf-text-3)' }} />
                )}
              </div>
              <p className="m-0 mt-[3px] text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-2)' }}>
                当前版本已可纯浏览器零安装使用；若后续希望无字幕视频支持全片异步生成，可开启连接本地伴生服务（默认{' '}
                <code className="sf-mono text-[11px]">http://127.0.0.1:8765</code>）。
              </p>
            </div>
          </button>
          <Switch
            checked={companionDraft.enabled}
            ariaLabel="启用本地伴生服务"
            testId="sf-companion-enabled"
            onChange={(enabled) => void handleToggleCompanion(enabled)}
          />
        </div>

        {companionExpanded && (
          <div
            className="rounded-[12px] p-[14px] flex flex-col gap-[12px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.55)',
              border: '1px solid var(--sf-border-subtle)',
              opacity: companionDraft.enabled ? 1 : 0.78,
            }}
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
              <Field label="伴生服务地址" htmlFor="sf-companion-base-url">
                <input
                  id="sf-companion-base-url"
                  data-testid="sf-companion-base-url"
                  type="url"
                  className="sf-input sf-mono"
                  value={companionDraft.baseUrl}
                  onChange={(e) =>
                    setCompanionDraft((prev) => ({ ...prev, baseUrl: e.target.value }))
                  }
                  onBlur={() => void handleSaveCompanion(companionDraft, true)}
                  placeholder="http://127.0.0.1:8765"
                  spellCheck={false}
                />
              </Field>
              <Field label="访问令牌 Token（可选）" htmlFor="sf-companion-token">
                <PasswordInput
                  id="sf-companion-token"
                  testId="sf-companion-token"
                  value={companionDraft.apiKey ?? ''}
                  onChange={(apiKey) => setCompanionDraft((prev) => ({ ...prev, apiKey }))}
                  onBlur={() => void handleSaveCompanion(companionDraft, true)}
                  placeholder="本地未开启鉴权可留空"
                />
              </Field>
            </div>

            <div className="flex flex-col">
              <SettingRow
                label="无字幕视频优先全片异步生成"
                description="启用后由伴生服务提取全片音轨并一次性生成完整字幕，支持任意拖拽。"
              >
                <Switch
                  checked={companionDraft.preferFullBatch}
                  ariaLabel="优先全片异步生成"
                  disabled={!companionDraft.enabled}
                  onChange={(preferFullBatch) => {
                    const next = { ...companionDraft, preferFullBatch };
                    setCompanionDraft(next);
                    void handleSaveCompanion(next, true);
                  }}
                />
              </SettingRow>
              <SettingRow
                label="作为 WebSocket 代理（可选）"
                description="用于不支持浏览器直连鉴权头的流式 ASR 服务商。"
                bordered={false}
              >
                <Switch
                  checked={companionDraft.useAsWsProxy}
                  ariaLabel="作为 WebSocket 代理"
                  disabled={!companionDraft.enabled}
                  onChange={(useAsWsProxy) => {
                    const next = { ...companionDraft, useAsWsProxy };
                    setCompanionDraft(next);
                    void handleSaveCompanion(next, true);
                  }}
                />
              </SettingRow>
            </div>

            <div className="flex items-center gap-[10px] flex-wrap pt-[2px]">
              <button
                type="button"
                data-testid="sf-test-companion"
                className="sf-btn-secondary"
                disabled={companionTesting}
                onClick={() => void handleTestCompanion()}
              >
                {companionTesting ? (
                  <Loader2 className="w-[14px] h-[14px] animate-spin" />
                ) : (
                  <Server className="w-[13px] h-[13px]" />
                )}
                健康检查
              </button>
              <HealthFeedback
                result={companionResult}
                testing={companionTesting}
                testId="sf-test-companion-result"
              />
            </div>
          </div>
        )}
      </section>

      {/* Privacy & Security Notice */}
      <section
        data-testid="sf-privacy-card"
        className="rounded-[14px] p-[16px] flex items-start gap-[12px]"
        style={{
          backgroundColor: 'rgba(52, 211, 153, 0.06)',
          border: '1px solid rgba(52, 211, 153, 0.2)',
        }}
      >
        <div
          className="w-[30px] h-[30px] rounded-[8px] flex items-center justify-center shrink-0 mt-[1px]"
          style={{
            backgroundColor: 'var(--sf-live-soft)',
            color: 'var(--sf-live)',
          }}
        >
          <ShieldCheck className="w-[16px] h-[16px]" />
        </div>
        <div className="flex flex-col gap-[4px] min-w-0">
          <h3 className="m-0 text-[13px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
            本地隐私与密钥安全说明
          </h3>
          <p className="m-0 text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-2)' }}>
            所有 API Key 仅存储在你本机的 <code className="sf-mono text-[11px]">chrome.storage.local</code>{' '}
            中，<strong>绝不会</strong>上传到任何第三方中转服务器或暴露给视频网页脚本。所有模型与语音识别请求均由扩展后台直接发往你填写的服务商地址；字幕缓存仅保存在本地 IndexedDB，导出设置时默认脱敏不含密钥。
          </p>
        </div>
      </section>
    </div>
  );
}
