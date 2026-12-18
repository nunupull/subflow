import type {
  ClientResponseMap,
  ClientToBackgroundMessage,
  MessageResponse,
} from '@/shared/messages';
import { isRecord } from '@/shared/messages';
import type {
  AsrProfile,
  DeepPartial,
  ExtensionSettings,
  LlmProfile,
  VideoPlatform,
} from '@/shared/types';
import { createDefaultSettings, SCHEMA_VERSION } from '@/shared/constants';

export type OptionsTabId = 'providers' | 'style' | 'pipeline' | 'cache';

export function sendRuntimeMessage<T extends ClientToBackgroundMessage>(
  message: T,
): Promise<MessageResponse<ClientResponseMap[T['type']]>> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      resolve({
        ok: false,
        error: {
          code: 'UNKNOWN',
          message: '扩展运行时不可用，请刷新页面或重新加载扩展。',
          retryable: false,
        },
      });
      return;
    }

    try {
      chrome.runtime.sendMessage(
        message,
        (response: MessageResponse<ClientResponseMap[T['type']]> | undefined) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            resolve({
              ok: false,
              error: {
                code: 'UNKNOWN',
                message: lastError.message || '与后台通信失败，请稍后重试。',
                retryable: true,
              },
            });
            return;
          }
          if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') {
            resolve({
              ok: false,
              error: {
                code: 'UNKNOWN',
                message: '后台未返回有效响应，请确认扩展服务正在运行。',
                retryable: true,
              },
            });
            return;
          }
          resolve(response);
        },
      );
    } catch (err) {
      resolve({
        ok: false,
        error: {
          code: 'UNKNOWN',
          message: err instanceof Error ? err.message : '发送消息时发生未知错误。',
          retryable: true,
        },
      });
    }
  });
}

export function queryActiveTab(): Promise<chrome.tabs.Tab | null> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      resolve(null);
      return;
    }
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(tabs[0] ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

export async function openOptionsTab(tab?: OptionsTabId): Promise<void> {
  const res = await sendRuntimeMessage({ type: 'OPEN_OPTIONS', tab });
  if (res.ok && res.data.opened) {
    return;
  }
  if (typeof chrome === 'undefined') return;
  try {
    if (tab && chrome.runtime?.getURL && chrome.tabs?.create) {
      const url = chrome.runtime.getURL(`options.html#${tab}`);
      chrome.tabs.create({ url });
      return;
    }
    if (chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    }
  } catch {
    // Ignore fallback errors in restricted contexts.
  }
}

export async function openStudioTab(demo = false): Promise<void> {
  const res = await sendRuntimeMessage({ type: 'OPEN_STUDIO_PAGE', demo });
  if (res.ok && res.data.opened) {
    return;
  }
  if (typeof chrome === 'undefined') return;
  try {
    const path = demo ? 'studio.html?demo=1' : 'studio.html';
    if (chrome.runtime?.getURL && chrome.tabs?.create) {
      chrome.tabs.create({ url: chrome.runtime.getURL(path) });
      return;
    }
    if (typeof window !== 'undefined') {
      window.open(chrome.runtime?.getURL ? chrome.runtime.getURL(path) : `/${path}`, '_blank');
    }
  } catch {
    // Ignore fallback errors in restricted contexts.
  }
}

export function openChromeShortcutsPage(): void {
  if (typeof chrome === 'undefined' || !chrome.tabs?.create) return;
  try {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  } catch {
    // Ignore if blocked by browser policy.
  }
}

export interface ParsedOriginInfo {
  originPattern: string;
  httpOrigin: string;
  hostname: string;
  protocol: 'http:' | 'https:';
}

export function parseEndpointOrigin(baseUrl: string): ParsedOriginInfo | null {
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    let protocol: 'http:' | 'https:';
    if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') {
      protocol = 'https:';
    } else if (parsed.protocol === 'http:' || parsed.protocol === 'ws:') {
      protocol = 'http:';
    } else {
      return null;
    }
    if (!parsed.hostname) return null;
    const httpOrigin = `${protocol}//${parsed.host}`;
    const originPattern = `${protocol}//${parsed.hostname}/*`;
    return { originPattern, httpOrigin, hostname: parsed.hostname.toLowerCase(), protocol };
  } catch {
    return null;
  }
}

function matchesHostPattern(info: ParsedOriginInfo, pattern: string): boolean {
  const normalized = pattern.trim().toLowerCase();
  if (normalized === '<all_urls>') return true;
  const match = /^(https?|\*):\/\/([^/]+)\//.exec(normalized);
  if (!match) return false;
  const [, scheme, rawHost] = match;
  if (scheme !== '*' && `${scheme}:` !== info.protocol) return false;
  const host = rawHost.replace(/:\*$/, '');
  if (host === '*') return true;
  if (host.startsWith('*.')) {
    const suffix = host.slice(2);
    return info.hostname === suffix || info.hostname.endsWith(`.${suffix}`);
  }
  return info.hostname === host;
}

export function isOriginInManifestHostPermissions(baseUrl: string): boolean {
  const info = parseEndpointOrigin(baseUrl);
  if (!info) return false;
  if (typeof chrome === 'undefined' || !chrome.runtime?.getManifest) return false;
  try {
    const manifest = chrome.runtime.getManifest();
    const list: unknown[] = Array.isArray(manifest.host_permissions)
      ? manifest.host_permissions
      : [];
    return list.some(
      (pattern): boolean => typeof pattern === 'string' && matchesHostPattern(info, pattern),
    );
  } catch {
    return false;
  }
}

/**
 * Must be invoked directly inside a user gesture handler (before awaiting
 * unrelated promises) so `chrome.permissions.request` is accepted by MV3.
 */
export async function ensureHostPermissionInGesture(
  baseUrl: string,
): Promise<{ granted: boolean; reason?: string; origin?: string }> {
  const info = parseEndpointOrigin(baseUrl);
  if (!info) {
    return { granted: false, reason: '接口地址格式无效，请填写有效的 http(s):// 或 ws(s):// URL。' };
  }

  if (isOriginInManifestHostPermissions(baseUrl)) {
    return { granted: true, origin: info.httpOrigin };
  }

  if (typeof chrome === 'undefined' || !chrome.permissions?.request) {
    return { granted: true, origin: info.httpOrigin };
  }

  try {
    const granted = await chrome.permissions.request({
      origins: [info.originPattern],
    });
    if (!granted) {
      return {
        granted: false,
        origin: info.httpOrigin,
        reason: `未授予访问 ${info.hostname} 的主机权限，请允许授权后再测试连接。`,
      };
    }
    return { granted: true, origin: info.httpOrigin };
  } catch (err) {
    // Some local/test environments may reject or already allow the origin.
    try {
      const already = await chrome.permissions.contains({ origins: [info.originPattern] });
      if (already) return { granted: true, origin: info.httpOrigin };
    } catch {
      // Fall through to report error.
    }
    return {
      granted: false,
      origin: info.httpOrigin,
      reason: err instanceof Error ? err.message : `请求访问 ${info.hostname} 权限失败。`,
    };
  }
}

export function isLlmProfileConfigured(profile: LlmProfile | undefined): boolean {
  if (!profile) return false;
  if (!profile.baseUrl.trim() || !profile.model.trim()) return false;
  if (profile.id === 'ollama') return true;
  const info = parseEndpointOrigin(profile.baseUrl);
  if (info && (info.hostname === '127.0.0.1' || info.hostname === 'localhost')) {
    return true;
  }
  return profile.apiKey.trim().length > 0;
}

export function isAsrProfileConfigured(profile: AsrProfile | undefined): boolean {
  if (!profile) return false;
  if (!profile.baseUrl.trim() || !profile.model.trim()) return false;
  const info = parseEndpointOrigin(profile.baseUrl);
  if (info && (info.hostname === '127.0.0.1' || info.hostname === 'localhost')) {
    return true;
  }
  return profile.apiKey.trim().length > 0;
}

export function getActiveLlmProfile(settings: ExtensionSettings): LlmProfile | undefined {
  return (
    settings.llm.profiles.find((p) => p.id === settings.llm.activeProfileId) ??
    settings.llm.profiles[0]
  );
}

export function getActiveAsrProfile(settings: ExtensionSettings): AsrProfile | undefined {
  return (
    settings.asr.profiles.find((p) => p.id === settings.asr.activeProfileId) ??
    settings.asr.profiles[0]
  );
}

export function resolveInitialOptionsTab(): { tab: OptionsTabId; sectionId?: string } {
  if (typeof window === 'undefined') return { tab: 'providers' };
  const params = new URLSearchParams(window.location.search);
  const queryTab = (params.get('tab') ?? '').trim().toLowerCase();
  const hashRaw = window.location.hash.replace(/^#\/?/, '').trim().toLowerCase();
  const token = queryTab || hashRaw;

  switch (token) {
    case 'providers':
    case 'models':
    case 'model':
    case 'api':
      return { tab: 'providers' };
    case 'style':
    case 'styles':
    case 'display':
    case 'appearance':
      return { tab: 'style' };
    case 'pipeline':
    case 'segmentation':
    case 'translation':
      return { tab: 'pipeline' };
    case 'rules':
      return { tab: 'pipeline', sectionId: 'sf-section-rules' };
    case 'shortcuts':
      return { tab: 'pipeline', sectionId: 'sf-section-shortcuts' };
    case 'cache':
    case 'data':
    case 'storage':
    case 'telemetry':
      return { tab: 'cache' };
    default:
      return { tab: 'providers' };
  }
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return unitIdx === 0 ? `${Math.round(value)} B` : `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIdx]}`;
}

export function formatUsdCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.0000';
  if (usd >= 1) return `$${usd.toFixed(3)}`;
  if (usd >= 0.01) return `$${usd.toFixed(4)}`;
  if (usd >= 0.0001) return `$${usd.toFixed(5)}`;
  return `$${usd.toFixed(6)}`;
}

export function formatAsrDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0.0 秒';
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  if (mins < 60) return `${mins} 分 ${secs} 秒`;
  const hrs = (seconds / 3600).toFixed(1);
  return `${hrs} 小时`;
}

export function formatRelativeTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '—';
  const diff = Date.now() - timestampMs;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 86_400_000 * 30) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(timestampMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatPlatformLabel(platform: VideoPlatform): string {
  switch (platform) {
    case 'youtube':
      return 'YouTube';
    case 'bilibili':
      return 'Bilibili';
    case 'x':
      return 'X / Twitter';
    case 'mooc':
      return 'MOOC 课程';
    case 'vimeo':
      return 'Vimeo';
    case 'local':
      return '本地工作台';
    case 'web':
    default:
      return '网页视频';
  }
}

export function formatCompactProviderLabel(
  profile: { id: string; name: string } | undefined,
  fallback: string,
): string {
  if (!profile) return fallback;
  const compactById: Record<string, string> = {
    deepseek: 'DeepSeek',
    openai: 'OpenAI',
    gemini: 'Google Gemini',
    'anthropic-claude': 'Anthropic Claude',
    siliconflow: '硅基流动',
    'groq-llm': 'Groq LLM',
    ollama: 'Ollama 本地',
    'custom-llm': 'OpenAI 兼容',
    'deepgram-nova3': 'Deepgram Nova-3',
    'groq-whisper-turbo': 'Groq Whisper',
    'siliconflow-sensevoice': '硅基 SenseVoice',
    'elevenlabs-scribe': 'ElevenLabs Scribe',
    assemblyai: 'AssemblyAI',
    'aliyun-dashscope': '阿里云百炼',
    'custom-asr': '本地/兼容 ASR',
  };
  return compactById[profile.id] ?? profile.name.split('（')[0].trim();
}

export function hexToRgba(hex: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const clean = hex.trim().replace(/^#/, '');
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0] + clean[0], 16);
    const g = Number.parseInt(clean[1] + clean[1], 16);
    const b = Number.parseInt(clean[2] + clean[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
    }
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
    }
  }
  return `rgba(9, 11, 16, ${clamped.toFixed(3)})`;
}

export function extractTabHostname(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export interface ExportedSettingsBundle {
  format: 'subflow-settings';
  schemaVersion: number;
  exportedAt: string;
  includesApiKeys: boolean;
  settings: ExtensionSettings;
}

export function buildExportedSettingsBundle(
  settings: ExtensionSettings,
  includeApiKeys: boolean,
): ExportedSettingsBundle {
  const cloned = JSON.parse(JSON.stringify(settings)) as ExtensionSettings;
  if (!includeApiKeys) {
    cloned.llm.profiles = cloned.llm.profiles.map((p) => ({ ...p, apiKey: '' }));
    cloned.asr.profiles = cloned.asr.profiles.map((p) => ({ ...p, apiKey: '' }));
    cloned.companion.apiKey = '';
  }
  return {
    format: 'subflow-settings',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    includesApiKeys: includeApiKeys,
    settings: cloned,
  };
}

export function parseImportedSettingsJson(
  rawText: string,
  current: ExtensionSettings,
): { ok: true; patch: DeepPartial<ExtensionSettings>; preservedKeysCount: number } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'JSON 文件格式无效，请检查文件内容。' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: '配置文件顶层必须是 JSON 对象。' };
  }

  let candidate: Record<string, unknown> = parsed;
  if (parsed.format === 'subflow-settings') {
    if (!isRecord(parsed.settings)) {
      return { ok: false, error: '配置文件缺少有效的 settings 字段。' };
    }
    candidate = parsed.settings;
  }

  const defaults = createDefaultSettings();
  const patch: DeepPartial<ExtensionSettings> = {};
  let preservedKeysCount = 0;

  if (typeof candidate.onboardingCompleted === 'boolean') {
    patch.onboardingCompleted = candidate.onboardingCompleted;
  }

  if (isRecord(candidate.llm)) {
    const existingById = new Map(current.llm.profiles.map((p) => [p.id, p]));
    const nextProfiles = Array.isArray(candidate.llm.profiles)
      ? candidate.llm.profiles
          .filter(isRecord)
          .filter((p) => typeof p.id === 'string' && typeof p.name === 'string')
          .map((p) => {
            const id = String(p.id);
            const existing = existingById.get(id);
            const incomingKey = typeof p.apiKey === 'string' ? p.apiKey : '';
            let apiKey = incomingKey;
            if (!incomingKey && existing?.apiKey) {
              apiKey = existing.apiKey;
              preservedKeysCount += 1;
            }
            const kind =
              p.kind === 'gemini' || p.kind === 'anthropic' ? p.kind : 'openai-compatible';
            const fallbackPreset = defaults.llm.profiles.find((item) => item.id === id);
            return {
              id,
              name: String(p.name),
              kind,
              baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : fallbackPreset?.baseUrl ?? '',
              apiKey,
              model: typeof p.model === 'string' ? p.model : fallbackPreset?.model ?? '',
              availableModels: Array.isArray(p.availableModels)
                ? p.availableModels.filter((m): m is string => typeof m === 'string')
                : fallbackPreset?.availableModels,
              supportsJsonMode:
                typeof p.supportsJsonMode === 'boolean'
                  ? p.supportsJsonMode
                  : fallbackPreset?.supportsJsonMode,
              thinkingBudget:
                typeof p.thinkingBudget === 'number'
                  ? p.thinkingBudget
                  : fallbackPreset?.thinkingBudget,
              isPreset: typeof p.isPreset === 'boolean' ? p.isPreset : fallbackPreset?.isPreset,
            } satisfies LlmProfile;
          })
      : undefined;

    patch.llm = {
      ...(typeof candidate.llm.activeProfileId === 'string'
        ? { activeProfileId: candidate.llm.activeProfileId }
        : {}),
      ...(typeof candidate.llm.fallbackProfileId === 'string'
        ? { fallbackProfileId: candidate.llm.fallbackProfileId }
        : {}),
      ...(typeof candidate.llm.temperature === 'number'
        ? { temperature: candidate.llm.temperature }
        : {}),
      ...(nextProfiles && nextProfiles.length > 0 ? { profiles: nextProfiles } : {}),
    };
  }

  if (isRecord(candidate.asr)) {
    const existingById = new Map(current.asr.profiles.map((p) => [p.id, p]));
    const nextProfiles = Array.isArray(candidate.asr.profiles)
      ? candidate.asr.profiles
          .filter(isRecord)
          .filter((p) => typeof p.id === 'string' && typeof p.name === 'string')
          .map((p) => {
            const id = String(p.id);
            const existing = existingById.get(id);
            const incomingKey = typeof p.apiKey === 'string' ? p.apiKey : '';
            let apiKey = incomingKey;
            if (!incomingKey && existing?.apiKey) {
              apiKey = existing.apiKey;
              preservedKeysCount += 1;
            }
            const kind =
              p.kind === 'deepgram' ||
              p.kind === 'siliconflow' ||
              p.kind === 'elevenlabs-scribe' ||
              p.kind === 'assemblyai' ||
              p.kind === 'dashscope' ||
              p.kind === 'companion' ||
              p.kind === 'openai-compatible'
                ? p.kind
                : 'openai-compatible';
            const fallbackPreset = defaults.asr.profiles.find((item) => item.id === id);
            return {
              id,
              name: String(p.name),
              kind,
              baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : fallbackPreset?.baseUrl ?? '',
              apiKey,
              model: typeof p.model === 'string' ? p.model : fallbackPreset?.model ?? '',
              availableModels: Array.isArray(p.availableModels)
                ? p.availableModels.filter((m): m is string => typeof m === 'string')
                : fallbackPreset?.availableModels,
              streaming:
                typeof p.streaming === 'boolean' ? p.streaming : fallbackPreset?.streaming ?? false,
              wordTimestamps:
                typeof p.wordTimestamps === 'boolean'
                  ? p.wordTimestamps
                  : fallbackPreset?.wordTimestamps ?? true,
              minBillableSeconds:
                typeof p.minBillableSeconds === 'number'
                  ? p.minBillableSeconds
                  : fallbackPreset?.minBillableSeconds,
              maxFileBytes:
                typeof p.maxFileBytes === 'number' ? p.maxFileBytes : fallbackPreset?.maxFileBytes,
              language:
                typeof p.language === 'string' ? p.language : fallbackPreset?.language ?? 'auto',
              diarize: typeof p.diarize === 'boolean' ? p.diarize : fallbackPreset?.diarize,
              isPreset: typeof p.isPreset === 'boolean' ? p.isPreset : fallbackPreset?.isPreset,
            } satisfies AsrProfile;
          })
      : undefined;

    patch.asr = {
      ...(typeof candidate.asr.activeProfileId === 'string'
        ? { activeProfileId: candidate.asr.activeProfileId }
        : {}),
      ...(candidate.asr.preferredMode === 'auto' ||
      candidate.asr.preferredMode === 'stream' ||
      candidate.asr.preferredMode === 'batch'
        ? { preferredMode: candidate.asr.preferredMode }
        : {}),
      ...(typeof candidate.asr.vadEnergyThreshold === 'number'
        ? { vadEnergyThreshold: candidate.asr.vadEnergyThreshold }
        : {}),
      ...(typeof candidate.asr.vadSilenceMs === 'number'
        ? { vadSilenceMs: candidate.asr.vadSilenceMs }
        : {}),
      ...(typeof candidate.asr.minChunkMs === 'number'
        ? { minChunkMs: candidate.asr.minChunkMs }
        : {}),
      ...(typeof candidate.asr.maxChunkMs === 'number'
        ? { maxChunkMs: candidate.asr.maxChunkMs }
        : {}),
      ...(typeof candidate.asr.overlapMs === 'number'
        ? { overlapMs: candidate.asr.overlapMs }
        : {}),
      ...(typeof candidate.asr.chunkRetryCount === 'number'
        ? { chunkRetryCount: candidate.asr.chunkRetryCount }
        : {}),
      ...(nextProfiles && nextProfiles.length > 0 ? { profiles: nextProfiles } : {}),
    };
  }

  if (isRecord(candidate.companion)) {
    const incomingKey = typeof candidate.companion.apiKey === 'string' ? candidate.companion.apiKey : '';
    let apiKey = incomingKey;
    if (!incomingKey && current.companion.apiKey) {
      apiKey = current.companion.apiKey;
      preservedKeysCount += 1;
    }
    patch.companion = {
      ...(typeof candidate.companion.enabled === 'boolean'
        ? { enabled: candidate.companion.enabled }
        : {}),
      ...(typeof candidate.companion.baseUrl === 'string'
        ? { baseUrl: candidate.companion.baseUrl }
        : {}),
      apiKey,
      ...(typeof candidate.companion.preferFullBatch === 'boolean'
        ? { preferFullBatch: candidate.companion.preferFullBatch }
        : {}),
      ...(typeof candidate.companion.useAsWsProxy === 'boolean'
        ? { useAsWsProxy: candidate.companion.useAsWsProxy }
        : {}),
    };
  }

  if (isRecord(candidate.segmentation)) {
    patch.segmentation = candidate.segmentation as DeepPartial<ExtensionSettings['segmentation']>;
  }
  if (isRecord(candidate.translation)) {
    patch.translation = candidate.translation as DeepPartial<ExtensionSettings['translation']>;
  }
  if (isRecord(candidate.display)) {
    patch.display = candidate.display as DeepPartial<ExtensionSettings['display']>;
  }
  if (isRecord(candidate.rules)) {
    patch.rules = candidate.rules as DeepPartial<ExtensionSettings['rules']>;
  }
  if (isRecord(candidate.shortcuts)) {
    patch.shortcuts = candidate.shortcuts as DeepPartial<ExtensionSettings['shortcuts']>;
  }
  if (isRecord(candidate.cache)) {
    patch.cache = candidate.cache as DeepPartial<ExtensionSettings['cache']>;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: '未在文件中找到可识别的 SubFlow 配置项。' };
  }

  return { ok: true, patch, preservedKeysCount };
}

export function normalizeDomainLine(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (trimmed.includes('://')) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  const stripped = trimmed.split('/')[0].split(':')[0].trim();
  if (!stripped || /\s/.test(stripped)) return null;
  return stripped;
}

export function buildDateStamp(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}
