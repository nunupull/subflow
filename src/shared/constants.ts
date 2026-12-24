// ============================================================
// SubFlow AI 字幕 — 默认配置、预置 Provider Profiles 与纯键构造工具
// 所有预置 API Key 均为空字符串（BYOK），严禁硬编码密钥。
// ============================================================

import type {
  AsrProfile,
  BlurayTheme,
  CinemaFontStyle,
  CueStability,
  ExtensionSettings,
  JobPhase,
  LlmProfile,
  SegmentMode,
  SegmentationGranularity,
  SourceOrigin,
  SubtitleJobState,
  UiCueStatus,
  UiPhase,
  UsageTelemetry,
  VideoPlatform,
} from './types';

export const APP_NAME = 'SubFlow AI 字幕';
export const AISUB_FORMAT_ID = 'subflow-aisub' as const;

export const SCHEMA_VERSION = 4;
export const SEGMENT_VERSION = 3;
export const PROMPT_VERSION = 2;
/** 字幕基底轨道缓存键结构版本（保持 v2 以免样式/设置升级失效既有断句与译文缓存） */
export const TRACK_CACHE_SCHEMA_VERSION = 2;

export const SETTINGS_STORAGE_KEY = 'subflow_settings_v1';
export const TELEMETRY_STORAGE_KEY = 'subflow_telemetry_v1';
export const OFFSCREEN_PORT_NAME = 'subflow-offscreen-port';
export const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
export const STUDIO_DOCUMENT_PATH = 'studio.html';
export const IDB_NAME = 'subflow_ai_subtitle_db';
export const IDB_VERSION = 2;

export const PRESET_LLM_PROFILES: readonly LlmProfile[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    availableModels: ['deepseek-chat', 'deepseek-reasoner'],
    supportsJsonMode: true,
    isPreset: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4.1-mini',
    availableModels: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-5-mini'],
    supportsJsonMode: true,
    isPreset: true,
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: '',
    model: 'gemini-2.5-flash-lite',
    availableModels: ['gemini-2.5-flash-lite', 'gemini-2.5-flash'],
    supportsJsonMode: true,
    thinkingBudget: 0,
    isPreset: true,
  },
  {
    id: 'anthropic-claude',
    name: 'Anthropic Claude',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: '',
    model: 'claude-haiku-4-5',
    availableModels: ['claude-haiku-4-5', 'claude-sonnet-4-5'],
    supportsJsonMode: true,
    isPreset: true,
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    kind: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'deepseek-ai/DeepSeek-V3',
    availableModels: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-32B-Instruct', 'Qwen/Qwen3-32B'],
    supportsJsonMode: true,
    isPreset: true,
  },
  {
    id: 'groq-llm',
    name: 'Groq LLM',
    kind: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: '',
    model: 'llama-3.3-70b-versatile',
    availableModels: ['llama-3.3-70b-versatile', 'qwen/qwen3-32b'],
    supportsJsonMode: true,
    isPreset: true,
  },
  {
    id: 'ollama',
    name: 'Ollama（本地）',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    model: 'qwen2.5:7b',
    availableModels: ['qwen2.5:7b', 'qwen3:8b', 'llama3.2:3b'],
    supportsJsonMode: true,
    isPreset: true,
  },
  {
    id: 'custom-llm',
    name: '自定义 OpenAI 兼容',
    kind: 'openai-compatible',
    baseUrl: '',
    apiKey: '',
    model: '',
    supportsJsonMode: true,
    isPreset: true,
  },
];

export const PRESET_ASR_PROFILES: readonly AsrProfile[] = [
  {
    id: 'deepgram-nova3',
    name: 'Deepgram Nova-3（实时流式）',
    kind: 'deepgram',
    baseUrl: 'wss://api.deepgram.com/v1/listen',
    apiKey: '',
    model: 'nova-3',
    availableModels: ['nova-3', 'nova-2'],
    streaming: true,
    wordTimestamps: true,
    language: 'multi',
    diarize: false,
    isPreset: true,
  },
  {
    id: 'groq-whisper-turbo',
    name: 'Groq Whisper Turbo（分段极速）',
    kind: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: '',
    model: 'whisper-large-v3-turbo',
    availableModels: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    streaming: false,
    wordTimestamps: true,
    minBillableSeconds: 10,
    maxFileBytes: 25 * 1024 * 1024,
    language: 'auto',
    isPreset: true,
  },
  {
    id: 'siliconflow-sensevoice',
    name: '硅基流动 SenseVoiceSmall（免费粗对齐）',
    kind: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'FunAudioLLM/SenseVoiceSmall',
    availableModels: ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'],
    streaming: false,
    wordTimestamps: false,
    maxFileBytes: 50 * 1024 * 1024,
    language: 'auto',
    isPreset: true,
  },
  {
    id: 'elevenlabs-scribe',
    name: 'ElevenLabs Scribe（高精度词级）',
    kind: 'elevenlabs-scribe',
    baseUrl: 'https://api.elevenlabs.io/v1',
    apiKey: '',
    model: 'scribe_v1',
    availableModels: ['scribe_v1'],
    streaming: true,
    wordTimestamps: true,
    maxFileBytes: 100 * 1024 * 1024,
    language: 'auto',
    diarize: true,
    isPreset: true,
  },
  {
    id: 'assemblyai',
    name: 'AssemblyAI Universal-2（词级与说话人）',
    kind: 'assemblyai',
    baseUrl: 'https://api.assemblyai.com/v2',
    apiKey: '',
    model: 'universal-2',
    availableModels: ['universal-2', 'nano'],
    streaming: true,
    wordTimestamps: true,
    maxFileBytes: 100 * 1024 * 1024,
    language: 'auto',
    diarize: true,
    isPreset: true,
  },
  {
    id: 'aliyun-dashscope',
    name: '阿里云百炼 Paraformer（中英优化）',
    kind: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'paraformer-v2',
    availableModels: ['paraformer-v2', 'qwen-audio-asr'],
    streaming: false,
    wordTimestamps: true,
    maxFileBytes: 100 * 1024 * 1024,
    language: 'auto',
    isPreset: true,
  },
  {
    id: 'custom-asr',
    name: '自定义 OpenAI 兼容（Speaches / whisper.cpp）',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8000/v1',
    apiKey: '',
    model: 'Systran/faster-whisper-small',
    streaming: false,
    wordTimestamps: true,
    maxFileBytes: 100 * 1024 * 1024,
    language: 'auto',
    isPreset: true,
  },
];

export interface LanguageOption {
  code: string;
  label: string;
  nativeLabel: string;
  rtl?: boolean;
}

export const TARGET_LANGUAGES: readonly LanguageOption[] = [
  { code: 'zh-CN', label: '简体中文', nativeLabel: '简体中文' },
  { code: 'zh-TW', label: '繁体中文', nativeLabel: '繁體中文' },
  { code: 'yue', label: '粤语', nativeLabel: '粵語' },
  { code: 'en', label: '英语', nativeLabel: 'English' },
  { code: 'ja', label: '日语', nativeLabel: '日本語' },
  { code: 'ko', label: '韩语', nativeLabel: '한국어' },
  { code: 'fr', label: '法语', nativeLabel: 'Français' },
  { code: 'de', label: '德语', nativeLabel: 'Deutsch' },
  { code: 'es', label: '西班牙语', nativeLabel: 'Español' },
  { code: 'pt', label: '葡萄牙语', nativeLabel: 'Português' },
  { code: 'ru', label: '俄语', nativeLabel: 'Русский' },
  { code: 'it', label: '意大利语', nativeLabel: 'Italiano' },
  { code: 'nl', label: '荷兰语', nativeLabel: 'Nederlands' },
  { code: 'pl', label: '波兰语', nativeLabel: 'Polski' },
  { code: 'uk', label: '乌克兰语', nativeLabel: 'Українська' },
  { code: 'tr', label: '土耳其语', nativeLabel: 'Türkçe' },
  { code: 'vi', label: '越南语', nativeLabel: 'Tiếng Việt' },
  { code: 'th', label: '泰语', nativeLabel: 'ไทย' },
  { code: 'id', label: '印尼语', nativeLabel: 'Bahasa Indonesia' },
  { code: 'ms', label: '马来语', nativeLabel: 'Bahasa Melayu' },
  { code: 'tl', label: '菲律宾语', nativeLabel: 'Filipino' },
  { code: 'hi', label: '印地语', nativeLabel: 'हिन्दी' },
  { code: 'bn', label: '孟加拉语', nativeLabel: 'বাংলা' },
  { code: 'ar', label: '阿拉伯语', nativeLabel: 'العربية', rtl: true },
  { code: 'fa', label: '波斯语', nativeLabel: 'فارسی', rtl: true },
  { code: 'he', label: '希伯来语', nativeLabel: 'עברית', rtl: true },
  { code: 'sv', label: '瑞典语', nativeLabel: 'Svenska' },
  { code: 'no', label: '挪威语', nativeLabel: 'Norsk' },
  { code: 'da', label: '丹麦语', nativeLabel: 'Dansk' },
  { code: 'fi', label: '芬兰语', nativeLabel: 'Suomi' },
  { code: 'el', label: '希腊语', nativeLabel: 'Ελληνικά' },
  { code: 'cs', label: '捷克语', nativeLabel: 'Čeština' },
  { code: 'hu', label: '匈牙利语', nativeLabel: 'Magyar' },
  { code: 'ro', label: '罗马尼亚语', nativeLabel: 'Română' },
];

export const SOURCE_LANGUAGES: readonly LanguageOption[] = [
  { code: 'auto', label: '自动检测', nativeLabel: 'Auto' },
  { code: 'multi', label: '多语混合（流式）', nativeLabel: 'Multi' },
  ...TARGET_LANGUAGES,
];

export interface GranularityPreset {
  maxCharsLatin: number;
  maxCharsCjk: number;
  idealCharsLatin: number;
  idealCharsCjk: number;
  pauseSplitMs: number;
  maxDurationMs: number;
}

export const GRANULARITY_PRESETS: Record<SegmentationGranularity, GranularityPreset> = {
  compact: {
    maxCharsLatin: 58,
    maxCharsCjk: 22,
    idealCharsLatin: 44,
    idealCharsCjk: 17,
    pauseSplitMs: 650,
    maxDurationMs: 5500,
  },
  standard: {
    maxCharsLatin: 84,
    maxCharsCjk: 32,
    idealCharsLatin: 60,
    idealCharsCjk: 24,
    pauseSplitMs: 800,
    maxDurationMs: 7500,
  },
  relaxed: {
    maxCharsLatin: 108,
    maxCharsCjk: 42,
    idealCharsLatin: 78,
    idealCharsCjk: 31,
    pauseSplitMs: 1100,
    maxDurationMs: 9000,
  },
};

export const READABILITY_DEFAULTS = {
  minDurationMs: 1000,
  hardMinDurationMs: 700,
  maxDurationMs: 7500,
  hardMaxDurationMs: 9500,
  minGapMs: 80,
  maxTrailingPadMs: 350,
  targetCpsLatin: 20,
  targetCpsCjk: 12,
  maxCharsLatin: 84,
  maxCharsCjk: 32,
} as const;

export const CACHE_DEFAULTS = {
  maxTracks: 300,
  maxSizeMb: 150,
  maxSizeBytes: 150 * 1024 * 1024,
} as const;

export const BLURAY_THEME_PALETTES: Record<
  BlurayTheme,
  {
    label: string;
    primaryColor: string;
    secondaryColor: string;
    karaokeSweepColor: string;
  }
> = {
  'classic-gold': {
    label: '黑金经典',
    primaryColor: '#F8FAFC',
    secondaryColor: '#F5C45E',
    karaokeSweepColor: '#FFE08A',
  },
  'imax-ice': {
    label: 'IMAX 冰川',
    primaryColor: '#F8FAFC',
    secondaryColor: '#9AC5F4',
    karaokeSweepColor: '#D8EEFF',
  },
  'uhd-pure': {
    label: '原盘纯白',
    primaryColor: '#F4F5F8',
    secondaryColor: '#D6DCE8',
    karaokeSweepColor: '#FFFFFF',
  },
};

export const CINEMA_FONT_STACKS: Record<
  CinemaFontStyle,
  {
    css: string;
    assPrimaryFont: string;
    assSecondaryFont: string;
  }
> = {
  sans: {
    css: '"Source Han Sans SC", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", system-ui, sans-serif',
    assPrimaryFont: 'Microsoft YaHei UI',
    assSecondaryFont: 'Microsoft YaHei UI',
  },
  serif: {
    css: '"LXGW WenKai", "Kaiti SC", "STKaiti", "KaiTi", "Source Han Serif SC", "Songti SC", Georgia, serif',
    assPrimaryFont: 'KaiTi',
    assSecondaryFont: 'Georgia',
  },
};

export const DEFAULT_SETTINGS: ExtensionSettings = {
  schemaVersion: SCHEMA_VERSION,
  onboardingCompleted: false,
  llm: {
    activeProfileId: 'deepseek',
    fallbackProfileId: '',
    profiles: PRESET_LLM_PROFILES.map((p) => ({
      ...p,
      availableModels: p.availableModels ? [...p.availableModels] : undefined,
      extraHeaders: p.extraHeaders ? { ...p.extraHeaders } : undefined,
    })),
    temperature: 0.1,
  },
  asr: {
    activeProfileId: 'deepgram-nova3',
    profiles: PRESET_ASR_PROFILES.map((p) => ({
      ...p,
      availableModels: p.availableModels ? [...p.availableModels] : undefined,
    })),
    preferredMode: 'auto',
    vadEnergyThreshold: 0.015,
    vadSilenceMs: 700,
    minChunkMs: 4000,
    maxChunkMs: 15000,
    overlapMs: 1500,
    chunkRetryCount: 2,
  },
  companion: {
    enabled: false,
    baseUrl: 'http://127.0.0.1:8765',
    apiKey: '',
    preferFullBatch: true,
    useAsWsProxy: false,
  },
  segmentation: {
    enabled: true,
    mode: 'llm',
    granularity: 'standard',
    pauseSplitMs: 800,
    maxCharsLatin: 84,
    maxCharsCjk: 32,
    minDurationMs: 1000,
    maxDurationMs: 7500,
    minGapMs: 80,
    targetCpsLatin: 20,
    targetCpsCjk: 12,
    windowWordLimit: 360,
    windowOverlapWords: 45,
    enablePauseHints: true,
    minSimilarityThreshold: 0.8,
    llmMaxRetries: 1,
    cleanDisfluencies: false,
    homophoneCorrection: true,
  },
  translation: {
    enabled: true,
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    batchSize: 18,
    concurrency: 3,
    contextWindowSize: 4,
    enableGlossary: false,
    customGlossary: [],
    style: 'natural',
    customPromptHint: '',
  },
  refine: {
    enabled: true,
    expertId: 'auto',
    customExperts: [],
  },
  display: {
    visible: true,
    preset: 'bluray',
    mode: 'bilingual-trans-top',
    stripTrailingPeriod: true,
    blurayTheme: 'classic-gold',
    cinemaFontStyle: 'sans',
    blurayGlowIntensity: 0.85,
    primaryFontSizePx: 22,
    secondaryFontSizePx: 16,
    primaryColor: '#F8FAFC',
    secondaryColor: '#CBD5E1',
    backgroundColor: '#090B10',
    backgroundOpacity: 0.72,
    textShadow: true,
    borderRadiusPx: 10,
    maxWidthPercent: 84,
    positionXPercent: 50,
    positionYPercent: 86,
    lineHeight: 1.38,
    offsetMs: 0,
    hideNativeCaptions: true,
    showDraftStatus: true,
    autoHidePill: true,
    showSpeaker: false,
    showSpeakerLabel: true,
    karaokeHighlight: true,
    interactiveWordLookup: true,
    hoverPause: false,
    blurTranslation: false,
    sidebarOpenByDefault: false,
    sidebarAutoScroll: true,
  },
  rules: {
    autoEnableOnNativeManual: false,
    autoEnableOnNativeAsr: false,
    autoEnableOnNoSubtitle: false,
    siteOverrides: {},
  },
  shortcuts: {
    toggleSubtitles: 'Alt+S',
    toggleSidebar: 'Alt+T',
    toggleMode: 'Alt+B',
    toggleCapture: 'Alt+Shift+S',
    toggleLoopCue: 'Alt+L',
    prevCue: 'Alt+,',
    nextCue: 'Alt+.',
  },
  cache: {
    enabled: true,
    maxTracks: CACHE_DEFAULTS.maxTracks,
    maxSizeMb: CACHE_DEFAULTS.maxSizeMb,
  },
};

export function createDefaultSettings(): ExtensionSettings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as ExtensionSettings;
}

export function createEmptyTelemetry(now = Date.now()): UsageTelemetry {
  return {
    totalLlmInputTokens: 0,
    totalLlmOutputTokens: 0,
    totalLlmCachedTokens: 0,
    totalAsrSeconds: 0,
    cacheHits: 0,
    jobsCompleted: 0,
    estimatedCostUsd: 0,
    byProvider: {},
    lastResetAt: now,
  };
}

// ============================================================
// 纯键构造与状态映射辅助
// ============================================================

const CANONICAL_BASE_LANGS = new Set<string>([
  'yue',
  'ja',
  'ko',
  'fr',
  'de',
  'es',
  'pt',
  'ru',
  'it',
  'nl',
  'pl',
  'uk',
  'tr',
  'vi',
  'th',
  'id',
  'ms',
  'tl',
  'hi',
  'bn',
  'ar',
  'fa',
  'he',
  'sv',
  'no',
  'da',
  'fi',
  'el',
  'cs',
  'hu',
  'ro',
]);

const LEGACY_ISO_ALIASES: Record<string, string> = {
  fil: 'tl',
  tag: 'tl',
  iw: 'he',
  heb: 'he',
  in: 'id',
  ind: 'id',
  nb: 'no',
  nn: 'no',
  nob: 'no',
  nno: 'no',
  nor: 'no',
  jpn: 'ja',
  kor: 'ko',
  fra: 'fr',
  fre: 'fr',
  deu: 'de',
  ger: 'de',
  spa: 'es',
  por: 'pt',
  rus: 'ru',
  ita: 'it',
  nld: 'nl',
  dut: 'nl',
  pol: 'pl',
  ukr: 'uk',
  tur: 'tr',
  vie: 'vi',
  tha: 'th',
  msa: 'ms',
  may: 'ms',
  hin: 'hi',
  ben: 'bn',
  ara: 'ar',
  fas: 'fa',
  per: 'fa',
  swe: 'sv',
  dan: 'da',
  fin: 'fi',
  ell: 'el',
  gre: 'el',
  ces: 'cs',
  cze: 'cs',
  hun: 'hu',
  ron: 'ro',
  rum: 'ro',
  eng: 'en',
};

const RTL_LANG_CODES = new Set<string>(['ar', 'fa', 'he', 'ur', 'yi', 'ps', 'sd', 'ug']);

export function normalizeLanguageCode(code?: string): string {
  if (!code) return 'auto';
  let trimmed = code.trim().replace(/_/g, '-');
  if (!trimmed) return 'auto';
  // Strip YouTube ASR prefix "a." or Bilibili AI prefix "ai-"
  if (/^a\.[a-z]/i.test(trimmed)) {
    trimmed = trimmed.slice(2);
  } else if (/^\.[a-z]/i.test(trimmed)) {
    trimmed = trimmed.slice(1);
  }
  let lower = trimmed.toLowerCase();
  if (lower.startsWith('ai-')) {
    lower = lower.slice(3);
  }
  if (!lower) return 'auto';
  if (lower === 'auto' || lower === 'multi') return lower;

  const parts = lower.split('-').filter(Boolean);
  const primary = parts[0] ?? '';

  // Cantonese (yue, yue-Hant-HK, zh-yue, yue-HK)
  if (primary === 'yue' || parts.includes('yue')) {
    return 'yue';
  }

  // Chinese (Simplified vs Traditional)
  if (primary === 'zh' || primary === 'cmn' || primary === 'zho' || primary === 'chi') {
    if (
      parts.includes('hant') ||
      parts.includes('tw') ||
      parts.includes('hk') ||
      parts.includes('mo')
    ) {
      return 'zh-TW';
    }
    return 'zh-CN';
  }

  const aliased = LEGACY_ISO_ALIASES[primary] ?? primary;
  if (CANONICAL_BASE_LANGS.has(aliased)) {
    return aliased;
  }

  // Preserve backward compatibility for regional English tags (e.g. 'en-us' -> 'en-US')
  if (aliased === 'en') {
    const region = parts[1];
    return region ? `en-${region.toUpperCase()}` : 'en';
  }

  const region = parts[1];
  return region ? `${aliased}-${region.toUpperCase()}` : aliased;
}

export function isRtlLanguage(code?: string): boolean {
  if (!code) return false;
  const normalized = normalizeLanguageCode(code);
  const base = normalized.split('-')[0]?.toLowerCase() ?? '';
  return RTL_LANG_CODES.has(base);
}

export function getLanguageLabel(code?: string): string {
  const normalized = normalizeLanguageCode(code);
  const exact = SOURCE_LANGUAGES.find((item) => item.code === normalized);
  if (exact) return exact.label;
  const base = normalized.split('-')[0]?.toLowerCase() ?? '';
  const byBase = SOURCE_LANGUAGES.find((item) => item.code.toLowerCase() === base);
  if (byBase) return byBase.label;
  return code?.trim() || '未知语言';
}

export function buildVideoKey(
  platform: VideoPlatform,
  videoId: string,
  partId = 'main',
): string {
  const safeId = videoId.trim().replace(/[|\s]+/g, '_') || 'unknown';
  const safePart = partId.trim().replace(/[|\s]+/g, '_') || 'main';
  return `${platform}:${safeId}:${safePart}`;
}

export function buildBaseKey(params: {
  videoKey: string;
  sourceLang: string;
  origin: SourceOrigin;
  segmentMode: SegmentMode;
  segmentVersion?: number;
  schemaVersion?: number;
}): string {
  const sVer = params.schemaVersion ?? TRACK_CACHE_SCHEMA_VERSION;
  const segVer = params.segmentVersion ?? SEGMENT_VERSION;
  const lang = normalizeLanguageCode(params.sourceLang);
  return `v${sVer}|${params.videoKey}|${lang}|${params.origin}|${params.segmentMode}|${segVer}`;
}

export function buildTranslationKey(params: {
  baseKey: string;
  targetLang: string;
  providerId: string;
  model: string;
  promptVersion?: number;
}): string {
  const pVer = params.promptVersion ?? PROMPT_VERSION;
  const target = normalizeLanguageCode(params.targetLang);
  const provider = params.providerId.trim().replace(/[|\s]+/g, '_') || 'unknown';
  const model = params.model.trim().replace(/[|\s]+/g, '_') || 'default';
  return `${params.baseKey}|${target}|${provider}:${model}|${pVer}`;
}

export function toUiCueStatus(stability: CueStability): UiCueStatus {
  return stability === 'finalized' ? 'finalized' : 'tentative';
}

export function deriveUiPhase(jobPhase: JobPhase, hasUsableCues: boolean): UiPhase {
  switch (jobPhase) {
    case 'idle':
    case 'cancelled':
      return 'idle';
    case 'awaiting-auth':
      return 'awaiting_permission';
    case 'probing':
    case 'extracting':
      return 'fetching_source';
    case 'capturing':
      return hasUsableCues ? 'partial_ready' : 'queued_transcribing';
    case 'transcribing':
      return hasUsableCues ? 'partial_ready' : 'queued_transcribing';
    case 'segmenting':
    case 'translating':
      return hasUsableCues ? 'partial_ready' : 'segmenting_translating';
    case 'ready':
      return 'ready';
    case 'paused':
      return 'paused_or_hidden';
    case 'error':
      return 'error';
  }
}

export function createIdleJobState(tabId: number, videoKey = ''): SubtitleJobState {
  const now = Date.now();
  return {
    jobId: '',
    videoKey,
    tabId,
    mode: 'native',
    jobPhase: 'idle',
    uiPhase: 'idle',
    cached: false,
    completedCues: 0,
    translatedCues: 0,
    failedTranslations: 0,
    coveredRanges: [],
    availableTracks: [],
    hasNativeSubtitles: false,
    captureMethod: 'none',
    startedAt: now,
    updatedAt: now,
  };
}

const ORIGIN_PRIORITY: Record<SourceOrigin, number> = {
  imported: 55,
  'native-manual': 50,
  'asr-batch': 40,
  'native-asr': 30,
  'asr-stream': 20,
};

const SEGMENT_PRIORITY: Record<SegmentMode, number> = {
  llm: 10,
  rule: 5,
  native: 0,
};

export function getTrackPriority(origin: SourceOrigin, segmentMode: SegmentMode): number {
  return (ORIGIN_PRIORITY[origin] ?? 0) + (SEGMENT_PRIORITY[segmentMode] ?? 0);
}

export function formatTrackLabel(origin: SourceOrigin, segmentMode: SegmentMode): string {
  const originMap: Record<SourceOrigin, string> = {
    'native-manual': '人工字幕',
    'native-asr': '自动字幕',
    'asr-stream': '实时 AI 识别',
    'asr-batch': '全片 AI 识别',
    imported: '导入字幕',
  };
  if (segmentMode === 'llm') return `AI 断句 · ${originMap[origin]}`;
  if (segmentMode === 'rule') return `智能断句 · ${originMap[origin]}`;
  return `原始字幕 · ${originMap[origin]}`;
}
