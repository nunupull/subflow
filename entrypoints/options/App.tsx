import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clapperboard,
  Cpu,
  Database,
  Info,
  Loader2,
  Palette,
  SlidersHorizontal,
} from 'lucide-react';
import { isBackgroundToClientMessage } from '@/shared/messages';
import type { DeepPartial, ExtensionSettings } from '@/shared/types';
import { APP_NAME, createDefaultSettings } from '@/shared/constants';
import {
  getActiveAsrProfile,
  getActiveLlmProfile,
  isAsrProfileConfigured,
  isLlmProfileConfigured,
  openStudioTab,
  resolveInitialOptionsTab,
  sendRuntimeMessage,
  type OptionsTabId,
} from '@/components/settings/runtime';
import { OnboardingBanner } from '@/components/settings/OnboardingBanner';
import { ProvidersTab } from '@/components/settings/ProvidersTab';
import { StyleTab } from '@/components/settings/StyleTab';
import { PipelineTab } from '@/components/settings/PipelineTab';
import { CacheTab } from '@/components/settings/CacheTab';

interface NavItem {
  id: OptionsTabId;
  label: string;
  subtitle: string;
  testId: string;
  icon: typeof Cpu;
}

const NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'providers',
    label: 'AI 模型与服务商',
    subtitle: 'LLM、ASR、伴生服务与隐私',
    testId: 'sf-opt-tab-providers',
    icon: Cpu,
  },
  {
    id: 'style',
    label: '字幕样式与预览',
    subtitle: '实时 16:9 预览、排版与色彩',
    testId: 'sf-opt-tab-style',
    icon: Palette,
  },
  {
    id: 'pipeline',
    label: '断句、翻译与规则',
    subtitle: 'AI 断句、自动开启与快捷键',
    testId: 'sf-opt-tab-pipeline',
    icon: SlidersHorizontal,
  },
  {
    id: 'cache',
    label: '缓存与用量统计',
    subtitle: '实时用量/成本看板、本地缓存与备份',
    testId: 'sf-opt-tab-cache',
    icon: Database,
  },
];

interface ToastState {
  id: number;
  message: string;
  tone: 'success' | 'error' | 'info';
}

function mergeLocalPreview(
  base: ExtensionSettings,
  patch: DeepPartial<ExtensionSettings>,
): ExtensionSettings {
  return {
    ...base,
    ...(patch.onboardingCompleted !== undefined
      ? { onboardingCompleted: patch.onboardingCompleted }
      : {}),
    llm: patch.llm
      ? {
          ...base.llm,
          ...patch.llm,
          profiles: patch.llm.profiles ?? base.llm.profiles,
        }
      : base.llm,
    asr: patch.asr
      ? {
          ...base.asr,
          ...patch.asr,
          profiles: patch.asr.profiles ?? base.asr.profiles,
        }
      : base.asr,
    companion: patch.companion ? { ...base.companion, ...patch.companion } : base.companion,
    segmentation: patch.segmentation
      ? { ...base.segmentation, ...patch.segmentation }
      : base.segmentation,
    translation: patch.translation
      ? {
          ...base.translation,
          ...patch.translation,
          customGlossary: patch.translation.customGlossary ?? base.translation.customGlossary,
        }
      : base.translation,
    display: patch.display ? { ...base.display, ...patch.display } : base.display,
    rules: patch.rules
      ? {
          ...base.rules,
          ...patch.rules,
          siteOverrides:
            patch.rules.siteOverrides !== undefined
              ? (patch.rules.siteOverrides as ExtensionSettings['rules']['siteOverrides'])
              : base.rules.siteOverrides,
        }
      : base.rules,
    shortcuts: patch.shortcuts ? { ...base.shortcuts, ...patch.shortcuts } : base.shortcuts,
    cache: patch.cache ? { ...base.cache, ...patch.cache } : base.cache,
  };
}

export function OptionsApp() {
  const initialRef = useRef(resolveInitialOptionsTab());
  const [activeTab, setActiveTab] = useState<OptionsTabId>(initialRef.current.tab);
  const [settings, setSettings] = useState<ExtensionSettings>(() => createDefaultSettings());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [resetCounter, setResetCounter] = useState(0);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback((message: string, tone: 'success' | 'error' | 'info' = 'success') => {
    const id = Date.now();
    setToast({ id, message, tone });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, 2800);
  }, []);

  const fetchSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await sendRuntimeMessage({ type: 'GET_SETTINGS' });
    if (!res.ok) {
      setLoadError(res.error.message);
    } else {
      setSettings(res.data);
      setResetCounter((c) => c + 1);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  // Scroll to deep-linked section inside a tab (e.g. #shortcuts or #rules).
  useEffect(() => {
    if (loading || !initialRef.current.sectionId) return;
    const sectionId = initialRef.current.sectionId;
    initialRef.current.sectionId = undefined;
    window.requestAnimationFrame(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, [loading, activeTab]);

  // Sync tab when URL hash changes externally.
  useEffect(() => {
    const onHashChange = () => {
      const resolved = resolveInitialOptionsTab();
      setActiveTab(resolved.tab);
      if (resolved.sectionId) {
        window.setTimeout(() => {
          document
            .getElementById(resolved.sectionId!)
            ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 60);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Listen for SETTINGS_UPDATED broadcasts from Background.
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;
    const listener = (message: unknown) => {
      if (!isBackgroundToClientMessage(message)) return;
      if (message.type === 'SETTINGS_UPDATED') {
        setSettings(message.settings);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const handleSelectTab = (tab: OptionsTabId) => {
    setActiveTab(tab);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('tab');
      url.hash = tab;
      window.history.replaceState(null, '', url.toString());
    } catch {
      // Ignore history errors in unusual contexts.
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handlePatchSettings = useCallback(
    async (patch: DeepPartial<ExtensionSettings>, silent = false): Promise<boolean> => {
      setSettings((prev) => mergeLocalPreview(prev, patch));
      const res = await sendRuntimeMessage({ type: 'UPDATE_SETTINGS', patch });
      if (!res.ok) {
        notify(`保存失败：${res.error.message}`, 'error');
        return false;
      }
      setSettings(res.data);
      if (!silent) {
        notify('设置已保存', 'success');
      }
      return true;
    },
    [notify],
  );

  const handleResetAllSettings = useCallback(async (): Promise<boolean> => {
    const res = await sendRuntimeMessage({ type: 'RESET_SETTINGS' });
    if (!res.ok) {
      notify(`重置失败：${res.error.message}`, 'error');
      return false;
    }
    setSettings(res.data);
    setResetCounter((c) => c + 1);
    return true;
  }, [notify]);

  const handleImportSettingsPatch = useCallback(
    async (patch: DeepPartial<ExtensionSettings>, silent = false): Promise<boolean> => {
      const ok = await handlePatchSettings(patch, silent);
      if (ok && (patch.llm || patch.asr || patch.companion || patch.rules)) {
        setResetCounter((c) => c + 1);
      }
      return ok;
    },
    [handlePatchSettings],
  );

  const activeNav = NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0];
  const activeLlm = getActiveLlmProfile(settings);
  const activeAsr = getActiveAsrProfile(settings);
  const llmReady = isLlmProfileConfigured(activeLlm);
  const asrReady = isAsrProfileConfigured(activeAsr);

  return (
    <div
      className="min-h-screen w-full"
      style={{ backgroundColor: 'var(--sf-surface-0)', color: 'var(--sf-text-1)' }}
    >
      <div className="max-w-[1104px] mx-auto px-[20px] md:px-[28px] py-[24px] flex flex-col md:flex-row items-start gap-[28px]">
        {/* Fixed Left Navigation (220px) */}
        <aside className="w-full md:w-[220px] md:shrink-0 md:sticky md:top-[24px] flex flex-col gap-[16px]">
          <div className="flex items-center gap-[10px] px-[6px]">
            <img
              src="/icon/32.png"
              alt={APP_NAME}
              width={30}
              height={30}
              className="w-[30px] h-[30px] rounded-[8px] shrink-0"
            />
            <div className="min-w-0">
              <div
                className="text-[14px] font-semibold leading-[18px] truncate"
                style={{ color: 'var(--sf-text-1)' }}
              >
                {APP_NAME}
              </div>
              <div className="text-[11px] leading-[15px]" style={{ color: 'var(--sf-text-3)' }}>
                偏好设置 · BYOK
              </div>
            </div>
          </div>

          <nav
            aria-label="设置分区"
            className="flex md:flex-col gap-[4px] overflow-x-auto pb-[4px] md:pb-0"
          >
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = item.id === activeTab;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={item.testId}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => handleSelectTab(item.id)}
                  className="flex items-center gap-[10px] px-[12px] py-[9px] rounded-[10px] text-left cursor-pointer transition-colors duration-150 shrink-0 md:shrink md:w-full"
                  style={{
                    backgroundColor: active ? 'var(--sf-accent-soft)' : 'transparent',
                    border: active
                      ? '1px solid rgba(129, 140, 248, 0.32)'
                      : '1px solid transparent',
                    color: active ? 'var(--sf-text-1)' : 'var(--sf-text-2)',
                  }}
                >
                  <Icon
                    className="w-[15px] h-[15px] shrink-0"
                    style={{ color: active ? 'var(--sf-accent)' : 'var(--sf-text-3)' }}
                  />
                  <span className="text-[13px] font-medium whitespace-nowrap">{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Compact Provider Readiness Summary */}
          <div
            className="hidden md:flex flex-col gap-[8px] p-[12px] rounded-[12px]"
            style={{
              backgroundColor: 'var(--sf-surface-1)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[11px] font-medium" style={{ color: 'var(--sf-text-3)' }}>
              当前引擎状态
            </span>
            <div className="flex items-center justify-between gap-[6px] text-[12px]">
              <span className="inline-flex items-center gap-[6px] min-w-0">
                <span
                  className="w-[6px] h-[6px] rounded-full shrink-0"
                  style={{ backgroundColor: llmReady ? 'var(--sf-live)' : 'var(--sf-warn)' }}
                />
                <span className="truncate" style={{ color: 'var(--sf-text-2)' }}>
                  LLM
                </span>
              </span>
              <span
                className="text-[11px] truncate max-w-[120px]"
                style={{ color: llmReady ? 'var(--sf-text-1)' : 'var(--sf-warn)' }}
                title={activeLlm?.name}
              >
                {llmReady ? activeLlm?.name : '未配置'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-[6px] text-[12px]">
              <span className="inline-flex items-center gap-[6px] min-w-0">
                <span
                  className="w-[6px] h-[6px] rounded-full shrink-0"
                  style={{ backgroundColor: asrReady ? 'var(--sf-live)' : 'rgba(255,255,255,0.28)' }}
                />
                <span className="truncate" style={{ color: 'var(--sf-text-2)' }}>
                  ASR
                </span>
              </span>
              <span
                className="text-[11px] truncate max-w-[120px]"
                style={{ color: asrReady ? 'var(--sf-text-1)' : 'var(--sf-text-3)' }}
                title={activeAsr?.name}
              >
                {asrReady ? activeAsr?.name.split('（')[0] : '未配置'}
              </span>
            </div>
            {settings.companion.enabled && (
              <div className="flex items-center justify-between gap-[6px] text-[12px]">
                <span className="inline-flex items-center gap-[6px] min-w-0">
                  <span
                    className="w-[6px] h-[6px] rounded-full shrink-0"
                    style={{ backgroundColor: 'var(--sf-accent)' }}
                  />
                  <span className="truncate" style={{ color: 'var(--sf-text-2)' }}>
                    伴生服务
                  </span>
                </span>
                <span className="text-[11px]" style={{ color: 'var(--sf-text-1)' }}>
                  已开启
                </span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void openStudioTab(false)}
            className="hidden md:flex items-center gap-[9px] px-[12px] py-[10px] rounded-[12px] text-left cursor-pointer transition-colors hover:border-indigo-400/45"
            style={{
              backgroundColor: 'var(--sf-surface-1)',
              border: '1px solid rgba(129, 140, 248, 0.25)',
            }}
          >
            <Clapperboard className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--sf-accent)' }} />
            <div className="min-w-0">
              <div className="text-[12px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                本地视频工作台
              </div>
              <div className="text-[10px] truncate" style={{ color: 'var(--sf-text-3)' }}>
                拖入音视频全片双语生成
              </div>
            </div>
          </button>

          <div
            className="hidden md:block px-[6px] text-[11px]"
            style={{ color: 'var(--sf-text-3)' }}
          >
            v
            {typeof chrome !== 'undefined' && chrome.runtime?.getManifest
              ? chrome.runtime.getManifest().version
              : '1.0.1'}{' '}
            · 纯浏览器本地优先
          </div>
        </aside>

        {/* Main Content (max 820px) */}
        <main className="w-full max-w-[820px] min-w-0 flex-1 flex flex-col gap-[18px] pb-[48px]">
          <header className="flex flex-col gap-[3px]">
            <h1
              className="m-0 text-[20px] font-semibold leading-[28px]"
              style={{ color: 'var(--sf-text-1)' }}
            >
              {activeNav.label}
            </h1>
            <p className="m-0 text-[13px]" style={{ color: 'var(--sf-text-2)' }}>
              {activeNav.subtitle}
            </p>
          </header>

          {loadError && (
            <div
              role="alert"
              className="rounded-[12px] p-[14px] flex items-center justify-between gap-[12px] text-[13px]"
              style={{
                backgroundColor: 'var(--sf-error-soft)',
                border: '1px solid rgba(248, 113, 113, 0.3)',
                color: '#fca5a5',
              }}
            >
              <span className="inline-flex items-center gap-[8px]">
                <AlertCircle className="w-[16px] h-[16px] shrink-0" />
                读取配置失败：{loadError}（当前展示默认值）
              </span>
              <button
                type="button"
                className="sf-btn-secondary sf-btn-sm"
                onClick={() => void fetchSettings()}
              >
                重试
              </button>
            </div>
          )}

          {!loading && (
            <OnboardingBanner
              llmReady={llmReady}
              asrReady={asrReady}
              llmName={activeLlm?.name}
              asrName={activeAsr?.name.split('（')[0]}
              onJumpToProviderSection={(section) => {
                handleSelectTab('providers');
                window.setTimeout(() => {
                  const targetSelector =
                    section === 'asr'
                      ? '[data-testid="sf-asr-card"]'
                      : '[data-testid="sf-llm-card"]';
                  document
                    .querySelector(targetSelector)
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 80);
              }}
            />
          )}

          {loading ? (
            <div
              className="sf-card p-[40px] flex items-center justify-center gap-[10px] text-[13px]"
              style={{ color: 'var(--sf-text-3)' }}
            >
              <Loader2 className="w-[18px] h-[18px] animate-spin" style={{ color: 'var(--sf-accent)' }} />
              正在加载设置…
            </div>
          ) : (
            <>
              {activeTab === 'providers' && (
                <ProvidersTab
                  settings={settings}
                  resetCounter={resetCounter}
                  onPatchSettings={handlePatchSettings}
                  onNotify={notify}
                />
              )}
              {activeTab === 'style' && (
                <StyleTab
                  settings={settings}
                  onPatchSettings={handlePatchSettings}
                  onNotify={notify}
                />
              )}
              {activeTab === 'pipeline' && (
                <PipelineTab
                  settings={settings}
                  resetCounter={resetCounter}
                  onPatchSettings={handlePatchSettings}
                  onNotify={notify}
                />
              )}
              {activeTab === 'cache' && (
                <CacheTab
                  settings={settings}
                  onPatchSettings={handleImportSettingsPatch}
                  onResetAllSettings={handleResetAllSettings}
                  onNotify={notify}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Floating Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          data-testid="sf-opt-toast"
          className="fixed bottom-[20px] right-[20px] z-50 inline-flex items-center gap-[8px] px-[14px] py-[10px] rounded-[10px] text-[13px] font-medium max-w-[380px]"
          style={{
            backgroundColor: 'var(--sf-glass-strong)',
            backdropFilter: 'blur(14px)',
            border:
              toast.tone === 'error'
                ? '1px solid rgba(248, 113, 113, 0.42)'
                : toast.tone === 'info'
                  ? '1px solid rgba(129, 140, 248, 0.36)'
                  : '1px solid rgba(52, 211, 153, 0.38)',
            color:
              toast.tone === 'error'
                ? '#fca5a5'
                : toast.tone === 'info'
                  ? '#e0e7ff'
                  : '#a7f3d0',
            boxShadow: 'var(--sf-shadow-float)',
          }}
        >
          {toast.tone === 'error' ? (
            <AlertCircle className="w-[15px] h-[15px] shrink-0" />
          ) : toast.tone === 'info' ? (
            <Info className="w-[15px] h-[15px] shrink-0" />
          ) : (
            <CheckCircle2 className="w-[15px] h-[15px] shrink-0" />
          )}
          <span className="leading-[18px]">{toast.message}</span>
        </div>
      )}
    </div>
  );
}

export default OptionsApp;
