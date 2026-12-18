// ============================================================
// SubFlow Studio — 免 Key 交互沙盒演示（Zero-Key Sandbox Demo）
// 纯浏览器即时合成 28 秒柔和和弦音轨 WAV + 预置词级时间戳、双语断句轨、
// 原始碎片对照轨、AI 章节导读、专属术语表与离线语境词典。
// ============================================================

import { buildBaseKey, buildTranslationKey, toUiCueStatus } from '@/shared/constants';
import type {
  GlossaryEntry,
  RawCue,
  SegmentedCue,
  SubtitleCue,
  SubtitleTrack,
  TranslationEntry,
  TranslationLayer,
  VideoGlossary,
  VideoSummary,
  WordLookupResult,
  WordToken,
} from '@/shared/types';
import { encodePcm16ToWavBlob } from '@/core/utils/wav';
import { computeWaveformPeaks, STUDIO_SAMPLE_RATE } from './audio-extractor';

export const SANDBOX_DEMO_VIDEO_KEY = 'local:sandbox_demo_v1:main' as const;
export const SANDBOX_DEMO_DURATION_MS = 28000 as const;
export const SANDBOX_DEMO_TITLE = 'SubFlow AI 字幕旗舰导览 · 免 Key 交互沙盒';

interface DemoSentenceSpec {
  id: string;
  speaker: string;
  startMs: number;
  endMs: number;
  rawText: string;
  text: string;
  translation: string;
}

const DEMO_SENTENCES: readonly DemoSentenceSpec[] = [
  {
    id: 'demo-cue-0',
    speaker: 'Alex',
    startMs: 0,
    endMs: 3920,
    rawText: 'welcome back everyone um to our deep dive on readable video subtitles',
    text: 'Welcome back, everyone, to our deep dive on readable video subtitles.',
    translation: '欢迎大家回到本期关于高可读性视频字幕的深度解析。',
  },
  {
    id: 'demo-cue-1',
    speaker: 'Alex',
    startMs: 4160,
    endMs: 8240,
    rawText: 'auto generated captions often chop clauses mid thought making technical talks exhausting',
    text: 'Auto-generated captions often chop clauses mid-thought, making technical talks exhausting.',
    translation: '自动生成的字幕常常在半句处生硬截断，让技术讲座读起来十分吃力。',
  },
  {
    id: 'demo-cue-2',
    speaker: 'Maya',
    startMs: 8560,
    endMs: 12680,
    rawText: 'you know subflow reconstructs complete sentences while locking word level timestamps',
    text: 'SubFlow reconstructs complete sentences while locking word-level timestamps.',
    translation: 'SubFlow 在重构完整语义句的同时，严格锚定每一个词级时间戳。',
  },
  {
    id: 'demo-cue-3',
    speaker: 'Maya',
    startMs: 12960,
    endMs: 16880,
    rawText: 'an external cinema bar keeps bilingual text clear without covering burned in captions',
    text: 'An external cinema bar keeps bilingual text clear without covering burned-in captions.',
    translation: '外置影院底栏让双语字幕清晰呈现，彻底避免遮挡画面自带的硬字幕。',
  },
  {
    id: 'demo-cue-4',
    speaker: 'Alex',
    startMs: 17180,
    endMs: 20840,
    rawText: 'click any word for contextual meaning or press alt l to loop a tricky phrase',
    text: 'Click any word for contextual meaning, or press Alt+L to loop a tricky phrase.',
    translation: '点击任意单词即可查看语境释义，或按 Alt+L 单句循环精听难点短语。',
  },
  {
    id: 'demo-cue-5',
    speaker: 'Maya',
    startMs: 21120,
    endMs: 24560,
    rawText: 'local media decodes right inside your browser with vad silence skipping',
    text: 'Local media decodes right inside your browser with VAD silence skipping.',
    translation: '本地音视频直接在浏览器内高速解码，并通过 VAD 智能跳过静音片段。',
  },
  {
    id: 'demo-cue-6',
    speaker: 'Alex',
    startMs: 24820,
    endMs: 27680,
    rawText: 'when you finish editing export styled ass subtitles or markdown study notes in one click',
    text: 'When you finish editing, export styled ASS subtitles or Markdown study notes in one click.',
    translation: '编辑完成后，即可一键导出带样式的 ASS 字幕或结构化 Markdown 学习笔记。',
  },
];

const RAW_FRAGMENT_SPECS: readonly { startMs: number; endMs: number; text: string; speaker?: string }[] = [
  { startMs: 360, endMs: 1780, text: 'welcome back everyone um to', speaker: 'Alex' },
  { startMs: 1780, endMs: 3920, text: 'our deep dive on readable video subtitles', speaker: 'Alex' },
  { startMs: 4160, endMs: 5840, text: 'auto generated captions often chop', speaker: 'Alex' },
  { startMs: 5840, endMs: 7120, text: 'clauses mid thought making technical', speaker: 'Alex' },
  { startMs: 7120, endMs: 8240, text: 'talks uh really exhausting', speaker: 'Alex' },
  { startMs: 8560, endMs: 10180, text: 'you know subflow reconstructs complete', speaker: 'Maya' },
  { startMs: 10180, endMs: 12680, text: 'sentences while locking word level timestamps', speaker: 'Maya' },
  { startMs: 12960, endMs: 14720, text: 'an external cinema bar keeps bilingual', speaker: 'Maya' },
  { startMs: 14720, endMs: 16880, text: 'text clear without covering burned in captions', speaker: 'Maya' },
  { startMs: 17180, endMs: 18940, text: 'click any word for contextual meaning or', speaker: 'Alex' },
  { startMs: 18940, endMs: 20840, text: 'press alt l to loop a tricky phrase', speaker: 'Alex' },
  { startMs: 21120, endMs: 22780, text: 'local media decodes right inside your', speaker: 'Maya' },
  { startMs: 22780, endMs: 24560, text: 'browser with vad silence skipping', speaker: 'Maya' },
  { startMs: 24820, endMs: 26240, text: 'when you finish editing export styled ass', speaker: 'Alex' },
  { startMs: 26240, endMs: 27680, text: 'subtitles or markdown study notes in one click', speaker: 'Alex' },
];

function buildSentenceWords(
  text: string,
  startMs: number,
  endMs: number,
  speaker: string,
): WordToken[] {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalWeight = tokens.reduce((acc, tok) => acc + Math.max(2, tok.length), 0);
  const spanMs = Math.max(200, endMs - startMs);

  const words: WordToken[] = [];
  let cursor = startMs;
  let consumedWeight = 0;

  for (let i = 0; i < tokens.length; i++) {
    const w = Math.max(2, tokens[i].length);
    consumedWeight += w;
    const targetEnd =
      i === tokens.length - 1
        ? endMs
        : Math.min(endMs - 20, startMs + Math.round((spanMs * consumedWeight) / totalWeight));
    const wordEnd = Math.max(cursor + 45, targetEnd);
    words.push({
      text: tokens[i],
      startMs: cursor,
      endMs: wordEnd,
      confidence: 0.98,
      speaker,
      hasLeadingSpace: i > 0,
    });
    cursor = Math.min(endMs - 10, wordEnd + 12);
  }
  return words;
}

export interface SandboxDemoBundle {
  videoKey: string;
  baseKey: string;
  translationKey: string;
  title: string;
  durationMs: number;
  mediaBlob: Blob;
  waveformPeaks: number[];
  track: SubtitleTrack;
  translationLayer: TranslationLayer;
  cues: SubtitleCue[];
  rawCues: RawCue[];
  summary: VideoSummary;
  glossary: VideoGlossary;
}

/**
 * 在 ~4ms 内用纯数学包络合成一段 28 秒柔和影院环境弦音 + 语流节律包络 WAV（16kHz 16-bit PCM）。
 * 既有真实悦耳的轻柔声景，又支持 `<video>` 原生播放、倍速、暂停与毫秒级任意 Seek。
 */
export function synthesizeSandboxDemoAudio(): { blob: Blob; waveformPeaks: number[] } {
  const sampleRate = STUDIO_SAMPLE_RATE;
  const totalSamples = Math.round((SANDBOX_DEMO_DURATION_MS / 1000) * sampleRate);
  const pcm = new Int16Array(totalSamples);

  // 四组温暖低饱和和弦（Dmaj9 -> Bm7 -> Gmaj7 -> Asus4，频率控制在柔和中低频区）
  const chords: readonly (readonly number[])[] = [
    [146.83, 220.0, 277.18, 329.63],
    [123.47, 185.0, 220.0, 293.66],
    [196.0, 246.94, 293.66, 369.99],
    [110.0, 164.81, 220.0, 293.66],
  ];

  // 构建每一句语音区间的平滑能量包络，使波形图与真实台词和停顿严丝合缝
  const sentenceRanges = DEMO_SENTENCES.map((s) => [s.startMs / 1000, s.endMs / 1000] as const);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const chordIdx = Math.floor(t / 7) % chords.length;
    const freqs = chords[chordIdx];

    // 边界柔化淡入淡出
    const globalEnv =
      t < 0.35
        ? t / 0.35
        : t > 27.4
          ? Math.max(0, (28.0 - t) / 0.6)
          : 1.0;

    // 检测是否处于台词发声段，叠加模拟人声语流节奏微脉动
    let speechEnv = 0.14;
    for (let r = 0; r < sentenceRanges.length; r++) {
      const [s0, s1] = sentenceRanges[r];
      if (t >= s0 && t <= s1) {
        const edgeIn = Math.min(1, (t - s0) / 0.12);
        const edgeOut = Math.min(1, (s1 - t) / 0.15);
        const syllablePulse =
          0.58 +
          0.26 * Math.sin(2 * Math.PI * 3.8 * t + r) +
          0.16 * Math.sin(2 * Math.PI * 6.3 * t);
        speechEnv = 0.22 + 0.72 * edgeIn * edgeOut * syllablePulse;
        break;
      }
    }

    let sample = 0;
    for (let k = 0; k < freqs.length; k++) {
      const f = freqs[k];
      sample += Math.sin(2 * Math.PI * f * t) * (0.28 / (k + 1));
    }
    // 叠加轻柔泛音纹理使语流段听感更清晰但绝不刺耳
    const voiceShimmer = Math.sin(2 * Math.PI * 440 * t) * 0.045 * speechEnv;
    const finalVal = (sample * (0.35 + 0.65 * speechEnv) + voiceShimmer) * globalEnv * 0.55;
    const clamped = Math.max(-1, Math.min(1, finalVal));
    pcm[i] = Math.round(clamped * 32767);
  }

  return {
    blob: encodePcm16ToWavBlob(pcm, sampleRate, 1),
    waveformPeaks: computeWaveformPeaks(pcm, 180),
  };
}

export function createSandboxDemoBundle(): SandboxDemoBundle {
  const now = Date.now();
  const baseKey = buildBaseKey({
    videoKey: SANDBOX_DEMO_VIDEO_KEY,
    sourceLang: 'en',
    origin: 'asr-batch',
    segmentMode: 'llm',
  });
  const translationKey = buildTranslationKey({
    baseKey,
    targetLang: 'zh-CN',
    providerId: 'sandbox-demo',
    model: 'subflow-demo-v1',
  });

  const segmentedCues: SegmentedCue[] = DEMO_SENTENCES.map((spec, idx) => ({
    id: spec.id,
    index: idx,
    startMs: spec.startMs,
    endMs: spec.endMs,
    rawText: spec.rawText,
    text: spec.text,
    words: buildSentenceWords(spec.text, spec.startMs, spec.endMs, spec.speaker),
    speaker: spec.speaker,
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  }));

  const entries: Record<string, TranslationEntry> = {};
  for (const spec of DEMO_SENTENCES) {
    entries[spec.id] = {
      cueId: spec.id,
      text: spec.translation,
      status: 'done',
    };
  }

  const cues: SubtitleCue[] = segmentedCues.map((c) => ({
    ...c,
    status: toUiCueStatus(c.stability),
    translation: entries[c.id]?.text,
    translationStatus: 'done',
  }));

  const rawCues: RawCue[] = RAW_FRAGMENT_SPECS.map((frag, idx) => ({
    id: `demo-raw-${idx}`,
    startMs: frag.startMs,
    endMs: frag.endMs,
    text: frag.text,
    speaker: frag.speaker,
  }));

  const track: SubtitleTrack = {
    baseKey,
    videoKey: SANDBOX_DEMO_VIDEO_KEY,
    platform: 'local',
    title: SANDBOX_DEMO_TITLE,
    sourceLang: 'en',
    origin: 'asr-batch',
    timingPrecision: 'word',
    segmentMode: 'llm',
    segmentVersion: 1,
    sourceHash: 'sandbox_demo_v1_hash',
    durationMs: SANDBOX_DEMO_DURATION_MS,
    coveredRanges: [[0, SANDBOX_DEMO_DURATION_MS]],
    isComplete: true,
    cues: segmentedCues,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
  };

  const translationLayer: TranslationLayer = {
    translationKey,
    baseKey,
    targetLang: 'zh-CN',
    providerId: 'sandbox-demo',
    model: 'subflow-demo-v1',
    promptVersion: 1,
    entries,
    completedBatches: [0],
    updatedAt: now,
    lastAccessedAt: now,
  };

  const summary: VideoSummary = {
    videoKey: SANDBOX_DEMO_VIDEO_KEY,
    tldr: [
      '传统自动字幕常在从句中间生硬断行且夹杂口癖，SubFlow 通过语义重断句与词级 Diff 对齐恢复自然阅读节奏。',
      '支持外置影院底栏防遮挡硬字幕、逐词卡拉 OK 跟读、点击单词语境查词与 Alt+L 单句循环精听。',
      '本地视频工作台通过浏览器 Web Audio 超实时重采样与双阈值 VAD 跳过静音，支持一键导出 ASS 与 Markdown 笔记。',
    ],
    chapters: [
      {
        id: 'demo-ch-0',
        cueId: 'demo-cue-0',
        startMs: DEMO_SENTENCES[0].startMs,
        title: '碎片化自动字幕的阅读痛点',
        summary: '剖析自动字幕半句截断与缺乏标点对技术视频理解的干扰。',
      },
      {
        id: 'demo-ch-1',
        cueId: 'demo-cue-2',
        startMs: DEMO_SENTENCES[2].startMs,
        title: '词级时间轴锁定与外置影院底栏',
        summary: '展示 AI 重构完整句并锚定时间戳，配合外置底栏彻底避开硬字幕重叠。',
      },
      {
        id: 'demo-ch-2',
        cueId: 'demo-cue-4',
        startMs: DEMO_SENTENCES[4].startMs,
        title: '主动精听：语境查词与单句 A-B 循环',
        summary: '通过点击单词获取当前句精准释义，搭配 Alt+L 循环攻克听力难点。',
      },
      {
        id: 'demo-ch-3',
        cueId: 'demo-cue-5',
        startMs: DEMO_SENTENCES[5].startMs,
        title: '浏览器本地 VAD 解码与多格式导出',
        summary: '零本地软件安装完成音轨提取、静音跳过与 ASS / Markdown 导出。',
      },
    ],
    keywords: [
      'AI 语义断句',
      '词级时间戳',
      '外置影院底栏',
      '单句循环',
      'Web Audio VAD',
      'ASS / Markdown 导出',
    ],
    model: 'subflow-sandbox-demo',
    generatedBy: 'llm',
    createdAt: now,
  };

  const glossaryEntries: GlossaryEntry[] = [
    {
      source: 'word-level timestamps',
      target: '词级时间戳',
      note: '精确到单个词起止毫秒的对齐基准',
      pinned: true,
    },
    {
      source: 'burned-in captions',
      target: '画面内嵌硬字幕',
      note: '直接压制在视频像素中的原始字幕',
      pinned: true,
    },
    {
      source: 'VAD',
      target: '语音活动检测 (VAD)',
      note: 'Voice Activity Detection，自动识别人声并跳过长静音段',
      autoExtracted: true,
    },
    {
      source: 'ASS subtitles',
      target: 'ASS 高级样式字幕',
      note: 'SubStation Alpha 格式，支持双语颜色、字号与底框压制',
      autoExtracted: true,
    },
  ];

  const glossary: VideoGlossary = {
    videoKey: SANDBOX_DEMO_VIDEO_KEY,
    entries: glossaryEntries,
    updatedAt: now,
  };

  const { blob, waveformPeaks } = synthesizeSandboxDemoAudio();

  return {
    videoKey: SANDBOX_DEMO_VIDEO_KEY,
    baseKey,
    translationKey,
    title: SANDBOX_DEMO_TITLE,
    durationMs: SANDBOX_DEMO_DURATION_MS,
    mediaBlob: blob,
    waveformPeaks,
    track,
    translationLayer,
    cues,
    rawCues,
    summary,
    glossary,
  };
}

const SANDBOX_LEXICON: Record<
  string,
  {
    lemma?: string;
    phonetic: string;
    pos: string;
    meaningInContext: string;
    generalMeaning: string;
    note?: string;
  }
> = {
  readable: {
    phonetic: '/ˈriːdəbl/',
    pos: 'adj.',
    meaningInContext: '高可读性的、断句自然易读的',
    generalMeaning: '清晰易读的；通顺有吸引力的',
  },
  subtitles: {
    lemma: 'subtitle',
    phonetic: '/ˈsʌbtaɪtlz/',
    pos: 'n.',
    meaningInContext: '视频双语字幕轨道',
    generalMeaning: '电影或视频屏幕底部的字幕；副标题',
  },
  captions: {
    lemma: 'caption',
    phonetic: '/ˈkæpʃnz/',
    pos: 'n.',
    meaningInContext: '平台自动或内嵌同语字幕（CC / 硬字幕）',
    generalMeaning: '说明文字；（影视）同语辅助字幕',
  },
  clauses: {
    lemma: 'clause',
    phonetic: '/ˈklɔːzɪz/',
    pos: 'n.',
    meaningInContext: '语义从句、分句结构',
    generalMeaning: '（语法）从句，分句；（法律文件）条款',
  },
  exhausting: {
    lemma: 'exhaust',
    phonetic: '/ɪɡˈzɔːstɪŋ/',
    pos: 'adj.',
    meaningInContext: '令人阅读疲劳的、费神吃力的',
    generalMeaning: '使人筋疲力尽的',
  },
  reconstructs: {
    lemma: 'reconstruct',
    phonetic: '/ˌriːkənˈstrʌkts/',
    pos: 'v.',
    meaningInContext: '将碎片词流重新组织为完整句子',
    generalMeaning: '重建；重现；修复',
  },
  timestamps: {
    lemma: 'timestamp',
    phonetic: '/ˈtaɪmstæmps/',
    pos: 'n.',
    meaningInContext: '音频与字幕同步的毫秒级时间戳',
    generalMeaning: '时间戳；时间标记',
  },
  external: {
    phonetic: '/ɪkˈstɜːnl/',
    pos: 'adj.',
    meaningInContext: '置于视频核心画布下方的外置式（不遮画面）',
    generalMeaning: '外部的；外面的',
  },
  bilingual: {
    phonetic: '/ˌbaɪˈlɪŋɡwəl/',
    pos: 'adj.',
    meaningInContext: '原文与译文上下对照双语显示的',
    generalMeaning: '双语的；能说两种语言的',
  },
  contextual: {
    lemma: 'context',
    phonetic: '/kənˈtekstʃuəl/',
    pos: 'adj.',
    meaningInContext: '结合当前整句上下文语境的',
    generalMeaning: '上下文的；与语境相关的',
  },
  tricky: {
    phonetic: '/ˈtrɪki/',
    pos: 'adj.',
    meaningInContext: '连读较快或较难听清的（短语）',
    generalMeaning: '棘手的；微妙难处理的',
  },
  phrase: {
    phonetic: '/freɪz/',
    pos: 'n.',
    meaningInContext: '口语表达短语或词组',
    generalMeaning: '短语；词组；习语',
  },
  decodes: {
    lemma: 'decode',
    phonetic: '/ˌdiːˈkəʊdz/',
    pos: 'v.',
    meaningInContext: '在浏览器本地将音视频容器解码为 PCM 音频流',
    generalMeaning: '解码；破译',
  },
  vad: {
    lemma: 'VAD',
    phonetic: '/ˌviː eɪ ˈdiː/',
    pos: 'abbr.',
    meaningInContext: '语音活动检测（识别人声片段并自动跳过静音）',
    generalMeaning: 'Voice Activity Detection，语音活动检测技术',
    note: '可减少无声段 ASR 计费并消除静音幻觉',
  },
  skipping: {
    lemma: 'skip',
    phonetic: '/ˈskɪpɪŋ/',
    pos: 'n. / v.',
    meaningInContext: '智能跳过（无声长片段）',
    generalMeaning: '跳过；略过',
  },
  styled: {
    lemma: 'style',
    phonetic: '/staɪld/',
    pos: 'adj.',
    meaningInContext: '保留双语颜色、字号与底框排版样式的',
    generalMeaning: '具有特定风格的；带样式设计的',
  },
  ass: {
    lemma: 'ASS (SubStation Alpha)',
    phonetic: '/ˌeɪ es ˈes/',
    pos: 'abbr.',
    meaningInContext: 'Advanced SubStation Alpha 高级字幕格式（可直接用于播放器挂载或 FFmpeg 压制）',
    generalMeaning: '主流高级特效与排版字幕文件格式（.ass）',
  },
  markdown: {
    lemma: 'Markdown',
    phonetic: '/ˈmɑːkdaʊn/',
    pos: 'n.',
    meaningInContext: '包含要点导读、章节时间轴与双语全文的结构化笔记格式（.md）',
    generalMeaning: '轻量级纯文本标记语言',
  },
};

export function lookupSandboxWord(
  rawWord: string,
  contextText: string,
  contextTranslation?: string,
): WordLookupResult {
  const cleaned = rawWord.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9-]+$/g, '');
  const key = cleaned.toLowerCase();
  const direct = SANDBOX_LEXICON[key];
  if (direct) {
    return {
      word: cleaned || rawWord,
      lemma: direct.lemma,
      phonetic: direct.phonetic,
      pos: direct.pos,
      meaningInContext: direct.meaningInContext,
      generalMeaning: direct.generalMeaning,
      note: direct.note,
      cached: true,
    };
  }

  // 针对组合词（如 word-level / burned-in / auto-generated）做高可读离线兜底
  if (key === 'word-level') {
    return {
      word: cleaned,
      phonetic: '/ˈwɜːd ˌlevl/',
      pos: 'adj.',
      meaningInContext: '精确到单个词粒度的（时间戳对齐）',
      generalMeaning: '词级的；逐词层面的',
      cached: true,
    };
  }
  if (key === 'burned-in') {
    return {
      word: cleaned,
      phonetic: '/ˈbɜːnd ɪn/',
      pos: 'adj.',
      meaningInContext: '直接烧录压制在视频画面中的（硬字幕）',
      generalMeaning: '内嵌烧录的；烙印的',
      cached: true,
    };
  }
  if (key === 'auto-generated') {
    return {
      word: cleaned,
      phonetic: '/ˈɔːtəʊ ˈdʒenəreɪtɪd/',
      pos: 'adj.',
      meaningInContext: '由平台语音引擎自动生成的（无标点原始字幕）',
      generalMeaning: '自动生成的',
      cached: true,
    };
  }

  return {
    word: cleaned || rawWord,
    pos: '语境词汇',
    meaningInContext: contextTranslation
      ? `结合本句译文：「${contextTranslation}」`
      : `出现在句中：「${contextText}」`,
    generalMeaning: '免 Key 沙盒离线词条；配置 LLM API Key 后可对任意生词实时生成深度语境解析。',
    cached: true,
  };
}
