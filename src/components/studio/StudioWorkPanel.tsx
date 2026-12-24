import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownCircle,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Compass,
  Copy,
  Download,
  Edit3,
  Loader2,
  Plus,
  Repeat,
  Save,
  Search,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { isBackgroundToClientMessage } from '@/shared/messages';
import {
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  createDefaultSettings,
  normalizeLanguageCode,
} from '@/shared/constants';
import type {
  DeepPartial,
  ExtensionSettings,
  GlossaryEntry,
  RawCue,
  SubtitleCue,
  SubtitleExportFormat,
  VideoGlossary,
  VideoSummary,
} from '@/shared/types';
import { AiRefineControlCard, BUILTIN_EXPERT_OPTIONS } from '@/components/refine/AiRefineControlCard';
import { sendRuntimeMessage } from '@/components/settings/runtime';
import { SegmentedControl, StatusBadge } from '@/components/settings/ui';

export type StudioPanelTab = 'ai' | 'raw' | 'insights';

interface StudioWorkPanelProps {
  activeTab: StudioPanelTab;
  onChangeTab: (tab: StudioPanelTab) => void;
  cues: readonly SubtitleCue[];
  rawCues: readonly RawCue[];
  activeCueIndex: number;
  loopCueId: string | null;
  autoScroll: boolean;
  summary: VideoSummary | null;
  summaryLoading: boolean;
  glossary: VideoGlossary | null;
  glossaryLoading: boolean;
  hasMediaOrCues: boolean;
  onSeekMs: (timeMs: number) => void;
  onToggleLoopCue: (cue: SubtitleCue) => void;
  onSaveCueEdit: (cue: SubtitleCue, nextText: string, nextTranslation: string) => Promise<void>;
  onGenerateSummary: () => Promise<void>;
  onExtractGlossary: () => Promise<void>;
  onSaveGlossary: (entries: GlossaryEntry[]) => Promise<void>;
  onExportFormat: (format: SubtitleExportFormat) => Promise<void>;
  settings?: ExtensionSettings;
  onPatchSettings?: (patch: DeepPartial<ExtensionSettings>) => void;
}

const EXPORT_BUTTONS: readonly {
  format: SubtitleExportFormat;
  label: string;
  testId: string;
  featured?: boolean;
}[] = [
  { format: 'srt', label: 'SRT', testId: 'sf-studio-export-srt' },
  { format: 'vtt', label: 'VTT', testId: 'sf-studio-export-vtt' },
  { format: 'ass', label: 'ASS 样式', testId: 'sf-studio-export-ass', featured: true },
  { format: 'md', label: 'MD 笔记', testId: 'sf-studio-export-md', featured: true },
  { format: 'txt', label: 'TXT', testId: 'sf-studio-export-txt' },
  { format: 'aisub-json', label: 'JSON', testId: 'sf-studio-export-json' },
];

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function highlightSafeText(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${escaped})`, 'gi');
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark
        key={idx}
        className="px-[2px] rounded-[3px]"
        style={{ backgroundColor: 'rgba(52, 211, 153, 0.36)', color: '#ffffff' }}
      >
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export function StudioWorkPanel({
  activeTab,
  onChangeTab,
  cues,
  rawCues,
  activeCueIndex,
  loopCueId,
  autoScroll,
  summary,
  summaryLoading,
  glossary,
  glossaryLoading,
  hasMediaOrCues,
  onSeekMs,
  onToggleLoopCue,
  onSaveCueEdit,
  onGenerateSummary,
  onExtractGlossary,
  onSaveGlossary,
  onExportFormat,
  settings: externalSettings,
  onPatchSettings: externalPatchSettings,
}: StudioWorkPanelProps) {
  const [internalSettings, setInternalSettings] = useState<ExtensionSettings>(() =>
    createDefaultSettings(),
  );
  const [refineDrawerOpen, setRefineDrawerOpen] = useState(false);

  const effectiveSettings = externalSettings ?? internalSettings;

  useEffect(() => {
    if (externalSettings) return;
    void sendRuntimeMessage({ type: 'GET_SETTINGS' }).then((res) => {
      if (res.ok) setInternalSettings(res.data);
    });
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;
    const listener = (msg: unknown) => {
      if (!isBackgroundToClientMessage(msg)) return;
      if (msg.type === 'SETTINGS_UPDATED') {
        setInternalSettings(msg.settings);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [externalSettings]);

  const handleUpdateStudioSettings = (patch: DeepPartial<ExtensionSettings>) => {
    if (externalPatchSettings) {
      externalPatchSettings(patch);
      return;
    }
    setInternalSettings((prev) => ({
      ...prev,
      ...(patch.llm ? { llm: { ...prev.llm, ...patch.llm } } : {}),
      ...(patch.translation
        ? {
            translation: {
              ...prev.translation,
              ...patch.translation,
              customGlossary:
                patch.translation.customGlossary ?? prev.translation.customGlossary,
            },
          }
        : {}),
      ...(patch.refine
        ? {
            refine: {
              ...prev.refine,
              ...patch.refine,
              customExperts: patch.refine.customExperts ?? prev.refine.customExperts,
            },
          }
        : {}),
    }));
    void sendRuntimeMessage({ type: 'UPDATE_SETTINGS', patch }).then((res) => {
      if (res.ok) setInternalSettings(res.data);
    });
  };

  const normalizedSourceLang = (() => {
    const raw = effectiveSettings.translation.sourceLang || 'auto';
    if (SOURCE_LANGUAGES.some((l) => l.code === raw)) return raw;
    const norm = normalizeLanguageCode(raw);
    return SOURCE_LANGUAGES.some((l) => l.code === norm) ? norm : 'auto';
  })();

  const normalizedTargetLang = (() => {
    const raw = effectiveSettings.translation.targetLang || 'zh-CN';
    if (TARGET_LANGUAGES.some((l) => l.code === raw)) return raw;
    const norm = normalizeLanguageCode(raw);
    return TARGET_LANGUAGES.some((l) => l.code === norm) ? norm : 'zh-CN';
  })();

  const currentExpertLabel = useMemo(() => {
    const expId = effectiveSettings.refine?.expertId || 'auto';
    if (expId === 'auto') return '智能选择';
    const builtin = BUILTIN_EXPERT_OPTIONS.find((item) => item.id === expId);
    if (builtin) return builtin.name;
    const custom = (effectiveSettings.refine?.customExperts ?? []).find(
      (item) => item.id === expId,
    );
    return custom?.name ?? '智能选择';
  }, [effectiveSettings.refine?.customExperts, effectiveSettings.refine?.expertId]);
  const [searchQuery, setSearchQuery] = useState('');
  const [userScrolledAway, setUserScrolledAway] = useState(false);
  const [editingCueId, setEditingCueId] = useState<string | null>(null);
  const [editOrig, setEditOrig] = useState('');
  const [editTrans, setEditTrans] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [copiedCueId, setCopiedCueId] = useState<string | null>(null);

  const [glossaryDraft, setGlossaryDraft] = useState<GlossaryEntry[]>(glossary?.entries ?? []);
  const [newSource, setNewSource] = useState('');
  const [newTarget, setNewTarget] = useState('');
  const [glossaryDirty, setGlossaryDirty] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const programmaticScrollRef = useRef(false);

  useEffect(() => {
    setGlossaryDraft(glossary?.entries ?? []);
    setGlossaryDirty(false);
  }, [glossary]);

  // 自动跟随当前活跃句
  useEffect(() => {
    if (
      activeTab !== 'ai' ||
      !autoScroll ||
      userScrolledAway ||
      editingCueId !== null ||
      searchQuery.trim() !== '' ||
      activeCueIndex < 0
    ) {
      return;
    }
    const container = listRef.current;
    if (!container) return;
    const targetEl = container.querySelector<HTMLElement>(
      `[data-studio-cue-idx="${activeCueIndex}"]`,
    );
    if (!targetEl) return;

    programmaticScrollRef.current = true;
    targetEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const timer = window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 280);
    return () => window.clearTimeout(timer);
  }, [activeCueIndex, activeTab, autoScroll, userScrolledAway, editingCueId, searchQuery]);

  const normalizedSearch = searchQuery.trim().toLowerCase();

  const filteredAiCues = useMemo(() => {
    if (!normalizedSearch) {
      return cues.map((cue, idx) => ({ cue, idx }));
    }
    return cues
      .map((cue, idx) => ({ cue, idx }))
      .filter(
        ({ cue }) =>
          cue.text.toLowerCase().includes(normalizedSearch) ||
          (cue.translation ?? '').toLowerCase().includes(normalizedSearch) ||
          (cue.speaker ?? '').toLowerCase().includes(normalizedSearch),
      );
  }, [cues, normalizedSearch]);

  const filteredRawCues = useMemo(() => {
    if (!normalizedSearch) return rawCues;
    return rawCues.filter((c) => c.text.toLowerCase().includes(normalizedSearch));
  }, [rawCues, normalizedSearch]);

  const startEditCue = (cue: SubtitleCue) => {
    setEditingCueId(cue.id);
    setEditOrig(cue.text);
    setEditTrans(cue.translation ?? '');
  };

  const handleSaveEdit = async (cue: SubtitleCue) => {
    setSavingEdit(true);
    try {
      await onSaveCueEdit(cue, editOrig.trim() || cue.text, editTrans.trim());
      setEditingCueId(null);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleAddGlossaryTerm = () => {
    const src = newSource.trim();
    const tgt = newTarget.trim();
    if (!src || !tgt) return;
    setGlossaryDraft((prev) => {
      const exists = prev.some((item) => item.source.toLowerCase() === src.toLowerCase());
      if (exists) {
        return prev.map((item) =>
          item.source.toLowerCase() === src.toLowerCase() ? { ...item, target: tgt } : item,
        );
      }
      return [...prev, { source: src, target: tgt, pinned: true }];
    });
    setNewSource('');
    setNewTarget('');
    setGlossaryDirty(true);
  };

  const scrollBackToActive = () => {
    setUserScrolledAway(false);
    const container = listRef.current;
    if (!container || activeCueIndex < 0) return;
    const targetEl = container.querySelector<HTMLElement>(
      `[data-studio-cue-idx="${activeCueIndex}"]`,
    );
    if (targetEl) {
      programmaticScrollRef.current = true;
      targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 320);
    }
  };

  return (
    <aside
      data-testid="sf-studio-work-panel"
      className="sf-card flex flex-col h-[680px] lg:h-[calc(100vh-104px)] min-h-[540px] overflow-hidden"
    >
      {/* 顶部三栏切换 + 搜索 */}
      <div
        className="p-[12px] flex flex-col gap-[10px] shrink-0"
        style={{ borderBottom: '1px solid var(--sf-border-subtle)' }}
      >
        <SegmentedControl<StudioPanelTab>
          fullWidth
          size="md"
          value={activeTab}
          onChange={onChangeTab}
          options={[
            {
              value: 'ai',
              label: `AI 字幕${cues.length > 0 ? ` (${cues.length})` : ''}`,
              testId: 'sf-studio-tab-ai',
            },
            {
              value: 'raw',
              label: `原始字幕${rawCues.length > 0 ? ` (${rawCues.length})` : ''}`,
              testId: 'sf-studio-tab-raw',
            },
            {
              value: 'insights',
              label: 'AI 导读与术语',
              testId: 'sf-studio-tab-insights',
            },
          ]}
        />

        {/* 34+ 语言双药丸 + AI 专家与精翻快捷折叠栏 */}
        <div className="flex items-center gap-[6px]">
          <div
            className="flex-1 grid items-center gap-[4px] min-w-0"
            style={{ gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)' }}
          >
            <select
              data-testid="sf-studio-source-lang"
              aria-label="源语言"
              className="sf-select h-[28px] text-[12px] py-0 pl-[8px] pr-[22px]"
              value={normalizedSourceLang}
              onChange={(e) =>
                handleUpdateStudioSettings({ translation: { sourceLang: e.target.value } })
              }
            >
              {SOURCE_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label}
                </option>
              ))}
            </select>
            <ArrowRight
              className="w-[11px] h-[11px] shrink-0"
              style={{ color: 'var(--sf-text-3)' }}
            />
            <select
              data-testid="sf-studio-target-lang"
              aria-label="目标语言"
              className="sf-select h-[28px] text-[12px] py-0 pl-[8px] pr-[22px]"
              value={normalizedTargetLang}
              onChange={(e) =>
                handleUpdateStudioSettings({ translation: { targetLang: e.target.value } })
              }
            >
              {TARGET_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            data-testid="sf-studio-refine-toggle-drawer"
            onClick={() => setRefineDrawerOpen((prev) => !prev)}
            className="h-[28px] px-[8px] rounded-[8px] inline-flex items-center gap-[5px] text-[12px] font-medium cursor-pointer shrink-0"
            style={{
              backgroundColor: '#191C22',
              border: refineDrawerOpen
                ? '1px solid rgba(52, 211, 153, 0.45)'
                : '1px solid rgba(255, 255, 255, 0.1)',
              color: '#F4F4F6',
            }}
            title="展开 / 收起 AI 专家与启用 AI 精翻控制卡"
          >
            <span>{currentExpertLabel}</span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                height: '18px',
                padding: '0 5px',
                borderRadius: '4px',
                background: effectiveSettings.refine?.enabled
                  ? 'rgba(16, 185, 129, 0.20)'
                  : 'rgba(255, 255, 255, 0.10)',
                color: effectiveSettings.refine?.enabled ? '#6EE7B7' : '#94A3B8',
                fontSize: '12px',
                fontWeight: 700,
              }}
            >
              Pro
            </span>
            {refineDrawerOpen ? (
              <ChevronUp className="w-[12px] h-[12px]" style={{ color: '#9E9EA8' }} />
            ) : (
              <ChevronDown className="w-[12px] h-[12px]" style={{ color: '#9E9EA8' }} />
            )}
          </button>
        </div>

        {refineDrawerOpen && activeTab !== 'insights' && (
          <AiRefineControlCard
            settings={effectiveSettings}
            onUpdateSettings={handleUpdateStudioSettings}
            termCount={glossaryDraft.length > 0 ? glossaryDraft.length : undefined}
            compact
          />
        )}

        {activeTab !== 'insights' && (
          <div className="relative">
            <Search
              className="w-[13px] h-[13px] absolute left-[10px] top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--sf-text-3)' }}
            />
            <input
              type="search"
              data-testid="sf-studio-search"
              className="sf-input pl-[30px] h-[30px] text-[12px]"
              placeholder={
                activeTab === 'ai'
                  ? '搜索双语字幕、说话人…'
                  : '搜索未经断句的原始碎片词流…'
              }
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        )}
      </div>

      {/* 主体滚动面板 */}
      <div
        ref={listRef}
        onScroll={() => {
          if (programmaticScrollRef.current || activeTab !== 'ai') return;
          setUserScrolledAway(true);
        }}
        className="relative flex-1 overflow-y-auto p-[10px] flex flex-col gap-[6px]"
      >
        {activeTab === 'ai' && (
          <>
            {filteredAiCues.length === 0 ? (
              <div
                className="flex-1 flex flex-col items-center justify-center text-center px-[20px] py-[40px] gap-[8px]"
                style={{ color: 'var(--sf-text-3)' }}
              >
                <Sparkles className="w-[20px] h-[20px]" style={{ color: 'var(--sf-accent)' }} />
                <span className="text-[13px] font-medium" style={{ color: 'var(--sf-text-2)' }}>
                  {cues.length === 0 ? '尚无 AI 字幕条目' : '未找到匹配的字幕句'}
                </span>
                <span className="text-[12px] leading-[18px]">
                  {cues.length === 0
                    ? '拖入本地音视频或点击顶部「免 Key 交互演示」，即可在此实时跟读与行内校对。'
                    : '请尝试更换搜索关键词。'}
                </span>
              </div>
            ) : (
              filteredAiCues.map(({ cue, idx }) => {
                const isActive = idx === activeCueIndex;
                const isLooping = loopCueId === cue.id;
                const isEditing = editingCueId === cue.id;

                return (
                  <div
                    key={cue.id}
                    data-studio-cue-idx={idx}
                    data-testid={`sf-studio-cue-item-${idx}`}
                    onClick={() => {
                      if (!isEditing) onSeekMs(cue.startMs);
                    }}
                    className="group relative rounded-[10px] px-[11px] py-[9px] flex flex-col gap-[5px] transition-colors duration-120 cursor-pointer"
                    style={{
                      backgroundColor: isActive
                        ? 'var(--sf-accent-soft)'
                        : 'rgba(255, 255, 255, 0.025)',
                      border: isLooping
                        ? '1px solid rgba(52, 211, 153, 0.55)'
                        : isActive
                          ? '1px solid rgba(52, 211, 153, 0.32)'
                          : '1px solid var(--sf-border-subtle)',
                      borderLeft: isActive
                        ? '3px solid var(--sf-accent)'
                        : undefined,
                    }}
                  >
                    <div className="flex items-center justify-between gap-[6px]">
                      <div className="flex items-center gap-[6px] min-w-0">
                        <span
                          className="sf-mono text-[12px]"
                          style={{ color: isActive ? '#A7F3D0' : 'var(--sf-text-3)' }}
                        >
                          {formatClock(cue.startMs)} – {formatClock(cue.endMs)}
                        </span>
                        {cue.speaker && (
                          <span
                            className="px-[6px] py-[1px] rounded-[4px] text-[12px] font-medium truncate max-w-[90px]"
                            style={{
                              backgroundColor: 'rgba(255, 255, 255, 0.07)',
                              color: 'var(--sf-text-2)',
                            }}
                          >
                            {cue.speaker}
                          </span>
                        )}
                        {isLooping && (
                          <StatusBadge tone="accent">循环中</StatusBadge>
                        )}
                      </div>

                      {!isEditing && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-[2px] opacity-75 group-hover:opacity-100 transition-opacity"
                        >
                          <button
                            type="button"
                            data-testid={`sf-studio-cue-loop-${idx}`}
                            title={isLooping ? '退出单句循环' : '单句 A-B 循环'}
                            onClick={() => onToggleLoopCue(cue)}
                            className="w-[24px] h-[24px] rounded-[6px] inline-flex items-center justify-center border-0 bg-transparent cursor-pointer hover:bg-white/10"
                            style={{
                              color: isLooping ? 'var(--sf-accent)' : 'var(--sf-text-3)',
                            }}
                          >
                            <Repeat className="w-[12px] h-[12px]" />
                          </button>
                          <button
                            type="button"
                            data-testid={`sf-studio-cue-edit-${idx}`}
                            title="行内编辑双语字幕"
                            onClick={() => startEditCue(cue)}
                            className="w-[24px] h-[24px] rounded-[6px] inline-flex items-center justify-center border-0 bg-transparent cursor-pointer hover:bg-white/10"
                            style={{ color: 'var(--sf-text-3)' }}
                          >
                            <Edit3 className="w-[12px] h-[12px]" />
                          </button>
                          <button
                            type="button"
                            title="复制双语文本"
                            onClick={() => {
                              const line = cue.translation
                                ? `${cue.translation}\n${cue.text}`
                                : cue.text;
                              void navigator.clipboard?.writeText(line);
                              setCopiedCueId(cue.id);
                              window.setTimeout(() => {
                                setCopiedCueId((prev) => (prev === cue.id ? null : prev));
                              }, 1400);
                            }}
                            className="w-[24px] h-[24px] rounded-[6px] inline-flex items-center justify-center border-0 bg-transparent cursor-pointer hover:bg-white/10"
                            style={{ color: 'var(--sf-text-3)' }}
                          >
                            {copiedCueId === cue.id ? (
                              <Check className="w-[12px] h-[12px]" style={{ color: 'var(--sf-live)' }} />
                            ) : (
                              <Copy className="w-[12px] h-[12px]" />
                            )}
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditing ? (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="flex flex-col gap-[7px] pt-[2px]"
                      >
                        <input
                          type="text"
                          data-testid={`sf-studio-cue-trans-input-${idx}`}
                          className="sf-input h-[30px] text-[12px]"
                          value={editTrans}
                          onChange={(e) => setEditTrans(e.target.value)}
                          placeholder="编辑目标译文…"
                        />
                        <input
                          type="text"
                          data-testid={`sf-studio-cue-orig-input-${idx}`}
                          className="sf-input h-[30px] text-[12px]"
                          value={editOrig}
                          onChange={(e) => setEditOrig(e.target.value)}
                          placeholder="编辑源语言原文…"
                        />
                        <div className="flex items-center justify-end gap-[6px]">
                          <button
                            type="button"
                            className="sf-btn-ghost sf-btn-sm"
                            onClick={() => setEditingCueId(null)}
                          >
                            <X className="w-[12px] h-[12px]" />
                            取消
                          </button>
                          <button
                            type="button"
                            data-testid={`sf-studio-cue-save-${idx}`}
                            disabled={savingEdit}
                            className="sf-btn-primary sf-btn-sm"
                            onClick={() => void handleSaveEdit(cue)}
                          >
                            {savingEdit ? (
                              <Loader2 className="w-[12px] h-[12px] animate-spin" />
                            ) : (
                              <Save className="w-[12px] h-[12px]" />
                            )}
                            保存
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {cue.translation && (
                          <div
                            className="text-[13px] font-medium leading-[19px]"
                            style={{ color: 'var(--sf-text-1)' }}
                          >
                            {highlightSafeText(cue.translation, searchQuery)}
                          </div>
                        )}
                        <div
                          className="text-[12px] leading-[17px]"
                          style={{ color: 'var(--sf-text-2)' }}
                        >
                          {highlightSafeText(cue.text, searchQuery)}
                        </div>
                      </>
                    )}
                  </div>
                );
              })
            )}

            {userScrolledAway && activeCueIndex >= 0 && (
              <div className="sticky bottom-[6px] flex justify-center pointer-events-none pt-[4px]">
                <button
                  type="button"
                  onClick={scrollBackToActive}
                  className="sf-btn-secondary sf-btn-sm rounded-full pointer-events-auto shadow-lg"
                  style={{
                    backgroundColor: 'var(--sf-glass-strong)',
                    backdropFilter: 'blur(12px)',
                  }}
                >
                  <ArrowDownCircle className="w-[13px] h-[13px]" style={{ color: 'var(--sf-accent)' }} />
                  回到当前句
                </button>
              </div>
            )}
          </>
        )}

        {activeTab === 'raw' && (
          <>
            <div
              className="rounded-[8px] px-[10px] py-[7px] text-[12px] leading-[16px] shrink-0"
              style={{
                backgroundColor: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid var(--sf-border-subtle)',
                color: 'var(--sf-text-3)',
              }}
            >
              原始基线对照轨：展示未经 AI 语义重断句与去口癖处理的原始 ASR / 外挂碎片词流。
            </div>
            {filteredRawCues.length === 0 ? (
              <div
                className="flex-1 flex items-center justify-center text-[12px] py-[36px]"
                style={{ color: 'var(--sf-text-3)' }}
              >
                暂无原始碎片字幕记录
              </div>
            ) : (
              filteredRawCues.map((raw, idx) => (
                <button
                  key={raw.id || idx}
                  type="button"
                  onClick={() => onSeekMs(raw.startMs)}
                  className="w-full text-left rounded-[8px] px-[10px] py-[8px] flex flex-col gap-[3px] cursor-pointer transition-colors hover:bg-white/5"
                  style={{
                    backgroundColor: 'rgba(255, 255, 255, 0.02)',
                    border: '1px solid var(--sf-border-subtle)',
                  }}
                >
                  <div className="flex items-center justify-between gap-[8px]">
                    <span className="sf-mono text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                      {formatClock(raw.startMs)} – {formatClock(raw.endMs)}
                    </span>
                    {raw.speaker && (
                      <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                        {raw.speaker}
                      </span>
                    )}
                  </div>
                  <span className="text-[12px] leading-[17px]" style={{ color: 'var(--sf-text-2)' }}>
                    {highlightSafeText(raw.text, searchQuery)}
                  </span>
                </button>
              ))
            )}
          </>
        )}

        {activeTab === 'insights' && (
          <div className="flex flex-col gap-[12px] p-[2px]">
            {/* AI 专家与 AI 精翻三行控制卡 */}
            <AiRefineControlCard
              settings={effectiveSettings}
              onUpdateSettings={handleUpdateStudioSettings}
              termCount={glossaryDraft.length > 0 ? glossaryDraft.length : undefined}
              compact
            />

            {/* AI 核心导读与章节 */}
            <div
              className="rounded-[12px] p-[12px] flex flex-col gap-[10px]"
              style={{
                backgroundColor: 'rgba(255, 255, 255, 0.025)',
                border: '1px solid var(--sf-border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-[8px]">
                <span
                  className="inline-flex items-center gap-[6px] text-[13px] font-semibold"
                  style={{ color: 'var(--sf-text-1)' }}
                >
                  <Compass className="w-[14px] h-[14px]" style={{ color: 'var(--sf-accent)' }} />
                  AI 核心要点与章节
                </span>
                <button
                  type="button"
                  data-testid="sf-studio-generate-summary"
                  disabled={!hasMediaOrCues || cues.length === 0 || summaryLoading}
                  onClick={() => void onGenerateSummary()}
                  className="sf-btn-secondary sf-btn-sm"
                >
                  {summaryLoading ? (
                    <Loader2 className="w-[12px] h-[12px] animate-spin" />
                  ) : (
                    <Wand2 className="w-[12px] h-[12px]" />
                  )}
                  {summary ? '重新提炼' : '生成导读'}
                </button>
              </div>

              {summary ? (
                <>
                  {summary.tldr.length > 0 && (
                    <ul className="m-0 pl-[16px] flex flex-col gap-[5px] text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-2)' }}>
                      {summary.tldr.map((point, idx) => (
                        <li key={idx}>{point}</li>
                      ))}
                    </ul>
                  )}

                  {summary.keywords.length > 0 && (
                    <div className="flex flex-wrap gap-[5px]">
                      {summary.keywords.map((kw) => (
                        <StatusBadge key={kw} tone="neutral">
                          {kw}
                        </StatusBadge>
                      ))}
                    </div>
                  )}

                  {summary.chapters.length > 0 && (
                    <div className="flex flex-col gap-[6px] pt-[2px]">
                      <span className="text-[12px] font-medium" style={{ color: 'var(--sf-text-3)' }}>
                        章节时间轴（点击跳转）
                      </span>
                      {summary.chapters.map((ch, idx) => (
                        <button
                          key={ch.id || idx}
                          type="button"
                          data-testid={`sf-studio-chapter-${idx}`}
                          onClick={() => onSeekMs(ch.startMs)}
                          className="w-full text-left rounded-[8px] px-[10px] py-[8px] flex flex-col gap-[3px] cursor-pointer transition-colors hover:border-emerald-400/40"
                          style={{
                            backgroundColor: 'var(--sf-surface-2)',
                            border: '1px solid var(--sf-border-subtle)',
                          }}
                        >
                          <div className="flex items-center gap-[7px]">
                            <span
                              className="sf-mono text-[12px] px-[6px] py-[1px] rounded-[4px] shrink-0"
                              style={{
                                backgroundColor: 'var(--sf-accent-soft)',
                                color: '#A7F3D0',
                              }}
                            >
                              {formatClock(ch.startMs)}
                            </span>
                            <span
                              className="text-[12px] font-semibold truncate"
                              style={{ color: 'var(--sf-text-1)' }}
                            >
                              {ch.title}
                            </span>
                          </div>
                          {ch.summary && (
                            <span
                              className="text-[12px] leading-[16px]"
                              style={{ color: 'var(--sf-text-3)' }}
                            >
                              {ch.summary}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="m-0 text-[12px] leading-[18px]" style={{ color: 'var(--sf-text-3)' }}>
                  字幕生成完成后点击「生成导读」，自动提炼全文 TL;DR 要点与锚定真实时间戳的章节大纲（无 LLM Key 时自动启用高密度规则提炼）。
                </p>
              )}
            </div>

            {/* 本视频专属术语表 */}
            <div
              className="rounded-[12px] p-[12px] flex flex-col gap-[10px]"
              style={{
                backgroundColor: 'rgba(255, 255, 255, 0.025)',
                border: '1px solid var(--sf-border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-[8px] flex-wrap">
                <span
                  className="inline-flex items-center gap-[6px] text-[13px] font-semibold"
                  style={{ color: 'var(--sf-text-1)' }}
                >
                  <BookOpen className="w-[14px] h-[14px]" style={{ color: 'var(--sf-live)' }} />
                  专属术语表 ({glossaryDraft.length})
                </span>
                <div className="flex items-center gap-[6px]">
                  <button
                    type="button"
                    data-testid="sf-studio-extract-glossary"
                    disabled={!hasMediaOrCues || cues.length === 0 || glossaryLoading}
                    onClick={() => void onExtractGlossary()}
                    className="sf-btn-secondary sf-btn-sm"
                  >
                    {glossaryLoading ? (
                      <Loader2 className="w-[12px] h-[12px] animate-spin" />
                    ) : (
                      <Sparkles className="w-[12px] h-[12px]" />
                    )}
                    自动提取
                  </button>
                  <button
                    type="button"
                    data-testid="sf-studio-save-glossary"
                    disabled={!hasMediaOrCues || (!glossaryDirty && glossaryDraft.length === 0)}
                    onClick={async () => {
                      await onSaveGlossary(glossaryDraft);
                      setGlossaryDirty(false);
                    }}
                    className="sf-btn-primary sf-btn-sm"
                  >
                    <Save className="w-[12px] h-[12px]" />
                    保存
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-[6px]">
                <input
                  type="text"
                  className="sf-input h-[30px] text-[12px]"
                  placeholder="原文专名"
                  value={newSource}
                  onChange={(e) => setNewSource(e.target.value)}
                />
                <input
                  type="text"
                  className="sf-input h-[30px] text-[12px]"
                  placeholder="固定译法"
                  value={newTarget}
                  onChange={(e) => setNewTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddGlossaryTerm();
                  }}
                />
                <button
                  type="button"
                  disabled={!newSource.trim() || !newTarget.trim()}
                  onClick={handleAddGlossaryTerm}
                  className="sf-btn-secondary sf-btn-sm px-[8px] shrink-0"
                  title="新增术语"
                >
                  <Plus className="w-[13px] h-[13px]" />
                </button>
              </div>

              {glossaryDraft.length > 0 ? (
                <div className="flex flex-col gap-[5px]">
                  {glossaryDraft.map((entry, idx) => (
                    <div
                      key={`${entry.source}-${idx}`}
                      className="rounded-[7px] px-[9px] py-[6px] flex items-center justify-between gap-[8px] text-[12px]"
                      style={{ backgroundColor: 'var(--sf-surface-2)' }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-[6px] min-w-0">
                          <span className="font-medium truncate" style={{ color: 'var(--sf-text-1)' }}>
                            {entry.source}
                          </span>
                          <span style={{ color: 'var(--sf-text-3)' }}>→</span>
                          <span className="truncate" style={{ color: 'var(--sf-text-2)' }}>
                            {entry.target || '（待补充译法）'}
                          </span>
                        </div>
                        {entry.note && (
                          <div className="text-[12px] truncate" style={{ color: 'var(--sf-text-3)' }}>
                            {entry.note}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        aria-label={`移除术语 ${entry.source}`}
                        onClick={() => {
                          setGlossaryDraft((prev) => prev.filter((_, i) => i !== idx));
                          setGlossaryDirty(true);
                        }}
                        className="sf-btn-ghost sf-btn-sm px-[5px]"
                      >
                        <Trash2 className="w-[12px] h-[12px]" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                  点击字幕中的生词加入术语表，或使用上方「自动提取」一键扫描技术专名。
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 底部 6 格式全能导出工具栏 */}
      <div
        className="p-[12px] flex flex-col gap-[8px] shrink-0"
        style={{
          backgroundColor: 'rgba(14, 15, 20, 0.65)',
          borderTop: '1px solid var(--sf-border-subtle)',
        }}
      >
        <div className="flex items-center justify-between text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
          <span className="inline-flex items-center gap-[5px] font-medium">
            <Download className="w-[12px] h-[12px]" />
            导出字幕与结构化笔记（6 格式）
          </span>
          <span>{cues.length} 条可用</span>
        </div>
        <div className="grid grid-cols-3 sm:grid-cols-6 lg:grid-cols-3 gap-[6px]">
          {EXPORT_BUTTONS.map((btn) => (
            <button
              key={btn.format}
              type="button"
              data-testid={btn.testId}
              disabled={cues.length === 0}
              onClick={() => void onExportFormat(btn.format)}
              className="sf-btn-secondary sf-btn-sm justify-center"
              style={
                btn.featured
                  ? {
                      borderColor: 'rgba(52, 211, 153, 0.36)',
                      backgroundColor: 'rgba(52, 211, 153, 0.12)',
                      color: '#d1fae5',
                    }
                  : undefined
              }
            >
              {btn.label}
            </button>
          ))}
        </div>
      </div>
    </aside>
  );
}
