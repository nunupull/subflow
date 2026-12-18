import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Keyboard,
  Languages,
  Plus,
  RotateCcw,
  Scissors,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  CustomAiExpert,
  DeepPartial,
  ExtensionSettings,
  GlossaryItem,
  SegmentMode,
  SegmentationGranularity,
  SiteRuleOverride,
  TranslationStyle,
} from '@/shared/types';
import {
  DEFAULT_SETTINGS,
  GRANULARITY_PRESETS,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
} from '@/shared/constants';
import {
  AiRefineControlCard,
  BUILTIN_EXPERT_OPTIONS,
} from '@/components/refine/AiRefineControlCard';
import { normalizeDomainLine, openChromeShortcutsPage } from './runtime';
import {
  Field,
  SectionCard,
  SegmentedControl,
  SettingRow,
  StatusBadge,
  Switch,
} from './ui';

interface PipelineTabProps {
  settings: ExtensionSettings;
  resetCounter: number;
  onPatchSettings: (patch: DeepPartial<ExtensionSettings>, silent?: boolean) => Promise<boolean>;
  onNotify: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

function formatKeyEvent(e: React.KeyboardEvent<HTMLButtonElement>): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');
  if (parts.length === 0) return null;

  let key = e.key;
  if (key === ' ') key = 'Space';
  else if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  return parts.join('+');
}

function ShortcutRecorder({
  value,
  defaultValue,
  onChange,
  testId,
}: {
  value: string;
  defaultValue: string;
  onChange: (next: string) => void;
  testId: string;
}) {
  const [recording, setRecording] = useState(false);

  return (
    <div className="inline-flex items-center gap-[6px]">
      <button
        type="button"
        data-testid={testId}
        onClick={() => setRecording((prev) => !prev)}
        onBlur={() => setRecording(false)}
        onKeyDown={(e) => {
          if (!recording) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') {
            setRecording(false);
            return;
          }
          if (e.key === 'Backspace') {
            onChange(defaultValue);
            setRecording(false);
            return;
          }
          const combo = formatKeyEvent(e);
          if (combo) {
            onChange(combo);
            setRecording(false);
          }
        }}
        className="h-[28px] px-[10px] rounded-[7px] sf-mono text-[12px] cursor-pointer transition-colors"
        style={{
          backgroundColor: recording ? 'var(--sf-accent-soft)' : 'var(--sf-surface-2)',
          border: recording
            ? '1px solid var(--sf-accent)'
            : '1px solid var(--sf-border)',
          color: recording ? '#c7d2fe' : 'var(--sf-text-1)',
          minWidth: '112px',
        }}
        title="点击后按下组合键（含 Alt/Ctrl/Shift），Esc 取消，Backspace 恢复默认"
      >
        {recording ? '请按下组合键…' : value}
      </button>
      {value !== defaultValue && (
        <button
          type="button"
          className="sf-btn-ghost sf-btn-sm px-[6px]"
          title={`恢复默认（${defaultValue}）`}
          onClick={() => onChange(defaultValue)}
        >
          <RotateCcw className="w-[12px] h-[12px]" />
        </button>
      )}
    </div>
  );
}

function splitSiteOverrides(overrides: Record<string, SiteRuleOverride>): {
  allowText: string;
  blockText: string;
} {
  const allow: string[] = [];
  const block: string[] = [];
  for (const [domain, rule] of Object.entries(overrides)) {
    if (rule.enabled) allow.push(domain);
    else block.push(domain);
  }
  return {
    allowText: allow.sort().join('\n'),
    blockText: block.sort().join('\n'),
  };
}

export function PipelineTab({
  settings,
  resetCounter,
  onPatchSettings,
  onNotify,
}: PipelineTabProps) {
  const { segmentation, translation, rules, shortcuts, cache, asr } = settings;
  const refine = settings.refine ?? DEFAULT_SETTINGS.refine;
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [glossarySource, setGlossarySource] = useState('');
  const [glossaryTarget, setGlossaryTarget] = useState('');
  const [customHintDraft, setCustomHintDraft] = useState(translation.customPromptHint ?? '');

  const [expertNameDraft, setExpertNameDraft] = useState('');
  const [expertBadgeDraft, setExpertBadgeDraft] = useState('');
  const [expertUrlsDraft, setExpertUrlsDraft] = useState('');
  const [expertPromptDraft, setExpertPromptDraft] = useState('');

  const [allowText, setAllowText] = useState(() => splitSiteOverrides(rules.siteOverrides).allowText);
  const [blockText, setBlockText] = useState(() => splitSiteOverrides(rules.siteOverrides).blockText);
  const [siteConflict, setSiteConflict] = useState<string[]>([]);

  useEffect(() => {
    const next = splitSiteOverrides(settings.rules.siteOverrides);
    setAllowText(next.allowText);
    setBlockText(next.blockText);
    setSiteConflict([]);
  }, [resetCounter, settings.rules.siteOverrides]);

  useEffect(() => {
    setCustomHintDraft(settings.translation.customPromptHint ?? '');
  }, [resetCounter, settings.translation.customPromptHint]);

  const handleGranularityChange = (granularity: SegmentationGranularity) => {
    const preset = GRANULARITY_PRESETS[granularity];
    void onPatchSettings({
      segmentation: {
        granularity,
        maxCharsLatin: preset.maxCharsLatin,
        maxCharsCjk: preset.maxCharsCjk,
        pauseSplitMs: preset.pauseSplitMs,
        maxDurationMs: preset.maxDurationMs,
      },
    });
  };

  const handleAddGlossary = async () => {
    const source = glossarySource.trim();
    const target = glossaryTarget.trim();
    if (!source || !target) return;
    const exists = translation.customGlossary.some(
      (item) => item.source.toLowerCase() === source.toLowerCase(),
    );
    const next: GlossaryItem[] = exists
      ? translation.customGlossary.map((item) =>
          item.source.toLowerCase() === source.toLowerCase()
            ? { ...item, target, userEdited: true }
            : item,
        )
      : [...translation.customGlossary, { source, target, userEdited: true }];
    setGlossarySource('');
    setGlossaryTarget('');
    await onPatchSettings({ translation: { customGlossary: next } });
  };

  const handleRemoveGlossary = async (source: string) => {
    const next = translation.customGlossary.filter((item) => item.source !== source);
    await onPatchSettings({ translation: { customGlossary: next } });
  };

  const handleAddCustomExpert = async () => {
    const name = expertNameDraft.trim();
    const systemPrompt = expertPromptDraft.trim();
    if (!name || !systemPrompt) return;
    const badge = expertBadgeDraft.trim() || name.slice(0, 8);
    const urlPatterns = expertUrlsDraft
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const created: CustomAiExpert = {
      id: `custom-${Date.now().toString(36)}`,
      name,
      badge,
      systemPrompt,
      ...(urlPatterns.length > 0 ? { urlPatterns } : {}),
    };
    const nextCustom = [...(refine.customExperts ?? []), created];
    setExpertNameDraft('');
    setExpertBadgeDraft('');
    setExpertUrlsDraft('');
    setExpertPromptDraft('');
    const ok = await onPatchSettings({
      refine: {
        customExperts: nextCustom,
        expertId: created.id,
      },
    });
    if (ok) {
      onNotify(`已添加并启用自定义 AI 专家「${created.name}」`, 'success');
    }
  };

  const handleRemoveCustomExpert = async (id: string) => {
    const nextCustom = (refine.customExperts ?? []).filter((item) => item.id !== id);
    const shouldResetId = refine.expertId === id;
    await onPatchSettings({
      refine: {
        customExperts: nextCustom,
        ...(shouldResetId ? { expertId: 'auto' } : {}),
      },
    });
  };

  const handleApplySiteLists = async (showToast: boolean) => {
    const allowSet = new Set<string>();
    const blockSet = new Set<string>();
    for (const line of allowText.split(/\r?\n/)) {
      const domain = normalizeDomainLine(line);
      if (domain) allowSet.add(domain);
    }
    for (const line of blockText.split(/\r?\n/)) {
      const domain = normalizeDomainLine(line);
      if (domain) blockSet.add(domain);
    }

    const conflicts: string[] = [];
    for (const domain of allowSet) {
      if (blockSet.has(domain)) conflicts.push(domain);
    }
    setSiteConflict(conflicts);

    const nextOverrides: Record<string, SiteRuleOverride> = {};
    for (const domain of allowSet) {
      const prev = rules.siteOverrides[domain];
      nextOverrides[domain] = { ...prev, enabled: true };
    }
    // Blacklist takes precedence if a domain is listed in both.
    for (const domain of blockSet) {
      const prev = rules.siteOverrides[domain];
      nextOverrides[domain] = { ...prev, enabled: false };
    }

    const ok = await onPatchSettings({ rules: { siteOverrides: nextOverrides } }, !showToast);
    if (ok && showToast) {
      onNotify(
        conflicts.length > 0
          ? `站点规则已保存（冲突域名 ${conflicts.join(', ')} 按黑名单优先）`
          : '站点白名单 / 黑名单已保存',
        conflicts.length > 0 ? 'info' : 'success',
      );
    }
  };

  const activePreset = GRANULARITY_PRESETS[segmentation.granularity];
  const activeBuiltinExpert = BUILTIN_EXPERT_OPTIONS.find((item) => item.id === refine.expertId);
  const activeCustomExpert = (refine.customExperts ?? []).find(
    (item) => item.id === refine.expertId,
  );

  return (
    <div className="flex flex-col gap-[18px]">
      {/* AI Experts & AI Refine Pro (BYOK Free Unlocked) */}
      <SectionCard
        id="sf-section-refine"
        testId="sf-section-refine"
        icon={<Sparkles className="w-[16px] h-[16px]" />}
        title="AI 专家 & AI 精翻"
        description="复刻三行极简控制体验，使用自有 BYOK API Key 本地直连完成全篇语义预读、动态术语锁定与静态前缀缓存精翻（零付费墙）。"
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-[14px] items-start">
          <AiRefineControlCard
            settings={settings}
            onUpdateSettings={(patch) => void onPatchSettings(patch)}
          />

          <div
            className="rounded-[12px] p-[13px] flex flex-col gap-[8px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.55)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-[8px] flex-wrap">
              <span className="text-[12.5px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                当前专家策略：{activeCustomExpert?.name ?? activeBuiltinExpert?.name ?? '智能选择'}
              </span>
              <StatusBadge tone={refine.enabled ? 'live' : 'neutral'}>
                {refine.enabled ? 'AI 精翻已开启 · BYOK 免费' : '标准微批次模式'}
              </StatusBadge>
            </div>
            <p className="m-0 text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-2)' }}>
              {activeCustomExpert?.systemPrompt ??
                activeBuiltinExpert?.description ??
                '结合 URL 规则、标题频道特征与全片语义骨架双模自动识别视频题材（支持音乐歌词、编程技术、学术论文、影视口语等 16 大内置领域）。'}
            </p>
            <span className="text-[11px] leading-[16px]" style={{ color: 'var(--sf-text-3)' }}>
              静态 System Prefix 自动对齐 DeepSeek / OpenAI / Claude / Gemini 前缀缓存（最高节省 90% 输入 Token 成本）。
            </span>
          </div>
        </div>

        {/* Custom AI Experts Builder */}
        <div
          data-testid="sf-custom-expert-form"
          className="rounded-[10px] p-[13px] flex flex-col gap-[10px]"
          style={{
            backgroundColor: 'rgba(14, 15, 20, 0.55)',
            border: '1px solid var(--sf-border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-[8px] flex-wrap">
            <span className="text-[12.5px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              自定义 AI 专家 ({(refine.customExperts ?? []).length})
            </span>
            <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
              支持绑定专属域名通配符参与「智能选择」自动路由
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-[8px]">
            <input
              type="text"
              data-testid="sf-custom-expert-name"
              className="sf-input"
              placeholder="专家名称（如 Rust 系统架构师）"
              value={expertNameDraft}
              onChange={(e) => setExpertNameDraft(e.target.value)}
            />
            <input
              type="text"
              data-testid="sf-custom-expert-badge"
              className="sf-input"
              placeholder="短徽标（如 Rust 内核，可选）"
              value={expertBadgeDraft}
              onChange={(e) => setExpertBadgeDraft(e.target.value)}
            />
            <input
              type="text"
              data-testid="sf-custom-expert-urls"
              className="sf-input sf-mono"
              placeholder="自动触发域名（如 rust-lang.org，可选）"
              value={expertUrlsDraft}
              onChange={(e) => setExpertUrlsDraft(e.target.value)}
            />
          </div>

          <div className="flex items-start gap-[8px]">
            <textarea
              data-testid="sf-custom-expert-prompt"
              className="sf-textarea min-h-[58px] flex-1"
              placeholder="输入该专家的翻译准则（例如：保留所有 crate、trait 与生命周期标记英文原词，长定语从句拆分为短句…）"
              value={expertPromptDraft}
              onChange={(e) => setExpertPromptDraft(e.target.value)}
            />
            <button
              type="button"
              data-testid="sf-custom-expert-add"
              className="sf-btn-secondary shrink-0"
              disabled={!expertNameDraft.trim() || !expertPromptDraft.trim()}
              onClick={() => void handleAddCustomExpert()}
            >
              <Plus className="w-[14px] h-[14px]" />
              新增专家
            </button>
          </div>

          {(refine.customExperts ?? []).length > 0 && (
            <div className="flex flex-col gap-[6px]">
              {(refine.customExperts ?? []).map((item) => {
                const isSelected = refine.expertId === item.id;
                return (
                  <div
                    key={item.id}
                    className="rounded-[8px] px-[10px] py-[8px] flex items-center justify-between gap-[10px]"
                    style={{
                      backgroundColor: 'var(--sf-surface-2)',
                      border: isSelected
                        ? '1px solid rgba(129, 140, 248, 0.45)'
                        : '1px solid var(--sf-border-subtle)',
                    }}
                  >
                    <div className="min-w-0 flex-1 flex flex-col gap-[2px]">
                      <div className="flex items-center gap-[7px] flex-wrap">
                        <span
                          className="text-[12.5px] font-semibold"
                          style={{ color: 'var(--sf-text-1)' }}
                        >
                          {item.name}
                        </span>
                        <StatusBadge tone={isSelected ? 'accent' : 'neutral'}>
                          {item.badge}
                        </StatusBadge>
                        {item.urlPatterns && item.urlPatterns.length > 0 && (
                          <span
                            className="text-[11px] sf-mono"
                            style={{ color: 'var(--sf-text-3)' }}
                          >
                            {item.urlPatterns.join(', ')}
                          </span>
                        )}
                      </div>
                      <span
                        className="text-[11.5px] truncate"
                        style={{ color: 'var(--sf-text-2)' }}
                        title={item.systemPrompt}
                      >
                        {item.systemPrompt}
                      </span>
                    </div>

                    <div className="flex items-center gap-[6px] shrink-0">
                      {!isSelected && (
                        <button
                          type="button"
                          className="sf-btn-secondary sf-btn-sm"
                          onClick={() =>
                            void onPatchSettings({ refine: { expertId: item.id } })
                          }
                        >
                          启用
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`sf-custom-expert-del-${item.id}`}
                        aria-label={`删除专家 ${item.name}`}
                        className="sf-btn-ghost sf-btn-sm px-[6px]"
                        onClick={() => void handleRemoveCustomExpert(item.id)}
                      >
                        <Trash2 className="w-[12px] h-[12px]" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SectionCard>

      {/* Segmentation */}
      <SectionCard
        icon={<Scissors className="w-[16px] h-[16px]" />}
        title="AI 智能断句"
        description="基于 LLM 语义重断句与确定性 Diff 词级对齐，绝不篡改原始时间戳。"
      >
        <div className="flex flex-col">
          <SettingRow
            label="启用智能断句"
            description="将平台自动字幕（如 YouTube 无标点词流）或 ASR 输出整理为自然完整的句子。"
          >
            <Switch
              checked={segmentation.enabled}
              ariaLabel="启用智能断句"
              testId="sf-seg-enabled"
              onChange={(enabled) => void onPatchSettings({ segmentation: { enabled } })}
            />
          </SettingRow>

          <SettingRow
            label="断句策略"
            description="选择 LLM 断句时，若未配置 LLM 或对齐相似度过低，会自动降级为规则断句以防中断。"
          >
            <SegmentedControl<SegmentMode>
              size="sm"
              disabled={!segmentation.enabled}
              testId="sf-seg-mode"
              value={segmentation.mode}
              onChange={(mode) => void onPatchSettings({ segmentation: { mode } })}
              options={[
                { value: 'llm', label: 'AI 断句' },
                { value: 'rule', label: '规则断句' },
                { value: 'native', label: '保留原始' },
              ]}
            />
          </SettingRow>

          <SettingRow
            label="断句粒度"
            description={`当前预设：英文 ≤ ${activePreset.maxCharsLatin} 字符 · 中文 ≤ ${activePreset.maxCharsCjk} 字 · 停顿 ${activePreset.pauseSplitMs} ms`}
          >
            <SegmentedControl<SegmentationGranularity>
              size="sm"
              disabled={!segmentation.enabled || segmentation.mode === 'native'}
              testId="sf-seg-granularity"
              value={segmentation.granularity}
              onChange={handleGranularityChange}
              options={[
                { value: 'compact', label: '紧凑' },
                { value: 'standard', label: '标准' },
                { value: 'relaxed', label: '宽松' },
              ]}
            />
          </SettingRow>

          <SettingRow
            label="注入停顿提示（Pause Hints）"
            description="当相邻词间隔超过停顿阈值时向断句器提供换句信号，提高口语视频切分准确度。"
          >
            <Switch
              checked={segmentation.enablePauseHints}
              ariaLabel="注入停顿提示"
              disabled={!segmentation.enabled || segmentation.mode === 'native'}
              onChange={(enablePauseHints) =>
                void onPatchSettings({ segmentation: { enablePauseHints } })
              }
            />
          </SettingRow>

          <SettingRow
            label="智能去除口癖 / 语气词"
            description="自动剔除 um、uh、you know、呃、那个 等无意义口语停顿词，通过软编辑距离对齐保持词级时间轴零漂移。"
          >
            <Switch
              checked={segmentation.cleanDisfluencies}
              ariaLabel="智能去除口癖语气词"
              testId="sf-seg-clean-fillers"
              disabled={!segmentation.enabled || segmentation.mode !== 'llm'}
              onChange={(cleanDisfluencies) =>
                void onPatchSettings({ segmentation: { cleanDisfluencies } })
              }
            />
          </SettingRow>

          <SettingRow
            label="专名与同音微纠错"
            description="在 AI 断句阶段结合上下文温和修正语音识别常见的技术专名拼写与同音误识。"
            bordered={false}
          >
            <Switch
              checked={segmentation.homophoneCorrection}
              ariaLabel="专名与同音微纠错"
              testId="sf-seg-homophone"
              disabled={!segmentation.enabled || segmentation.mode !== 'llm'}
              onChange={(homophoneCorrection) =>
                void onPatchSettings({ segmentation: { homophoneCorrection } })
              }
            />
          </SettingRow>
        </div>

        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="inline-flex items-center gap-[6px] self-start bg-transparent border-0 p-0 text-[12px] font-medium cursor-pointer"
          style={{ color: 'var(--sf-text-2)' }}
        >
          {advancedOpen ? (
            <ChevronDown className="w-[14px] h-[14px]" />
          ) : (
            <ChevronRight className="w-[14px] h-[14px]" />
          )}
          高级断句与 VAD 切片参数
        </button>

        {advancedOpen && (
          <div
            className="rounded-[10px] p-[14px] grid grid-cols-2 md:grid-cols-4 gap-[12px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.55)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <Field label="停顿切分 (ms)">
              <input
                type="number"
                className="sf-input sf-mono"
                min={300}
                max={3000}
                step={50}
                value={segmentation.pauseSplitMs}
                onChange={(e) =>
                  void onPatchSettings(
                    { segmentation: { pauseSplitMs: Math.max(300, Number(e.target.value) || 1000) } },
                    true,
                  )
                }
              />
            </Field>
            <Field label="拉丁最大字符">
              <input
                type="number"
                className="sf-input sf-mono"
                min={20}
                max={120}
                value={segmentation.maxCharsLatin}
                onChange={(e) =>
                  void onPatchSettings(
                    { segmentation: { maxCharsLatin: Math.max(20, Number(e.target.value) || 42) } },
                    true,
                  )
                }
              />
            </Field>
            <Field label="CJK 最大字数">
              <input
                type="number"
                className="sf-input sf-mono"
                min={10}
                max={60}
                value={segmentation.maxCharsCjk}
                onChange={(e) =>
                  void onPatchSettings(
                    { segmentation: { maxCharsCjk: Math.max(10, Number(e.target.value) || 22) } },
                    true,
                  )
                }
              />
            </Field>
            <Field label="窗口词数">
              <input
                type="number"
                className="sf-input sf-mono"
                min={100}
                max={1000}
                step={20}
                value={segmentation.windowWordLimit}
                onChange={(e) =>
                  void onPatchSettings(
                    { segmentation: { windowWordLimit: Math.max(100, Number(e.target.value) || 360) } },
                    true,
                  )
                }
              />
            </Field>
            <Field label="对齐相似度阈值">
              <input
                type="number"
                className="sf-input sf-mono"
                min={0.5}
                max={0.99}
                step={0.02}
                value={segmentation.minSimilarityThreshold}
                onChange={(e) =>
                  void onPatchSettings(
                    {
                      segmentation: {
                        minSimilarityThreshold: Math.max(
                          0.5,
                          Math.min(0.99, Number(e.target.value) || 0.8),
                        ),
                      },
                    },
                    true,
                  )
                }
              />
            </Field>
            <Field label="VAD 静音阈值 (ms)">
              <input
                type="number"
                className="sf-input sf-mono"
                min={250}
                max={2500}
                step={50}
                value={asr.vadSilenceMs}
                onChange={(e) =>
                  void onPatchSettings(
                    { asr: { vadSilenceMs: Math.max(250, Number(e.target.value) || 700) } },
                    true,
                  )
                }
              />
            </Field>
            <Field label="最短分片 (ms)">
              <input
                type="number"
                className="sf-input sf-mono"
                min={1000}
                max={15000}
                step={500}
                value={asr.minChunkMs}
                onChange={(e) =>
                  void onPatchSettings(
                    { asr: { minChunkMs: Math.max(1000, Number(e.target.value) || 4000) } },
                    true,
                  )
                }
              />
            </Field>
            <Field label="最长分片 (ms)">
              <input
                type="number"
                className="sf-input sf-mono"
                min={5000}
                max={30000}
                step={1000}
                value={asr.maxChunkMs}
                onChange={(e) =>
                  void onPatchSettings(
                    { asr: { maxChunkMs: Math.max(5000, Number(e.target.value) || 15000) } },
                    true,
                  )
                }
              />
            </Field>
          </div>
        )}
      </SectionCard>

      {/* Translation */}
      <SectionCard
        icon={<Languages className="w-[16px] h-[16px]" />}
        title="上下文翻译"
        description="按 JSON ID-Map 批量翻译并携带前后文语境；单句失败自动保留原文占位，支持后续一键补译。"
      >
        <SettingRow label="启用双语翻译" description="关闭后仅生成单语断句字幕。">
          <Switch
            checked={translation.enabled}
            ariaLabel="启用双语翻译"
            testId="sf-trans-enabled"
            onChange={(enabled) => void onPatchSettings({ translation: { enabled } })}
          />
        </SettingRow>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
          <Field label="源语言" htmlFor="sf-trans-source">
            <select
              id="sf-trans-source"
              data-testid="sf-trans-source"
              className="sf-select"
              value={translation.sourceLang}
              onChange={(e) => void onPatchSettings({ translation: { sourceLang: e.target.value } })}
            >
              {SOURCE_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label} — {lang.nativeLabel}
                </option>
              ))}
            </select>
          </Field>

          <Field label="目标语言" htmlFor="sf-trans-target">
            <select
              id="sf-trans-target"
              data-testid="sf-trans-target"
              className="sf-select"
              disabled={!translation.enabled}
              value={translation.targetLang}
              onChange={(e) => void onPatchSettings({ translation: { targetLang: e.target.value } })}
            >
              {TARGET_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label} — {lang.nativeLabel}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <SettingRow label="译文风格" description="影响 LLM 措辞倾向与简洁度。">
          <SegmentedControl<TranslationStyle>
            size="sm"
            disabled={!translation.enabled}
            value={translation.style}
            onChange={(style) => void onPatchSettings({ translation: { style } })}
            options={[
              { value: 'natural', label: '自然流畅' },
              { value: 'concise', label: '精炼字幕' },
              { value: 'literal', label: '贴近直译' },
            ]}
          />
        </SettingRow>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-[12px]">
          <Field label="每批句数（Batch）" hint="建议 12–24 句">
            <input
              type="number"
              className="sf-input sf-mono"
              min={4}
              max={40}
              disabled={!translation.enabled}
              value={translation.batchSize}
              onChange={(e) =>
                void onPatchSettings(
                  {
                    translation: {
                      batchSize: Math.max(4, Math.min(40, Number(e.target.value) || 18)),
                    },
                  },
                  true,
                )
              }
            />
          </Field>
          <Field label="最大并发数" hint="遇 429 限流时调低至 1–2">
            <input
              type="number"
              className="sf-input sf-mono"
              min={1}
              max={6}
              disabled={!translation.enabled}
              value={translation.concurrency}
              onChange={(e) =>
                void onPatchSettings(
                  {
                    translation: {
                      concurrency: Math.max(1, Math.min(6, Number(e.target.value) || 3)),
                    },
                  },
                  true,
                )
              }
            />
          </Field>
          <Field label="上下文句数" hint="前后参考句数（0–10）">
            <input
              type="number"
              className="sf-input sf-mono"
              min={0}
              max={10}
              disabled={!translation.enabled}
              value={translation.contextWindowSize}
              onChange={(e) =>
                void onPatchSettings(
                  {
                    translation: {
                      contextWindowSize: Math.max(0, Math.min(10, Number(e.target.value) || 0)),
                    },
                  },
                  true,
                )
              }
            />
          </Field>
        </div>

        <Field
          label="自定义翻译领域提示词（可选）"
          htmlFor="sf-trans-custom-hint"
          hint="向翻译模型补充当前观看领域的背景约定（例如：计算机系统架构讲座，保留 Raft / Kubernetes 等术语英文原词）。"
        >
          <textarea
            id="sf-trans-custom-hint"
            data-testid="sf-trans-custom-hint"
            className="sf-textarea min-h-[68px]"
            disabled={!translation.enabled}
            value={customHintDraft}
            onChange={(e) => setCustomHintDraft(e.target.value)}
            onBlur={() => {
              const trimmed = customHintDraft.trim();
              if (trimmed !== (translation.customPromptHint ?? '')) {
                void onPatchSettings({ translation: { customPromptHint: trimmed } });
              }
            }}
            placeholder="例如：深度学习论文精读，数学符号与模型名（如 Transformer、LoRA）保持英文不强译…"
          />
        </Field>

        <SettingRow
          label="自定义术语表（Glossary）"
          description="固定专有名词与人名译法，减少长视频译名不一致。"
          bordered={false}
        >
          <Switch
            checked={translation.enableGlossary}
            ariaLabel="启用自定义术语表"
            disabled={!translation.enabled}
            onChange={(enableGlossary) => void onPatchSettings({ translation: { enableGlossary } })}
          />
        </SettingRow>

        {translation.enableGlossary && (
          <div
            className="rounded-[10px] p-[12px] flex flex-col gap-[10px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.55)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <div className="flex items-center gap-[8px]">
              <input
                type="text"
                className="sf-input"
                placeholder="原文术语（如 Kubernetes）"
                value={glossarySource}
                onChange={(e) => setGlossarySource(e.target.value)}
              />
              <input
                type="text"
                className="sf-input"
                placeholder="目标译法（如 K8s / 保留原文）"
                value={glossaryTarget}
                onChange={(e) => setGlossaryTarget(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAddGlossary();
                }}
              />
              <button
                type="button"
                className="sf-btn-secondary shrink-0"
                disabled={!glossarySource.trim() || !glossaryTarget.trim()}
                onClick={() => void handleAddGlossary()}
              >
                <Plus className="w-[14px] h-[14px]" />
                添加
              </button>
            </div>
            {translation.customGlossary.length > 0 ? (
              <div className="flex flex-col gap-[6px]">
                {translation.customGlossary.map((item) => (
                  <div
                    key={item.source}
                    className="flex items-center justify-between gap-[8px] px-[10px] py-[6px] rounded-[7px]"
                    style={{ backgroundColor: 'var(--sf-surface-2)' }}
                  >
                    <div className="flex items-center gap-[8px] text-[12px] min-w-0">
                      <span className="font-medium truncate" style={{ color: 'var(--sf-text-1)' }}>
                        {item.source}
                      </span>
                      <span style={{ color: 'var(--sf-text-3)' }}>→</span>
                      <span className="truncate" style={{ color: 'var(--sf-text-2)' }}>
                        {item.target}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="sf-btn-ghost sf-btn-sm px-[6px]"
                      aria-label={`删除术语 ${item.source}`}
                      onClick={() => void handleRemoveGlossary(item.source)}
                    >
                      <Trash2 className="w-[12px] h-[12px]" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
                暂无术语条目。添加后会在翻译批次的提示词中自动注入。
              </span>
            )}
          </div>
        )}
      </SectionCard>

      {/* Auto-enable Rules (3-tier cost-decoupled) */}
      <SectionCard
        id="sf-section-rules"
        icon={<ShieldAlert className="w-[16px] h-[16px]" />}
        title="自动开启规则与站点名单"
        description="按 API 成本分级解耦，避免浏览普通视频时在不知情下触发语音识别扣费。"
      >
        <div className="flex flex-col gap-[10px]">
          {/* Tier 1 */}
          <div
            className="rounded-[10px] px-[14px] py-[11px] flex items-center justify-between gap-[14px]"
            style={{
              backgroundColor: 'rgba(52, 211, 153, 0.05)',
              border: '1px solid rgba(52, 211, 153, 0.18)',
            }}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-[8px] flex-wrap">
                <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                  ① 命中本地缓存自动恢复
                </span>
                <StatusBadge tone="live">零成本</StatusBadge>
              </div>
              <p className="m-0 mt-[2px] text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                开启本地 IndexedDB 缓存时，再次打开已生成过字幕的视频将直接复用，不调用任何 API。
              </p>
            </div>
            <Switch
              checked={cache.enabled}
              ariaLabel="命中本地缓存自动恢复"
              testId="sf-rule-cache-enabled"
              onChange={(enabled) => void onPatchSettings({ cache: { enabled } })}
            />
          </div>

          {/* Tier 2 */}
          <div
            className="rounded-[10px] px-[14px] py-[11px] flex flex-col gap-[8px]"
            style={{
              backgroundColor: 'rgba(129, 140, 248, 0.05)',
              border: '1px solid rgba(129, 140, 248, 0.2)',
            }}
          >
            <div className="flex items-center gap-[8px]">
              <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                ② 检测到平台原生字幕时自动开启
              </span>
              <StatusBadge tone="accent">仅 LLM 费用</StatusBadge>
            </div>
            <SettingRow
              label="有人工字幕时自动开启"
              description="检测到 YouTube 人工 CC 或 HTML5 字幕轨时直接启动上下文翻译。"
            >
              <Switch
                checked={rules.autoEnableOnNativeManual}
                ariaLabel="有人工字幕时自动开启"
                testId="sf-rule-auto-manual"
                onChange={(autoEnableOnNativeManual) =>
                  void onPatchSettings({ rules: { autoEnableOnNativeManual } })
                }
              />
            </SettingRow>
            <SettingRow
              label="有自动字幕时自动开启（叠加 AI 断句）"
              description="检测到 YouTube 自动字幕或 B 站 AI 字幕时自动执行智能断句与翻译。"
              bordered={false}
            >
              <Switch
                checked={rules.autoEnableOnNativeAsr}
                ariaLabel="有自动字幕时自动开启"
                testId="sf-rule-auto-asr"
                onChange={(autoEnableOnNativeAsr) =>
                  void onPatchSettings({ rules: { autoEnableOnNativeAsr } })
                }
              />
            </SettingRow>
          </div>

          {/* Tier 3 */}
          <div
            className="rounded-[10px] px-[14px] py-[11px] flex flex-col gap-[8px]"
            style={{
              backgroundColor: 'rgba(251, 191, 36, 0.06)',
              border: '1px solid rgba(251, 191, 36, 0.24)',
            }}
          >
            <div className="flex items-center justify-between gap-[14px]">
              <div className="min-w-0">
                <div className="flex items-center gap-[8px] flex-wrap">
                  <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                    ③ 无字幕视频自动发起语音识别（ASR）
                  </span>
                  <StatusBadge tone="warn">可能产生 ASR 费用</StatusBadge>
                </div>
                <p className="m-0 mt-[2px] text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                  默认关闭。开启后进入无字幕视频将自动准备 ASR 识别（浏览器实时捕获仍受限于标签页音频授权）。
                </p>
              </div>
              <Switch
                checked={rules.autoEnableOnNoSubtitle}
                ariaLabel="无字幕视频自动发起 ASR"
                testId="sf-rule-auto-nosub"
                onChange={(autoEnableOnNoSubtitle) =>
                  void onPatchSettings({ rules: { autoEnableOnNoSubtitle } })
                }
              />
            </div>
            {rules.autoEnableOnNoSubtitle && (
              <div
                className="flex items-center gap-[6px] text-[11px] px-[10px] py-[6px] rounded-[7px]"
                style={{ backgroundColor: 'rgba(251, 191, 36, 0.12)', color: '#fcd34d' }}
              >
                <AlertTriangle className="w-[13px] h-[13px] shrink-0" />
                <span>已开启无字幕自动识别。建议配合下方站点白名单使用，以避免长视频产生额外账单。</span>
              </div>
            )}
          </div>
        </div>

        <div className="sf-divider my-[2px]" />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-[12px]">
          <Field
            label="允许 / 优先站点（白名单）"
            htmlFor="sf-site-allow"
            hint="一行一个域名，例如 youtube.com、bilibili.com。"
          >
            <textarea
              id="sf-site-allow"
              data-testid="sf-site-allow"
              className="sf-textarea sf-mono"
              value={allowText}
              onChange={(e) => setAllowText(e.target.value)}
              onBlur={() => void handleApplySiteLists(false)}
              placeholder={'youtube.com\nbilibili.com'}
              spellCheck={false}
            />
          </Field>
          <Field
            label="禁用站点（黑名单）"
            htmlFor="sf-site-block"
            hint="一行一个域名；黑名单优先于白名单，命中的站点不会注入胶囊。"
          >
            <textarea
              id="sf-site-block"
              data-testid="sf-site-block"
              className="sf-textarea sf-mono"
              value={blockText}
              onChange={(e) => setBlockText(e.target.value)}
              onBlur={() => void handleApplySiteLists(false)}
              placeholder={'example.com'}
              spellCheck={false}
            />
          </Field>
        </div>

        <div className="flex items-center justify-between gap-[10px] flex-wrap">
          {siteConflict.length > 0 ? (
            <span className="text-[12px]" style={{ color: 'var(--sf-warn)' }}>
              注意：{siteConflict.join('、')} 同时出现在两栏，将按黑名单禁用处理。
            </span>
          ) : (
            <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
              失焦后自动保存，也可点击右侧按钮立即应用。
            </span>
          )}
          <button
            type="button"
            data-testid="sf-site-save"
            className="sf-btn-secondary sf-btn-sm"
            onClick={() => void handleApplySiteLists(true)}
          >
            应用站点规则
          </button>
        </div>
      </SectionCard>

      {/* Shortcuts */}
      <SectionCard
        id="sf-section-shortcuts"
        icon={<Keyboard className="w-[16px] h-[16px]" />}
        title="快捷键总览"
        description="当焦点位于输入框、文本域或可编辑区域时，页内快捷键会自动屏蔽，不影响正常打字。"
        action={
          <button
            type="button"
            className="sf-btn-ghost sf-btn-sm"
            onClick={() => openChromeShortcutsPage()}
          >
            浏览器快捷键设置
            <ExternalLink className="w-[12px] h-[12px]" />
          </button>
        }
      >
        <div className="flex flex-col">
          <SettingRow label="显示 / 隐藏字幕" description="快速切换当前视频的字幕可见性（不中断任务）。">
            <ShortcutRecorder
              testId="sf-shortcut-toggle-subtitles"
              value={shortcuts.toggleSubtitles}
              defaultValue={DEFAULT_SETTINGS.shortcuts.toggleSubtitles}
              onChange={(toggleSubtitles) => void onPatchSettings({ shortcuts: { toggleSubtitles } })}
            />
          </SettingRow>
          <SettingRow label="展开 / 收起侧边字幕栏" description="在播放器右侧打开 AI 字幕与原始字幕对比列表。">
            <ShortcutRecorder
              testId="sf-shortcut-toggle-sidebar"
              value={shortcuts.toggleSidebar}
              defaultValue={DEFAULT_SETTINGS.shortcuts.toggleSidebar}
              onChange={(toggleSidebar) => void onPatchSettings({ shortcuts: { toggleSidebar } })}
            />
          </SettingRow>
          <SettingRow label="切换显示模式" description="在双语、仅译文与仅原文之间轮换。">
            <ShortcutRecorder
              testId="sf-shortcut-toggle-mode"
              value={shortcuts.toggleMode}
              defaultValue={DEFAULT_SETTINGS.shortcuts.toggleMode}
              onChange={(toggleMode) => void onPatchSettings({ shortcuts: { toggleMode } })}
            />
          </SettingRow>
          <SettingRow
            label="开始 / 停止实时音频识别"
            description="Chrome 全局扩展命令，如需修改浏览器级触发键请前往 chrome://extensions/shortcuts。"
          >
            <ShortcutRecorder
              testId="sf-shortcut-toggle-capture"
              value={shortcuts.toggleCapture}
              defaultValue={DEFAULT_SETTINGS.shortcuts.toggleCapture}
              onChange={(toggleCapture) => void onPatchSettings({ shortcuts: { toggleCapture } })}
            />
          </SettingRow>
          <SettingRow
            label="单句 A-B 循环精听"
            description="锁定当前字幕句起止区间反复循环播放，适合外语连读与难点精听。"
          >
            <ShortcutRecorder
              testId="sf-shortcut-toggle-loop"
              value={shortcuts.toggleLoopCue}
              defaultValue={DEFAULT_SETTINGS.shortcuts.toggleLoopCue}
              onChange={(toggleLoopCue) =>
                void onPatchSettings({ shortcuts: { toggleLoopCue } })
              }
            />
          </SettingRow>
          <SettingRow label="跳转上一句 / 下一句" description="在播放器或本地视频工作台内按句快速跳转。">
            <div className="flex items-center gap-[6px] flex-wrap">
              <ShortcutRecorder
                testId="sf-shortcut-prev-cue"
                value={shortcuts.prevCue}
                defaultValue={DEFAULT_SETTINGS.shortcuts.prevCue}
                onChange={(prevCue) => void onPatchSettings({ shortcuts: { prevCue } })}
              />
              <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
                /
              </span>
              <ShortcutRecorder
                testId="sf-shortcut-next-cue"
                value={shortcuts.nextCue}
                defaultValue={DEFAULT_SETTINGS.shortcuts.nextCue}
                onChange={(nextCue) => void onPatchSettings({ shortcuts: { nextCue } })}
              />
            </div>
          </SettingRow>
          <SettingRow label="时间轴偏移微调（±0.25s）" description="临时修正字幕轻微提前或滞后。" bordered={false}>
            <span className="inline-flex items-center gap-[4px]">
              <kbd className="sf-kbd">Alt + [</kbd>
              <span className="text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
                /
              </span>
              <kbd className="sf-kbd">Alt + ]</kbd>
            </span>
          </SettingRow>
        </div>
      </SectionCard>
    </div>
  );
}
