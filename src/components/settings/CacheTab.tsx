import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Database,
  Download,
  FileJson,
  FileUp,
  HardDrive,
  Loader2,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  CacheEntrySummary,
  CacheStats,
  DeepPartial,
  ExtensionSettings,
  SubtitleExportFormat,
  UsageTelemetry,
  VideoPlatform,
} from '@/shared/types';
import { createEmptyTelemetry, formatTrackLabel } from '@/shared/constants';
import {
  buildDateStamp,
  buildExportedSettingsBundle,
  downloadTextFile,
  formatAsrDuration,
  formatBytes,
  formatPlatformLabel,
  formatRelativeTime,
  formatUsdCost,
  parseImportedSettingsJson,
  sendRuntimeMessage,
} from './runtime';
import {
  ConfirmActionButton,
  Field,
  SectionCard,
  SegmentedControl,
  SettingRow,
  StatusBadge,
  Switch,
} from './ui';

interface CacheTabProps {
  settings: ExtensionSettings;
  onPatchSettings: (patch: DeepPartial<ExtensionSettings>, silent?: boolean) => Promise<boolean>;
  onResetAllSettings: () => Promise<boolean>;
  onNotify: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

type PlatformFilter = 'all' | 'pinned' | VideoPlatform;

const EXPORT_OPTIONS: readonly { format: SubtitleExportFormat; label: string }[] = [
  { format: 'srt', label: 'SRT 字幕' },
  { format: 'vtt', label: 'WebVTT' },
  { format: 'ass', label: 'ASS 高级样式' },
  { format: 'md', label: 'Markdown 笔记' },
  { format: 'txt', label: 'TXT 纯文本' },
  { format: 'aisub-json', label: '.aisub.json 备份' },
];

export function CacheTab({
  settings,
  onPatchSettings,
  onResetAllSettings,
  onNotify,
}: CacheTabProps) {
  const { cache } = settings;
  const [telemetry, setTelemetry] = useState<UsageTelemetry>(() => createEmptyTelemetry());
  const [resettingTelemetry, setResettingTelemetry] = useState(false);
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [entries, setEntries] = useState<CacheEntrySummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<PlatformFilter>('all');
  const [openExportKey, setOpenExportKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [includeKeysOnExport, setIncludeKeysOnExport] = useState(false);
  const [runPipelineOnImport, setRunPipelineOnImport] = useState(false);

  const subtitleFileRef = useRef<HTMLInputElement | null>(null);
  const settingsFileRef = useRef<HTMLInputElement | null>(null);

  const loadCacheData = useCallback(async (searchQuery?: string) => {
    setLoading(true);
    setLoadError(null);
    const [statsRes, listRes, telRes] = await Promise.all([
      sendRuntimeMessage({ type: 'GET_CACHE_STATS' }),
      sendRuntimeMessage({ type: 'LIST_CACHE', query: searchQuery?.trim() || undefined, limit: 300 }),
      sendRuntimeMessage({ type: 'GET_TELEMETRY' }),
    ]);
    if (telRes.ok) {
      setTelemetry(telRes.data);
    }
    if (!statsRes.ok || !listRes.ok) {
      setLoadError(
        (!statsRes.ok ? statsRes.error.message : '') ||
          (!listRes.ok ? listRes.error.message : '') ||
          '无法读取本地缓存。',
      );
    } else {
      setStats(statsRes.data);
      setEntries(listRes.data);
    }
    setLoading(false);
  }, []);

  const handleResetTelemetry = async () => {
    setResettingTelemetry(true);
    const res = await sendRuntimeMessage({ type: 'RESET_TELEMETRY' });
    setResettingTelemetry(false);
    if (!res.ok) {
      onNotify(`重置统计失败：${res.error.message}`, 'error');
      return;
    }
    setTelemetry(res.data);
    onNotify('本地用量与成本统计已清零', 'success');
  };

  useEffect(() => {
    void loadCacheData();
  }, [loadCacheData]);

  // Close export popover when clicking outside.
  useEffect(() => {
    if (!openExportKey) return;
    const handleClick = () => setOpenExportKey(null);
    window.addEventListener('click', handleClick);
    return () => window.removeEventListener('click', handleClick);
  }, [openExportKey]);

  const handleTogglePin = async (entry: CacheEntrySummary) => {
    setBusyKey(entry.baseKey);
    const res = await sendRuntimeMessage({
      type: 'PIN_CACHE_VIDEO',
      baseKey: entry.baseKey,
      pinned: !entry.pinned,
    });
    setBusyKey(null);
    if (!res.ok) {
      onNotify(res.error.message, 'error');
      return;
    }
    setEntries((prev) =>
      prev.map((item) => (item.baseKey === entry.baseKey ? { ...item, pinned: res.data.pinned } : item)),
    );
    onNotify(res.data.pinned ? '已收藏，将跳过 LRU 自动淘汰' : '已取消收藏', 'info');
  };

  const handleDeleteEntry = async (entry: CacheEntrySummary) => {
    setBusyKey(entry.baseKey);
    const res = await sendRuntimeMessage({
      type: 'DELETE_CACHE_VIDEO',
      videoKey: entry.videoKey,
      baseKey: entry.baseKey,
    });
    setBusyKey(null);
    if (!res.ok) {
      onNotify(res.error.message, 'error');
      return;
    }
    onNotify(`已删除缓存（${entry.title || entry.videoKey}）`, 'success');
    await loadCacheData(query);
  };

  const handleExportEntry = async (entry: CacheEntrySummary, format: SubtitleExportFormat) => {
    setOpenExportKey(null);
    setBusyKey(entry.baseKey);
    const res = await sendRuntimeMessage({
      type: 'EXPORT_TRACK',
      baseKey: entry.baseKey,
      format,
      content: settings.display.mode,
    });
    setBusyKey(null);
    if (!res.ok) {
      onNotify(`导出失败：${res.error.message}`, 'error');
      return;
    }
    downloadTextFile(res.data.filename, res.data.content, res.data.mimeType);
    onNotify(`已导出 ${res.data.filename}`, 'success');
  };

  const handleClearCache = async (keepPinned: boolean) => {
    const res = await sendRuntimeMessage({ type: 'CLEAR_ALL_CACHE', keepPinned });
    if (!res.ok) {
      onNotify(`清理失败：${res.error.message}`, 'error');
      return;
    }
    onNotify(
      keepPinned
        ? `已清空 ${res.data.deleted} 条未收藏缓存`
        : `已清空全部 ${res.data.deleted} 条缓存`,
      'success',
    );
    await loadCacheData(query);
  };

  const handleImportSubtitleFile = async (file: File) => {
    try {
      const rawText = await file.text();
      const isAisub = file.name.toLowerCase().endsWith('.json');
      const res = await sendRuntimeMessage({
        type: 'IMPORT_SUBTITLE',
        filename: file.name,
        rawText,
        language: settings.translation.sourceLang === 'auto' ? undefined : settings.translation.sourceLang,
        runAiPipeline: isAisub ? false : runPipelineOnImport,
      });
      if (!res.ok) {
        onNotify(`导入失败：${res.error.message}`, 'error');
        return;
      }
      onNotify(`成功导入 ${file.name}（共 ${res.data.cueCount} 条字幕）`, 'success');
      await loadCacheData(query);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '读取文件失败', 'error');
    }
  };

  const handleExportSettings = () => {
    const bundle = buildExportedSettingsBundle(settings, includeKeysOnExport);
    const filename = `subflow-settings-${buildDateStamp()}${includeKeysOnExport ? '-with-keys' : ''}.json`;
    downloadTextFile(filename, JSON.stringify(bundle, null, 2), 'application/json;charset=utf-8');
    onNotify(
      includeKeysOnExport
        ? `已导出设置（包含 API Key）：${filename}，请妥善保管`
        : `已导出脱敏设置（不含 API Key）：${filename}`,
      includeKeysOnExport ? 'info' : 'success',
    );
  };

  const handleImportSettingsFile = async (file: File) => {
    try {
      const rawText = await file.text();
      const parsed = parseImportedSettingsJson(rawText, settings);
      if (!parsed.ok) {
        onNotify(parsed.error, 'error');
        return;
      }
      const ok = await onPatchSettings(parsed.patch, true);
      if (!ok) {
        onNotify('导入设置保存失败，请重试。', 'error');
        return;
      }
      onNotify(
        parsed.preservedKeysCount > 0
          ? `设置已导入（已保留本地 ${parsed.preservedKeysCount} 个已有 API Key）`
          : '设置已成功导入并生效',
        'success',
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '读取配置文件失败', 'error');
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const filteredEntries = entries.filter((entry) => {
    if (filter === 'pinned' && !entry.pinned) return false;
    if (filter !== 'all' && filter !== 'pinned' && entry.platform !== filter) return false;
    if (!normalizedQuery) return true;
    return (
      entry.title.toLowerCase().includes(normalizedQuery) ||
      entry.videoKey.toLowerCase().includes(normalizedQuery) ||
      entry.sourceLang.toLowerCase().includes(normalizedQuery) ||
      entry.targetLangs.some((l) => l.toLowerCase().includes(normalizedQuery))
    );
  });

  const maxSizeBytes = stats?.maxSizeBytes ?? cache.maxSizeMb * 1024 * 1024;
  const usedBytes = stats?.estimatedBytes ?? 0;
  const usagePct = maxSizeBytes > 0 ? Math.min(100, Math.round((usedBytes / maxSizeBytes) * 100)) : 0;
  const totalLlmTokens = telemetry.totalLlmInputTokens + telemetry.totalLlmOutputTokens;
  const providerRows = Object.entries(telemetry.byProvider).sort(
    (a, b) => b[1].requests - a[1].requests,
  );

  return (
    <div className="flex flex-col gap-[18px]">
      {/* Local Telemetry, Latency & Estimated Cost Dashboard */}
      <SectionCard
        testId="sf-telemetry-card"
        icon={<Activity className="w-[16px] h-[16px]" />}
        title="本地用量、延迟与预估成本看板"
        description="所有统计仅在浏览器本地累加（零云端遥测），帮助你直观掌握 BYOK API 消耗与本地缓存省费效果。"
        action={
          <div className="flex items-center gap-[6px]">
            <button
              type="button"
              className="sf-btn-ghost sf-btn-sm"
              disabled={loading}
              onClick={() => void loadCacheData(query)}
            >
              <RefreshCw className={`w-[12px] h-[12px] ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
            <button
              type="button"
              data-testid="sf-telemetry-reset"
              disabled={resettingTelemetry}
              onClick={() => void handleResetTelemetry()}
              className="sf-btn-secondary sf-btn-sm"
            >
              <RotateCcw className="w-[12px] h-[12px]" />
              重置统计
            </button>
          </div>
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[10px]">
          <div
            data-testid="sf-telemetry-jobs"
            className="rounded-[10px] p-[12px] flex flex-col gap-[4px]"
            style={{
              backgroundColor: 'var(--sf-surface-2)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              累计完成任务 / 缓存省费
            </span>
            <div className="flex items-baseline gap-[6px] flex-wrap">
              <span className="sf-mono text-[20px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                {telemetry.jobsCompleted}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                次任务
              </span>
            </div>
            <span
              data-testid="sf-telemetry-cache-hits"
              className="text-[12px] font-medium"
              style={{ color: 'var(--sf-live)' }}
            >
              缓存零成本命中 {telemetry.cacheHits} 次
            </span>
          </div>

          <div
            data-testid="sf-telemetry-tokens"
            className="rounded-[10px] p-[12px] flex flex-col gap-[4px]"
            style={{
              backgroundColor: 'var(--sf-surface-2)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              LLM 累计 Tokens
            </span>
            <span className="sf-mono text-[20px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              {totalLlmTokens.toLocaleString()}
            </span>
            <span className="text-[12px] sf-tabular" style={{ color: 'var(--sf-text-3)' }}>
              入 {telemetry.totalLlmInputTokens.toLocaleString()} · 出{' '}
              {telemetry.totalLlmOutputTokens.toLocaleString()}
              {telemetry.totalLlmCachedTokens > 0
                ? ` · 缓存 ${telemetry.totalLlmCachedTokens.toLocaleString()}`
                : ''}
            </span>
          </div>

          <div
            data-testid="sf-telemetry-asr-seconds"
            className="rounded-[10px] p-[12px] flex flex-col gap-[4px]"
            style={{
              backgroundColor: 'var(--sf-surface-2)',
              border: '1px solid var(--sf-border-subtle)',
            }}
          >
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              ASR 语音识别时长
            </span>
            <span className="sf-mono text-[20px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              {formatAsrDuration(telemetry.totalAsrSeconds)}
            </span>
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              有原生字幕视频消耗为 0 秒
            </span>
          </div>

          <div
            data-testid="sf-telemetry-cost"
            className="rounded-[10px] p-[12px] flex flex-col gap-[4px]"
            style={{
              backgroundColor: 'var(--sf-surface-2)',
              border: '1px solid rgba(52, 211, 153, 0.25)',
            }}
          >
            <div className="flex items-center justify-between gap-[4px]">
              <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                预估累计总花费
              </span>
              <StatusBadge tone="accent">BYOK 直连</StatusBadge>
            </div>
            <span className="sf-mono text-[20px] font-semibold" style={{ color: '#7dd3fc' }}>
              {formatUsdCost(telemetry.estimatedCostUsd)}
            </span>
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              重置于 {formatRelativeTime(telemetry.lastResetAt)}
            </span>
          </div>
        </div>

        {/* Per-Provider Breakdown Table */}
        <div
          data-testid="sf-telemetry-provider-table"
          className="rounded-[10px] overflow-x-auto"
          style={{
            backgroundColor: 'rgba(14, 15, 20, 0.5)',
            border: '1px solid var(--sf-border-subtle)',
          }}
        >
          {providerRows.length === 0 ? (
            <div
              className="px-[14px] py-[14px] text-[12px] text-center"
              style={{ color: 'var(--sf-text-3)' }}
            >
              暂无服务商请求记录。执行字幕断句、双语翻译、语境查词或语音识别后将在此自动呈现分服务商延迟与成本明细。
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-[12px] sf-tabular">
              <thead>
                <tr
                  style={{
                    borderBottom: '1px solid var(--sf-border-subtle)',
                    color: 'var(--sf-text-3)',
                  }}
                >
                  <th className="py-[8px] px-[12px] font-medium">服务商 / 引擎</th>
                  <th className="py-[8px] px-[10px] font-medium text-right">请求数</th>
                  <th className="py-[8px] px-[10px] font-medium text-right">Token (入 / 出 / 缓存)</th>
                  <th className="py-[8px] px-[10px] font-medium text-right">ASR 时长</th>
                  <th className="py-[8px] px-[10px] font-medium text-right">平均延迟</th>
                  <th className="py-[8px] px-[12px] font-medium text-right">预估成本</th>
                </tr>
              </thead>
              <tbody>
                {providerRows.map(([providerKey, stat]) => (
                  <tr
                    key={providerKey}
                    style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.04)' }}
                  >
                    <td className="py-[8px] px-[12px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                      <span className="sf-mono">{providerKey}</span>
                      {stat.errors > 0 && (
                        <span className="ml-[6px] text-[12px]" style={{ color: '#fca5a5' }}>
                          ({stat.errors} 次异常)
                        </span>
                      )}
                    </td>
                    <td className="py-[8px] px-[10px] text-right sf-mono" style={{ color: 'var(--sf-text-2)' }}>
                      {stat.requests}
                    </td>
                    <td className="py-[8px] px-[10px] text-right sf-mono" style={{ color: 'var(--sf-text-2)' }}>
                      {stat.inputTokens + stat.outputTokens > 0
                        ? `${stat.inputTokens.toLocaleString()} / ${stat.outputTokens.toLocaleString()}${
                            stat.cachedTokens > 0 ? ` (${stat.cachedTokens.toLocaleString()})` : ''
                          }`
                        : '—'}
                    </td>
                    <td className="py-[8px] px-[10px] text-right sf-mono" style={{ color: 'var(--sf-text-2)' }}>
                      {stat.asrSeconds > 0 ? `${stat.asrSeconds.toFixed(1)}s` : '—'}
                    </td>
                    <td className="py-[8px] px-[10px] text-right sf-mono" style={{ color: 'var(--sf-text-2)' }}>
                      {stat.avgLatencyMs > 0 ? `${Math.round(stat.avgLatencyMs)} ms` : '—'}
                    </td>
                    <td className="py-[8px] px-[12px] text-right sf-mono" style={{ color: '#7dd3fc' }}>
                      {formatUsdCost(stat.estimatedCostUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </SectionCard>

      {/* Storage Stats & Quota */}
      <SectionCard
        icon={<HardDrive className="w-[16px] h-[16px]" />}
        title="本地存储概览"
        description="字幕基底轨与译文层分层缓存在本地 IndexedDB，切换目标语言无需重跑断句或 ASR。"
        action={
          <button
            type="button"
            className="sf-btn-ghost sf-btn-sm"
            disabled={loading}
            onClick={() => void loadCacheData(query)}
          >
            <RefreshCw className={`w-[12px] h-[12px] ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-[10px]">
          <div
            className="rounded-[10px] p-[12px] flex flex-col gap-[2px]"
            style={{ backgroundColor: 'var(--sf-surface-2)', border: '1px solid var(--sf-border-subtle)' }}
          >
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              已缓存基底轨道
            </span>
            <span className="sf-mono text-[20px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              {stats ? stats.trackCount : '—'}
              <span className="text-[12px] font-normal ml-[4px]" style={{ color: 'var(--sf-text-3)' }}>
                / {cache.maxTracks}
              </span>
            </span>
          </div>
          <div
            className="rounded-[10px] p-[12px] flex flex-col gap-[2px]"
            style={{ backgroundColor: 'var(--sf-surface-2)', border: '1px solid var(--sf-border-subtle)' }}
          >
            <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
              独立译文层数
            </span>
            <span className="sf-mono text-[20px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
              {stats ? stats.translationLayerCount : '—'}
            </span>
          </div>
          <div
            className="rounded-[10px] p-[12px] flex flex-col gap-[6px]"
            style={{ backgroundColor: 'var(--sf-surface-2)', border: '1px solid var(--sf-border-subtle)' }}
          >
            <div className="flex items-center justify-between">
              <span className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                估算占用体积
              </span>
              <span className="sf-mono text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                {usagePct}%
              </span>
            </div>
            <span className="sf-mono text-[18px] font-semibold leading-[22px]" style={{ color: 'var(--sf-text-1)' }}>
              {stats ? formatBytes(stats.estimatedBytes) : '—'}
              <span className="text-[12px] font-normal ml-[4px]" style={{ color: 'var(--sf-text-3)' }}>
                / {cache.maxSizeMb} MB
              </span>
            </span>
            <div className="w-full h-[4px] rounded-full bg-white/10 overflow-hidden">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${usagePct}%`,
                  backgroundColor: usagePct > 85 ? 'var(--sf-warn)' : 'var(--sf-accent)',
                }}
              />
            </div>
          </div>
        </div>

        <SettingRow label="启用本地字幕缓存" description="关闭后不再写入新缓存，也不会自动复用历史字幕。">
          <Switch
            checked={cache.enabled}
            ariaLabel="启用本地字幕缓存"
            testId="sf-cache-enabled"
            onChange={(enabled) => void onPatchSettings({ cache: { enabled } })}
          />
        </SettingRow>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-[12px]">
          <Field label="最大缓存轨道数（LRU 上限）" hint="超出时优先淘汰最久未访问且未收藏的轨道。">
            <input
              type="number"
              className="sf-input sf-mono"
              min={20}
              max={5000}
              step={10}
              value={cache.maxTracks}
              onChange={(e) =>
                void onPatchSettings(
                  { cache: { maxTracks: Math.max(20, Number(e.target.value) || 300) } },
                  true,
                )
              }
            />
          </Field>
          <Field label="最大容量上限（MB）" hint="超出时自动清理未收藏的旧缓存。">
            <input
              type="number"
              className="sf-input sf-mono"
              min={10}
              max={2048}
              step={10}
              value={cache.maxSizeMb}
              onChange={(e) =>
                void onPatchSettings(
                  { cache: { maxSizeMb: Math.max(10, Number(e.target.value) || 150) } },
                  true,
                )
              }
            />
          </Field>
        </div>
      </SectionCard>

      {/* Cached Videos List */}
      <SectionCard
        icon={<Database className="w-[16px] h-[16px]" />}
        title="已缓存视频字幕"
        description="支持收藏防淘汰、按多种格式导出或单条删除。"
        action={
          <div className="flex items-center gap-[6px] flex-wrap">
            <ConfirmActionButton
              label="清空未收藏"
              confirmLabel="确认清空未收藏"
              variant="secondary"
              disabled={entries.length === 0}
              testId="sf-cache-clear-unpinned"
              onConfirm={() => handleClearCache(true)}
            />
            <ConfirmActionButton
              label="清空全部"
              confirmLabel="确认清空全部"
              variant="danger"
              disabled={entries.length === 0}
              testId="sf-cache-clear-all"
              onConfirm={() => handleClearCache(false)}
            />
          </div>
        }
      >
        <div className="flex items-center gap-[10px] flex-wrap">
          <div className="relative flex-1 min-w-[200px]">
            <Search
              className="w-[14px] h-[14px] absolute left-[10px] top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--sf-text-3)' }}
            />
            <input
              type="search"
              data-testid="sf-cache-search"
              className="sf-input pl-[32px]"
              placeholder="搜索视频标题、ID 或语言…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <SegmentedControl<PlatformFilter>
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'youtube', label: 'YouTube' },
              { value: 'bilibili', label: 'Bilibili' },
              { value: 'x', label: 'X' },
              { value: 'local', label: '本地工作台' },
              { value: 'web', label: '网页' },
              { value: 'pinned', label: '已收藏' },
            ]}
          />
        </div>

        {loading ? (
          <div className="py-[28px] flex items-center justify-center gap-[8px] text-[13px]" style={{ color: 'var(--sf-text-3)' }}>
            <Loader2 className="w-[16px] h-[16px] animate-spin" />
            正在读取缓存列表…
          </div>
        ) : loadError ? (
          <div
            className="rounded-[10px] p-[14px] text-[12px] flex items-center justify-between gap-[10px]"
            style={{ backgroundColor: 'var(--sf-error-soft)', color: '#fca5a5' }}
          >
            <span>{loadError}</span>
            <button type="button" className="sf-btn-secondary sf-btn-sm" onClick={() => void loadCacheData(query)}>
              重试
            </button>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div
            data-testid="sf-cache-empty"
            className="py-[32px] text-center rounded-[10px] text-[12px]"
            style={{
              backgroundColor: 'rgba(14, 15, 20, 0.45)',
              border: '1px dashed var(--sf-border)',
              color: 'var(--sf-text-3)',
            }}
          >
            {entries.length === 0 ? '暂无已缓存字幕。观看视频并生成 AI 字幕后将自动出现在这里。' : '没有符合当前筛选条件的缓存记录。'}
          </div>
        ) : (
          <div className="flex flex-col gap-[8px]">
            {filteredEntries.map((entry) => {
              const isBusy = busyKey === entry.baseKey;
              return (
                <div
                  key={entry.baseKey}
                  data-testid={`sf-cache-item-${entry.videoKey}`}
                  className="rounded-[10px] p-[12px] flex items-center justify-between gap-[12px]"
                  style={{
                    backgroundColor: 'var(--sf-surface-2)',
                    border: entry.pinned
                      ? '1px solid rgba(52, 211, 153, 0.35)'
                      : '1px solid var(--sf-border-subtle)',
                    opacity: isBusy ? 0.65 : 1,
                  }}
                >
                  <div className="min-w-0 flex-1 flex flex-col gap-[4px]">
                    <div className="flex items-center gap-[6px] min-w-0">
                      <StatusBadge tone="neutral">{formatPlatformLabel(entry.platform)}</StatusBadge>
                      {entry.pinned && <StatusBadge tone="accent">已收藏</StatusBadge>}
                      {!entry.isComplete && <StatusBadge tone="warn">部分</StatusBadge>}
                      <span
                        className="text-[13px] font-medium truncate"
                        style={{ color: 'var(--sf-text-1)' }}
                        title={entry.title || entry.videoKey}
                      >
                        {entry.title || entry.videoKey}
                      </span>
                    </div>
                    <div
                      className="flex items-center gap-[8px] flex-wrap text-[12px] sf-tabular"
                      style={{ color: 'var(--sf-text-3)' }}
                    >
                      <span>{formatTrackLabel(entry.origin, entry.segmentMode)}</span>
                      <span>·</span>
                      <span>
                        {entry.sourceLang}
                        {entry.targetLangs.length > 0 ? ` → ${entry.targetLangs.join(', ')}` : ''}
                      </span>
                      <span>·</span>
                      <span>{entry.cueCount} 条</span>
                      <span>·</span>
                      <span>{formatBytes(entry.estimatedBytes)}</span>
                      <span>·</span>
                      <span>{formatRelativeTime(entry.updatedAt)}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-[4px] shrink-0 relative">
                    <button
                      type="button"
                      className="sf-btn-ghost sf-btn-sm px-[7px]"
                      disabled={isBusy}
                      title={entry.pinned ? '取消收藏' : '收藏（防止 LRU 自动淘汰）'}
                      aria-label={entry.pinned ? '取消收藏' : '收藏'}
                      onClick={() => void handleTogglePin(entry)}
                      style={entry.pinned ? { color: 'var(--sf-accent)' } : undefined}
                    >
                      {entry.pinned ? (
                        <PinOff className="w-[13px] h-[13px]" />
                      ) : (
                        <Pin className="w-[13px] h-[13px]" />
                      )}
                    </button>

                    <div className="relative">
                      <button
                        type="button"
                        className="sf-btn-ghost sf-btn-sm px-[7px]"
                        disabled={isBusy}
                        title="导出字幕"
                        aria-label="导出字幕"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenExportKey((prev) =>
                            prev === entry.baseKey ? null : entry.baseKey,
                          );
                        }}
                      >
                        <Download className="w-[13px] h-[13px]" />
                      </button>
                      {openExportKey === entry.baseKey && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 top-[32px] z-20 w-[156px] rounded-[10px] p-[4px] flex flex-col gap-[2px]"
                          style={{
                            backgroundColor: 'var(--sf-surface-1)',
                            border: '1px solid var(--sf-border)',
                            boxShadow: 'var(--sf-shadow-float)',
                          }}
                        >
                          {EXPORT_OPTIONS.map((opt) => (
                            <button
                              key={opt.format}
                              type="button"
                              data-testid={`sf-cache-export-${opt.format}`}
                              onClick={() => void handleExportEntry(entry, opt.format)}
                              className="w-full text-left px-[10px] py-[6px] rounded-[6px] border-0 bg-transparent text-[12px] cursor-pointer hover:bg-white/10"
                              style={{ color: 'var(--sf-text-1)' }}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      className="sf-btn-ghost sf-btn-sm px-[7px]"
                      disabled={isBusy}
                      title="删除该视频缓存"
                      aria-label="删除该视频缓存"
                      style={{ color: '#fca5a5' }}
                      onClick={() => void handleDeleteEntry(entry)}
                    >
                      <Trash2 className="w-[13px] h-[13px]" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      {/* Import / Export */}
      <SectionCard
        icon={<FileJson className="w-[16px] h-[16px]" />}
        title="字幕导入与设置备份"
        description="导入本地字幕备份文件，或在多设备间安全迁移扩展配置。"
      >
        {/* Subtitle import */}
        <div
          className="rounded-[10px] p-[14px] flex flex-col gap-[10px]"
          style={{ backgroundColor: 'rgba(14, 15, 20, 0.5)', border: '1px solid var(--sf-border-subtle)' }}
        >
          <div className="flex items-center justify-between gap-[12px] flex-wrap">
            <div>
              <div className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                导入字幕备份
              </div>
              <div className="text-[12px]" style={{ color: 'var(--sf-text-3)' }}>
                支持 <code className="sf-mono text-[12px]">.aisub.json</code>（含完整双语与元数据）以及{' '}
                <code className="sf-mono text-[12px]">.srt</code> / <code className="sf-mono text-[12px]">.vtt</code>。
              </div>
            </div>
            <button
              type="button"
              data-testid="sf-import-subtitle"
              className="sf-btn-secondary"
              onClick={() => subtitleFileRef.current?.click()}
            >
              <FileUp className="w-[14px] h-[14px]" />
              选择字幕文件
            </button>
            <input
              ref={subtitleFileRef}
              type="file"
              accept=".json,.aisub.json,.srt,.vtt"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void handleImportSubtitleFile(file);
              }}
            />
          </div>
          <label className="inline-flex items-center gap-[8px] text-[12px] cursor-pointer select-none" style={{ color: 'var(--sf-text-2)' }}>
            <input
              type="checkbox"
              checked={runPipelineOnImport}
              onChange={(e) => setRunPipelineOnImport(e.target.checked)}
              className="accent-emerald-500 w-[14px] h-[14px]"
            />
            导入 SRT / VTT 后自动执行 AI 断句与翻译管线（.aisub.json 保持原样）
          </label>
        </div>

        {/* Settings JSON export/import */}
        <div
          className="rounded-[10px] p-[14px] flex flex-col gap-[10px]"
          style={{ backgroundColor: 'rgba(14, 15, 20, 0.5)', border: '1px solid var(--sf-border-subtle)' }}
        >
          <div className="flex items-start justify-between gap-[12px] flex-wrap">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium" style={{ color: 'var(--sf-text-1)' }}>
                导出 / 导入全部扩展设置（JSON）
              </div>
              <div className="text-[12px] mt-[2px]" style={{ color: 'var(--sf-text-3)' }}>
                导入脱敏配置文件时，若目标 Profile 的 API Key 为空，将自动保留你本机已保存的密钥。
              </div>
            </div>
            <div className="flex items-center gap-[8px] flex-wrap">
              <button
                type="button"
                data-testid="sf-export-settings"
                className="sf-btn-secondary"
                onClick={handleExportSettings}
              >
                <Download className="w-[14px] h-[14px]" />
                导出设置 JSON
              </button>
              <button
                type="button"
                data-testid="sf-import-settings"
                className="sf-btn-secondary"
                onClick={() => settingsFileRef.current?.click()}
              >
                <Upload className="w-[14px] h-[14px]" />
                导入设置 JSON
              </button>
              <input
                ref={settingsFileRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleImportSettingsFile(file);
                }}
              />
            </div>
          </div>

          <label
            className="inline-flex items-start gap-[8px] text-[12px] cursor-pointer select-none px-[10px] py-[7px] rounded-[8px]"
            style={{
              backgroundColor: includeKeysOnExport
                ? 'var(--sf-warn-soft)'
                : 'rgba(255, 255, 255, 0.04)',
              border: includeKeysOnExport
                ? '1px solid rgba(251, 191, 36, 0.28)'
                : '1px solid var(--sf-border-subtle)',
              color: includeKeysOnExport ? '#fcd34d' : 'var(--sf-text-2)',
            }}
          >
            <input
              type="checkbox"
              data-testid="sf-export-include-keys"
              checked={includeKeysOnExport}
              onChange={(e) => setIncludeKeysOnExport(e.target.checked)}
              className="accent-emerald-500 w-[14px] h-[14px] mt-[2px] shrink-0"
            />
            <span>
              导出时包含 API Key（默认不勾选，自动脱敏清空所有密钥；仅在安全迁移至本人设备时勾选）
            </span>
          </label>
        </div>

        {/* Reset all settings */}
        <SettingRow
          label="恢复全部默认设置"
          description="重置所有偏好项与服务商配置（含已保存的 API Key），不会删除已缓存的视频字幕。"
          bordered={false}
        >
          <ConfirmActionButton
            label="恢复默认设置"
            confirmLabel="确认重置全部设置"
            icon={<RotateCcw className="w-[12px] h-[12px]" />}
            testId="sf-reset-all-settings"
            onConfirm={async () => {
              const ok = await onResetAllSettings();
              if (ok) onNotify('已恢复全部默认设置', 'success');
            }}
          />
        </SettingRow>
      </SectionCard>
    </div>
  );
}
