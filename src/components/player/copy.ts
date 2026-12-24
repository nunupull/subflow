import type {
  BilingualDisplayMode,
  ErrorCode,
  PipelineMode,
  SubtitleDisplayPreset,
  SubtitleExportFormat,
  UiPhase,
} from '@/shared/types';

export type IdleVariant = 'no_sub' | 'auto_sub' | 'manual_sub' | 'cache_hit';

export type CopySeverity = 'info' | 'warning' | 'error';

export type CopyActionId =
  | 'retry'
  | 'open_settings'
  | 'use_rule_segment'
  | 'start_realtime_asr'
  | 'use_companion'
  | 'use_display_media'
  | 'retry_failed_translations'
  | 'request_host_permission'
  | 'cancel'
  | 'dismiss';

export interface ErrorCopyEntry {
  readonly title: string;
  readonly message: string;
  readonly severity: CopySeverity;
  readonly primaryAction: { readonly id: CopyActionId; readonly label: string };
  readonly secondaryAction?: { readonly id: CopyActionId; readonly label: string };
}

export const BRAND_COPY = {
  name: 'SubFlow AI 字幕',
  shortName: 'SubFlow AI',
  betaBadge: 'Beta',
} as const;

export const PILL_COPY = {
  requestBeta: '请求 AI 字幕(Beta)',
  enableBilingual: '开启双语字幕',
  cachedLabel: '已缓存',
  awaitingPermission: '等待音频授权…',
  fetchingSubtitles: '正在获取字幕…',
  preparingAudio: '准备音频…',
  queued: '排队中…',
  transcribingStream: '实时监听中…',
  segmentingTranslating: 'AI 断句与翻译中…',
  partialStreamBadge: '实时 AI',
  partialBatchPrefix: 'AI 字幕',
  readyBadge: 'AI 断句',
  ruleBadge: '智能断句',
  nativeBadge: '原始字幕',
  errorRetry: '生成失败 · 重试',
  dismissTitle: '本次收起（可从控制栏随时召回）',
  infoAriaLabel: '了解 AI 字幕',
  cancel: '取消',
  stop: '停止',
  stopPartialTitle: '停止后台生成（保留已生成字幕）',
  partialTooltipStage: '首屏字幕已就绪 · 后台正在并发翻译剩余段落',
  partialTooltipActionHint: '点击展开控制面板，点 × 停止后台生成',
  slowModelTooltipHint:
    '当前大模型响应较慢，可点击重新选择更快模型（如 DeepSeek-Chat / Gemini Flash-Lite）',
  tooltipHeadline: '无字幕视频也能轻松看懂，AI 断句让字幕更易读',
  tooltipByVariant: {
    no_sub: '当前未检测到字幕，将通过语音识别实时生成双语字幕。',
    auto_sub: '检测到平台自动字幕，将进行 AI 智能断句与上下文翻译。',
    manual_sub: '检测到人工字幕，将直接进行上下文双语翻译。',
    cache_hit: '本视频已命中本地缓存，点击可立即零成本加载。',
  } as const satisfies Record<IdleVariant, string>,
  tooltipCompanionReady: '当前未检测到字幕，将通过本地伴生服务生成全片 AI 字幕。',
} as const;

export const PHASE_LABELS: Readonly<Record<UiPhase, string>> = {
  idle: '未开启',
  awaiting_permission: '等待音频授权',
  fetching_source: '获取字幕中',
  queued_transcribing: '语音识别中',
  segmenting_translating: 'AI 断句与翻译中',
  partial_ready: '部分就绪',
  ready: '已就绪',
  paused_or_hidden: '已暂停',
  error: '生成失败',
};

export const PERMISSION_BUBBLE_COPY = {
  title: '还差一步：授权标签页音频',
  desktopBodyPrefix: 'Chrome 安全策略需要点击一次浏览器右上角已亮起的 ',
  desktopBodyHighlight: 'SubFlow AI',
  desktopBodySuffix: ' 图标以开启标签页音频识别（原视频声音保持正常播放）。',
  shortcutHint: '或按快捷键 Alt + Shift + S 一键开启',
  desktopFallbackButton: '使用共享标签页兜底',
  fullscreenTitle: '全屏模式音频授权',
  fullscreenBody:
    '全屏时浏览器工具栏不可见，请点击下方按钮共享当前标签页开启识别（确保勾选分享音频），或按 Alt + Shift + S。',
  fullscreenPrimary: '共享当前标签页开启识别',
  useCompanion: '检查伴生服务',
  cancel: '取消',
  audioKeepAliveNote: '音频仅发往你自行配置的 ASR 服务商，不会经过第三方中转。',
} as const;

export const CONTROL_BAR_COPY = {
  idle: 'SubFlow AI 字幕（点击展开控制面板）',
  loading: 'SubFlow AI 字幕（正在生成…）',
  ready: 'AI 断句 · 已就绪',
  readyCached: 'AI 断句 · 已缓存',
  streaming: 'SubFlow AI 字幕（实时识别中）',
  paused: 'SubFlow AI 字幕（已隐藏，点击恢复）',
  error: 'SubFlow AI 字幕（生成失败，点击查看）',
  awaiting: 'SubFlow AI 字幕（等待音频授权）',
} as const;

export const OVERLAY_COPY = {
  seekingSegment: '正在优先生成该段字幕…',
  waitingSpeech: '实时监听中，等待检测到清晰语音…',
  dragHandleTitle: '拖动调整字幕位置（居中自动磁吸），双击重置',
  resetPositionToast: '已重置字幕位置',
  translationPending: '翻译中…',
  translationFailedTag: '译文暂缺',
  blurHint: '悬停显示译文',
  highSpeedHint: '高倍速播放可能降低实时识别准确率',
  tentativeTitle: '流式识别草稿态，意群结束后将自动定稿',
  loopBadgeText: '单句循环中 · 点击或按 Alt+L 退出',
  wordClickHint: '点击查看当前语境 AI 释义',
} as const;

export const WORD_POPOVER_COPY = {
  loading: '正在结合当前句语境解析…',
  contextMeaningLabel: '当前句语境释义',
  generalMeaningLabel: '通用释义',
  addToGlossary: '+ 加入术语表',
  addedToGlossary: '已加入术语表',
  addingToGlossary: '保存中…',
  copy: '复制',
  copied: '已复制',
  closeAriaLabel: '关闭释义卡片',
  fallbackError: '暂无法获取 AI 语境释义，请检查模型配置后重试。',
} as const;

export const POPOVER_COPY = {
  title: 'AI 字幕',
  enableSwitch: '显示字幕',
  displayModeLabel: '显示模式',
  displayModes: {
    'bilingual-trans-top': '双语',
    'bilingual-orig-top': '双语',
    'translation-only': '仅译文',
    'original-only': '仅原文',
  } as const satisfies Record<BilingualDisplayMode, string>,
  modeButtons: {
    bilingual: '双语',
    translated: '仅译文',
    original: '仅原文',
  } as const,
  orderLabel: '上下顺序',
  orderOptions: {
    translationTop: '译上原下',
    originalTop: '原上译下',
  } as const,
  languageSectionLabel: '语言与 AI 精翻',
  sourceLangLabel: '源语言',
  targetLangLabel: '目标语言',
  trackSourceLabel: '字幕轨道',
  trackEmpty: '尚未生成字幕轨道',
  trackAiFallback: 'AI 字幕',
  trackRawFallback: '原始字幕',
  regenerate: '重新生成',
  regenerateTitle: '清除本视频缓存并重新生成',
  retryTranslations: '重试失败译文',
  requestNow: '请求 AI 字幕',
  requestStream: '实时语音识别',
  stopCapture: '停止识别',
  stopGenerating: '停止生成',
  stopGeneratingTitle: '停止后台生成并保留当前已生成字幕',
  generatingPartialStatus: '首屏已就绪 · 后台并发生成中',
  styleSectionLabel: '样式与精听',
  presetLabel: '背景预设',
  presets: {
    bluray: '蓝光特效',
    capsule: '沉浸胶囊',
    outline: '影院描边',
    soft: '柔和半透',
    'external-bar': '外置底栏',
  } as const satisfies Record<SubtitleDisplayPreset, string>,
  blurayThemes: {
    'classic-gold': '黑金经典',
    'imax-ice': 'IMAX 冰川',
    'uhd-pure': '原盘纯白',
  } as const,
  cinemaFontLabel: '字型',
  cinemaFonts: {
    sans: '黑体',
    serif: '楷宋',
  } as const,
  fontScaleLabel: '字号',
  bgOpacityLabel: '背景透明度',
  offsetLabel: '时间轴偏移',
  offsetMinus: '-0.25s',
  offsetPlus: '+0.25s',
  offsetResetTitle: '点击归零时间轴偏移',
  loopCueLabel: '单句循环精听 (Alt+L)',
  karaokeLabel: '词级卡拉 OK 高亮',
  wordLookupLabel: '点击原文单词查词',
  speakerLabel: '显示说话人标签',
  blurTranslationLabel: '译文模糊（悬停显示）',
  hoverPauseLabel: '悬停字幕自动暂停',
  resetPosition: '重置位置',
  openSidebar: '侧边字幕栏',
  closeSidebar: '收起字幕栏',
  exportLabel: '导出',
  exportFormats: {
    srt: 'SRT 字幕',
    vtt: 'VTT 字幕',
    ass: 'ASS 高级样式',
    md: 'Markdown 笔记',
    txt: 'TXT 文本',
    'aisub-json': 'JSON 备份',
  } as const satisfies Record<SubtitleExportFormat, string>,
  openSettings: '完整设置',
  cachedTag: '已缓存',
  closeAriaLabel: '关闭面板',
} as const;

export const SIDEBAR_COPY = {
  title: '字幕与 AI 导读',
  tabs: {
    ai: 'AI 字幕',
    raw: '原始字幕',
    insights: 'AI 导读',
  } as const,
  searchPlaceholder: '搜索原文或译文…',
  searchClear: '清空搜索',
  searchPrev: '上一处匹配',
  searchNext: '下一处匹配',
  searchNoMatch: '无匹配',
  backToCurrent: '回到当前句',
  copyCue: '复制',
  copiedCue: '已复制',
  editCue: '编辑字幕',
  saveCue: '保存',
  savingCue: '保存中…',
  cancelEdit: '取消',
  editTransPlaceholder: '输入或修改译文…',
  editOrigPlaceholder: '输入或修改原文…',
  cueSavedToast: '字幕修改已保存并同步缓存',
  exportTitle: '导出字幕与学习笔记（6 种格式）',
  closeAriaLabel: '关闭侧边字幕栏',
  emptyTitle: '暂无字幕内容',
  emptyDescription: '点击下方按钮生成 AI 断句双语字幕，或开启实时语音识别。',
  emptyAction: '请求 AI 字幕',
  emptyRawUnavailable: '当前视频无原始字幕轨道（由实时语音识别生成）。',
  emptyAiUnavailable: '尚未生成 AI 断句字幕，可先查看原始字幕或一键升级。',
  loadingTitle: '正在生成字幕…',
  loadingTrack: '正在加载轨道…',
  loadingStreamingHint: '识别出的句子将随播放实时追加到此处。',
  seekAriaPrefix: '跳转到',
  insights: {
    summarySectionTitle: 'AI 核心要点 & 章节大纲',
    generateBtn: '生成 AI 导读与章节',
    regenerateBtn: '重新提炼导读',
    generatingBtn: '正在提炼导读与章节…',
    llmBadge: 'AI 提炼',
    ruleBadge: '智能规则大纲',
    tldrTitle: '核心要点 (TL;DR)',
    keywordsTitle: '关键主题词',
    chaptersTitle: '章节时间轴（点击跳转）',
    emptySummaryHint: '基于当前视频完整字幕提炼核心要点与精确锚定时间戳的章节卡片。',
    needSubtitlesFirst: '请先生成或加载当前视频字幕，再提炼 AI 导读与术语表。',
    glossarySectionTitle: '本视频专属术语表',
    extractBtn: '自动提取术语',
    extractingBtn: '提取中…',
    saveBtn: '保存术语表',
    savingBtn: '保存中…',
    retranslateBtn: '按新术语表重新翻译当前视频',
    sourcePlaceholder: '源语言术语（如 SubFlow）',
    targetPlaceholder: '固定译法（如 保留原文 / 指定译名）',
    addTermBtn: '添加',
    emptyGlossaryHint: '自动提取视频高频专有名词，或从字幕点击单词一键加入。',
    glossarySavedToast: '本视频专属术语表已保存',
    glossaryExtractedToast: '已自动提取候选术语',
  },
} as const;

export const TOAST_COPY = {
  cacheHit: '已命中本地缓存，即刻加载双语字幕',
  exportSuccess: '字幕导出成功',
  exportFailed: '字幕导出失败，请稍后重试',
  copied: '已复制到剪贴板',
  wordAddedGlossary: '已加入本视频专属术语表',
  loopEnabled: '已开启单句 A-B 循环精听',
  loopDisabled: '已退出单句循环',
  rateLimitSlowdown: '请求触发限流，已自动降速重试',
  silenceHint: '暂未检测到清晰语音，请确认视频未静音',
  displayMediaStarted: '已开启共享标签页实时识别',
  displayMediaNoAudio: '未获取到标签页音频，请在共享弹窗中勾选「同时分享标签页音频」',
  displayMediaUnsupported: '当前浏览器不支持共享标签页音频捕获',
  regenerating: '正在清除缓存并重新生成…',
  retranslating: '正在按最新术语表重新翻译…',
  ruleFallbackStarted: '已切换为规则断句并重新生成',
  hostPermissionDenied: '未授予该自定义域名访问权限',
  hostPermissionGranted: '已授予访问权限，正在重试…',
  closeAriaLabel: '关闭提示',
} as const;

export const ERROR_COPY: Readonly<Record<ErrorCode, ErrorCopyEntry>> = {
  NO_VIDEO: {
    title: '未检测到可播放视频',
    message: '当前页面未找到有效的视频播放器，请刷新或等待视频加载完成。',
    severity: 'info',
    primaryAction: { id: 'retry', label: '重新检测' },
    secondaryAction: { id: 'dismiss', label: '关闭' },
  },
  NO_AUDIO: {
    title: '暂未检测到有效语音',
    message: '请确认视频正在播放且未处于静音状态，稍后将继续监听。',
    severity: 'info',
    primaryAction: { id: 'dismiss', label: '知道了' },
  },
  NO_SUBTITLES: {
    title: '未检测到可用字幕轨',
    message: '该视频没有公开字幕轨道，可以改用实时语音识别生成 AI 字幕。',
    severity: 'info',
    primaryAction: { id: 'start_realtime_asr', label: '改用实时 ASR' },
    secondaryAction: { id: 'dismiss', label: '关闭' },
  },
  CORS_BLOCKED: {
    title: '字幕资源受跨域限制',
    message: '无法直接读取该站点的字幕文件，可改用实时语音识别来生成字幕。',
    severity: 'warning',
    primaryAction: { id: 'start_realtime_asr', label: '改用实时 ASR' },
    secondaryAction: { id: 'dismiss', label: '关闭' },
  },
  LOGIN_REQUIRED: {
    title: '需要登录后加载原生字幕',
    message: '该平台字幕接口要求登录态。你可以登录后刷新，或改用实时语音识别。',
    severity: 'info',
    primaryAction: { id: 'start_realtime_asr', label: '改用实时 ASR' },
    secondaryAction: { id: 'retry', label: '重试' },
  },
  GESTURE_REQUIRED: {
    title: '需要通过扩展图标触发授权',
    message: '请点击浏览器右上角亮起的 SubFlow AI 图标，或按 Alt + Shift + S 启动识别。',
    severity: 'warning',
    primaryAction: { id: 'retry', label: '重新引导' },
    secondaryAction: { id: 'use_display_media', label: '共享标签页' },
  },
  PERMISSION_DENIED: {
    title: '未授予音频捕获权限',
    message: '已取消或拒绝标签页音频授权，你可以重试或使用共享标签页兜底。',
    severity: 'warning',
    primaryAction: { id: 'use_display_media', label: '共享标签页' },
    secondaryAction: { id: 'dismiss', label: '关闭' },
  },
  HOST_PERMISSION_REQUIRED: {
    title: '缺少自定义接口访问权限',
    message: '需要授予扩展访问你配置的自定义 API 域名的权限后才能继续。',
    severity: 'warning',
    primaryAction: { id: 'request_host_permission', label: '授予权限' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
  ASR_NOT_CONFIGURED: {
    title: '尚未配置语音识别（ASR）',
    message: '无字幕视频需要配置 ASR API Key（如 Deepgram、Groq 或硅基流动）或启用伴生服务。',
    severity: 'warning',
    primaryAction: { id: 'open_settings', label: '前往设置' },
    secondaryAction: { id: 'use_companion', label: '检查伴生服务' },
  },
  ASR_AUTH_FAILED: {
    title: 'ASR API Key 无效或余额不足',
    message: '语音识别服务拒绝了当前密钥（401/403），请前往设置页核对或更换服务商。',
    severity: 'error',
    primaryAction: { id: 'open_settings', label: '前往设置' },
    secondaryAction: { id: 'retry', label: '重试' },
  },
  ASR_RATE_LIMITED: {
    title: '语音识别触发频率限制',
    message: 'ASR 接口返回 429 限流，请稍后重试或切换其他语音识别服务商。',
    severity: 'warning',
    primaryAction: { id: 'retry', label: '重试' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
  ASR_FILE_TOO_LARGE: {
    title: '单段音频超过大小限制',
    message: '当前 ASR 分片超出服务商限制，请重试或在设置中调小最大分段时长。',
    severity: 'warning',
    primaryAction: { id: 'open_settings', label: '前往设置' },
    secondaryAction: { id: 'retry', label: '重试' },
  },
  ASR_ERROR: {
    title: '语音识别服务返回异常',
    message: 'ASR 接口暂时不可用，请重试或前往设置页切换服务商并测试连接。',
    severity: 'error',
    primaryAction: { id: 'retry', label: '重试' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
  LLM_NOT_CONFIGURED: {
    title: '尚未配置大模型 API Key',
    message: 'AI 断句与上下文翻译需要配置 LLM API Key；也可以先用内置规则断句查看原文。',
    severity: 'warning',
    primaryAction: { id: 'open_settings', label: '前往设置' },
    secondaryAction: { id: 'use_rule_segment', label: '仅规则断句' },
  },
  LLM_AUTH_FAILED: {
    title: '大模型 API Key 无效（401/403）',
    message: '模型服务商拒绝了当前密钥，请核对 Key 是否正确，或先切换为仅规则断句。',
    severity: 'error',
    primaryAction: { id: 'open_settings', label: '前往设置' },
    secondaryAction: { id: 'use_rule_segment', label: '仅规则断句' },
  },
  LLM_RATE_LIMITED: {
    title: '大模型请求过于频繁（429）',
    message: '已触发速率限制，请稍后重试，或在设置页降低翻译并发数。',
    severity: 'warning',
    primaryAction: { id: 'retry', label: '重试' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
  LLM_ERROR: {
    title: 'AI 断句或翻译失败',
    message: '大模型调用返回异常，请重试、前往设置测试连接，或改用仅规则断句。',
    severity: 'error',
    primaryAction: { id: 'retry', label: '重试' },
    secondaryAction: { id: 'use_rule_segment', label: '仅规则断句' },
  },
  COMPANION_UNAVAILABLE: {
    title: '本地伴生服务未连接',
    message: '无法连接本地伴生服务，请确认已启动，或改用纯浏览器实时语音识别。',
    severity: 'warning',
    primaryAction: { id: 'start_realtime_asr', label: '改用实时 ASR' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
  NETWORK_ERROR: {
    title: '网络连接失败',
    message: '无法连接目标服务商，请检查网络、自定义接口地址或代理分流规则。',
    severity: 'error',
    primaryAction: { id: 'retry', label: '重试' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
  TAB_CAPTURE_BUSY: {
    title: '其他标签页正在实时识别',
    message: '浏览器同一时间仅支持一路标签页音频捕获，点击可切换至当前视频。',
    severity: 'warning',
    primaryAction: { id: 'start_realtime_asr', label: '切换到此页' },
    secondaryAction: { id: 'cancel', label: '取消' },
  },
  ABORTED: {
    title: '已取消当前任务',
    message: '字幕生成已停止，已缓存的内容不会被清除。',
    severity: 'info',
    primaryAction: { id: 'dismiss', label: '知道了' },
  },
  UNKNOWN: {
    title: '生成遇到未知错误',
    message: '请重试一次；若问题持续，可前往设置页测试模型与语音识别连通性。',
    severity: 'error',
    primaryAction: { id: 'retry', label: '重试' },
    secondaryAction: { id: 'open_settings', label: '前往设置' },
  },
};

export const SHORTCUT_LABELS = [
  { keys: 'Alt + S', description: '开 / 关字幕显示' },
  { keys: 'Alt + B', description: '切换双语 / 仅译文 / 仅原文' },
  { keys: 'Alt + L', description: '开启 / 退出单句 A-B 循环精听' },
  { keys: 'Alt + R', description: '请求 AI 字幕 / 重新打开面板' },
  { keys: 'Alt + Shift + S', description: '启动或停止实时音频识别' },
  { keys: 'Alt + T', description: '展开 / 收起侧边字幕栏' },
  { keys: 'Alt + O', description: '切换译文与原文上下顺序' },
  { keys: 'Alt + , / .', description: '跳转上一句 / 下一句' },
  { keys: 'Alt + [ / ]', description: '时间轴微调 -0.25s / +0.25s' },
] as const;

export function getErrorCopy(code: ErrorCode | undefined, customMessage?: string): ErrorCopyEntry {
  const entry = code ? ERROR_COPY[code] : ERROR_COPY.UNKNOWN;
  if (!customMessage || !customMessage.trim()) {
    return entry;
  }
  const trimmed = customMessage.trim();
  if (entry.message.includes(trimmed) || entry.title === trimmed) {
    return entry;
  }
  return {
    ...entry,
    message: code === 'UNKNOWN' ? `${entry.message}（${trimmed}）` : `${entry.message}`,
  };
}

export function formatPercent(progress: number | undefined): string {
  const clamped = Math.max(0, Math.min(1, progress ?? 0));
  return `${Math.round(clamped * 100)}%`;
}

export function formatEta(etaSeconds: number | undefined): string | null {
  if (etaSeconds === undefined || !Number.isFinite(etaSeconds) || etaSeconds <= 0) {
    return null;
  }
  if (etaSeconds < 60) {
    return `约剩 ${Math.ceil(etaSeconds)} 秒`;
  }
  return `约剩 ${Math.ceil(etaSeconds / 60)} 分钟`;
}

export function formatTimestamp(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatCompareSummary(rawCount: number, aiCount: number): string {
  return `原始 ${rawCount} 条 → AI 断句 ${aiCount} 条`;
}

export function formatTranscribingLabel(mode: PipelineMode, progress?: number): string {
  if (mode === 'stream') return PILL_COPY.transcribingStream;
  if (progress === undefined || progress <= 0) return PILL_COPY.queued;
  return `AI 识别中 ${formatPercent(progress)}`;
}

export function formatPartialBadge(mode: PipelineMode, progress?: number): string {
  if (mode === 'stream') return PILL_COPY.partialStreamBadge;
  if (progress === undefined) return PILL_COPY.partialBatchPrefix;
  return `${PILL_COPY.partialBatchPrefix} · ${formatPercent(progress)}`;
}
