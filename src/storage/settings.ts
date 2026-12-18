import {
  createDefaultSettings,
  GRANULARITY_PRESETS,
  SCHEMA_VERSION,
  SETTINGS_STORAGE_KEY,
} from '@/shared/constants';
import { isRecord } from '@/shared/messages';
import type {
  AiExpertId,
  AiRefineSettings,
  AsrProfile,
  BlurayTheme,
  CinemaFontStyle,
  CustomAiExpert,
  DeepPartial,
  ExtensionSettings,
  LlmProfile,
  SegmentationGranularity,
  SubtitleDisplayPreset,
} from '@/shared/types';

function mergeProfiles<T extends { id: string; isPreset?: boolean }>(
  defaults: readonly T[],
  incoming: unknown,
): T[] {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return defaults.map((item) => ({ ...item }));
  }

  const incomingList = incoming.filter((item): item is T => isRecord(item) && typeof item.id === 'string');
  const incomingMap = new Map<string, T>();
  for (const item of incomingList) {
    incomingMap.set(item.id, item);
  }

  const merged: T[] = [];
  const seen = new Set<string>();

  for (const def of defaults) {
    const userItem = incomingMap.get(def.id);
    merged.push(userItem ? { ...def, ...userItem } : { ...def });
    seen.add(def.id);
  }

  for (const userItem of incomingList) {
    if (!seen.has(userItem.id)) {
      merged.push({ ...userItem });
      seen.add(userItem.id);
    }
  }

  return merged;
}

function deepMergeObject<T extends object>(base: T, patch: unknown): T {
  if (!isRecord(patch)) return base;
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const prev = out[key];
    if (Array.isArray(value)) {
      out[key] = value.slice();
    } else if (isRecord(value) && isRecord(prev)) {
      out[key] = deepMergeObject(prev, value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

function migrateLlmProfiles(
  profiles: LlmProfile[],
  defaults: readonly LlmProfile[],
): LlmProfile[] {
  const defaultMap = new Map<string, LlmProfile>();
  for (const def of defaults) {
    defaultMap.set(def.id, def);
  }

  return profiles.map((profile) => {
    const next: LlmProfile = {
      ...profile,
      apiKey: typeof profile.apiKey === 'string' ? profile.apiKey : '',
      model: typeof profile.model === 'string' ? profile.model : '',
    };
    const def = defaultMap.get(next.id);

    // 平滑迁移旧版失效或未自定义的重推理默认模型名
    if (next.id === 'deepseek' && next.model.trim() === 'deepseek-flash') {
      next.model = 'deepseek-chat';
    } else if (
      next.id === 'siliconflow' &&
      next.model.trim() === 'Qwen/Qwen3-32B' &&
      next.apiKey.trim() === ''
    ) {
      next.model = 'deepseek-ai/DeepSeek-V3';
    }

    if (def?.isPreset && Array.isArray(def.availableModels) && def.availableModels.length > 0) {
      const models = [...def.availableModels];
      const trimmedModel = next.model.trim();
      if (trimmedModel && !models.includes(trimmedModel)) {
        models.push(trimmedModel);
      }
      next.availableModels = models;
    }

    return next;
  });
}

function hasLegacyLlmModelInRaw(raw: unknown): boolean {
  if (!isRecord(raw) || !isRecord(raw.llm) || !Array.isArray(raw.llm.profiles)) {
    return false;
  }
  for (const item of raw.llm.profiles) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.model !== 'string') continue;
    if (item.id === 'deepseek' && item.model.trim() === 'deepseek-flash') {
      return true;
    }
    const apiKey = typeof item.apiKey === 'string' ? item.apiKey.trim() : '';
    if (item.id === 'siliconflow' && item.model.trim() === 'Qwen/Qwen3-32B' && apiKey === '') {
      return true;
    }
  }
  return false;
}

function resolveRawSchemaVersion(raw: unknown): number {
  if (!isRecord(raw)) return 0;
  return typeof raw.schemaVersion === 'number' && Number.isFinite(raw.schemaVersion)
    ? raw.schemaVersion
    : 0;
}

function hasLegacySchemaOrSegmentationInRaw(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  return resolveRawSchemaVersion(raw) < SCHEMA_VERSION || !isRecord(raw.refine);
}

function resolveValidGranularity(value: unknown): SegmentationGranularity {
  if (value === 'compact' || value === 'standard' || value === 'relaxed') {
    return value;
  }
  return 'standard';
}

function resolveValidDisplayPreset(value: unknown): SubtitleDisplayPreset {
  if (
    value === 'bluray' ||
    value === 'capsule' ||
    value === 'outline' ||
    value === 'soft' ||
    value === 'external-bar'
  ) {
    return value;
  }
  return 'bluray';
}

function resolveValidBlurayTheme(value: unknown): BlurayTheme {
  if (value === 'classic-gold' || value === 'imax-ice' || value === 'uhd-pure') {
    return value;
  }
  return 'classic-gold';
}

function resolveValidCinemaFontStyle(value: unknown): CinemaFontStyle {
  if (value === 'sans' || value === 'serif') {
    return value;
  }
  return 'sans';
}

function resolveValidGlowIntensity(value: unknown, fallback = 0.85): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, value));
}

function normalizeCustomExperts(incoming: unknown): CustomAiExpert[] {
  if (!Array.isArray(incoming) || incoming.length === 0) return [];
  const out: CustomAiExpert[] = [];
  const seen = new Set<string>();
  for (const item of incoming) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const systemPrompt = typeof item.systemPrompt === 'string' ? item.systemPrompt.trim() : '';
    if (!id || !name || !systemPrompt || seen.has(id)) continue;
    seen.add(id);
    const badge =
      typeof item.badge === 'string' && item.badge.trim().length > 0
        ? item.badge.trim()
        : name.slice(0, 8);
    const description =
      typeof item.description === 'string' && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    const urlPatterns = Array.isArray(item.urlPatterns)
      ? item.urlPatterns
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map((p) => p.trim())
      : undefined;
    out.push({
      id,
      name,
      badge,
      systemPrompt,
      ...(description ? { description } : {}),
      ...(urlPatterns && urlPatterns.length > 0 ? { urlPatterns } : {}),
    });
  }
  return out;
}

function normalizeRefineSettings(
  rawRefine: unknown,
  defaults: AiRefineSettings,
): AiRefineSettings {
  if (!isRecord(rawRefine)) {
    return {
      ...defaults,
      customExperts: defaults.customExperts.map((e) => ({ ...e })),
    };
  }
  const expertId: AiExpertId =
    typeof rawRefine.expertId === 'string' && rawRefine.expertId.trim().length > 0
      ? (rawRefine.expertId.trim() as AiExpertId)
      : defaults.expertId;
  return {
    enabled: typeof rawRefine.enabled === 'boolean' ? rawRefine.enabled : defaults.enabled,
    expertId,
    customExperts: normalizeCustomExperts(rawRefine.customExperts),
  };
}

export function normalizeSettings(raw: unknown): ExtensionSettings {
  const defaults = createDefaultSettings();
  if (!isRecord(raw)) {
    defaults.llm.profiles = migrateLlmProfiles(defaults.llm.profiles, defaults.llm.profiles);
    return defaults;
  }

  const rawSchema = resolveRawSchemaVersion(raw);
  const merged = deepMergeObject(defaults, raw);
  const rawLlm = isRecord(raw.llm) ? raw.llm : undefined;
  const rawAsr = isRecord(raw.asr) ? raw.asr : undefined;
  const rawDisplay = isRecord(raw.display) ? raw.display : undefined;
  const rawRefine = isRecord(raw.refine) ? raw.refine : undefined;

  // 1. 平滑迁移旧版 v1 单行窄电视断句阈值（如 maxCharsLatin: 42）至 v2+ 完整意群粒度预设
  if (rawSchema < 2) {
    const granularity = resolveValidGranularity(merged.segmentation?.granularity);
    merged.segmentation.granularity = granularity;
    const preset = GRANULARITY_PRESETS[granularity];
    const currentMaxLatin = merged.segmentation.maxCharsLatin;
    if (
      typeof currentMaxLatin !== 'number' ||
      !Number.isFinite(currentMaxLatin) ||
      currentMaxLatin <= 45 ||
      (granularity === 'relaxed' && currentMaxLatin <= 54)
    ) {
      merged.segmentation.maxCharsLatin = preset.maxCharsLatin;
      merged.segmentation.maxCharsCjk = preset.maxCharsCjk;
      merged.segmentation.maxDurationMs = preset.maxDurationMs;
      merged.segmentation.pauseSplitMs = preset.pauseSplitMs;
    }
  }

  // 2. 平滑迁移旧版 v1/v2 存储至 v3 蓝光电影特效字幕与句尾去句号规范
  if (rawSchema < 3) {
    if (typeof rawDisplay?.stripTrailingPeriod !== 'boolean') {
      merged.display.stripTrailingPeriod = true;
    }
    merged.display.blurayTheme = resolveValidBlurayTheme(rawDisplay?.blurayTheme);
    merged.display.cinemaFontStyle = resolveValidCinemaFontStyle(rawDisplay?.cinemaFontStyle);
    merged.display.blurayGlowIntensity = resolveValidGlowIntensity(
      rawDisplay?.blurayGlowIntensity,
      0.85,
    );
    // 若用户此前未手动切换为 external-bar / outline / soft（即未设置或仍为旧默认 capsule），平滑升级为 bluray
    const rawPreset = rawDisplay?.preset;
    if (rawPreset === undefined || rawPreset === 'capsule') {
      merged.display.preset = 'bluray';
    } else {
      merged.display.preset = resolveValidDisplayPreset(rawPreset);
    }
    merged.schemaVersion = SCHEMA_VERSION;
  } else {
    merged.display.preset = resolveValidDisplayPreset(merged.display.preset);
    merged.display.stripTrailingPeriod =
      typeof merged.display.stripTrailingPeriod === 'boolean'
        ? merged.display.stripTrailingPeriod
        : true;
    merged.display.blurayTheme = resolveValidBlurayTheme(merged.display.blurayTheme);
    merged.display.cinemaFontStyle = resolveValidCinemaFontStyle(merged.display.cinemaFontStyle);
    merged.display.blurayGlowIntensity = resolveValidGlowIntensity(
      merged.display.blurayGlowIntensity,
      0.85,
    );
  }

  // 3. 平滑迁移 v1/v2/v3 存储至 v4 AI 专家路由 + AI 精翻配置
  merged.refine = normalizeRefineSettings(rawRefine, defaults.refine);
  if (rawSchema < SCHEMA_VERSION) {
    merged.schemaVersion = SCHEMA_VERSION;
  }

  merged.llm.profiles = migrateLlmProfiles(
    mergeProfiles<LlmProfile>(defaults.llm.profiles, rawLlm?.profiles),
    defaults.llm.profiles,
  );
  if (!merged.llm.profiles.some((p) => p.id === merged.llm.activeProfileId)) {
    merged.llm.activeProfileId = defaults.llm.activeProfileId;
  }
  if (
    merged.llm.fallbackProfileId &&
    !merged.llm.profiles.some((p) => p.id === merged.llm.fallbackProfileId)
  ) {
    merged.llm.fallbackProfileId = '';
  }

  merged.asr.profiles = mergeProfiles<AsrProfile>(defaults.asr.profiles, rawAsr?.profiles);
  if (!merged.asr.profiles.some((p) => p.id === merged.asr.activeProfileId)) {
    merged.asr.activeProfileId = defaults.asr.activeProfileId;
  }

  return merged;
}

let memorySettingsFallback: ExtensionSettings | null = null;

function hasChromeLocalStorage(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome?.storage?.local) &&
    typeof chrome.storage.local.get === 'function' &&
    typeof chrome.storage.local.set === 'function'
  );
}

export async function getSettings(): Promise<ExtensionSettings> {
  if (!hasChromeLocalStorage()) {
    return normalizeSettings(memorySettingsFallback);
  }
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw = stored[SETTINGS_STORAGE_KEY];
  const normalized = normalizeSettings(raw);
  if (hasLegacyLlmModelInRaw(raw) || hasLegacySchemaOrSegmentationInRaw(raw)) {
    memorySettingsFallback = normalized;
    try {
      await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: normalized });
    } catch {
      // ignore write failure in restricted contexts
    }
  }
  return normalized;
}

export async function saveSettings(settings: ExtensionSettings): Promise<ExtensionSettings> {
  const normalized = normalizeSettings(settings);
  memorySettingsFallback = normalized;
  if (hasChromeLocalStorage()) {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: normalized });
  }
  return normalized;
}

export async function updateSettings(
  patch: DeepPartial<ExtensionSettings>,
): Promise<ExtensionSettings> {
  const current = await getSettings();
  const next = deepMergeObject(current, patch);
  const patchLlm = isRecord(patch.llm) ? patch.llm : undefined;
  const patchAsr = isRecord(patch.asr) ? patch.asr : undefined;
  if (patchLlm?.profiles !== undefined) {
    next.llm.profiles = mergeProfiles<LlmProfile>(current.llm.profiles, patchLlm.profiles);
  }
  if (patchAsr?.profiles !== undefined) {
    next.asr.profiles = mergeProfiles<AsrProfile>(current.asr.profiles, patchAsr.profiles);
  }
  const patchRules = isRecord(patch.rules) ? patch.rules : undefined;
  if (patchRules && isRecord(patchRules.siteOverrides)) {
    next.rules.siteOverrides = { ...(patchRules.siteOverrides as ExtensionSettings['rules']['siteOverrides']) };
  }
  return saveSettings(next);
}

export async function resetSettings(): Promise<ExtensionSettings> {
  const defaults = createDefaultSettings();
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: defaults });
  return defaults;
}

export function getActiveLlmProfile(settings: ExtensionSettings): LlmProfile | undefined {
  return (
    settings.llm.profiles.find((p) => p.id === settings.llm.activeProfileId) ??
    settings.llm.profiles[0]
  );
}

export function getFallbackLlmProfile(settings: ExtensionSettings): LlmProfile | undefined {
  const fbId = settings.llm.fallbackProfileId?.trim();
  if (!fbId || fbId === settings.llm.activeProfileId) return undefined;
  const candidate = settings.llm.profiles.find((p) => p.id === fbId);
  return hasUsableLlmConfig(candidate) ? candidate : undefined;
}

export function getActiveAsrProfile(settings: ExtensionSettings): AsrProfile | undefined {
  return (
    settings.asr.profiles.find((p) => p.id === settings.asr.activeProfileId) ??
    settings.asr.profiles[0]
  );
}

export function isLocalUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export function hasUsableLlmConfig(profile: LlmProfile | undefined): boolean {
  if (!profile) return false;
  if (!profile.baseUrl.trim() || !profile.model.trim()) return false;
  if (isLocalUrl(profile.baseUrl)) return true;
  return profile.apiKey.trim().length > 0;
}

export function hasUsableAsrConfig(profile: AsrProfile | undefined): boolean {
  if (!profile) return false;
  if (!profile.baseUrl.trim() || !profile.model.trim()) return false;
  if (isLocalUrl(profile.baseUrl)) return true;
  return profile.apiKey.trim().length > 0;
}
