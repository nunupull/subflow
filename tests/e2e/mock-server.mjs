// SubFlow AI Subtitle — Local HTTP + WebSocket E2E Mock Server (v2.0 Pure Video Flagship Matrix)
// Listens on 127.0.0.1:0 (random port) and serves:
//   - Mock video & ambient-exclusion pages: /youtube, /bilibili, /html5-nosub, /html5-vtt, /x-feed, /magazine-ambient
//   - Platform caption endpoints: /api/timedtext, /youtubei/v1/player, /x/player/wbi/v2,
//     /aisubtitle/demo.json, /sample.vtt, /hls/x-master.m3u8, /hls/x-subs.m3u8, /hls/x-en-seg1.vtt
//   - Seekable local media: /media/demo.webm (or /media/demo.wav), /media/speech-16k.wav (16kHz 1.8s sine WAV) + SVG posters
//   - Provider stubs: OpenAI-compat LLM (segment, translate, summary/chapters, glossary, word-lookup),
//     Anthropic Claude native (/v1/messages with cache_control + cache_read_input_tokens),
//     Gemini, Groq/OpenAI-compat Whisper, Deepgram Nova-3 WS
//   - Telemetry/control: /__stats, /__control

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEBM_FIXTURE_PATH = path.join(__dirname, 'fixture-demo.webm');

// ============================================================
// Deterministic Transcript Fixtures
// ============================================================

const YT_DEMO_SENTENCES = [
  {
    en: 'Welcome back to our subtitle deep dive.',
    zh: '欢迎回到我们的字幕技术深度解析。',
    words: [
      ['welcome', 500],
      ['back', 920],
      ['to', 1280],
      ['our', 1520],
      ['subtitle', 1800],
      ['deep', 2420],
      ['dive', 2840],
    ],
  },
  {
    en: 'Auto captions often break mid sentence.',
    zh: '自动字幕经常在句子中间生硬断开。',
    words: [
      ['auto', 4100],
      ['captions', 4520],
      ['often', 5080],
      ['break', 5500],
      ['mid', 5960],
      ['sentence', 6360],
    ],
  },
  {
    en: 'They also leave out clear punctuation.',
    zh: '它们往往也缺少清晰的标点符号。',
    words: [
      ['they', 7900],
      ['also', 8240],
      ['leave', 8680],
      ['out', 9060],
      ['clear', 9440],
      ['punctuation', 9900],
    ],
  },
  {
    en: 'SubFlow reads every word and timestamp.',
    zh: 'SubFlow 会读取每个词及其时间戳。',
    words: [
      ['subflow', 11700],
      ['reads', 12280],
      ['every', 12680],
      ['word', 13120],
      ['and', 13520],
      ['timestamp', 13900],
    ],
  },
  {
    en: 'Then AI splits lines at natural pauses.',
    zh: '随后 AI 会在自然停顿处重新断句。',
    words: [
      ['then', 15700],
      ['ai', 16080],
      ['splits', 16460],
      ['lines', 16960],
      ['at', 17380],
      ['natural', 17720],
      ['pauses', 18300],
    ],
  },
  {
    en: 'Finally it translates with full context.',
    zh: '最后再结合完整上下文进行翻译。',
    words: [
      ['finally', 19900],
      ['it', 20420],
      ['translates', 20700],
      ['with', 21380],
      ['full', 21720],
      ['context', 22120],
    ],
  },
  {
    en: 'Your original timing stays fully intact.',
    zh: '原始时间轴则始终保持完整不变。',
    words: [
      ['your', 23900],
      ['original', 24260],
      ['timing', 24840],
      ['stays', 25360],
      ['fully', 25820],
      ['intact', 26280],
    ],
  },
];

// Authentic spoken long-clause fixture reproducing user screenshot ("when it comes to Claude Code"):
// - Intra-sentence word spacing: 260ms
// - Inter-sentence acoustic pause: ~650ms (worry @ 4500ms + ~320ms spoken duration = 4820ms -> today @ 5470ms)
// - Sentence 1 formatted length: 83 chars (old maxCharsLatin=42 resplit >52.5 / chunk-runner >69.3 discarded it!)
const YT_CLAUDE_CODE_SENTENCES = [
  {
    en: "If you feel like you're behind the curve when it comes to Claude Code, don't worry.",
    zh: '如果你觉得自己在 Claude Code 方面落后于人，别担心。',
    raw: "if you feel like you're behind the curve when it comes to claude code don't worry",
    words: [
      ['if', 600],
      ['you', 860],
      ['feel', 1120],
      ['like', 1380],
      ["you're", 1640],
      ['behind', 1900],
      ['the', 2160],
      ['curve', 2420],
      ['when', 2680],
      ['it', 2940],
      ['comes', 3200],
      ['to', 3460],
      ['claude', 3720],
      ['code', 3980],
      ["don't", 4240],
      ['worry', 4500],
    ],
  },
  {
    en: "Today I'm sharing ten practical tips that will level up your daily workflow.",
    zh: '今天我将分享十个实用技巧，助你全面升级日常工作流。',
    raw: "today i'm sharing ten practical tips that will level up your daily workflow",
    words: [
      ['today', 5470],
      ["i'm", 5730],
      ['sharing', 5990],
      ['ten', 6250],
      ['practical', 6510],
      ['tips', 6770],
      ['that', 7030],
      ['will', 7290],
      ['level', 7550],
      ['up', 7810],
      ['your', 8070],
      ['daily', 8330],
      ['workflow', 8590],
    ],
  },
];

// Blu-ray cinema craft & punctuation edge-case fixture (period strip vs comma / question mark / ellipsis preservation)
const YT_BLURAY_CINEMA_SENTENCES = [
  {
    en: "If you feel like you're behind the curve when it comes to Claude Code, don't worry.",
    zh: '如果你觉得自己在 Claude Code 方面落后于人，别担心。',
    raw: "if you feel like you're behind the curve when it comes to claude code don't worry",
    words: [
      ['if', 600],
      ['you', 860],
      ['feel', 1120],
      ['like', 1380],
      ["you're", 1640],
      ['behind', 1900],
      ['the', 2160],
      ['curve', 2420],
      ['when', 2680],
      ['it', 2940],
      ['comes', 3200],
      ['to', 3460],
      ['claude', 3720],
      ['code', 3980],
      ["don't", 4240],
      ['worry', 4500],
    ],
  },
  {
    en: 'Why do cinema subtitles stay crystal clear, even across bright snow?',
    zh: '为什么蓝光原盘电影字幕即使在纯白雪景下，依然清晰锐利？',
    raw: 'why do cinema subtitles stay crystal clear even across bright snow',
    words: [
      ['why', 5520],
      ['do', 5800],
      ['cinema', 6080],
      ['subtitles', 6400],
      ['stay', 6740],
      ['crystal', 7040],
      ['clear', 7360],
      ['even', 7720],
      ['across', 8020],
      ['bright', 8340],
      ['snow', 8660],
    ],
  },
  {
    en: 'Optical stroke and soft vignette glow protect every glyph...',
    zh: '光学外扩描边与柔和暗角光晕守护着每一笔字重……',
    raw: 'optical stroke and soft vignette glow protect every glyph',
    words: [
      ['optical', 9800],
      ['stroke', 10120],
      ['and', 10420],
      ['soft', 10700],
      ['vignette', 11020],
      ['glow', 11360],
      ['protect', 11680],
      ['every', 12000],
      ['glyph', 12320],
    ],
  },
];

const BILI_DEMO_SENTENCES = [
  {
    en: 'Hello everyone on Bilibili today.',
    zh: '各位 B 站的观众朋友们大家好。',
    raw: 'hello everyone on bilibili',
    from: 0.4,
    to: 3.0,
  },
  {
    en: 'We are testing AI subtitle alignment.',
    zh: '今天我们来测试 AI 字幕对齐效果。',
    raw: 'today we are testing ai subtitle',
    from: 3.1,
    to: 6.2,
  },
  {
    en: 'Even short cues merge into clean lines.',
    zh: '即使是碎片短句也能合并成整洁字幕。',
    raw: 'alignment even short cues merge',
    from: 6.3,
    to: 9.8,
  },
  {
    en: 'Each bilingual line stays easy to read.',
    zh: '每一行双语字幕都清晰易读。',
    raw: 'into clean lines each bilingual line stays easy to read',
    from: 9.9,
    to: 14.5,
  },
];

const X_DEMO_SENTENCES = [
  {
    en: 'Breaking news from our live browser lab.',
    zh: '来自我们浏览器实验室的最新快讯。',
    from: 0.4,
    to: 3.4,
  },
  {
    en: 'SubFlow captures HLS subtitle streams on X.',
    zh: 'SubFlow 可在 X 平台捕获 HLS 字幕流。',
    from: 3.6,
    to: 6.8,
  },
  {
    en: 'Compact pills keep narrow feeds clean.',
    zh: '紧凑胶囊让窄列信息流保持清爽无遮挡。',
    from: 7.0,
    to: 10.4,
  },
  {
    en: 'Every bilingual cue renders in crisp pixels.',
    zh: '每一句双语字幕都以清晰像素精准呈现。',
    from: 10.6,
    to: 14.2,
  },
];

const STUDIO_ASR_SENTENCE = {
  en: 'Welcome back to SubFlow local studio subtitle test.',
  zh: '欢迎来到 SubFlow 本地工作台双语字幕测试。',
};

// Multilingual Live Music Video fixture (/youtube?v=multilang_live):
// - Cue 1: Japanese spoken lyrics ("夜に駆ける静かなメロディ")
// - Cue 2: Korean spaced words + French accented words ("오늘 밤 노래해 français élégant")
// - Cue 3: 2-word phrase ("To speak") right before a 14-second instrumental solo (9.2s -> 24.2s)
// - Cue 4: Post-solo return ("Encore shines tonight")
const YT_MULTILANG_LIVE_SENTENCES = [
  {
    en: '夜に駆ける静かなメロディ',
    zh: '向夜晚奔去的静谧旋律。',
    raw: '夜に駆ける静かなメロディ',
    dDurationMs: 2800,
    words: [
      ['夜に駆ける', 600, false],
      ['静かな', 1450, false],
      ['メロディ', 2250, false],
    ],
  },
  {
    en: '오늘 밤 노래해 français élégant',
    zh: '今夜优雅地用法语歌唱。',
    raw: '오늘 밤 노래해 français élégant',
    dDurationMs: 3900,
    words: [
      ['오늘', 4200, false],
      ['밤', 4750, true],
      ['노래해', 5300, true],
      ['français', 6100, true],
      ['élégant', 6900, true],
    ],
  },
  {
    en: 'To speak',
    zh: '会大声说话。',
    raw: 'to speak',
    // Stretched 14.8s rolling caption window across the 14s instrumental solo (must be clamped by readability!)
    dDurationMs: 14800,
    words: [
      ['to', 9200, false],
      ['speak', 9550, true],
    ],
  },
  {
    en: 'Encore shines tonight',
    zh: '返场舞台今夜闪耀。',
    raw: 'encore shines tonight',
    dDurationMs: 2800,
    words: [
      ['encore', 24200, false],
      ['shines', 24700, true],
      ['tonight', 25200, true],
    ],
  },
];

const ARTICLE_TECH_SENTENCES = [
  {
    en: 'Concurrent Rendering and Optimistic State Architecture in Modern Browsers',
    zh: '现代浏览器中的并发渲染与乐观状态架构',
  },
  {
    en: 'Modern web engines align scheduling semantics with the W3C Spec while calling useOptimistic() to keep interactive transitions instant.',
    zh: '现代 Web 引擎将调度语义与 W3C 规范保持对齐，并通过调用 useOptimistic() 让交互过渡保持瞬时响应。',
  },
  {
    en: 'Frame budget analysis follows the energy latency bound E = mc^2 across asynchronous rendering lanes and priority queues.',
    zh: '帧预算分析在异步渲染通道与优先级队列之间遵循能量延迟边界 E = mc^2。',
  },
  {
    en: 'Deterministic DOM Reconciliation Without Layout Thrashing',
    zh: '消除布局抖动的确定性 DOM 协调机制',
  },
  {
    en: 'By separating read phases from commit mutations, engineers eliminate forced synchronous reflows in complex web applications.',
    zh: '通过将读取阶段与提交变更相分离，工程师可在复杂 Web 应用中彻底消除强制同步重排。',
  },
  {
    en: 'Prefix-cached system prompts lock domain terminology across every batch so technical documentation remains consistent from top to bottom.',
    zh: '前缀缓存系统提示词在每个批次间锁定领域术语，确保技术文档从头到尾保持高度一致。',
  },
];

const THINK_POLLUTION_PREFIX = '<think>Analyzing syntax and clauses for 500 tokens...</think>\n';

// 16 distinct 7-word lowercase technical clauses (each <= 38 chars) repeated across 481 sentences
// -> 481 * 7 = 3,367 unpunctuated words spanning 00:00.1 to 40:00.0 (2,400,000ms).
// At 12:00 (720,000ms), sentence #144 (index 0 below: 718,800..722,580ms) is squarely active!
const LONG_40M_CLAUSES = [
  {
    en: 'We stream live audio frames at scale.',
    raw: 'we stream live audio frames at scale',
    zh: '我们大规模实时传输音频数据帧。',
  },
  {
    en: 'Smart models split each clause on time.',
    raw: 'smart models split each clause on time',
    zh: '智能模型按时间轴精准切分每个分句。',
  },
  {
    en: 'Clean lines help all viewers read fast.',
    raw: 'clean lines help all viewers read fast',
    zh: '整洁字幕帮助所有观众轻松快速阅读。',
  },
  {
    en: 'Pause cues guide our clear line breaks.',
    raw: 'pause cues guide our clear line breaks',
    zh: '停顿线索引导我们完成清晰自然的断句。',
  },
  {
    en: 'Full context keeps all key terms clear.',
    raw: 'full context keeps all key terms clear',
    zh: '完整上下文让所有关键术语保持清晰一致。',
  },
  {
    en: 'Workers run three chunks side by side.',
    raw: 'workers run three chunks side by side',
    zh: '并发工作池同时并行处理三个字幕分片。',
  },
  {
    en: 'Local cache stores tracks on your disk.',
    raw: 'local cache stores tracks on your disk',
    zh: '本地缓存将双语字幕轨持久保存在磁盘。',
  },
  {
    en: 'Seek jumps move active tasks up front.',
    raw: 'seek jumps move active tasks up front',
    zh: '拖动进度条会将当前播放点任务置顶抢占。',
  },
  {
    en: 'Port pings keep active jobs wide awake.',
    raw: 'port pings keep active jobs wide awake',
    zh: '长连接心跳让后台字幕任务始终保持活跃。',
  },
  {
    en: 'Fast guards cut off hung network calls.',
    raw: 'fast guards cut off hung network calls',
    zh: '超时守卫会自动切断挂起的异常网络请求。',
  },
  {
    en: 'Rule mode heals any slow chunk fast.',
    raw: 'rule mode heals any slow chunk fast',
    zh: '规则断句降级机制能瞬间自愈慢速分片。',
  },
  {
    en: 'Think tags stay off all player screens.',
    raw: 'think tags stay off all player screens',
    zh: '推理思考标签绝不会泄漏到播放器画面上。',
  },
  {
    en: 'Word tokens lock each exact time stamp.',
    raw: 'word tokens lock each exact time stamp',
    zh: '词级令牌牢牢锁定每一处精确时间戳。',
  },
  {
    en: 'Shadow dom guards all pixel font sizes.',
    raw: 'shadow dom guards all pixel font sizes',
    zh: 'Shadow DOM 隔离保护所有像素级字号样式。',
  },
  {
    en: 'Term lists lock key names across clips.',
    raw: 'term lists lock key names across clips',
    zh: '术语表在全片范围内锁定领域专有名词。',
  },
  {
    en: 'Dual tracks draw crisp text each frame.',
    raw: 'dual tracks draw crisp text each frame',
    zh: '双语字幕轨在每一帧都渲染出清晰锐利文字。',
  },
];

const WORD_LOOKUP_DICT = {
  welcome: {
    lemma: 'welcome',
    phonetic: '/ˈwel.kəm/',
    pos: 'interj. / v.',
    meaningInContext: '在此处作为节目开场致意，意为「欢迎（回到我们的深度解析）」。',
    generalMeaning: 'interj. 欢迎；v. 欢迎，乐意接纳；adj. 受欢迎的',
    note: '常与 back to 搭配用于技术播客或课程视频开场。',
  },
  subtitle: {
    lemma: 'subtitle',
    phonetic: '/ˈsʌb.taɪ.təl/',
    pos: 'n.',
    meaningInContext: '指视频画面的「字幕轨 / 时间轴双语字幕」（区别于副标题）。',
    generalMeaning: 'n. （电影或视频的）字幕；书籍副标题；v. 给…加字幕',
    note: '本视频核心技术术语，建议加入视频术语表固定译为「字幕」。',
  },
  deep: {
    lemma: 'deep',
    phonetic: '/diːp/',
    pos: 'adj.',
    meaningInContext: '与 dive 构成固定搭配 deep dive，意为「深度的、深入剖析的」。',
    generalMeaning: 'adj. 深的；深入的；深奥的；adv. 深入地',
  },
  dive: {
    lemma: 'dive',
    phonetic: '/daɪv/',
    pos: 'n.',
    meaningInContext: '在 deep dive 中表示「技术深度解析 / 专题深潜」。',
    generalMeaning: 'n. 潜水；跳水；深入探讨；v. 跳水，深入钻研',
  },
  captions: {
    lemma: 'caption',
    phonetic: '/ˈkæp.ʃənz/',
    pos: 'n. (pl.)',
    meaningInContext: '特指平台通过语音识别生成的「同语言隐藏式字幕（CC / 自动字幕）」。',
    generalMeaning: 'n. 字幕；图片说明文字；标题',
  },
  punctuation: {
    lemma: 'punctuation',
    phonetic: '/ˌpʌŋk.tʃuˈeɪ.ʃən/',
    pos: 'n.',
    meaningInContext: '指自动语音识别（ASR）流中普遍缺失的「句号、逗号等断句标点符号」。',
    generalMeaning: 'n. 标点符号；标点法',
  },
  timestamp: {
    lemma: 'timestamp',
    phonetic: '/ˈtaɪm.stæmp/',
    pos: 'n.',
    meaningInContext: '指精确到毫秒的「词级时间戳」，用于 Myers 差分无损对齐。',
    generalMeaning: 'n. 时间戳；时间标记',
  },
  context: {
    lemma: 'context',
    phonetic: '/ˈkɒn.tekst/',
    pos: 'n.',
    meaningInContext: '指前后相邻字幕构成的「完整语义上下文窗口」，消除孤句歧义。',
    generalMeaning: 'n. 上下文；语境；背景环境',
  },
  subflow: {
    lemma: 'SubFlow',
    phonetic: '/ˈsʌb.fləʊ/',
    pos: 'prop. n.',
    meaningInContext: '指「SubFlow AI 字幕」浏览器扩展本身，负责语义断句与双语对齐。',
    generalMeaning: 'prop. n. SubFlow 智能双语字幕引擎',
  },
  français: {
    lemma: 'français',
    phonetic: '/fʁɑ̃.sɛ/',
    pos: 'adj. / n.',
    meaningInContext: '在此处多语返场歌词中表示「法语的、法式优雅演绎（français élégant）」。',
    generalMeaning: 'adj. 法国的，法语的；n. 法语',
    note: '含软音符 ç 的法语核心词汇，完整保留变音符号不分裂。',
  },
  élégant: {
    lemma: 'élégant',
    phonetic: '/e.le.ɡɑ̃/',
    pos: 'adj.',
    meaningInContext: '修饰现场法语返场演唱风格，意为「优雅的、精致动人的」。',
    generalMeaning: 'adj. 优雅的；高雅的；简洁优美的',
  },
  오늘: {
    lemma: '오늘',
    phonetic: '/o.nɯl/',
    pos: 'n. / adv.',
    meaningInContext: '与 밤 构成韩语歌词「오늘 밤（今夜）」，表达现场返场的情感共鸣。',
    generalMeaning: 'n. 今天，今日；adv. 在今天',
  },
  밤: {
    lemma: '밤',
    phonetic: '/pam/',
    pos: 'n.',
    meaningInContext: '在「오늘 밤 노래해（今夜歌唱）」中意为「夜晚、今宵」。',
    generalMeaning: 'n. 夜晚，黑夜',
  },
  노래해: {
    lemma: '노래하다',
    phonetic: '/no.ɾɛ.hɛ/',
    pos: 'v.',
    meaningInContext: '韩语动词「歌唱」的现在时口语/歌词形态，意为「尽情歌唱吧」。',
    generalMeaning: 'v. 唱歌，歌唱，歌颂',
  },
  夜に駆ける: {
    lemma: '夜に駆ける',
    phonetic: 'よるにかける (yoru ni kakeru)',
    pos: 'phrase / title',
    meaningInContext: 'YOASOBI 代表作歌名与核心歌词意象，意为「向夜晚奔去」。',
    generalMeaning: '奔向夜色；在夜空中疾驰',
  },
};

function buildYoutubeJson3Demo123() {
  const flatWords = YT_DEMO_SENTENCES.flatMap((s) => s.words);
  // Intentionally chop across sentence boundaries (3-4 words per event) to mimic awkward YT ASR
  const chunkSizes = [3, 5, 3, 4, 4, 3, 5, 3, 4, 4, 4, 4];
  const events = [
    {
      tStartMs: 0,
      dDurationMs: 60000,
      id: 1,
      wpWinPosId: 1,
      wsWinStyleId: 1,
    },
  ];
  let cursor = 0;
  let chunkIdx = 0;
  while (cursor < flatWords.length) {
    const size = chunkSizes[chunkIdx % chunkSizes.length];
    const slice = flatWords.slice(cursor, cursor + size);
    cursor += size;
    chunkIdx++;
    if (slice.length === 0) continue;

    const tStartMs = slice[0][1];
    const lastWordMs = slice[slice.length - 1][1];
    const segs = slice.map(([word, ms], idx) => ({
      utf8: idx === 0 ? word : ` ${word}`,
      ...(idx > 0 ? { tOffsetMs: ms - tStartMs } : {}),
      acAsrConf: 210 + ((chunkIdx * 13 + idx * 17) % 45),
    }));

    events.push({
      tStartMs,
      dDurationMs: Math.max(3600, lastWordMs - tStartMs + 2800), // overlapping rolling duration
      wWinId: 1,
      segs,
    });

    // Inject authentic rolling-caption newline append event between chunks
    if (cursor < flatWords.length) {
      const nextMs = flatWords[cursor][1];
      events.push({
        tStartMs: Math.max(tStartMs + 10, nextMs - 10),
        wWinId: 1,
        aAppend: 1,
        segs: [{ utf8: '\n' }],
      });
    }
  }
  return { wireMagic: 'pb3', events };
}

function buildYoutubeJson3ClaudeCode() {
  const flatWords = YT_CLAUDE_CODE_SENTENCES.flatMap((s) => s.words);
  // Intentionally split rolling ASR events right between "when it" and "comes to claude code"
  // to mirror real YouTube auto-caption windowing from the user's screenshot!
  const chunkSizes = [4, 6, 6, 5, 8];
  const events = [
    {
      tStartMs: 0,
      dDurationMs: 45000,
      id: 1,
      wpWinPosId: 1,
      wsWinStyleId: 1,
    },
  ];
  let cursor = 0;
  let chunkIdx = 0;
  while (cursor < flatWords.length) {
    const size = chunkSizes[chunkIdx % chunkSizes.length];
    const slice = flatWords.slice(cursor, cursor + size);
    cursor += size;
    chunkIdx++;
    if (slice.length === 0) continue;

    const tStartMs = slice[0][1];
    const lastWordMs = slice[slice.length - 1][1];
    const segs = slice.map(([word, ms], idx) => ({
      utf8: idx === 0 ? word : ` ${word}`,
      ...(idx > 0 ? { tOffsetMs: ms - tStartMs } : {}),
      acAsrConf: 224 + ((chunkIdx * 7 + idx * 11) % 28),
    }));

    events.push({
      tStartMs,
      dDurationMs: Math.max(3400, lastWordMs - tStartMs + 2600),
      wWinId: 1,
      segs,
    });

    if (cursor < flatWords.length) {
      const nextMs = flatWords[cursor][1];
      events.push({
        tStartMs: Math.max(tStartMs + 10, nextMs - 10),
        wWinId: 1,
        aAppend: 1,
        segs: [{ utf8: '\n' }],
      });
    }
  }
  return { wireMagic: 'pb3', events };
}

function buildYoutubeJson3Bluray() {
  const flatWords = YT_BLURAY_CINEMA_SENTENCES.flatMap((s) => s.words);
  const chunkSizes = [4, 6, 6, 5, 6, 4, 5];
  const events = [
    {
      tStartMs: 0,
      dDurationMs: 45000,
      id: 1,
      wpWinPosId: 1,
      wsWinStyleId: 1,
    },
  ];
  let cursor = 0;
  let chunkIdx = 0;
  while (cursor < flatWords.length) {
    const size = chunkSizes[chunkIdx % chunkSizes.length];
    const slice = flatWords.slice(cursor, cursor + size);
    cursor += size;
    chunkIdx++;
    if (slice.length === 0) continue;

    const tStartMs = slice[0][1];
    const lastWordMs = slice[slice.length - 1][1];
    const segs = slice.map(([word, ms], idx) => ({
      utf8: idx === 0 ? word : ` ${word}`,
      ...(idx > 0 ? { tOffsetMs: ms - tStartMs } : {}),
      acAsrConf: 226 + ((chunkIdx * 7 + idx * 11) % 26),
    }));

    events.push({
      tStartMs,
      dDurationMs: Math.max(3200, lastWordMs - tStartMs + 2400),
      wWinId: 1,
      segs,
    });

    if (cursor < flatWords.length) {
      const nextMs = flatWords[cursor][1];
      events.push({
        tStartMs: Math.max(tStartMs + 10, nextMs - 10),
        wWinId: 1,
        aAppend: 1,
        segs: [{ utf8: '\n' }],
      });
    }
  }
  return { wireMagic: 'pb3', events };
}

function buildYoutubeJson3MultilangSparseEn() {
  return {
    wireMagic: 'pb3',
    events: [
      {
        tStartMs: 0,
        dDurationMs: 45000,
        id: 1,
        wpWinPosId: 1,
        wsWinStyleId: 1,
      },
      {
        tStartMs: 500,
        dDurationMs: 3000,
        wWinId: 1,
        segs: [{ utf8: '[Stage Intro] English sparse note only.' }],
      },
      {
        tStartMs: 24500,
        dDurationMs: 3000,
        wWinId: 1,
        segs: [{ utf8: '[Encore] Final applause note.' }],
      },
    ],
  };
}

function buildYoutubeJson3MultilangLive() {
  const events = [
    {
      tStartMs: 0,
      dDurationMs: 45000,
      id: 1,
      wpWinPosId: 1,
      wsWinStyleId: 1,
    },
  ];
  for (let sIdx = 0; sIdx < YT_MULTILANG_LIVE_SENTENCES.length; sIdx++) {
    const item = YT_MULTILANG_LIVE_SENTENCES[sIdx];
    const tStartMs = item.words[0][1];
    const segs = item.words.map(([word, ms, leadSpace], idx) => ({
      utf8: leadSpace ? ` ${word}` : word,
      ...(idx > 0 ? { tOffsetMs: ms - tStartMs } : {}),
      acAsrConf: 232 + ((sIdx * 5 + idx * 7) % 20),
    }));
    events.push({
      tStartMs,
      dDurationMs: item.dDurationMs,
      wWinId: 1,
      segs,
    });
  }
  return { wireMagic: 'pb3', events };
}

function buildYoutubeJson3Long40m() {
  // 481 sentences * 7 words = 3,367 unpunctuated words spanning 00:00.1 (100ms) to 40:00.0 (2,400,000ms).
  // Sentence 0: starts at 100ms (words spaced 250ms -> 100..1600ms, endMs <= 2500ms, 1300ms gap before 3800ms).
  // Sentences 1..479 (k=0..478): start at 3800 + k*5000 (words spaced 380ms -> +0..+2280ms; with MAX_SINGLE_WORD_MS=1500,
  //   last word endMs <= +3780ms, leaving 1220ms >= 1000ms natural acoustic gap before next sentence!).
  //   Specifically for sentence #144 (k=143): 718,800ms .. 722,580ms -> covers 12:00 (720,000ms) right in the middle!
  // Sentence 480 (k=479): starts at 2,398,800ms (words spaced 170ms -> 2,398,800..2,399,820ms, reaching 40:00.0).
  const flatWords = [];
  for (let sIdx = 0; sIdx <= 480; sIdx++) {
    const clause = LONG_40M_CLAUSES[sIdx % LONG_40M_CLAUSES.length];
    const words = clause.raw.split(' ');
    let sentStartMs;
    let stepMs;
    if (sIdx === 0) {
      sentStartMs = 100;
      stepMs = 240;
    } else if (sIdx === 480) {
      sentStartMs = 3800 + 479 * 5000; // 2,398,800ms
      stepMs = 170;
    } else {
      sentStartMs = 3800 + (sIdx - 1) * 5000;
      stepMs = 380;
    }
    for (let wi = 0; wi < words.length; wi++) {
      flatWords.push([words[wi], sentStartMs + wi * stepMs]);
    }
  }

  // Chop unpunctuated words across awkward 3-5 word rolling caption events (mimics real YouTube ASR)
  const chunkSizes = [4, 5, 3, 5, 4, 3, 5, 4];
  const events = [
    {
      tStartMs: 0,
      dDurationMs: 2400000,
      id: 1,
      wpWinPosId: 1,
      wsWinStyleId: 1,
    },
  ];
  let cursor = 0;
  let chunkIdx = 0;
  while (cursor < flatWords.length) {
    const size = chunkSizes[chunkIdx % chunkSizes.length];
    const slice = flatWords.slice(cursor, cursor + size);
    cursor += size;
    chunkIdx++;
    if (slice.length === 0) continue;

    const tStartMs = slice[0][1];
    const lastWordMs = slice[slice.length - 1][1];
    const segs = slice.map(([word, ms], idx) => ({
      utf8: idx === 0 ? word : ` ${word}`,
      ...(idx > 0 ? { tOffsetMs: ms - tStartMs } : {}),
      acAsrConf: 215 + ((chunkIdx * 11 + idx * 19) % 38),
    }));

    const remainingTo40m = Math.max(400, 2400000 - tStartMs);
    events.push({
      tStartMs,
      dDurationMs: Math.min(remainingTo40m, Math.max(2400, lastWordMs - tStartMs + 1600)),
      wWinId: 1,
      segs,
    });

    if (cursor < flatWords.length) {
      const nextMs = flatWords[cursor][1];
      events.push({
        tStartMs: Math.max(tStartMs + 10, nextMs - 10),
        wWinId: 1,
        aAppend: 1,
        segs: [{ utf8: '\n' }],
      });
    }
  }
  return { wireMagic: 'pb3', events, wordCount: flatWords.length };
}

const CACHED_LONG_40M_JSON3 = buildYoutubeJson3Long40m();

function buildBilibiliSubtitleJson() {
  return {
    font_size: 0.4,
    font_color: '#FFFFFF',
    background_alpha: 0.5,
    background_color: '#9C27B0',
    Stroke: 'none',
    type: 'AIsubtitle',
    lang: 'en',
    version: 'v1.6.0.4',
    body: BILI_DEMO_SENTENCES.map((item, idx) => ({
      from: item.from,
      to: item.to,
      sid: idx + 1,
      location: 2,
      content: item.raw,
      music: 0,
    })),
  };
}

function buildSampleVtt() {
  return [
    'WEBVTT',
    '',
    '00:00:00.500 --> 00:00:03.600',
    'Welcome back to our subtitle deep dive.',
    '',
    '00:00:04.100 --> 00:00:07.400',
    'Auto captions often break mid sentence.',
    '',
    '00:00:07.900 --> 00:00:11.200',
    'SubFlow reads every word and timestamp.',
    '',
  ].join('\n');
}

function formatVttTimestamp(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const hh = String(Math.floor(totalMs / 3600000)).padStart(2, '0');
  const mm = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, '0');
  const ss = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, '0');
  const ms = String(totalMs % 1000).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function buildXHlsVtt() {
  const lines = ['WEBVTT', ''];
  X_DEMO_SENTENCES.forEach((item, idx) => {
    lines.push(String(idx + 1));
    lines.push(`${formatVttTimestamp(item.from)} --> ${formatVttTimestamp(item.to)}`);
    lines.push(item.en);
    lines.push('');
  });
  return lines.join('\n');
}

function buildXHlsMasterM3u8() {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",URI="/hls/x-subs.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1850000,RESOLUTION=1280x720,SUBTITLES="subs"',
    '/hls/x-video.m3u8',
    '',
  ].join('\n');
}

function buildXHlsSubsM3u8() {
  return [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:15',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:14.500,',
    '/hls/x-en-seg1.vtt',
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
}

function normalizeKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

const TRANSLATION_DICT = new Map();
for (const item of [
  ...YT_DEMO_SENTENCES,
  ...YT_CLAUDE_CODE_SENTENCES,
  ...YT_BLURAY_CINEMA_SENTENCES,
  ...YT_MULTILANG_LIVE_SENTENCES,
  ...ARTICLE_TECH_SENTENCES,
  ...BILI_DEMO_SENTENCES,
  ...X_DEMO_SENTENCES,
  ...LONG_40M_CLAUSES,
  STUDIO_ASR_SENTENCE,
  { en: 'Hello from Groq Whisper transcription stub.', zh: '来自 Groq Whisper 语音识别桩的测试问候。' },
]) {
  TRANSLATION_DICT.set(normalizeKey(item.en), item.zh);
  if (item.raw) {
    TRANSLATION_DICT.set(normalizeKey(item.raw), item.zh);
  }
}

const LONG_40M_RAW_MARKERS = LONG_40M_CLAUSES.map((c) => c.raw);

function isLong40mPrompt(text) {
  const lower = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');
  return LONG_40M_RAW_MARKERS.some((marker) => lower.includes(marker));
}

function abortableDelay(ms, res) {
  if (!ms || ms <= 0) return Promise.resolve(true);
  if (res?.destroyed || res?.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onClose = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      res?.removeListener?.('close', onClose);
      resolve(!res?.destroyed && !res?.writableEnded);
    }, ms);
    res?.once?.('close', onClose);
  });
}

function translateMaskedWebpageBlock(rawSource) {
  const src = String(rawSource || '');
  // Extract paired <xN>...</xN> wrappers and atomic <vN/> placeholders dynamically
  const wrappers = [];
  for (const m of src.matchAll(/<x(\d+)>([\s\S]*?)<\/x\1>/gi)) {
    wrappers.push({ id: m[1], inner: m[2] });
  }
  const voids = [];
  for (const m of src.matchAll(/<v(\d+)\s*\/>/gi)) {
    voids.push({ id: m[1], tag: `<v${m[1]}/>` });
  }

  if (/modern web engines align scheduling semantics/i.test(src)) {
    const w3cWrap = wrappers.find((w) => /w3c/i.test(w.inner)) || wrappers[0];
    const codeWrap = wrappers.find((w) => /useoptimistic/i.test(w.inner));
    const linkPart = w3cWrap ? `<x${w3cWrap.id}>W3C 规范</x${w3cWrap.id}>` : 'W3C 规范';
    const codePart = voids[0]
      ? voids[0].tag
      : codeWrap
        ? `<x${codeWrap.id}>${codeWrap.inner}</x${codeWrap.id}>`
        : 'useOptimistic()';
    return `现代 Web 引擎将调度语义与 ${linkPart} 保持对齐，并通过调用 ${codePart} 让交互过渡保持瞬时响应。`;
  }

  if (/frame budget analysis follows/i.test(src)) {
    const prioWrap = wrappers.find((w) => /priority/i.test(w.inner)) || wrappers[0];
    const katexWrap = wrappers.find((w) => /mc/i.test(w.inner));
    const prioPart = prioWrap ? `<x${prioWrap.id}>优先级队列</x${prioWrap.id}>` : '优先级队列';
    const mathPart = voids[0]
      ? voids[0].tag
      : katexWrap
        ? `<x${katexWrap.id}>${katexWrap.inner}</x${katexWrap.id}>`
        : 'E = mc^2';
    return `帧预算分析在异步渲染通道与${prioPart}之间遵循能量延迟边界 ${mathPart}。`;
  }

  // Generic tag-preserving translation fallback: translate inner wrapper text & preserve all <vN/>
  let transformed = src.replace(/<x(\d+)>([\s\S]*?)<\/x\1>/gi, (_full, id, inner) => {
    const innerNorm = normalizeKey(inner);
    if (/w3c/.test(innerNorm)) return `<x${id}>W3C 规范</x${id}>`;
    if (/priority\s+queues/.test(innerNorm)) return `<x${id}>优先级队列</x${id}>`;
    return `<x${id}>${inner}</x${id}>`;
  });
  return `精翻译文：${transformed}`;
}

function translateSentence(source) {
  const rawStr = String(source || '');
  if (/<x\d+>|<v\d+\s*\/>/i.test(rawStr)) {
    return translateMaskedWebpageBlock(rawStr);
  }
  const norm = normalizeKey(rawStr);
  if (TRANSLATION_DICT.has(norm)) {
    return TRANSLATION_DICT.get(norm);
  }
  // Fuzzy substring match in case readability post-processor merged or split a line
  for (const [k, zh] of TRANSLATION_DICT.entries()) {
    if (norm && k && (norm.includes(k) || k.includes(norm))) {
      return zh;
    }
  }
  // Fallback ensuring valid CJK output for parseJsonIdMap's untranslated check
  return `中文译文：${rawStr.trim()}`;
}

function segmentTranscriptText(rawTranscript) {
  const cleaned = String(rawTranscript || '').trim();
  const normNoPause = normalizeKey(cleaned.replace(/\s*\/\s*/g, ' '));
  const ytAll = normalizeKey(YT_DEMO_SENTENCES.map((s) => s.en).join(' '));
  if (normNoPause === ytAll) {
    return YT_DEMO_SENTENCES.map((s) => s.en).join('<br>');
  }
  const ytClaudeAll = normalizeKey(YT_CLAUDE_CODE_SENTENCES.map((s) => s.en).join(' '));
  if (normNoPause === ytClaudeAll) {
    return YT_CLAUDE_CODE_SENTENCES.map((s) => s.en).join('<br>');
  }
  const ytBlurayAll = normalizeKey(YT_BLURAY_CINEMA_SENTENCES.map((s) => s.en).join(' '));
  if (normNoPause === ytBlurayAll) {
    return YT_BLURAY_CINEMA_SENTENCES.map((s) => s.en).join('<br>');
  }
  const ytMultilangAll = normalizeKey(YT_MULTILANG_LIVE_SENTENCES.map((s) => s.en).join(' '));
  if (normNoPause === ytMultilangAll) {
    return YT_MULTILANG_LIVE_SENTENCES.map((s) => s.en).join('<br>');
  }
  const biliAll = normalizeKey(BILI_DEMO_SENTENCES.map((s) => s.en).join(' '));
  if (normNoPause === biliAll) {
    return BILI_DEMO_SENTENCES.map((s) => s.en).join('<br>');
  }
  const xAll = normalizeKey(X_DEMO_SENTENCES.map((s) => s.en).join(' '));
  if (normNoPause === xAll) {
    return X_DEMO_SENTENCES.map((s) => s.en).join('<br>');
  }
  const studioNorm = normalizeKey(STUDIO_ASR_SENTENCE.en);
  if (normNoPause === studioNorm) {
    return STUDIO_ASR_SENTENCE.en;
  }

  // Check individual known sentences or partial window
  const matchedKnown = [];
  for (const s of [
    ...YT_DEMO_SENTENCES,
    ...YT_CLAUDE_CODE_SENTENCES,
    ...YT_BLURAY_CINEMA_SENTENCES,
    ...YT_MULTILANG_LIVE_SENTENCES,
    ...BILI_DEMO_SENTENCES,
    ...X_DEMO_SENTENCES,
  ]) {
    const sk = normalizeKey(s.en);
    if (normNoPause.includes(sk)) {
      matchedKnown.push(s);
    }
  }
  if (matchedKnown.length > 0) {
    const joinedMatched = normalizeKey(matchedKnown.map((s) => s.en).join(' '));
    if (joinedMatched === normNoPause) {
      return matchedKnown.map((s) => s.en).join('<br>');
    }
  }

  // Deterministic word-preserving segmentation: split on ` / ` hints or ~6 words (<= 42 chars)
  const segments = cleaned
    .split(/\s+\/\s+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const outLines = [];
  const finalizeLine = (words) => {
    if (words.length === 0) return;
    let line = words.join(' ').trim();
    if (!line) return;
    line = line.charAt(0).toUpperCase() + line.slice(1);
    if (!/[.!?。！？]$/.test(line)) line += '.';
    outLines.push(line);
  };

  for (const seg of segments) {
    const words = seg.split(' ').filter(Boolean);
    let buf = [];
    let len = 0;
    for (const w of words) {
      const nextLen = len === 0 ? w.length : len + 1 + w.length;
      if (buf.length >= 4 && nextLen > 40) {
        finalizeLine(buf);
        buf = [w];
        len = w.length;
      } else {
        buf.push(w);
        len = nextLen;
      }
    }
    finalizeLine(buf);
  }
  return outLines.join('<br>');
}

// ============================================================
// Synthetic Seekable Media, 16kHz 1.8s Sine WAV & Posters
// ============================================================

function createSilentWavBuffer(durationSec = 45, sampleRate = 8000) {
  const numChannels = 1;
  const bitsPerSample = 8; // 8-bit unsigned PCM (silence = 128) -> tiny 360KB for 45s
  const dataSize = durationSec * sampleRate * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  // Subtle inaudible-safe 128 baseline with tiny gentle low-amplitude pulse at 1Hz so it isn't all-zero
  for (let i = 0; i < dataSize; i++) {
    const t = i / sampleRate;
    const wave = Math.round(Math.sin(2 * Math.PI * 220 * t) * 2);
    buf[44 + i] = 128 + wave;
  }
  return buf;
}

/**
 * Pure Node Buffer 44-byte RIFF header + 16-bit signed PCM 16kHz 1.8s sine wave WAV.
 * Amplitude envelope (RMS ~0.28 during 0.08s..1.72s) reliably triggers Web Audio decode + RMS VAD
 * in studio.html -> TRANSCRIBE_AUDIO_BLOB -> RUN_TEXT_PIPELINE!
 */
export function createSpeechSineWavBuffer({
  durationSec = 1.8,
  sampleRate = 16000,
  freqHz = 440,
} = {}) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const totalSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = totalSamples * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  // 44-byte canonical RIFF/WAVE PCM16 header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28); // ByteRate
  buf.writeUInt16LE(numChannels * bytesPerSample, 32); // BlockAlign
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  const leadInSec = 0.08;
  const tailStartSec = Math.max(leadInSec + 0.2, durationSec - 0.08);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let env = 0;
    if (t >= leadInSec && t <= tailStartSec) {
      // Smooth 20ms attack/release + natural 3.5Hz syllable-like amplitude modulation
      const attack = Math.min(1, (t - leadInSec) / 0.02);
      const release = Math.min(1, (tailStartSec - t) / 0.02);
      const syllableMod = 0.78 + 0.22 * Math.sin(2 * Math.PI * 3.5 * t);
      env = attack * release * syllableMod;
    }
    const signal =
      env *
      (0.36 * Math.sin(2 * Math.PI * freqHz * t) +
        0.15 * Math.sin(2 * Math.PI * freqHz * 2 * t));
    const sample = Math.max(-32767, Math.min(32767, Math.round(signal * 32767)));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function createFastSilentWavBuffer(durationSec = 2460, sampleRate = 4000) {
  // Fast C++ memset allocation (< 2ms for 41 minutes @ 4kHz 8-bit mono = 9.84MB)
  // Enables genuine HTML5 <video> seeking to 12:00 (720s) and up to 40:00 (2400s) without clamping!
  const numChannels = 1;
  const bitsPerSample = 8;
  const dataSize = durationSec * sampleRate * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize, 128);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const SILENT_WAV = createSilentWavBuffer(45, 8000);
const LONG_40M_WAV = createFastSilentWavBuffer(2460, 4000);
const SPEECH_SINE_WAV = createSpeechSineWavBuffer({ durationSec: 1.8, sampleRate: 16000, freqHz: 440 });

function getDemoMedia() {
  if (fs.existsSync(WEBM_FIXTURE_PATH)) {
    return { buf: fs.readFileSync(WEBM_FIXTURE_PATH), contentType: 'video/webm', ext: 'webm' };
  }
  return { buf: SILENT_WAV, contentType: 'audio/wav', ext: 'wav' };
}

function sendWithRange(req, res, buf, contentType) {
  setCors(res);
  const total = buf.length;
  const range = req.headers.range;
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      const start = m[1] ? Number.parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
      if (start <= end && start < total) {
        const chunk = buf.subarray(start, end + 1);
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(chunk.length),
        });
        res.end(chunk);
        return;
      }
    }
  }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': String(total),
  });
  res.end(buf);
}

function buildPosterSvg(title, subtitle, accent = '#6366F1', bg1 = '#121726', bg2 = '#0B0D14') {
  const esc = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${bg1}"/>
      <stop offset="55%" stop-color="${bg2}"/>
      <stop offset="100%" stop-color="#171923"/>
    </linearGradient>
    <radialGradient id="glow" cx="30%" cy="35%" r="55%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="960" height="540" fill="url(#bg)"/>
  <rect width="960" height="540" fill="url(#glow)"/>
  <g stroke="rgba(255,255,255,0.06)" stroke-width="1">
    <line x1="0" y1="180" x2="960" y2="180"/>
    <line x1="0" y1="360" x2="960" y2="360"/>
    <line x1="320" y1="0" x2="320" y2="540"/>
    <line x1="640" y1="0" x2="640" y2="540"/>
  </g>
  <rect x="64" y="64" width="132" height="28" rx="14" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.14)"/>
  <text x="130" y="83" fill="#CBD5E1" font-family="system-ui, sans-serif" font-size="12" text-anchor="middle" letter-spacing="1.2">MOCK STREAM</text>
  <text x="64" y="218" fill="#F8FAFC" font-family="system-ui, sans-serif" font-size="34" font-weight="600">${esc(title)}</text>
  <text x="64" y="258" fill="#94A3B8" font-family="system-ui, sans-serif" font-size="18">${esc(subtitle)}</text>
  <g transform="translate(64, 305)" fill="none" stroke="${accent}" stroke-opacity="0.55" stroke-width="2.5" stroke-linecap="round">
    <line x1="0" y1="22" x2="0" y2="34"/>
    <line x1="12" y1="12" x2="12" y2="44"/>
    <line x1="24" y1="2" x2="24" y2="54"/>
    <line x1="36" y1="16" x2="36" y2="40"/>
    <line x1="48" y1="6" x2="48" y2="50"/>
    <line x1="60" y1="20" x2="60" y2="36"/>
    <line x1="72" y1="10" x2="72" y2="46"/>
    <line x1="84" y1="18" x2="84" y2="38"/>
    <line x1="96" y1="4" x2="96" y2="52"/>
    <line x1="108" y1="15" x2="108" y2="41"/>
    <line x1="120" y1="24" x2="120" y2="32"/>
  </g>
</svg>`;
}

function buildBrightSnowPosterSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#CFE4FA"/>
      <stop offset="42%" stop-color="#EAF3FD"/>
      <stop offset="100%" stop-color="#FFFFFF"/>
    </linearGradient>
    <radialGradient id="sun" cx="76%" cy="22%" r="34%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.98"/>
      <stop offset="55%" stop-color="#FFFBEB" stop-opacity="0.72"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="snowSlope" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#F5F9FF"/>
      <stop offset="45%" stop-color="#FAFCFF"/>
      <stop offset="100%" stop-color="#FFFFFF"/>
    </linearGradient>
  </defs>
  <rect width="960" height="540" fill="url(#sky)"/>
  <rect width="960" height="540" fill="url(#sun)"/>
  <!-- Distant sunlit alpine peaks -->
  <polygon points="0,310 175,152 340,295 495,126 690,292 845,168 960,275 960,540 0,540" fill="#E6EFFA"/>
  <polygon points="175,152 248,214 210,224 175,196 132,232" fill="#FFFFFF"/>
  <polygon points="495,126 588,206 534,218 495,182 442,226" fill="#FFFFFF"/>
  <!-- Pure glaring white snowfield covering entire lower 52% subtitle region (y=260..540) -->
  <path d="M0,278 Q240,244 510,274 T960,262 L960,540 L0,540 Z" fill="url(#snowSlope)"/>
  <path d="M0,356 Q310,332 640,362 T960,348 L960,540 L0,540 Z" fill="#FFFFFF"/>
  <path d="M80,418 Q360,398 720,425" fill="none" stroke="#E2EBF5" stroke-width="2"/>
  <path d="M160,468 Q500,448 860,472" fill="none" stroke="#EDF2F9" stroke-width="2"/>
  <rect x="44" y="38" width="248" height="28" rx="14" fill="rgba(15,23,42,0.10)" stroke="rgba(15,23,42,0.16)"/>
  <text x="168" y="57" fill="#334155" font-family="system-ui, sans-serif" font-size="12" font-weight="600" text-anchor="middle" letter-spacing="1.1">4K HDR · ALPINE DAYLIGHT SNOW</text>
</svg>`;
}

function buildBlurayDarkCinemaPosterSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <defs>
    <linearGradient id="cinemaBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#070A12"/>
      <stop offset="52%" stop-color="#0E1422"/>
      <stop offset="100%" stop-color="#06080E"/>
    </linearGradient>
    <radialGradient id="amberRim" cx="68%" cy="34%" r="48%">
      <stop offset="0%" stop-color="#F5C45E" stop-opacity="0.18"/>
      <stop offset="55%" stop-color="#38BDF8" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="960" height="540" fill="url(#cinemaBg)"/>
  <rect width="960" height="540" fill="url(#amberRim)"/>
  <!-- Subtle anamorphic lens streak & night skyline -->
  <ellipse cx="640" cy="186" rx="310" ry="3" fill="#F5C45E" fill-opacity="0.16"/>
  <path d="M0,338 L110,338 L110,276 L168,276 L168,318 L235,318 L235,244 L310,244 L310,328 L412,328 L412,262 L486,262 L486,336 L602,336 L602,228 L684,228 L684,332 L790,332 L790,278 L868,278 L868,342 L960,342 L960,540 L0,540 Z" fill="#080B13"/>
  <rect x="48" y="42" width="256" height="28" rx="14" fill="rgba(245,196,94,0.10)" stroke="rgba(245,196,94,0.28)"/>
  <text x="176" y="61" fill="#F5C45E" font-family="system-ui, sans-serif" font-size="12" font-weight="600" text-anchor="middle" letter-spacing="1.2">BLU-RAY 4K MASTER · DARK CINEMA</text>
  <text x="48" y="158" fill="rgba(248,250,252,0.86)" font-family="system-ui, sans-serif" font-size="28" font-weight="600">Cinema Optical Stroke &amp; Classic Gold Typography</text>
  <text x="48" y="192" fill="rgba(148,163,184,0.78)" font-family="system-ui, sans-serif" font-size="15">Borderless PGS / ASS Craft · Paint-Order Outer Stroke · Trailing Period Stripped</text>
</svg>`;
}

function buildLiveConcertPosterSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <defs>
    <linearGradient id="stageBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1E0E08"/>
      <stop offset="48%" stop-color="#36180B"/>
      <stop offset="100%" stop-color="#0C0706"/>
    </linearGradient>
    <radialGradient id="amberSpot" cx="54%" cy="38%" r="52%">
      <stop offset="0%" stop-color="#FFB74D" stop-opacity="0.46"/>
      <stop offset="48%" stop-color="#F97316" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="backFlare" cx="38%" cy="76%" r="36%">
      <stop offset="0%" stop-color="#FFF3E0" stop-opacity="0.52"/>
      <stop offset="55%" stop-color="#FB923C" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="960" height="540" fill="url(#stageBg)"/>
  <rect width="960" height="540" fill="url(#amberSpot)"/>
  <rect width="960" height="540" fill="url(#backFlare)"/>
  <ellipse cx="520" cy="210" rx="340" ry="4" fill="#FDBA74" fill-opacity="0.22"/>
  <rect x="48" y="42" width="312" height="28" rx="14" fill="rgba(251,146,60,0.16)" stroke="rgba(253,186,116,0.34)"/>
  <text x="204" y="61" fill="#FED7AA" font-family="system-ui, sans-serif" font-size="12" font-weight="600" text-anchor="middle" letter-spacing="1.1">OFFICIAL LIVE MV · JA / KO / FR ENCORE</text>
  <text x="48" y="154" fill="rgba(255,247,237,0.92)" font-family="system-ui, sans-serif" font-size="30" font-weight="700">YOASOBI 夜に駆ける · Multilingual Encore</text>
  <text x="48" y="190" fill="rgba(254,215,170,0.82)" font-family="system-ui, sans-serif" font-size="16">한국어 &amp; Français Live Stage · AI 专家: 智能选择 (音乐歌词)</text>
</svg>`;
}

// ============================================================
// HTML Mock Pages (Zero innerHTML — Trusted Types safe!)
// ============================================================

function makeYoutubePlayerResponse(origin, videoId) {
  if (videoId === 'demo456') {
    return {
      videoDetails: {
        videoId: 'demo456',
        title: 'Silent Architecture Walkthrough (No Captions)',
        lengthSeconds: '45',
        author: 'Systems Engineering Lab',
        shortDescription: 'Second video without native captions for SPA navigation verification.',
        isLiveContent: false,
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [],
        },
      },
    };
  }
  if (videoId === 'multilang_live') {
    return {
      videoDetails: {
        videoId: 'multilang_live',
        title: 'YOASOBI 夜に駆ける Official Live MV / 한국어 & Français Encore',
        lengthSeconds: '45',
        author: 'YOASOBI Official Live Channel',
        shortDescription:
          'Official Live MV encore featuring 夜に駆ける Japanese vocals, Korean spaced lyrics, Français acoustic bridge, and a 14-second instrumental solo.',
        isLiveContent: false,
      },
      microformat: {
        playerMicroformatRenderer: {
          defaultAudioLanguage: 'ja',
          category: 'Music',
        },
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              // Uploaded sparse English stage-notes track (manual) — must NOT beat spoken ja track!
              baseUrl: `${origin}/api/timedtext?v=multilang_live&fmt=json3&lang=en`,
              name: { simpleText: 'English (Sparse Stage Notes)' },
              vssId: '.en',
              languageCode: 'en',
              isTranslatable: true,
            },
            {
              // True spoken Japanese/multilingual ASR track (a.ja)
              baseUrl: `${origin}/api/timedtext?v=multilang_live&fmt=json3&lang=ja&kind=asr`,
              name: { simpleText: 'Japanese (auto-generated)' },
              vssId: 'a.ja',
              languageCode: 'ja',
              kind: 'asr',
              isTranslatable: true,
            },
          ],
        },
      },
    };
  }
  if (videoId === 'bluray') {
    return {
      videoDetails: {
        videoId: 'bluray',
        title: 'Blu-ray 4K Mastering Craft: Optical Stroke, Classic Gold & Snowfield Legibility',
        lengthSeconds: '45',
        author: 'Cinema Mastering Lab',
        shortDescription:
          'Blu-ray PGS/ASS optical subtitle craft verification across dark anamorphic cinema and glaring white alpine snow.',
        isLiveContent: false,
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: `${origin}/api/timedtext?v=bluray&fmt=json3&lang=en`,
              name: { simpleText: 'English (auto-generated)' },
              vssId: 'a.en',
              languageCode: 'en',
              kind: 'asr',
              isTranslatable: true,
            },
          ],
        },
      },
    };
  }
  if (videoId === 'claudecode') {
    return {
      videoDetails: {
        videoId: 'claudecode',
        title: '10 Practical Claude Code Tips to Level Up Your Daily Workflow',
        lengthSeconds: '45',
        author: 'AI Coding Lab',
        shortDescription:
          'Authentic spoken long-clause YouTube ASR stream with ~650ms inter-sentence pause and ~260ms word spacing.',
        isLiveContent: false,
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: `${origin}/api/timedtext?v=claudecode&fmt=json3&lang=en`,
              name: { simpleText: 'English (auto-generated)' },
              vssId: 'a.en',
              languageCode: 'en',
              kind: 'asr',
              isTranslatable: true,
            },
          ],
        },
      },
    };
  }
  if (videoId === 'long40m' || videoId === 'chaos40m') {
    const title =
      videoId === 'chaos40m'
        ? 'Chaos Resilience Lecture: MV3 Keepalive & Hung Chunk Self-Healing (40:00)'
        : 'Deep Systems Lecture: 40-Minute Streaming AI Subtitles Under Reasoning Latency';
    return {
      videoDetails: {
        videoId,
        title,
        lengthSeconds: '2400',
        author: 'Systems Engineering Lab',
        shortDescription:
          'Full 40-minute (3,367-word) unpunctuated ASR lecture for mid-video 12:00 first-screen latency, <think> reasoning tag stripping, and single-chunk timeout recovery.',
        isLiveContent: false,
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: `${origin}/api/timedtext?v=${videoId}&fmt=json3&lang=en`,
              name: { simpleText: 'English (auto-generated)' },
              vssId: 'a.en',
              languageCode: 'en',
              kind: 'asr',
              isTranslatable: true,
            },
          ],
        },
      },
    };
  }
  return {
    videoDetails: {
      videoId: 'demo123',
      title: 'How Modern Browsers Stream and Segment AI Subtitles',
      lengthSeconds: '45',
      author: 'Systems Engineering Lab',
      shortDescription:
        'A concise technical overview of real-time speech recognition, Myers diff alignment, and context-aware bilingual subtitle translation.',
      isLiveContent: false,
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            // Intentionally omit &kind=asr in baseUrl so main-bridge snapshot ordering (P3 fix) is verified!
            baseUrl: `${origin}/api/timedtext?v=demo123&fmt=json3&lang=en`,
            name: { simpleText: 'English (auto-generated)' },
            vssId: 'a.en',
            languageCode: 'en',
            kind: 'asr',
            isTranslatable: true,
          },
        ],
      },
    },
  };
}

function renderYoutubeHtml(origin, videoId, scene = '') {
  const allowedVids = new Set([
    'demo123',
    'demo456',
    'long40m',
    'chaos40m',
    'claudecode',
    'bluray',
    'multilang_live',
  ]);
  const safeVid = allowedVids.has(videoId) ? videoId : 'demo123';
  const isLong40m = safeVid === 'long40m' || safeVid === 'chaos40m';
  const isSnowScene = scene === 'snow' || scene === 'bright';
  const initialResp = makeYoutubePlayerResponse(origin, safeVid);
  const demo456Resp = makeYoutubePlayerResponse(origin, 'demo456');
  const demo123Resp = makeYoutubePlayerResponse(origin, 'demo123');
  const long40mResp = makeYoutubePlayerResponse(origin, 'long40m');
  const chaos40mResp = makeYoutubePlayerResponse(origin, 'chaos40m');
  const claudecodeResp = makeYoutubePlayerResponse(origin, 'claudecode');
  const blurayResp = makeYoutubePlayerResponse(origin, 'bluray');
  const multilangResp = makeYoutubePlayerResponse(origin, 'multilang_live');
  const mediaUrl = isLong40m ? '/media/long40m.wav' : '/media/demo';
  const posterUrl = isSnowScene
    ? '/media/poster-yt-bluray-snow.svg'
    : isLong40m
      ? '/media/poster-yt-long40m.svg'
      : safeVid === 'multilang_live'
        ? '/media/poster-yt-music-live.svg'
        : safeVid === 'bluray'
          ? '/media/poster-yt-bluray-dark.svg'
          : safeVid === 'claudecode'
            ? '/media/poster-yt-claude.svg'
            : '/media/poster-yt.svg';
  const videoBgColor = isSnowScene ? '#f8fbff' : '#0b0d14';
  const chromeGradient = isSnowScene
    ? 'linear-gradient(transparent, rgba(15, 23, 42, 0.22))'
    : 'linear-gradient(transparent, rgba(0, 0, 0, 0.82))';
  const defaultDurationSec = isLong40m ? 2400 : 45;
  const initialTimeDisplay = isLong40m ? '0:00 / 40:00' : '0:00 / 0:45';
  const initialNativeCap =
    safeVid === 'demo456'
      ? ''
      : safeVid === 'multilang_live'
        ? '夜に駆ける静かなメロディ'
        : isLong40m
          ? 'we stream live audio frames'
          : safeVid === 'claudecode' || safeVid === 'bluray'
            ? "like you're behind the curve when it"
            : 'welcome back to';

  return `<!doctype html>
<html lang="en" data-subflow-mock-platform="youtube">
<head>
  <meta charset="utf-8" />
  <title>${initialResp.videoDetails.title} - YouTube Mock</title>
  <style>
    html { font-size: 10px; background: #0f0f0f; color: #f1f1f1; font-family: Roboto, Arial, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 36px; font-size: 1.4rem; }
    ytd-app {
      display: block;
      position: relative;
      width: 100%;
      min-height: 4200px;
    }
    ytd-app:fullscreen,
    ytd-app:-webkit-full-screen {
      background: #0f0f0f;
      overflow-y: auto;
      overflow-x: hidden;
    }
    ytd-watch-flexy {
      display: block;
      position: relative;
      z-index: 2020;
    }
    .yt-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
    .yt-brand { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #fff; }
    .yt-badge { font-size: 12px; color: #aaa; margin-left: 8px; font-weight: 400; }
    .yt-layout { display: flex; gap: 24px; align-items: flex-start; }
    .yt-primary { width: 960px; flex-shrink: 0; }
    #movie_player {
      position: relative;
      width: 960px;
      height: 540px;
      background: #000;
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.55);
    }
    #movie_player .html5-video-container {
      position: relative;
      width: 100%;
      height: 100%;
    }
    #movie_player .html5-video-container:fullscreen,
    #movie_player .html5-video-container:-webkit-full-screen {
      width: 100vw;
      height: 100vh;
      background: #000;
    }
    #movie_player video.html5-main-video {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: cover;
      background: ${videoBgColor} url("${posterUrl}") center / cover no-repeat;
    }
    ytd-app:fullscreen .yt-header,
    ytd-app:-webkit-full-screen .yt-header {
      display: none;
    }
    ytd-app:fullscreen .yt-layout,
    ytd-app:-webkit-full-screen .yt-layout {
      display: block;
    }
    ytd-app:fullscreen .yt-primary,
    ytd-app:-webkit-full-screen .yt-primary {
      width: 100%;
    }
    ytd-app:fullscreen ytd-watch-flexy,
    ytd-app:-webkit-full-screen ytd-watch-flexy {
      position: relative;
      z-index: 2020;
      width: 100vw;
      height: 100vh;
      background: #000;
    }
    ytd-app:fullscreen #movie_player,
    ytd-app:-webkit-full-screen #movie_player {
      width: 100vw;
      height: 100vh;
      border-radius: 0;
      box-shadow: none;
    }
    ytd-app:fullscreen .yt-meta,
    ytd-app:-webkit-full-screen .yt-meta,
    ytd-app:fullscreen .yt-comments-section,
    ytd-app:-webkit-full-screen .yt-comments-section {
      padding-left: 36px;
      padding-right: 36px;
    }
    .yt-comments-section {
      margin-top: 28px;
      min-height: 4200px;
      padding-top: 18px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      color: #888;
      font-size: 13px;
    }
    .ytp-caption-window-container {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 62px;
      display: flex;
      justify-content: center;
      pointer-events: none;
      z-index: 15;
    }
    .ytp-caption-segment {
      background: rgba(8, 8, 8, 0.8);
      color: #fff;
      font-size: 18px;
      padding: 4px 10px;
      border-radius: 3px;
    }
    .ytp-chrome-bottom {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 48px;
      padding: 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: ${chromeGradient};
      z-index: 20;
    }
    .ytp-left-controls, .ytp-right-controls {
      display: flex;
      align-items: center;
      height: 100%;
      gap: 4px;
    }
    .ytp-button {
      width: 40px;
      height: 40px;
      border: 0;
      background: transparent;
      color: #fff;
      font-size: 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 4px;
    }
    .ytp-button:hover { background: rgba(255, 255, 255, 0.12); }
    .ytp-time-display { font-size: 12px; color: #ddd; margin-left: 6px; font-variant-numeric: tabular-nums; }
    .yt-meta { margin-top: 14px; }
    h1#video-title { margin: 0 0 8px 0; font-size: 20px; font-weight: 600; color: #f1f1f1; }
    .yt-channel { font-size: 13px; color: #aaa; margin-bottom: 14px; }
    .yt-toolbar { display: flex; gap: 10px; flex-wrap: wrap; }
    .yt-btn {
      padding: 8px 14px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: #222;
      color: #f1f1f1;
      font-size: 13px;
      cursor: pointer;
    }
    .yt-btn:hover { background: #303030; }
    .yt-secondary { width: 380px; }
    .yt-card {
      background: #181818;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 10px;
      padding: 12px;
      margin-bottom: 12px;
      font-size: 13px;
      color: #aaa;
    }
    .yt-card strong { color: #f1f1f1; display: block; margin-bottom: 4px; }
  </style>
  <script>
    window.ytInitialPlayerResponse = ${JSON.stringify(initialResp)};
    window.__MOCK_YT_RESPONSES = {
      demo123: ${JSON.stringify(demo123Resp)},
      demo456: ${JSON.stringify(demo456Resp)},
      long40m: ${JSON.stringify(long40mResp)},
      chaos40m: ${JSON.stringify(chaos40mResp)},
      claudecode: ${JSON.stringify(claudecodeResp)},
      bluray: ${JSON.stringify(blurayResp)},
      multilang_live: ${JSON.stringify(multilangResp)}
    };
  </script>
</head>
<body>
  <ytd-app id="ytd-app">
    <header class="yt-header">
      <div><span class="yt-brand">YouTube</span><span class="yt-badge">E2E Mock · Trusted Types + html 10px</span></div>
      <div id="mock-status" style="font-size:12px;color:#888;">ready</div>
    </header>
    <main class="yt-layout">
      <section class="yt-primary">
        <ytd-watch-flexy id="ytd-watch-flexy">
          <div id="movie_player" class="html5-video-player playing-mode">
            <div class="html5-video-container" id="yt-inner-fs-stage">
              <video
                id="yt-video"
                class="video-stream html5-main-video"
                src="${mediaUrl}"
                poster="${posterUrl}"
                muted
                playsinline
                preload="auto"
              ></video>
            </div>
            <div class="ytp-caption-window-container" id="ytp-caption-window-container">
              <span class="ytp-caption-segment" id="native-caption-text">${initialNativeCap}</span>
            </div>
            <div class="ytp-chrome-bottom">
              <div class="ytp-left-controls">
                <button type="button" class="ytp-button ytp-play-button" id="yt-play-btn" title="Play">▶</button>
                <span class="ytp-time-display" id="yt-time-display">${initialTimeDisplay}</span>
              </div>
              <div class="ytp-right-controls">
                <button type="button" class="ytp-button ytp-subtitles-button" title="Subtitles">CC</button>
                <button type="button" class="ytp-button ytp-settings-button" title="Settings">⚙</button>
                <button type="button" class="ytp-button ytp-fullscreen-button" id="ytp-btn-fullscreen" title="Fullscreen">⛶</button>
              </div>
            </div>
          </div>
        </ytd-watch-flexy>
        <div class="yt-meta">
          <h1 id="video-title" class="ytd-watch-metadata">${initialResp.videoDetails.title}</h1>
          <div class="yt-channel">Systems Engineering Lab · 12K views</div>
          <div class="yt-toolbar">
            <button type="button" class="yt-btn" id="btn-fetch-timedtext">Fetch Timedtext (json3)</button>
            <button type="button" class="yt-btn" id="btn-spa-next">SPA Navigate → demo456 (No Captions)</button>
            <button type="button" class="yt-btn" id="btn-spa-prev">SPA Navigate ← demo123</button>
            <button type="button" class="yt-btn" id="btn-spa-stale-async">SPA Navigate → bluray (Stale ytInitial + Async Player)</button>
            <button type="button" class="yt-btn" id="btn-toggle-autohide">Toggle Autohide</button>
            <button type="button" class="yt-btn" id="btn-yt-fullscreen">YT App Fullscreen (ytd-app)</button>
            <button type="button" class="yt-btn" id="btn-inner-fullscreen">Inner Child Fullscreen</button>
            <button type="button" class="yt-btn" id="btn-video-fullscreen">Bare Video Fullscreen</button>
            <button type="button" class="yt-btn" id="btn-exit-fullscreen">Exit Fullscreen</button>
          </div>
        </div>
        <div id="yt-comments-section" class="yt-comments-section">
          <strong style="color:#f1f1f1;display:block;margin-bottom:8px;">Comments · 1,284</strong>
          <div>Long scrollable comments placeholder (min-height: 4200px) inside &lt;ytd-app&gt; reproducing authentic YouTube fullscreen scroll &amp; Top-Layer z-index: 2020 topology.</div>
        </div>
      </section>
      <aside class="yt-secondary">
        <div class="yt-card"><strong>Up Next · demo456</strong>Silent Architecture Walkthrough (No Captions)</div>
        <div class="yt-card"><strong>Environment Checks</strong>CSP require-trusted-types-for 'script' enabled.<br/>Root html font-size forced to 10px.</div>
      </aside>
    </main>
  </ytd-app>
  <script>
    (function () {
      var video = document.getElementById('yt-video');
      var timeEl = document.getElementById('yt-time-display');
      var titleEl = document.getElementById('video-title');
      var nativeCap = document.getElementById('native-caption-text');
      var capWrap = document.getElementById('ytp-caption-window-container');
      var statusEl = document.getElementById('mock-status');
      var player = document.getElementById('movie_player');
      var playBtn = document.getElementById('yt-play-btn');
      var currentVid = ${JSON.stringify(safeVid)};

      var defaultDur = ${defaultDurationSec};
      function fmt(sec) {
        var s = Math.max(0, Math.floor(sec || 0));
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
      }
      function dispTotal() {
        var d = video.duration;
        if (!d || !isFinite(d)) return defaultDur;
        return defaultDur === 2400 ? 2400 : d;
      }
      video.addEventListener('timeupdate', function () {
        timeEl.textContent = fmt(video.currentTime) + ' / ' + fmt(dispTotal());
      });
      video.addEventListener('loadedmetadata', function () {
        timeEl.textContent = fmt(video.currentTime) + ' / ' + fmt(dispTotal());
      });
      playBtn.addEventListener('click', function () {
        if (video.paused) {
          video.play().catch(function () {});
          playBtn.textContent = '⏸';
        } else {
          video.pause();
          playBtn.textContent = '▶';
        }
      });

      function triggerTimedtextFetch(vid) {
        if (vid === 'demo456') return;
        fetch('/api/timedtext?v=' + encodeURIComponent(vid) + '&fmt=json3&lang=en')
          .then(function (r) { return r.json(); })
          .then(function (data) {
            statusEl.textContent = 'timedtext fetched (' + (data.events ? data.events.length : 0) + ' events)';
          })
          .catch(function (err) {
            statusEl.textContent = 'timedtext error: ' + err.message;
          });
      }

      document.getElementById('btn-fetch-timedtext').addEventListener('click', function () {
        triggerTimedtextFetch(currentVid);
      });

      function spaNavigate(nextVid) {
        currentVid = nextVid;
        var resp = window.__MOCK_YT_RESPONSES[nextVid];
        window.dispatchEvent(new CustomEvent('yt-navigate-start', { detail: { videoId: nextVid } }));
        document.dispatchEvent(new CustomEvent('yt-navigate-start', { detail: { videoId: nextVid } }));
        window.ytInitialPlayerResponse = resp;
        history.pushState({ videoId: nextVid }, '', '/youtube?v=' + nextVid);
        document.title = resp.videoDetails.title + ' - YouTube Mock';
        titleEl.textContent = resp.videoDetails.title;
        nativeCap.textContent = nextVid === 'demo123' ? 'welcome back to' : '';
        capWrap.style.display = nextVid === 'demo123' ? '' : 'none';
        try { video.currentTime = 0; } catch (e) {}
        window.dispatchEvent(new CustomEvent('yt-page-data-updated', { detail: { videoId: nextVid } }));
        document.dispatchEvent(new CustomEvent('yt-page-data-updated', { detail: { videoId: nextVid } }));
        window.dispatchEvent(new CustomEvent('yt-navigate-finish', { detail: { videoId: nextVid } }));
        document.dispatchEvent(new CustomEvent('yt-navigate-finish', { detail: { videoId: nextVid } }));
        statusEl.textContent = 'spa -> ' + nextVid;
      }

      document.getElementById('btn-spa-next').addEventListener('click', function () { spaNavigate('demo456'); });
      document.getElementById('btn-spa-prev').addEventListener('click', function () { spaNavigate('demo123'); });
      document.getElementById('btn-spa-stale-async').addEventListener('click', function () {
        // Real YouTube SPA behavior: window.ytInitialPlayerResponse stays stale on previous video,
        // while #movie_player.getPlayerResponse() hydrates asynchronously after yt-navigate-finish on document.
        var prevResp = window.ytInitialPlayerResponse;
        var nextVid = 'bluray';
        var nextResp = window.__MOCK_YT_RESPONSES[nextVid];
        currentVid = nextVid;
        player.getPlayerResponse = function () { return prevResp; };
        history.pushState({ videoId: nextVid }, '', '/youtube?v=' + nextVid);
        document.title = nextResp.videoDetails.title + ' - YouTube Mock';
        titleEl.textContent = nextResp.videoDetails.title;
        try { video.currentTime = 0; } catch (e) {}
        document.dispatchEvent(new CustomEvent('yt-navigate-finish', { detail: { videoId: nextVid } }));
        statusEl.textContent = 'spa-stale -> ' + nextVid + ' (hydrating...)';
        setTimeout(function () {
          player.getPlayerResponse = function () { return nextResp; };
          document.dispatchEvent(new CustomEvent('yt-page-data-updated', { detail: { videoId: nextVid } }));
          statusEl.textContent = 'spa-stale -> ' + nextVid + ' (hydrated)';
        }, 350);
      });
      document.getElementById('btn-toggle-autohide').addEventListener('click', function () {
        player.classList.toggle('ytp-autohide');
      });

      var ytdApp = document.querySelector('ytd-app');
      var watchFlexy = document.querySelector('ytd-watch-flexy');
      var innerStage = document.getElementById('yt-inner-fs-stage');

      document.addEventListener('fullscreenchange', function () {
        var fsEl = document.fullscreenElement;
        if (watchFlexy) {
          if (fsEl === ytdApp) watchFlexy.setAttribute('fullscreen', '');
          else watchFlexy.removeAttribute('fullscreen');
        }
        if (fsEl) {
          player.classList.add('ytp-fullscreen');
        } else {
          player.classList.remove('ytp-fullscreen');
        }
      });

      document.getElementById('btn-yt-fullscreen').addEventListener('click', function () {
        if (ytdApp && ytdApp.requestFullscreen) ytdApp.requestFullscreen();
      });
      document.getElementById('ytp-btn-fullscreen').addEventListener('click', function () {
        if (document.fullscreenElement) document.exitFullscreen();
        else if (ytdApp && ytdApp.requestFullscreen) ytdApp.requestFullscreen();
      });
      document.getElementById('btn-inner-fullscreen').addEventListener('click', function () {
        if (innerStage && innerStage.requestFullscreen) innerStage.requestFullscreen();
      });
      document.getElementById('btn-video-fullscreen').addEventListener('click', function () {
        if (video && video.requestFullscreen) video.requestFullscreen();
      });
      document.getElementById('btn-exit-fullscreen').addEventListener('click', function () {
        if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
      });

      // Trigger an initial timedtext fetch after MAIN world bridge hooks fetch
      // (skip for demo456 which has no captions, and skip hardcoded lang=en for multilang_live so SubFlow's selectBestCaptionTrack arbitrates en vs ja!)
      setTimeout(function () {
        if (currentVid !== 'demo456' && currentVid !== 'multilang_live') {
          triggerTimedtextFetch(currentVid);
        }
      }, 200);
    })();
  </script>
</body>
</html>`;
}

function renderBilibiliHtml(bvid, page, ssrListOnly = false) {
  const safeBvid = bvid || 'BV1demo';
  const safeP = Number.parseInt(String(page || '1'), 10) || 1;
  const cid = safeP === 1 ? 20001 : 20000 + safeP;
  const initialState = {
    bvid: safeBvid,
    aid: 10001,
    p: safeP,
    cid,
    videoData: {
      bvid: safeBvid,
      aid: 10001,
      cid,
      title: 'Bilibili AI Subtitle Demo: Diff Alignment Explained',
      duration: 45,
      owner: { name: 'SubFlow Tech' },
      pages: [{ page: safeP, cid, part: `Part ${safeP}` }],
      ...(ssrListOnly
        ? {
            subtitle: {
              allow_submit: false,
              list: [
                {
                  id: 99001,
                  id_str: '99001',
                  lan: 'en-US',
                  lan_doc: '英语',
                  subtitle_url: '/bfs/subtitle/manual-ssr.json',
                  type: 0,
                },
              ],
            },
          }
        : {}),
    },
  };

  return `<!doctype html>
<html lang="zh-CN" data-subflow-mock-platform="bilibili">
<head>
  <meta charset="utf-8" />
  <title>${initialState.videoData.title} _哔哩哔哩 Mock</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 36px; background: #101218; color: #f1f2f3; font-family: "Microsoft YaHei", system-ui, sans-serif; }
    h1.video-title { font-size: 20px; margin: 0 0 14px 0; font-weight: 600; }
    .bpx-player-container {
      position: relative;
      width: 960px;
      height: 540px;
      background: #000;
      border-radius: 10px;
      overflow: hidden;
      box-shadow: 0 12px 32px rgba(0,0,0,0.5);
    }
    .bpx-player-container:fullscreen,
    .bpx-player-container:-webkit-full-screen {
      width: 100vw;
      height: 100vh;
      border-radius: 0;
      box-shadow: none;
    }
    .bpx-player-video-area {
      position: relative;
      z-index: 68;
      width: 100%;
      height: 100%;
      background: #000;
    }
    .bpx-player-video-area video {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: cover;
    }
    .bpx-player-subtitle-wrap {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 58px;
      display: flex;
      justify-content: center;
      pointer-events: none;
      z-index: 15;
    }
    .bpx-player-subtitle-panel-text {
      background: rgba(0,0,0,0.72);
      color: #fff;
      font-size: 17px;
      padding: 4px 10px;
      border-radius: 4px;
    }
    .bpx-player-control-wrap {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 46px;
      background: linear-gradient(transparent, rgba(0,0,0,0.8));
      display: flex;
      align-items: center;
      padding: 0 14px;
      z-index: 20;
    }
    .bpx-player-control-bottom {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .bpx-player-control-bottom-left, .bpx-player-control-bottom-right {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .bpx-ctrl {
      border: 0;
      background: transparent;
      color: #fff;
      font-size: 13px;
      cursor: pointer;
      padding: 6px 8px;
      border-radius: 4px;
    }
    .bpx-ctrl:hover { background: rgba(255,255,255,0.12); }
    #bili-status { margin-top: 12px; font-size: 12px; color: #9499a0; }
  </style>
  <script>
    window.__INITIAL_STATE__ = ${JSON.stringify(initialState)};
    window.cid = ${cid};
    window.bvid = ${JSON.stringify(safeBvid)};
  </script>
</head>
<body>
  <h1 class="video-title">${initialState.videoData.title}</h1>
  <div class="bpx-player-container" data-screen="normal">
    <div class="bpx-player-video-area">
      <video id="bili-video" src="/media/demo" poster="/media/poster-bili.svg" muted playsinline preload="auto"></video>
      <div class="bpx-player-subtitle-wrap">
        <span class="bpx-player-subtitle-panel-text">hello everyone on bilibili</span>
      </div>
      <div class="bpx-player-control-wrap">
        <div class="bpx-player-control-bottom">
          <div class="bpx-player-control-bottom-left">
            <button type="button" class="bpx-ctrl" id="bili-play-btn">▶</button>
            <span style="font-size:12px;color:#ddd;">00:00 / 00:45</span>
          </div>
          <div class="bpx-player-control-bottom-right">
            <button type="button" class="bpx-ctrl">字幕</button>
            <button type="button" class="bpx-ctrl">1080P</button>
            <button type="button" class="bpx-ctrl" id="bili-fs-btn">⛶</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;">
    <button type="button" id="btn-bili-fullscreen" style="padding:7px 14px;border-radius:999px;border:1px solid rgba(255,255,255,0.18);background:#1f2430;color:#f1f2f3;font-size:13px;cursor:pointer;">Bilibili Ancestor Fullscreen (.bpx-player-container)</button>
    <button type="button" id="btn-bili-video-fullscreen" style="padding:7px 14px;border-radius:999px;border:1px solid rgba(255,255,255,0.18);background:#1f2430;color:#f1f2f3;font-size:13px;cursor:pointer;">Bare Video Fullscreen</button>
    <button type="button" id="btn-bili-exit-fullscreen" style="padding:7px 14px;border-radius:999px;border:1px solid rgba(255,255,255,0.18);background:#1f2430;color:#f1f2f3;font-size:13px;cursor:pointer;">Exit Fullscreen</button>
  </div>
  <div id="bili-status">loading player info...</div>
  <script>
    (function () {
      var statusEl = document.getElementById('bili-status');
      var video = document.getElementById('bili-video');
      var bpxContainer = document.querySelector('.bpx-player-container');
      document.getElementById('bili-play-btn').addEventListener('click', function () {
        if (video.paused) video.play().catch(function () {});
        else video.pause();
      });
      document.addEventListener('fullscreenchange', function () {
        if (bpxContainer) {
          bpxContainer.setAttribute('data-screen', document.fullscreenElement === bpxContainer ? 'full' : 'normal');
        }
      });
      document.getElementById('bili-fs-btn').addEventListener('click', function () {
        if (document.fullscreenElement) document.exitFullscreen();
        else if (bpxContainer && bpxContainer.requestFullscreen) bpxContainer.requestFullscreen();
      });
      document.getElementById('btn-bili-fullscreen').addEventListener('click', function () {
        if (bpxContainer && bpxContainer.requestFullscreen) bpxContainer.requestFullscreen();
      });
      document.getElementById('btn-bili-video-fullscreen').addEventListener('click', function () {
        if (video && video.requestFullscreen) video.requestFullscreen();
      });
      document.getElementById('btn-bili-exit-fullscreen').addEventListener('click', function () {
        if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
      });
      if (${ssrListOnly ? 'true' : 'false'}) {
        statusEl.textContent = 'ssr-list-only ready';
      } else {
        setTimeout(function () {
          fetch('/x/player/wbi/v2?bvid=${encodeURIComponent(safeBvid)}&cid=${cid}')
            .then(function (r) { return r.json(); })
            .then(function (info) {
              statusEl.textContent = 'wbi/v2 loaded';
              var subs = info && info.data && info.data.subtitle && info.data.subtitle.subtitles;
              if (Array.isArray(subs) && subs.length > 0 && subs[0].subtitle_url) {
                return fetch(subs[0].subtitle_url)
                  .then(function (r) { return r.json(); })
                  .then(function (subJson) {
                    statusEl.textContent = 'wbi/v2 + ai_subtitle loaded (' + (subJson.body ? subJson.body.length : 0) + ' cues)';
                  });
              }
            })
            .catch(function (err) {
              statusEl.textContent = 'error: ' + err.message;
            });
        }, 200);
      }
    })();
  </script>
</body>
</html>`;
}

/**
 * Mock X / Twitter page (/x-feed, data-subflow-mock-platform="x"):
 * - Default mode (`mode !== 'narrow'`): contains BOTH the detail primary video (800x450) with HLS .m3u8/.vtt
 *   subtitle capture AND a narrow feed timeline video card (380x214).
 * - `?mode=narrow` (or `#btn-x-focus-narrow`): renders the 380x214 narrow feed card as the active video
 *   so compact mini-capsule (< 460px) idle & hover geometry can be verified deterministically.
 */
function renderXFeedHtml(mode = 'split', statusId = '1900123456') {
  const narrowOnly = mode === 'narrow';
  const safeStatus = String(statusId || '1900123456').replace(/[^a-zA-Z0-9_-]/g, '');

  const detailSection = narrowOnly
    ? ''
    : `
    <section class="x-detail-col">
      <article data-testid="tweet" class="x-tweet-card" data-status-id="${safeStatus}">
        <div class="x-tweet-header">
          <div class="x-avatar">SF</div>
          <div>
            <div class="x-author">SubFlow Research <span class="x-handle">@subflow_ai · 2h</span></div>
            <div data-testid="tweetText" class="x-tweet-text">Live HLS .m3u8 + WebVTT bilingual subtitle stream capture on X detail player (800×450).</div>
          </div>
        </div>
        <div id="x-detail-player" data-testid="videoPlayer" class="x-detail-player">
          <div data-testid="videoComponent" class="x-video-component">
            <video
              id="x-main-video"
              src="/media/demo"
              poster="/media/poster-x.svg"
              muted
              playsinline
              preload="auto"
            ></video>
            <div class="x-native-cc" data-testid="videoCaptions">
              <span>Breaking news from our live browser lab.</span>
            </div>
            <div class="x-controls">
              <div class="x-controls-left">
                <button type="button" class="x-ctrl-btn" id="x-main-play">▶</button>
                <span class="x-time" id="x-main-time">0:00 / 0:45</span>
              </div>
              <div class="x-controls-right">
                <button type="button" class="x-ctrl-btn">CC</button>
                <button type="button" class="x-ctrl-btn">⛶</button>
              </div>
            </div>
          </div>
        </div>
        <div class="x-toolbar">
          <button type="button" class="x-pill-btn" id="btn-x-fetch-hls">Fetch HLS (.m3u8 + .vtt)</button>
          <a class="x-pill-btn" id="link-x-narrow" href="/x-feed?mode=narrow&status=1900987654">Open Narrow Feed View (380×214)</a>
        </div>
      </article>
    </section>`;

  return `<!doctype html>
<html lang="en" data-subflow-mock-platform="x">
<head>
  <meta charset="utf-8" />
  <title>SubFlow Research on X: "HLS Bilingual Subtitle Stream" / X Mock</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 32px;
      background: #000000;
      color: #e7e9ea;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .x-topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-bottom: 14px;
      margin-bottom: 18px;
      border-bottom: 1px solid #2f3336;
    }
    .x-logo { font-size: 20px; font-weight: 800; letter-spacing: -0.02em; color: #f7f9f9; }
    .x-sub { font-size: 12px; color: #71767b; margin-left: 10px; font-weight: 400; }
    .x-grid {
      display: flex;
      gap: 24px;
      align-items: flex-start;
    }
    .x-detail-col { width: 832px; flex-shrink: 0; }
    .x-feed-col { width: 412px; flex-shrink: 0; }
    .x-tweet-card {
      background: #0a0c10;
      border: 1px solid #2f3336;
      border-radius: 16px;
      padding: 15px;
      margin-bottom: 16px;
    }
    .x-tweet-header { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 12px; }
    .x-avatar {
      width: 36px;
      height: 36px;
      border-radius: 999px;
      background: linear-gradient(135deg, #1d9bf0, #6366f1);
      color: #fff;
      font-size: 13px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .x-author { font-size: 14px; font-weight: 700; color: #e7e9ea; }
    .x-handle { font-size: 13px; font-weight: 400; color: #71767b; margin-left: 4px; }
    .x-tweet-text { font-size: 14px; color: #d6d9db; margin-top: 4px; line-height: 1.42; }
    .x-detail-player {
      position: relative;
      width: 800px;
      height: 450px;
      background: #000;
      border-radius: 14px;
      overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .x-narrow-player {
      position: relative;
      width: 380px;
      height: 214px;
      background: #000;
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .x-video-component {
      position: relative;
      width: 100%;
      height: 100%;
    }
    .x-video-component video {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: cover;
      background: #080a0f;
    }
    .x-native-cc {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 52px;
      display: flex;
      justify-content: center;
      pointer-events: none;
      z-index: 12;
    }
    .x-native-cc span {
      background: rgba(0, 0, 0, 0.78);
      color: #fff;
      font-size: 15px;
      padding: 3px 9px;
      border-radius: 4px;
    }
    .x-controls {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 40px;
      padding: 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: linear-gradient(transparent, rgba(0, 0, 0, 0.82));
      z-index: 18;
    }
    .x-controls-left, .x-controls-right { display: flex; align-items: center; gap: 6px; }
    .x-ctrl-btn {
      border: 0;
      background: rgba(255, 255, 255, 0.08);
      color: #fff;
      font-size: 12px;
      padding: 4px 8px;
      border-radius: 999px;
      cursor: pointer;
    }
    .x-time { font-size: 12px; color: #cfd9de; font-variant-numeric: tabular-nums; }
    .x-toolbar { display: flex; gap: 10px; margin-top: 12px; flex-wrap: wrap; }
    .x-pill-btn {
      display: inline-flex;
      align-items: center;
      padding: 6px 12px;
      border-radius: 999px;
      border: 1px solid #2f3336;
      background: #16181c;
      color: #e7e9ea;
      font-size: 12px;
      text-decoration: none;
      cursor: pointer;
    }
    .x-pill-btn:hover { background: #1d1f23; }
  </style>
</head>
<body>
  <header class="x-topbar">
    <div><span class="x-logo">𝕏</span><span class="x-sub">E2E Mock · HLS .m3u8/.vtt + Narrow Card 380×214</span></div>
    <div id="x-status" style="font-size:12px;color:#71767b;">ready</div>
  </header>
  <main class="x-grid">
    ${detailSection}
    <aside class="x-feed-col">
      <article data-testid="tweet" class="x-tweet-card" data-status-id="1900987654">
        <div class="x-tweet-header">
          <div class="x-avatar" style="background:linear-gradient(135deg,#0ea5e9,#10b981);">TL</div>
          <div>
            <div class="x-author">Timeline Clip <span class="x-handle">@x_timeline · 18m</span></div>
            <div data-testid="tweetText" class="x-tweet-text">Narrow timeline video card (380×214) — idle mini pill stays compact without blocking video.</div>
          </div>
        </div>
        <div id="x-narrow-player" data-testid="videoPlayer" class="x-narrow-player">
          <div data-testid="videoComponent" class="x-video-component">
            <video
              id="x-narrow-video"
              src="/media/demo"
              poster="/media/poster-x.svg"
              muted
              playsinline
              preload="auto"
            ></video>
          </div>
        </div>
      </article>
    </aside>
  </main>
  <script>
    (function () {
      var statusEl = document.getElementById('x-status');
      var mainVideo = document.getElementById('x-main-video');
      var mainPlay = document.getElementById('x-main-play');
      var mainTime = document.getElementById('x-main-time');
      var hlsBtn = document.getElementById('btn-x-fetch-hls');

      function fmt(sec) {
        var s = Math.max(0, Math.floor(sec || 0));
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
      }

      if (mainVideo && mainTime) {
        mainVideo.addEventListener('timeupdate', function () {
          mainTime.textContent = fmt(mainVideo.currentTime) + ' / ' + fmt(mainVideo.duration || 45);
        });
      }
      if (mainVideo && mainPlay) {
        mainPlay.addEventListener('click', function () {
          if (mainVideo.paused) mainVideo.play().catch(function () {});
          else mainVideo.pause();
        });
      }

      function fetchHlsStream() {
        return fetch('/hls/x-master.m3u8')
          .then(function (r) { return r.text(); })
          .then(function () { return fetch('/hls/x-subs.m3u8'); })
          .then(function (r) { return r.text(); })
          .then(function () { return fetch('/hls/x-en-seg1.vtt'); })
          .then(function (r) { return r.text(); })
          .then(function (vtt) {
            statusEl.textContent = 'hls vtt loaded (' + vtt.length + ' bytes)';
          })
          .catch(function (err) {
            statusEl.textContent = 'hls error: ' + err.message;
          });
      }

      if (hlsBtn) {
        hlsBtn.addEventListener('click', fetchHlsStream);
      }

      // Auto-fetch HLS manifest + VTT subtitle stream on detail view after main-bridge hooks fetch
      if (mainVideo) {
        setTimeout(fetchHlsStream, 220);
      } else {
        statusEl.textContent = 'narrow-card-ready';
      }
    })();
  </script>
</body>
</html>`;
}

function renderHtml5NoSubHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Generic HTML5 Video (No Subtitles) - Mock</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 48px; background: #0f1117; color: #e5e7eb; font-family: system-ui, sans-serif; }
    h1 { font-size: 20px; margin: 0 0 18px 0; }
    .stage { display: flex; gap: 36px; align-items: flex-start; }
    #main-wrapper { position: relative; width: 800px; height: 450px; background: #000; border-radius: 10px; overflow: hidden; }
    #main-video { width: 800px; height: 450px; display: block; object-fit: cover; }
    .aside { width: 280px; }
    .aside p { font-size: 13px; color: #9ca3af; margin: 0 0 12px 0; }
    #tiny-wrapper { position: relative; width: 160px; height: 90px; background: #1f2937; border-radius: 6px; overflow: hidden; }
    #tiny-video { width: 160px; height: 90px; display: block; object-fit: cover; }
  </style>
</head>
<body>
  <h1>Generic HTML5 Player — No Subtitles</h1>
  <div class="stage">
    <div id="main-wrapper">
      <video id="main-video" src="/media/demo" poster="/media/poster-html5.svg" controls muted playsinline preload="auto"></video>
    </div>
    <div class="aside">
      <p>Decorative tiny video (160×90) — must NOT receive SubFlow UI injection:</p>
      <div id="tiny-wrapper">
        <video id="tiny-video" src="/media/demo" muted loop playsinline preload="auto"></video>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function renderHtml5VttHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Generic HTML5 Video (WebVTT Track) - Mock</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 48px; background: #0f1117; color: #e5e7eb; font-family: system-ui, sans-serif; }
    h1 { font-size: 20px; margin: 0 0 18px 0; }
    #vtt-wrapper { position: relative; width: 800px; height: 450px; background: #000; border-radius: 10px; overflow: hidden; }
    #vtt-wrapper:fullscreen, #vtt-wrapper:-webkit-full-screen { width: 100vw; height: 100vh; border-radius: 0; }
    #vtt-video { width: 100%; height: 100%; display: block; object-fit: cover; }
    .vtt-toolbar { margin-top: 14px; display: flex; gap: 10px; flex-wrap: wrap; }
    .vtt-btn { padding: 7px 14px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.18); background: #1f2430; color: #e5e7eb; font-size: 13px; cursor: pointer; }
  </style>
</head>
<body>
  <h1>Generic HTML5 Player — Native WebVTT Track</h1>
  <div id="vtt-wrapper">
    <video id="vtt-video" src="/media/demo" poster="/media/poster-html5.svg" controls muted playsinline preload="auto" crossorigin="anonymous">
      <track kind="subtitles" srclang="en" label="English" src="/sample.vtt" default />
    </video>
  </div>
  <div class="vtt-toolbar">
    <button type="button" class="vtt-btn" id="btn-vtt-wrapper-fullscreen">Wrapper Fullscreen</button>
    <button type="button" class="vtt-btn" id="btn-vtt-video-fullscreen">Bare Video Fullscreen</button>
    <button type="button" class="vtt-btn" id="btn-vtt-exit-fullscreen">Exit Fullscreen</button>
  </div>
  <script>
    (function () {
      var wrap = document.getElementById('vtt-wrapper');
      var video = document.getElementById('vtt-video');
      document.getElementById('btn-vtt-wrapper-fullscreen').addEventListener('click', function () {
        if (wrap && wrap.requestFullscreen) wrap.requestFullscreen();
      });
      document.getElementById('btn-vtt-video-fullscreen').addEventListener('click', function () {
        if (video && video.requestFullscreen) video.requestFullscreen();
      });
      document.getElementById('btn-vtt-exit-fullscreen').addEventListener('click', function () {
        if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
      });
    })();
  </script>
</body>
</html>`;
}

function renderHtml5DynamicVttHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Generic HTML5 Video (Dynamic Track Injection) - Mock</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 48px; background: #0f1117; color: #e5e7eb; font-family: system-ui, sans-serif; }
    h1 { font-size: 20px; margin: 0 0 18px 0; }
    #dyn-wrapper { position: relative; width: 800px; height: 450px; background: #000; border-radius: 10px; overflow: hidden; }
    #dyn-video { width: 100%; height: 100%; display: block; object-fit: cover; }
    #dyn-status { margin-top: 10px; font-size: 12px; color: #9ca3af; }
  </style>
</head>
<body>
  <h1>Generic HTML5 Player — Dynamic Late Track Injection</h1>
  <div id="dyn-wrapper">
    <video id="dyn-video" src="/media/demo" poster="/media/poster-html5.svg" controls muted playsinline preload="auto" crossorigin="anonymous"></video>
  </div>
  <div id="dyn-status">initial: no track</div>
  <script>
    setTimeout(function () {
      var video = document.getElementById('dyn-video');
      var tr = document.createElement('track');
      tr.kind = 'subtitles';
      tr.srclang = 'en';
      tr.label = 'English';
      tr.src = '/sample.vtt';
      video.appendChild(tr);
      document.getElementById('dyn-status').textContent = 'dynamic track appended';
    }, 450);
  </script>
</body>
</html>`;
}

function renderMagazineAmbientHtml(withRealVideo = false) {
  const realVideoSection = withRealVideo
    ? `
      <figure id="real-doc-figure" style="margin: 28px 0;">
        <div id="real-doc-wrapper" style="position: relative; width: 800px; height: 450px; background: #000; border-radius: 10px; overflow: hidden;">
          <video id="real-doc-video" src="/media/demo" poster="/media/poster-html5.svg" controls muted playsinline preload="auto" style="width: 800px; height: 450px; display: block; object-fit: cover;"></video>
        </div>
        <figcaption style="margin-top: 8px; font-size: 13px; color: #94a3b8;">Embedded playable documentary interview (800×450 with controls)</figcaption>
      </figure>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="description" content="Long-form philosophical essay with silent looping ambient hero background video." />
  <title>NOEMA | The Planetary Commons and Technological Governance</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0 0 72px;
      background: #0c0e14;
      color: #e5e7eb;
      font-family: Georgia, "Times New Roman", serif;
      line-height: 1.72;
    }
    .ambient-wallpaper {
      position: fixed;
      inset: 0;
      z-index: -1;
      opacity: 0.12;
      pointer-events: none;
    }
    .ambient-wallpaper video {
      width: 1200px;
      height: 400px;
      object-fit: cover;
      pointer-events: none;
    }
    .hero-banner {
      position: relative;
      max-width: 1200px;
      margin: 0 auto 32px;
      height: 600px;
      overflow: hidden;
      background: #11131a;
    }
    .hero-banner video {
      width: 1200px;
      height: 600px;
      display: block;
      object-fit: cover;
    }
    .hero-overlay-copy {
      position: absolute;
      left: 48px;
      bottom: 42px;
      right: 48px;
      pointer-events: none;
    }
    .kicker {
      font-family: system-ui, sans-serif;
      font-size: 12px;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: #fcd34d;
      margin-bottom: 10px;
    }
    h1 {
      margin: 0;
      font-size: 36px;
      line-height: 1.22;
      color: #f8fafc;
    }
    .essay-body {
      max-width: 820px;
      margin: 0 auto;
      padding: 0 32px;
      font-size: 18px;
      color: #cbd5e1;
    }
    .essay-body p {
      margin: 0 0 20px;
    }
  </style>
</head>
<body>
  <div class="ambient-wallpaper" id="wallpaper-wrap">
    <video id="ambient-bg-video" src="/media/demo" autoplay muted playsinline aria-hidden="true" role="presentation"></video>
  </div>
  <header class="hero-banner" id="hero-banner">
    <video id="ambient-hero-video" src="/media/demo" poster="/media/poster-html5.svg" autoplay loop muted playsinline width="1200" height="600"></video>
    <div class="hero-overlay-copy">
      <div class="kicker">ESSAY · PHILOSOPHY &amp; GOVERNANCE</div>
      <h1 id="essay-title">The Planetary Commons and Technological Governance</h1>
    </div>
  </header>
  <main class="essay-body">
    <article id="magazine-essay">
      <p>Silent looping ambient hero videos set editorial mood on modern magazine websites, but they carry no spoken dialogue track or player controls.</p>
      <p>A dedicated video subtitle engine must stay completely invisible on pure ambient loops while activating cleanly when a genuine playable video player is present.</p>
      ${realVideoSection}
    </article>
  </main>
</body>
</html>`;
}

// ============================================================
// Request Body Reader & Unified LLM Stub Dispatcher
// ============================================================

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, data, extraHeaders = {}) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(data));
}

function extractTranslationJson(userContent) {
  let slice = String(userContent || '');
  const startMarkers = [
    'TRANSLATE THIS JSON OBJECT:',
    'TRANSLATE THIS JSON:',
    'TARGET BATCH (TRANSLATE',
    'TARGET BATCH:',
    'TARGET_BATCH:',
  ];
  for (const marker of startMarkers) {
    const idx = slice.indexOf(marker);
    if (idx !== -1) {
      slice = slice.slice(idx + marker.length);
      break;
    }
  }
  const endMarkers = [
    'UPCOMING CONTEXT',
    'READ-ONLY UPCOMING',
    'UPCOMING LOOKAHEAD',
    'LOOKAHEAD CONTEXT',
  ];
  for (const em of endMarkers) {
    const eIdx = slice.indexOf(em);
    if (eIdx !== -1) {
      slice = slice.slice(0, eIdx);
    }
  }

  const firstBrace = slice.indexOf('{');
  const lastBrace = slice.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(slice.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Fall back to balanced brace scanner in case preceding context also included JSON braces
    }

    let depth = 0;
    let inStr = false;
    let esc = false;
    let objStart = -1;
    let lastValidObj = null;
    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === '\\') {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === '{') {
        if (depth === 0) objStart = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && objStart !== -1) {
          try {
            const cand = JSON.parse(slice.slice(objStart, i + 1));
            if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
              lastValidObj = cand;
            }
          } catch {
            // ignore
          }
          objStart = -1;
        }
      }
    }
    if (lastValidObj) return lastValidObj;
  }
  return null;
}

function extractSegmentTranscript(userContent) {
  const marker = 'Transcript to segment:';
  const idx = userContent.indexOf(marker);
  if (idx !== -1) {
    return userContent.slice(idx + marker.length).trim();
  }
  return userContent.trim();
}

/**
 * Extract authentic cueId anchors from summarizer prompt input, supporting:
 *   - `[#cue-0 00:00]` / `[#c1 00:12.5]` / `[#cue_id]`
 *   - `[cue-0 00:00]` / `(cue-0 00:00)`
 *   - JSON `"cueId": "..."` / `"id": "..."`
 *   - `cueId=cue-0`
 */
function extractCueIdsFromSummaryPrompt(userText) {
  const seen = new Set();
  const ids = [];
  const pushId = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean || /^\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(clean)) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      ids.push(clean);
    }
  };

  // 1. [#cueId mm:ss] or [#cueId]
  for (const m of userText.matchAll(/\[#\s*([^\s\]|]+)(?:\s+[^\]]*)?\]/g)) {
    pushId(m[1]);
  }
  // 2. [cueId mm:ss]
  if (ids.length === 0) {
    for (const m of userText.matchAll(/\[\s*([A-Za-z0-9_.:-]+)\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*\]/g)) {
      pushId(m[1]);
    }
  }
  // 3. JSON "cueId": "..." or "id": "..."
  if (ids.length === 0) {
    for (const m of userText.matchAll(/"(?:cueId|id)"\s*:\s*"([^"]+)"/g)) {
      pushId(m[1]);
    }
  }
  // 4. Line prefix #cueId | ... or cueId=...
  if (ids.length === 0) {
    for (const m of userText.matchAll(/(?:cueId\s*[:=]\s*|^\s*#)([A-Za-z0-9_.:-]+)/gim)) {
      pushId(m[1]);
    }
  }
  return ids;
}

function buildSummaryResponseJson(userText) {
  const cueIds = extractCueIdsFromSummaryPrompt(userText);
  const firstId = cueIds[0] || 'cue-0';
  const midId = cueIds[Math.min(3, Math.floor(cueIds.length / 2))] || firstId;
  const lastId = cueIds[cueIds.length - 1] || midId;

  const chapters = [
    {
      cueId: firstId,
      title: '开场与自动字幕断句痛点',
      summary: '剖析原生自动生成字幕在句子中间生硬断开与缺少标点符号的问题。',
    },
  ];
  if (midId !== firstId) {
    chapters.push({
      cueId: midId,
      title: '词级时间戳读取与 AI 自然停顿断句',
      summary: '解析 SubFlow 如何基于逐词时间戳在自然语义停顿处重组整洁句子。',
    });
  }
  if (lastId !== midId && lastId !== firstId) {
    chapters.push({
      cueId: lastId,
      title: '全量上下文双语翻译与时间轴零漂移',
      summary: '结合完整上下文窗口翻译双语字幕，并确保原始时间轴保持完整无损。',
    });
  }

  return JSON.stringify({
    tldr: [
      '原生自动字幕常在句中生硬截断且缺乏清晰标点，影响沉浸理解。',
      'SubFlow 读取每个词与毫秒级时间戳，利用 AI 在自然停顿处智能重断句。',
      '结合前后完整上下文完成地道双语翻译，同时保持原始时间轴零漂移。',
    ],
    chapters,
    keywords: ['SubFlow', 'AI 断句', '词级时间戳', '上下文翻译'],
  });
}

function buildWordLookupResponseJson(userText) {
  let targetWord = '';

  // 1. Try JSON payload in userText
  const firstBrace = userText.indexOf('{');
  const lastBrace = userText.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(userText.slice(firstBrace, lastBrace + 1));
      if (typeof parsed?.word === 'string' && parsed.word.trim()) {
        targetWord = parsed.word.trim();
      }
    } catch {
      // fall through
    }
  }

  // 2. Try explicit key-value patterns: Word: "subtitle", Target word: français, 查询词：오늘
  if (!targetWord) {
    const patterns = [
      /(?:target\s*word|lookup\s*word|word|term|查询词|目标单词|单词)\s*[:=：]\s*["'“”`]?([\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}'’-]*)/iu,
      /["'“”`]([\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}'’-]{0,28})["'“”`]/u,
    ];
    for (const re of patterns) {
      const m = re.exec(userText);
      if (m && m[1]) {
        targetWord = m[1].trim();
        break;
      }
    }
  }

  const cleanWord =
    (targetWord || 'subtitle').replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '') ||
    'subtitle';
  const lower = cleanWord.toLowerCase();
  const hit = WORD_LOOKUP_DICT[lower] || WORD_LOOKUP_DICT[cleanWord];

  return JSON.stringify({
    word: cleanWord,
    lemma: hit?.lemma || lower,
    phonetic: hit?.phonetic || `/ˈ${lower.slice(0, 6)}/`,
    pos: hit?.pos || 'n.',
    meaningInContext:
      hit?.meaningInContext || `在当前语境中指「${cleanWord}（多语核心词汇释义）」。`,
    generalMeaning: hit?.generalMeaning || `n. ${cleanWord}（通用释义：语境查词结果）`,
    note: hit?.note || '点击「加入术语表」可在当前视频后续翻译中锁定该译名。',
  });
}

function buildGlossaryResponseJson(allText, userText, forceJsonObject = false) {
  const defaultEntries = [
    {
      source: 'SubFlow',
      target: 'SubFlow 字幕流',
      note: 'AI 智能断句与双语字幕引擎名称（保留品牌名）',
    },
    {
      source: 'Auto captions',
      target: '自动字幕',
      note: '平台 ASR 自动生成的原始字幕轨',
    },
    {
      source: 'timestamp',
      target: '时间戳',
      note: '词级时间轴锚点',
    },
  ];

  // Try to include any candidate source words explicitly passed in userText JSON/list (e.g. CANDIDATE_TERMS: [...])
  const extractedCandidates = [];
  const candArrayMatch = /CANDIDATE_TERMS:\s*(\[[\s\S]*?\])/.exec(userText);
  if (candArrayMatch) {
    try {
      const arr = JSON.parse(candArrayMatch[1]);
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) extractedCandidates.push(item.trim());
        }
      }
    } catch {
      // ignore
    }
  }
  for (const m of userText.matchAll(/"source"\s*:\s*"([^"]+)"/g)) {
    if (m[1]) extractedCandidates.push(m[1].trim());
  }
  const entries = [...defaultEntries];
  for (const cand of extractedCandidates) {
    if (
      cand &&
      !entries.some((e) => e.source.toLowerCase() === cand.toLowerCase()) &&
      entries.length < 8
    ) {
      const hit = WORD_LOOKUP_DICT[cand.toLowerCase()];
      entries.push({
        source: cand,
        target: cand === 'AI' ? 'AI（人工智能）' : hit ? `${cand}（核心术语）` : `${cand} 术语`,
        note: '自动提取视频高频术语',
      });
    }
  }

  const wantsBareArray =
    !forceJsonObject &&
    /json\s+array|array\s+of/i.test(allText) &&
    !/["']entries["']|["']glossary["']|["']terms["']/i.test(allText);

  if (wantsBareArray) {
    return JSON.stringify(entries);
  }
  return JSON.stringify({
    entries,
    glossary: entries,
    terms: entries,
  });
}

function buildPreflightResponseJson(allText) {
  if (/yoasobi|夜に駆ける|multilang_live|official\s+live\s+mv|노래해|français\s+élégant/i.test(allText)) {
    return JSON.stringify({
      expertId: 'music-lyrics',
      domainBadge: '音乐歌词',
      confidence: 0.97,
      globalSummary:
        '这是一场融合日语、韩语与法语的 YOASOBI《向夜晚奔去》现场音乐演出，强调歌词诗意节奏与情感共鸣。',
      styleRegister: '诗意抒情、贴合旋律呼吸的现场音乐歌词风格',
      detectedSourceLang: 'ja',
      glossary: [
        { source: 'YOASOBI', target: 'YOASOBI', keepOriginal: true, note: '音乐组合名保留原文' },
        { source: '夜に駆ける', target: '向夜晚奔去', note: '歌曲官方中文译名' },
      ],
    });
  }

  if (/article-tech|useoptimistic|w3c\s+spec|concurrent\s+rendering|layout\s+thrashing/i.test(allText)) {
    return JSON.stringify({
      expertId: 'tech-code',
      domainBadge: '编程技术',
      confidence: 0.96,
      globalSummary:
        '本文深入解析现代前端并发渲染架构、W3C 规范演进以及 React useOptimistic 状态钩子的工程实践。',
      styleRegister: '严谨清晰、保留内联代码标识符与数学公式的软件工程技术文档风格',
      detectedSourceLang: 'en',
      glossary: [
        { source: 'W3C Spec', target: 'W3C 规范', note: '万维网联盟标准规范' },
        { source: 'useOptimistic()', target: 'useOptimistic()', keepOriginal: true },
        { source: 'Concurrent Rendering', target: '并发渲染', note: 'React 并发架构核心术语' },
      ],
    });
  }

  if (/bluray|cinema\s+subtitles|optical\s+stroke|alpine\s+snow/i.test(allText)) {
    return JSON.stringify({
      expertId: 'cinema-spoken',
      domainBadge: '影视口语',
      confidence: 0.94,
      globalSummary:
        '探讨蓝光原盘电影字幕在暗场影院与高亮纯白雪景下的光学外扩描边与视觉可读性工艺。',
      styleRegister: '凝练地道的蓝光影视解说与银幕对白风格',
      detectedSourceLang: 'en',
      glossary: [
        { source: 'Optical stroke', target: '光学外扩描边', note: '蓝光字幕描边工艺' },
      ],
    });
  }

  return JSON.stringify({
    expertId: 'tech-code',
    domainBadge: '编程技术',
    confidence: 0.93,
    globalSummary:
      '本内容剖析现代浏览器流式 AI 字幕断句、词级时间戳对齐与全量上下文双语精翻架构。',
    styleRegister: '专业自然的技术深度讲解风格',
    detectedSourceLang: 'en',
    glossary: [
      { source: 'SubFlow', target: 'SubFlow', keepOriginal: true, note: '品牌名保留原文' },
      { source: 'timestamp', target: '时间戳', note: '词级时间轴锚点' },
      { source: 'Auto captions', target: '自动字幕', note: '平台原生 ASR 字幕' },
    ],
  });
}

function hasLockedGlossaryAndSummaryInSystemPrompt(systemText) {
  const sys = String(systemText || '');
  if (!sys) return false;
  const hasSummary =
    /本内容剖析现代浏览器|本文深入解析现代前端|这是一场融合日语|探讨蓝光原盘电影字幕|global\s*(?:context\s*)?summary|全文语境|语境摘要|摘要[:：]/i.test(
      sys,
    );
  const hasGlossary =
    /W3C\s*规范|并发渲染|向夜晚奔去|时间戳|自动字幕|光学外扩描边|mandatory.*terminology|locked.*glossary|必需术语|锁定术语/i.test(
      sys,
    );
  return hasSummary && hasGlossary;
}

function dispatchLlmPrompt({
  systemText,
  userText,
  firstUserText,
  forceJsonObject = false,
  reqUrl,
  stats,
}) {
  const allText = `${systemText}\n${userText}`;

  const hasExplicitTranslateMarker =
    userText.includes('TRANSLATE THIS JSON OBJECT') ||
    userText.includes('TRANSLATE THIS JSON:') ||
    userText.includes('TARGET BATCH');
  const looksLikeWordLookup =
    !hasExplicitTranslateMarker &&
    (/meaningInContext/i.test(allText) ||
      (/generalMeaning/i.test(allText) && /phonetic/i.test(allText)) ||
      /word[-_\s]*lookup|语境释义|语境查词|dictionary\s+assistant/i.test(allText));

  const looksLikeSummary =
    !hasExplicitTranslateMarker &&
    !looksLikeWordLookup &&
    ((/\btldr\b/i.test(allText) && /\bchapters\b/i.test(allText)) ||
      (/video\s+summary|章节大纲|AI\s*导读|chapter\s+outline/i.test(allText) &&
        /\bchapters\b/i.test(allText)));

  const looksLikePreflight =
    !hasExplicitTranslateMarker &&
    !looksLikeWordLookup &&
    !looksLikeSummary &&
    !userText.includes('Transcript to segment:') &&
    ((/\bexpertId\b/i.test(allText) && /\bglobalSummary\b/i.test(allText)) ||
      (/\bdomainBadge\b/i.test(allText) && /\bstyleRegister\b/i.test(allText)) ||
      /semantic\s*digest|pre-?flight\s+semantic|全文语境预读/i.test(allText));

  const looksLikeGlossary =
    !hasExplicitTranslateMarker &&
    !looksLikeWordLookup &&
    !looksLikeSummary &&
    !looksLikePreflight &&
    !userText.includes('Transcript to segment:') &&
    (/auto[-_\s]*glossary|extract.*(?:glossary|terminology)|terminology\s+extractor|术语提取|术语归一/i.test(
      allText,
    ) ||
      (/\bglossary\b/i.test(systemText) &&
        !/subtitle\s+translator|webpage\s+translator/i.test(systemText) &&
        /\bsource\b/i.test(allText) &&
        /\btarget\b/i.test(allText)));

  const looksLikeTranslate =
    hasExplicitTranslateMarker ||
    (!looksLikeWordLookup &&
      !looksLikeSummary &&
      !looksLikePreflight &&
      !looksLikeGlossary &&
      !userText.includes('Transcript to segment:') &&
      /subtitle translator|webpage translator|bilingual translator|翻译/i.test(allText) &&
      /json/i.test(allText));

  const looksLikeSegment =
    !looksLikeTranslate &&
    !looksLikeWordLookup &&
    !looksLikeSummary &&
    !looksLikePreflight &&
    !looksLikeGlossary &&
    (userText.includes('Transcript to segment:') ||
      systemText.includes('<br>') ||
      /segmentation editor|断句/i.test(allText));

  if (looksLikeWordLookup) {
    stats.llmWordLookupCalls++;
    return { kind: 'word-lookup', content: buildWordLookupResponseJson(userText || allText) };
  }

  if (looksLikeSummary) {
    stats.llmSummaryCalls++;
    return { kind: 'summary', content: buildSummaryResponseJson(userText || allText) };
  }

  if (looksLikePreflight) {
    stats.preflightCalls++;
    return { kind: 'preflight', content: buildPreflightResponseJson(allText) };
  }

  if (looksLikeGlossary) {
    stats.llmGlossaryCalls++;
    return {
      kind: 'glossary',
      content: buildGlossaryResponseJson(allText, userText, forceJsonObject),
    };
  }

  if (looksLikeTranslate) {
    stats.llmTranslateCalls++;
    if (hasLockedGlossaryAndSummaryInSystemPrompt(systemText)) {
      stats.lockedGlossaryInjectedCalls++;
    }
    stats.capturedTranslateSystemPrompts.push(systemText);
    if (stats.capturedTranslateSystemPrompts.length > 40) {
      stats.capturedTranslateSystemPrompts.shift();
    }
    let kind = 'translate';
    let content;
    const payloadObj = extractTranslationJson(userText);
    if (payloadObj) {
      const out = {};
      const keys = Object.keys(payloadObj);
      for (const k of keys) {
        out[k] = translateSentence(payloadObj[k]);
      }
      const shouldDrop =
        (stats.dropOnceArmed || reqUrl?.searchParams?.get('drop_once') === '1') && keys.length >= 2;
      if (shouldDrop) {
        delete out[keys[keys.length - 1]];
        stats.dropOnceArmed = false;
        stats.dropOnceTriggered++;
        kind = 'translate(drop-1)';
      }
      content = JSON.stringify(out);
    } else {
      content = JSON.stringify({ '1': '中文翻译示例。' });
    }
    return { kind, content };
  }

  if (looksLikeSegment) {
    stats.llmSegmentCalls++;
    const transcript = extractSegmentTranscript(firstUserText || userText);
    return { kind: 'segment', content: segmentTranscriptText(transcript) };
  }

  stats.llmHealthCalls++;
  return {
    kind: 'health',
    content: forceJsonObject ? JSON.stringify({ ok: true }) : 'ok',
  };
}

function flattenAnthropicContent(blocksOrStr) {
  if (typeof blocksOrStr === 'string') return blocksOrStr;
  if (Array.isArray(blocksOrStr)) {
    return blocksOrStr
      .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function hasAnthropicCacheControl(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.cache_control && typeof body.cache_control === 'object') return true;
  if (Array.isArray(body.system)) {
    if (body.system.some((b) => b && typeof b === 'object' && b.cache_control)) return true;
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg && typeof msg === 'object' && msg.cache_control) return true;
      if (Array.isArray(msg?.content)) {
        if (msg.content.some((b) => b && typeof b === 'object' && b.cache_control)) return true;
      }
    }
  }
  return false;
}

// ============================================================
// Mock HTTP + WebSocket Server
// ============================================================

export async function startMockServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 0;

  const stats = {
    llmCalls: 0,
    llmSegmentCalls: 0,
    llmTranslateCalls: 0,
    llmSummaryCalls: 0,
    llmGlossaryCalls: 0,
    llmWordLookupCalls: 0,
    llmHealthCalls: 0,
    llmAuthErrors: 0,
    anthropicCalls: 0,
    anthropicCacheControlCalls: 0,
    anthropicAuthErrors: 0,
    geminiCalls: 0,
    asrHttpCalls: 0,
    asrWsConnections: 0,
    timedtextCalls: 0,
    biliPlayerCalls: 0,
    biliSubtitleCalls: 0,
    xHlsM3u8Calls: 0,
    xHlsVttCalls: 0,
    modelsCalls: 0,
    dropOnceArmed: false,
    dropOnceTriggered: 0,
    biliSubtitleAbsolute: false,
    long40mLlmCalls: 0,
    thinkInjectedCalls: 0,
    hungSegmentTriggered: 0,
    hungSegmentClientAborted: 0,
    extendedParamsRejected400: 0,
    preflightCalls: 0,
    lockedGlossaryInjectedCalls: 0,
    capturedTranslateSystemPrompts: [],
    timedtextRequests: [],
    capturedChatBodies: [],
    recentRequests: [],
  };

  const chaos = {
    // null => automatic (320ms real latency + <think> tag wrap on long40m prompts; 0ms/clean on short demos)
    overrideDelayMs: null,
    overrideThink: null,
    // > 0 => hold open the Nth LLM segment call after arming until client AbortSignal cancels it
    hangNthSegmentCall: 0,
    segmentCallsSinceArm: 0,
    // true => reject once with HTTP 400 when enable_thinking / reasoning_effort is present
    rejectExtendedParamsOnce: false,
  };

  const resetChaos = () => {
    chaos.overrideDelayMs = null;
    chaos.overrideThink = null;
    chaos.hangNthSegmentCall = 0;
    chaos.segmentCallsSinceArm = 0;
    chaos.rejectExtendedParamsOnce = false;
  };

  const record = (method, urlPath, note = '') => {
    stats.recentRequests.push({ ts: Date.now(), method, urlPath, note });
    if (stats.recentRequests.length > 80) {
      stats.recentRequests.shift();
    }
  };

  const resetStats = () => {
    stats.llmCalls = 0;
    stats.llmSegmentCalls = 0;
    stats.llmTranslateCalls = 0;
    stats.llmSummaryCalls = 0;
    stats.llmGlossaryCalls = 0;
    stats.llmWordLookupCalls = 0;
    stats.llmHealthCalls = 0;
    stats.llmAuthErrors = 0;
    stats.anthropicCalls = 0;
    stats.anthropicCacheControlCalls = 0;
    stats.anthropicAuthErrors = 0;
    stats.geminiCalls = 0;
    stats.asrHttpCalls = 0;
    stats.asrWsConnections = 0;
    stats.timedtextCalls = 0;
    stats.biliPlayerCalls = 0;
    stats.biliSubtitleCalls = 0;
    stats.xHlsM3u8Calls = 0;
    stats.xHlsVttCalls = 0;
    stats.modelsCalls = 0;
    stats.dropOnceTriggered = 0;
    stats.long40mLlmCalls = 0;
    stats.thinkInjectedCalls = 0;
    stats.hungSegmentTriggered = 0;
    stats.hungSegmentClientAborted = 0;
    stats.extendedParamsRejected400 = 0;
    stats.preflightCalls = 0;
    stats.lockedGlossaryInjectedCalls = 0;
    stats.capturedTranslateSystemPrompts = [];
    stats.timedtextRequests = [];
    stats.capturedChatBodies = [];
    stats.recentRequests = [];
  };

  let boundOrigin = '';

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', boundOrigin || 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (req.method === 'OPTIONS') {
        setCors(res);
        res.writeHead(204);
        res.end();
        return;
      }

      // Telemetry & control endpoints
      if (pathname === '/__stats') {
        sendJson(res, 200, stats);
        return;
      }
      if (pathname === '/__control') {
        if (reqUrl.searchParams.get('reset') === '1') resetStats();
        if (reqUrl.searchParams.get('resetChaos') === '1') resetChaos();
        if (reqUrl.searchParams.has('dropOnce')) {
          stats.dropOnceArmed = reqUrl.searchParams.get('dropOnce') === '1';
        }
        if (reqUrl.searchParams.has('biliSubtitleAbsolute')) {
          stats.biliSubtitleAbsolute = reqUrl.searchParams.get('biliSubtitleAbsolute') === '1';
        }
        if (reqUrl.searchParams.has('overrideDelayMs')) {
          const v = reqUrl.searchParams.get('overrideDelayMs');
          chaos.overrideDelayMs = v === '' || v === 'null' ? null : Number.parseInt(v, 10);
        }
        if (reqUrl.searchParams.has('overrideThink')) {
          const v = reqUrl.searchParams.get('overrideThink');
          chaos.overrideThink = v === '' || v === 'null' ? null : v === '1' || v === 'true';
        }
        if (reqUrl.searchParams.has('hangNthSegmentCall')) {
          chaos.hangNthSegmentCall = Number.parseInt(reqUrl.searchParams.get('hangNthSegmentCall') || '0', 10) || 0;
          chaos.segmentCallsSinceArm = 0;
        }
        if (reqUrl.searchParams.has('rejectExtendedParamsOnce')) {
          chaos.rejectExtendedParamsOnce = reqUrl.searchParams.get('rejectExtendedParamsOnce') === '1';
        }
        sendJson(res, 200, { ok: true, stats, chaos });
        return;
      }

      // Mock HTML pages
      if (pathname === '/youtube' || pathname === '/watch') {
        const vid = reqUrl.searchParams.get('v') || 'demo123';
        const scene = reqUrl.searchParams.get('scene') || '';
        record('GET', pathname + reqUrl.search, 'youtube-page');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "require-trusted-types-for 'script'",
          'Cache-Control': 'no-store',
        });
        res.end(renderYoutubeHtml(boundOrigin, vid, scene));
        return;
      }
      if (pathname === '/bilibili' || pathname.startsWith('/video/')) {
        const bvid =
          reqUrl.searchParams.get('bvid') ||
          (pathname.startsWith('/video/') ? pathname.split('/')[2] : 'BV1demo') ||
          'BV1demo';
        const p = reqUrl.searchParams.get('p') || '1';
        const ssrListOnly = reqUrl.searchParams.get('ssr_list') === '1';
        record('GET', pathname + reqUrl.search, `bilibili-page${ssrListOnly ? '(ssr-list)' : ''}`);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderBilibiliHtml(bvid, p, ssrListOnly));
        return;
      }
      if (pathname === '/x-feed' || pathname.startsWith('/i/status/')) {
        const mode = reqUrl.searchParams.get('mode') || reqUrl.searchParams.get('card') || 'split';
        const statusId =
          reqUrl.searchParams.get('status') ||
          (pathname.startsWith('/i/status/') ? pathname.split('/')[3] : '1900123456') ||
          '1900123456';
        record('GET', pathname + reqUrl.search, `x-feed(${mode})`);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderXFeedHtml(mode, statusId));
        return;
      }
      if (pathname === '/html5-nosub') {
        record('GET', pathname, 'html5-nosub');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderHtml5NoSubHtml());
        return;
      }
      if (pathname === '/html5-vtt') {
        record('GET', pathname, 'html5-vtt');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderHtml5VttHtml());
        return;
      }
      if (pathname === '/html5-dynamic-vtt') {
        record('GET', pathname, 'html5-dynamic-vtt');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderHtml5DynamicVttHtml());
        return;
      }
      if (pathname === '/magazine-ambient') {
        const withRealVideo = reqUrl.searchParams.get('withRealVideo') === '1';
        record('GET', pathname + reqUrl.search, `magazine-ambient(real=${withRealVideo})`);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "require-trusted-types-for 'script'",
          'Cache-Control': 'no-store',
        });
        res.end(renderMagazineAmbientHtml(withRealVideo));
        return;
      }

      // Media & posters
      if (pathname === '/media/demo' || pathname === '/media/demo.webm') {
        const media = getDemoMedia();
        sendWithRange(req, res, media.buf, media.contentType);
        return;
      }
      if (pathname === '/media/demo.wav') {
        sendWithRange(req, res, SILENT_WAV, 'audio/wav');
        return;
      }
      if (pathname === '/media/long40m.wav') {
        sendWithRange(req, res, LONG_40M_WAV, 'audio/wav');
        return;
      }
      if (pathname === '/media/speech-16k.wav') {
        record('GET', pathname, 'speech-16k-wav');
        sendWithRange(req, res, SPEECH_SINE_WAV, 'audio/wav');
        return;
      }
      if (pathname === '/media/poster-yt.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(
          buildPosterSvg(
            'Stream & Segment AI Subtitles',
            'Myers Diff Alignment · Context-Aware Translation',
            '#818CF8',
            '#131829',
            '#090B10',
          ),
        );
        return;
      }
      if (pathname === '/media/poster-yt-long40m.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(
          buildPosterSvg(
            '40-Min Lecture · Playhead-First Sprint Pipeline',
            '3,367 Words · 320ms LLM Latency · <think> Strip · 12:00 Instant Subtitle',
            '#34D399',
            '#0F1F2E',
            '#090C14',
          ),
        );
        return;
      }
      if (pathname === '/media/poster-yt-claude.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(
          buildPosterSvg(
            '10 Practical Claude Code Tips',
            'Complete Spoken Clauses · Proper Casing & Punctuation · 1:1 Bilingual Alignment',
            '#F59E0B',
            '#1B1726',
            '#0B0D14',
          ),
        );
        return;
      }
      if (pathname === '/media/poster-yt-bluray-dark.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(buildBlurayDarkCinemaPosterSvg());
        return;
      }
      if (pathname === '/media/poster-yt-bluray-snow.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(buildBrightSnowPosterSvg());
        return;
      }
      if (pathname === '/media/poster-yt-music-live.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(buildLiveConcertPosterSvg());
        return;
      }
      if (pathname === '/media/poster-bili.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(
          buildPosterSvg(
            'Bilibili AI 字幕对齐演示',
            'BV1demo · ai-en → zh-CN 双语字幕测试',
            '#38BDF8',
            '#111B29',
            '#090C12',
          ),
        );
        return;
      }
      if (pathname === '/media/poster-x.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(
          buildPosterSvg(
            'X / Twitter HLS Subtitle Stream',
            'Passive .m3u8 + WebVTT Capture · Compact Mini Pill',
            '#1D9BF0',
            '#0C1622',
            '#05070B',
          ),
        );
        return;
      }
      if (pathname === '/media/poster-html5.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
        res.end(
          buildPosterSvg(
            'Generic HTML5 Video Stream',
            'Standard <video> element without embedded captions',
            '#34D399',
            '#101D1B',
            '#090C0E',
          ),
        );
        return;
      }

      // Platform caption & metadata endpoints
      if (pathname === '/api/timedtext') {
        const vid = reqUrl.searchParams.get('v') || 'demo123';
        const lang = reqUrl.searchParams.get('lang') || '';
        const kind = reqUrl.searchParams.get('kind') || '';
        stats.timedtextCalls++;
        stats.timedtextRequests.push({ vid, lang, kind });
        record('GET', pathname + reqUrl.search, `vid=${vid},lang=${lang}`);
        if (vid === 'demo456') {
          sendJson(res, 200, { wireMagic: 'pb3', events: [] });
        } else if (vid === 'long40m' || vid === 'chaos40m') {
          sendJson(res, 200, CACHED_LONG_40M_JSON3);
        } else if (vid === 'claudecode') {
          sendJson(res, 200, buildYoutubeJson3ClaudeCode());
        } else if (vid === 'bluray') {
          sendJson(res, 200, buildYoutubeJson3Bluray());
        } else if (vid === 'multilang_live') {
          if (lang.toLowerCase().startsWith('en')) {
            sendJson(res, 200, buildYoutubeJson3MultilangSparseEn());
          } else {
            sendJson(res, 200, buildYoutubeJson3MultilangLive());
          }
        } else {
          sendJson(res, 200, buildYoutubeJson3Demo123());
        }
        return;
      }
      if (pathname === '/youtubei/v1/player') {
        const raw = await readRequestBody(req);
        let vid = 'demo123';
        try {
          const parsed = JSON.parse(raw.toString('utf8'));
          if (parsed?.videoId) vid = parsed.videoId;
        } catch {
          // ignore
        }
        record('POST', pathname, `vid=${vid}`);
        sendJson(res, 200, makeYoutubePlayerResponse(boundOrigin, vid));
        return;
      }
      if (pathname === '/x/player/wbi/v2') {
        const bvid = reqUrl.searchParams.get('bvid') || 'BV1demo';
        const cid = Number.parseInt(reqUrl.searchParams.get('cid') || '20001', 10) || 20001;
        stats.biliPlayerCalls++;
        record('GET', pathname + reqUrl.search, `bvid=${bvid}`);
        const subUrl = stats.biliSubtitleAbsolute
          ? `${boundOrigin}/aisubtitle/demo.json`
          : '/aisubtitle/demo.json';
        sendJson(res, 200, {
          code: 0,
          message: '0',
          data: {
            aid: 10001,
            bvid,
            cid,
            need_login_subtitle: false,
            subtitle: {
              allow_submit: false,
              lan: 'ai-en',
              lan_doc: '英语（自动生成）',
              subtitles: [
                {
                  id: 900001,
                  id_str: '900001',
                  lan: 'ai-en',
                  lan_doc: '英语（自动生成）',
                  is_lock: false,
                  subtitle_url: subUrl,
                  type: 1,
                  ai_type: 0,
                  ai_status: 2,
                },
              ],
            },
          },
        });
        return;
      }
      if (pathname === '/aisubtitle/demo.json' || pathname === '/bfs/subtitle/manual-ssr.json') {
        stats.biliSubtitleCalls++;
        record('GET', pathname, 'bili-sub');
        const sub = buildBilibiliSubtitleJson();
        if (pathname.includes('/bfs/subtitle/')) {
          sub.type = 'subtitle';
        }
        sendJson(res, 200, sub);
        return;
      }
      if (pathname === '/sample.vtt') {
        setCors(res);
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(buildSampleVtt());
        return;
      }
      if (pathname === '/hls/x-master.m3u8' || pathname === '/hls/x-subs.m3u8') {
        stats.xHlsM3u8Calls++;
        record('GET', pathname, 'x-hls-m3u8');
        setCors(res);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(pathname === '/hls/x-master.m3u8' ? buildXHlsMasterM3u8() : buildXHlsSubsM3u8());
        return;
      }
      if (pathname === '/hls/x-en-seg1.vtt') {
        stats.xHlsVttCalls++;
        record('GET', pathname, 'x-hls-vtt');
        setCors(res);
        res.writeHead(200, {
          'Content-Type': 'text/vtt; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(buildXHlsVtt());
        return;
      }

      // OpenAI-compatible & Anthropic /v1/models
      if ((pathname === '/v1/models' || pathname === '/models') && req.method === 'GET') {
        stats.modelsCalls++;
        const auth = String(req.headers.authorization || '');
        const xApiKey = String(req.headers['x-api-key'] || '');
        if (auth.includes('sk-bad') || xApiKey.includes('sk-bad')) {
          stats.llmAuthErrors++;
          sendJson(res, 401, {
            error: { message: 'Invalid API key provided', code: 'invalid_api_key' },
          });
          return;
        }
        record('GET', pathname, 'models');
        sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'mock-llm-1', object: 'model' },
            { id: 'deepseek-chat', object: 'model' },
            { id: 'deepseek-reasoner', object: 'model' },
            { id: 'gpt-4.1-mini', object: 'model' },
            { id: 'gpt-5-mini', object: 'model' },
            { id: 'deepseek-ai/DeepSeek-V3', object: 'model' },
            { id: 'Qwen/Qwen3-32B', object: 'model' },
            { id: 'claude-haiku-4-5', object: 'model', type: 'model', display_name: 'Claude Haiku 4.5' },
            { id: 'whisper-large-v3-turbo', object: 'model' },
          ],
        });
        return;
      }

      // Deepgram REST project/health check stub
      if (pathname === '/v1/projects' && req.method === 'GET') {
        const auth = String(req.headers.authorization || '');
        if (auth.includes('sk-bad')) {
          sendJson(res, 401, { err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials' });
          return;
        }
        sendJson(res, 200, { projects: [{ project_id: 'mock-project', name: 'SubFlow Mock' }] });
        return;
      }

      // Anthropic Claude native endpoint stub (/v1/messages)
      if ((pathname === '/v1/messages' || pathname === '/messages') && req.method === 'POST') {
        stats.anthropicCalls++;
        stats.llmCalls++;
        const xApiKey = String(req.headers['x-api-key'] || '').trim();
        const anthropicVersion = String(req.headers['anthropic-version'] || '').trim();

        if (!xApiKey || xApiKey.includes('sk-bad')) {
          stats.anthropicAuthErrors++;
          stats.llmAuthErrors++;
          record('POST', pathname, '401 anthropic x-api-key');
          sendJson(res, 401, {
            type: 'error',
            error: {
              type: 'authentication_error',
              message: 'invalid x-api-key',
            },
          });
          return;
        }

        if (!anthropicVersion) {
          record('POST', pathname, '400 missing anthropic-version');
          sendJson(res, 400, {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'anthropic-version header is required',
            },
          });
          return;
        }

        const raw = await readRequestBody(req);
        let body = {};
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          sendJson(res, 400, {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Invalid JSON body' },
          });
          return;
        }

        const cacheCtrl = hasAnthropicCacheControl(body);
        if (cacheCtrl) {
          stats.anthropicCacheControlCalls++;
        }

        const systemText = flattenAnthropicContent(body.system);
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const userMessages = messages.filter((m) => m?.role === 'user');
        const userText = userMessages.map((m) => flattenAnthropicContent(m.content)).join('\n');
        const firstUserText = flattenAnthropicContent(userMessages[0]?.content);
        const allText = `${systemText}\n${userText}`;

        const dispatched = dispatchLlmPrompt({
          systemText,
          userText,
          firstUserText,
          forceJsonObject: false,
          reqUrl,
          stats,
        });

        const inputTokens = Math.max(12, Math.ceil(allText.length / 4));
        const outputTokens = Math.max(4, Math.ceil(dispatched.content.length / 4));
        const cacheReadInputTokens = cacheCtrl ? Math.max(16, Math.ceil(systemText.length / 4)) : 0;

        record('POST', pathname, `anthropic:${dispatched.kind}${cacheCtrl ? '+cache' : ''}`);
        sendJson(res, 200, {
          id: `msg_mock_${stats.anthropicCalls}`,
          type: 'message',
          role: 'assistant',
          model: body.model || 'claude-haiku-4-5',
          content: [{ type: 'text', text: dispatched.content }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: cacheReadInputTokens,
          },
        });
        return;
      }

      // OpenAI-compatible LLM stub
      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        stats.llmCalls++;
        const auth = String(req.headers.authorization || '');
        if (auth.trim() === 'Bearer sk-bad' || auth.includes('sk-bad')) {
          stats.llmAuthErrors++;
          record('POST', pathname, '401 sk-bad');
          sendJson(res, 401, {
            error: {
              message: 'Incorrect API key provided: sk-bad',
              type: 'invalid_request_error',
              code: 'invalid_api_key',
            },
          });
          return;
        }
        const raw = await readRequestBody(req);
        let body = {};
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          sendJson(res, 400, { error: { message: 'Invalid JSON body' } });
          return;
        }
        stats.capturedChatBodies.push({
          ts: Date.now(),
          model: body.model || '',
          temperature: body.temperature,
          max_tokens: body.max_tokens,
          max_completion_tokens: body.max_completion_tokens,
          enable_thinking: body.enable_thinking,
          reasoning_effort: body.reasoning_effort,
          hasResponseFormat: Boolean(body.response_format),
          rawKeys: Object.keys(body),
        });
        if (stats.capturedChatBodies.length > 60) {
          stats.capturedChatBodies.shift();
        }

        if (
          chaos.rejectExtendedParamsOnce &&
          (body.enable_thinking !== undefined || body.reasoning_effort !== undefined)
        ) {
          chaos.rejectExtendedParamsOnce = false;
          stats.extendedParamsRejected400++;
          record('POST', pathname, '400 reject-extended-params-once');
          sendJson(res, 400, {
            error: {
              message: 'Unrecognized request argument: enable_thinking / reasoning_effort',
              type: 'invalid_request_error',
            },
          });
          return;
        }

        const messages = Array.isArray(body.messages) ? body.messages : [];
        const systemText = messages
          .filter((m) => m?.role === 'system')
          .map((m) => String(m.content || ''))
          .join('\n');
        const userMessages = messages.filter((m) => m?.role === 'user');
        const userText = userMessages.map((m) => String(m.content || '')).join('\n');
        const firstUserText = String(userMessages[0]?.content || '');
        const allText = `${systemText}\n${userText}`;
        const forceJsonObject = body?.response_format?.type === 'json_object';

        const dispatched = dispatchLlmPrompt({
          systemText,
          userText,
          firstUserText,
          forceJsonObject,
          reqUrl,
          stats,
        });

        const matchedLong40m = isLong40mPrompt(allText);
        if (matchedLong40m) {
          stats.long40mLlmCalls++;
        }

        // Chaos: simulate single-chunk segmentation upstream hang (Check 29)
        if (dispatched.kind === 'segment' && chaos.hangNthSegmentCall > 0) {
          chaos.segmentCallsSinceArm++;
          if (chaos.segmentCallsSinceArm === chaos.hangNthSegmentCall) {
            chaos.hangNthSegmentCall = 0;
            stats.hungSegmentTriggered++;
            record('POST', pathname, 'segment(HUNG-UPSTREAM)');
            await new Promise((resolve) => {
              let settled = false;
              const sock = res.socket || req.socket;
              const cleanup = () => {
                res.removeListener('close', onAbortClose);
                sock?.removeListener?.('close', onAbortClose);
              };
              const onAbortClose = () => {
                if (settled) return;
                settled = true;
                clearTimeout(safetyCap);
                cleanup();
                if (!res.writableFinished) {
                  stats.hungSegmentClientAborted++;
                }
                resolve();
              };
              const safetyCap = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                if (!res.writableEnded && !res.destroyed) {
                  sendJson(res, 504, { error: { message: 'Gateway timeout safety cap (35s)' } });
                }
                resolve();
              }, 35000);
              res.once('close', onAbortClose);
              sock?.once?.('close', onAbortClose);
            });
            return;
          }
        }

        const effectiveDelayMs =
          chaos.overrideDelayMs !== null ? chaos.overrideDelayMs : matchedLong40m ? 320 : 0;
        const shouldInjectThink =
          (dispatched.kind === 'segment' || dispatched.kind.startsWith('translate')) &&
          (chaos.overrideThink !== null ? chaos.overrideThink : matchedLong40m);

        if (effectiveDelayMs > 0) {
          const alive = await abortableDelay(effectiveDelayMs, res);
          if (!alive || res.writableEnded || res.destroyed) return;
        }

        let finalContent = dispatched.content;
        if (shouldInjectThink) {
          stats.thinkInjectedCalls++;
          finalContent = `${THINK_POLLUTION_PREFIX}${dispatched.content}`;
        }

        record(
          'POST',
          pathname,
          `${dispatched.kind}${effectiveDelayMs > 0 ? `+${effectiveDelayMs}ms` : ''}${shouldInjectThink ? '+think' : ''}`,
        );
        sendJson(res, 200, {
          id: `chatcmpl-mock-${stats.llmCalls}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'mock-llm-1',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: finalContent },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: Math.max(10, Math.ceil(allText.length / 4)),
            completion_tokens: Math.max(4, Math.ceil(dispatched.content.length / 4)),
            total_tokens:
              Math.max(10, Math.ceil(allText.length / 4)) +
              Math.max(4, Math.ceil(dispatched.content.length / 4)),
          },
        });
        return;
      }

      // Gemini stub
      if (pathname.startsWith('/v1beta/models')) {
        stats.geminiCalls++;
        const apiKey = String(
          req.headers['x-goog-api-key'] || reqUrl.searchParams.get('key') || '',
        );
        if (apiKey.includes('sk-bad')) {
          sendJson(res, 401, { error: { code: 401, message: 'API key not valid' } });
          return;
        }
        if (req.method === 'POST' && pathname.includes(':generateContent')) {
          const raw = await readRequestBody(req);
          const textIn = raw.toString('utf8');
          let systemText = '';
          let userText = textIn;
          try {
            const parsed = JSON.parse(textIn);
            systemText =
              parsed?.systemInstruction?.parts?.map((p) => p?.text || '').join('\n') || '';
            userText =
              parsed?.contents
                ?.flatMap((c) => c?.parts?.map((p) => p?.text || '') || [])
                .join('\n') || textIn;
          } catch {
            // ignore
          }
          const dispatched = dispatchLlmPrompt({
            systemText,
            userText,
            firstUserText: userText,
            forceJsonObject: false,
            reqUrl,
            stats,
          });
          record('POST', pathname, `gemini:${dispatched.kind}`);
          sendJson(res, 200, {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: dispatched.content }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: Math.max(10, Math.ceil((systemText.length + userText.length) / 4)),
              candidatesTokenCount: Math.max(4, Math.ceil(dispatched.content.length / 4)),
            },
          });
          return;
        }
        sendJson(res, 200, {
          models: [{ name: 'models/gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash Lite' }],
        });
        return;
      }

      // Groq / OpenAI-compatible Whisper HTTP stub (supports 1.8s local Studio WAV upload + healthCheck)
      if (pathname === '/v1/audio/transcriptions' && req.method === 'POST') {
        stats.asrHttpCalls++;
        const auth = String(req.headers.authorization || '');
        if (auth.includes('sk-bad')) {
          record('POST', pathname, '401 sk-bad');
          sendJson(res, 401, {
            error: { message: 'Invalid API key provided', code: 'invalid_api_key' },
          });
          return;
        }
        await readRequestBody(req);
        record('POST', pathname, 'whisper-verbose');
        sendJson(res, 200, {
          task: 'transcribe',
          language: 'english',
          duration: 1.8,
          text: STUDIO_ASR_SENTENCE.en,
          words: [
            { word: 'Welcome', start: 0.1, end: 0.28 },
            { word: 'back', start: 0.3, end: 0.46 },
            { word: 'to', start: 0.48, end: 0.58 },
            { word: 'SubFlow', start: 0.6, end: 0.86 },
            { word: 'local', start: 0.88, end: 1.06 },
            { word: 'studio', start: 1.08, end: 1.3 },
            { word: 'subtitle', start: 1.32, end: 1.54 },
            { word: 'test.', start: 1.56, end: 1.72 },
          ],
          segments: [
            {
              id: 0,
              start: 0.1,
              end: 1.72,
              text: ` ${STUDIO_ASR_SENTENCE.en}`,
            },
          ],
        });
        return;
      }

      // ElevenLabs Scribe batch stub (/v1/speech-to-text)
      if (pathname === '/v1/speech-to-text' && req.method === 'POST') {
        stats.asrHttpCalls++;
        const xiKey = String(req.headers['xi-api-key'] || req.headers.authorization || '');
        if (xiKey.includes('sk-bad')) {
          sendJson(res, 401, { detail: { status: 'invalid_api_key', message: 'Invalid API key' } });
          return;
        }
        await readRequestBody(req);
        record('POST', pathname, 'elevenlabs-scribe');
        sendJson(res, 200, {
          language_code: 'eng',
          language_probability: 0.99,
          text: STUDIO_ASR_SENTENCE.en,
          words: [
            { text: 'Welcome', start: 0.1, end: 0.28, type: 'word' },
            { text: 'back', start: 0.3, end: 0.46, type: 'word' },
            { text: 'to', start: 0.48, end: 0.58, type: 'word' },
            { text: 'SubFlow', start: 0.6, end: 0.86, type: 'word' },
            { text: 'local', start: 0.88, end: 1.06, type: 'word' },
            { text: 'studio', start: 1.08, end: 1.3, type: 'word' },
            { text: 'subtitle', start: 1.32, end: 1.54, type: 'word' },
            { text: 'test.', start: 1.56, end: 1.72, type: 'word' },
          ],
        });
        return;
      }

      // Deepgram HTTP batch stub (POST /v1/listen)
      if (pathname === '/v1/listen' && req.method === 'POST') {
        stats.asrHttpCalls++;
        const auth = String(req.headers.authorization || '');
        if (auth.includes('sk-bad')) {
          sendJson(res, 401, { err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials' });
          return;
        }
        await readRequestBody(req);
        record('POST', pathname, 'deepgram-batch');
        sendJson(res, 200, {
          metadata: { duration: 1.8, channels: 1 },
          results: {
            channels: [
              {
                alternatives: [
                  {
                    transcript: STUDIO_ASR_SENTENCE.en,
                    confidence: 0.99,
                    words: [
                      { word: 'Welcome', punctuated_word: 'Welcome', start: 0.1, end: 0.28, confidence: 0.99 },
                      { word: 'back', punctuated_word: 'back', start: 0.3, end: 0.46, confidence: 0.99 },
                      { word: 'to', punctuated_word: 'to', start: 0.48, end: 0.58, confidence: 0.99 },
                      { word: 'SubFlow', punctuated_word: 'SubFlow', start: 0.6, end: 0.86, confidence: 0.99 },
                      { word: 'local', punctuated_word: 'local', start: 0.88, end: 1.06, confidence: 0.99 },
                      { word: 'studio', punctuated_word: 'studio', start: 1.08, end: 1.3, confidence: 0.99 },
                      { word: 'subtitle', punctuated_word: 'subtitle', start: 1.32, end: 1.54, confidence: 0.99 },
                      { word: 'test.', punctuated_word: 'test.', start: 1.56, end: 1.72, confidence: 0.99 },
                    ],
                  },
                ],
              },
            ],
          },
        });
        return;
      }

      // Optional companion health stub
      if (pathname === '/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, version: '1.0.0-mock' });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Deepgram Nova-3 WebSocket stub (/v1/listen)
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols(protocols) {
      if (protocols.has('token')) return 'token';
      const first = protocols.values().next().value;
      return first || false;
    },
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', boundOrigin || 'http://127.0.0.1');
    if (reqUrl.pathname !== '/v1/listen') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const protoHeader = String(req.headers['sec-websocket-protocol'] || '');
    const parts = protoHeader
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const tokenVal = parts[0] === 'token' ? parts[1] || '' : '';
    const authHeader = String(req.headers.authorization || '');
    if (tokenVal.includes('sk-bad') || authHeader.includes('sk-bad')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    stats.asrWsConnections++;
    record('WS', req.url || '/v1/listen', 'connected');
    let emitted = false;
    let finalTimer = null;

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const text = data.toString('utf8');
        if (text.includes('CloseStream')) {
          ws.close(1000, 'CloseStream');
        }
        return;
      }
      if (!emitted && data.length > 0) {
        emitted = true;
        ws.send(
          JSON.stringify({
            type: 'Results',
            channel_index: [0, 1],
            duration: 1.0,
            start: 0.0,
            is_final: false,
            speech_final: false,
            channel: {
              alternatives: [
                {
                  transcript: 'hello from live',
                  confidence: 0.91,
                  words: [
                    { word: 'hello', start: 0.0, end: 0.32, confidence: 0.92 },
                    { word: 'from', start: 0.34, end: 0.56, confidence: 0.9 },
                    { word: 'live', start: 0.58, end: 0.92, confidence: 0.91 },
                  ],
                },
              ],
            },
          }),
        );
        finalTimer = setTimeout(() => {
          if (ws.readyState !== 1) return;
          ws.send(
            JSON.stringify({
              type: 'Results',
              channel_index: [0, 1],
              duration: 2.1,
              start: 0.0,
              is_final: true,
              speech_final: true,
              channel: {
                alternatives: [
                  {
                    transcript: 'hello from live deepgram stream',
                    confidence: 0.97,
                    words: [
                      { word: 'hello', start: 0.0, end: 0.32, confidence: 0.98 },
                      { word: 'from', start: 0.34, end: 0.56, confidence: 0.97 },
                      { word: 'live', start: 0.58, end: 0.92, confidence: 0.97 },
                      { word: 'deepgram', start: 0.95, end: 1.48, confidence: 0.96 },
                      { word: 'stream', start: 1.5, end: 2.02, confidence: 0.98 },
                    ],
                  },
                ],
              },
            }),
          );
        }, 120);
      }
    });

    ws.on('close', () => {
      if (finalTimer) clearTimeout(finalTimer);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  boundOrigin = `http://${host}:${actualPort}`;

  return {
    server,
    wss,
    host,
    port: actualPort,
    origin: boundOrigin,
    wsUrl: `ws://${host}:${actualPort}/v1/listen`,
    speechWavBuffer: SPEECH_SINE_WAV,
    long40mJson3: CACHED_LONG_40M_JSON3,
    stats,
    chaos,
    resetStats,
    resetChaos,
    async close() {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Allow standalone CLI execution: `node tests/e2e/mock-server.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const srv = await startMockServer();
  console.log(JSON.stringify({ origin: srv.origin, port: srv.port, wsUrl: srv.wsUrl }));
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
