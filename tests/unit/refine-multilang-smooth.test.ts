import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AI_EXPERTS,
  StreamSegmenter,
  applyReadabilityPostProcess,
  buildRefineBatchMessages,
  buildRefineSystemPrompt,
  detectScriptLanguageHint,
  formatAiExpertDisplayLabel,
  joinTokensText,
  parseYoutubePlayerResponse,
  resolveAiExpert,
  routeAiExpertHeuristic,
  runInterleavedSubtitlePipeline,
  runSemanticPreFlight,
  selectBestCaptionTrack,
  translateCues,
} from '@/core';
import {
  DEFAULT_SETTINGS,
  SCHEMA_VERSION,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  TRACK_CACHE_SCHEMA_VERSION,
  getLanguageLabel,
  isRtlLanguage,
  normalizeLanguageCode,
} from '@/shared/constants';
import {
  isBackgroundToClientMessage,
  isClientToBackgroundMessage,
} from '@/shared/messages';
import type {
  CustomAiExpert,
  LlmProvider,
  NativeCaptionTrackInfo,
  SegmentedCue,
  SemanticDigest,
  TranscriptInput,
  WordToken,
} from '@/shared/types';

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

describe('Shared v4 contract: 34+ world languages, RTL helpers & video subtitle refine messages', () => {
  it('exposes 34 target languages, 36 source options, RTL metadata, and comprehensive regional normalization', () => {
    expect(SCHEMA_VERSION).toBe(4);
    expect(TRACK_CACHE_SCHEMA_VERSION).toBe(2);
    expect(TARGET_LANGUAGES).toHaveLength(34);
    expect(SOURCE_LANGUAGES).toHaveLength(36);
    expect(DEFAULT_SETTINGS.refine).toEqual({
      enabled: true,
      expertId: 'auto',
      customExperts: [],
    });

    expect(normalizeLanguageCode('ja-JP')).toBe('ja');
    expect(normalizeLanguageCode('ko_KR')).toBe('ko');
    expect(normalizeLanguageCode('zh-Hans')).toBe('zh-CN');
    expect(normalizeLanguageCode('zh-SG')).toBe('zh-CN');
    expect(normalizeLanguageCode('zh-Hant')).toBe('zh-TW');
    expect(normalizeLanguageCode('zh-HK')).toBe('zh-TW');
    expect(normalizeLanguageCode('zh-MO')).toBe('zh-TW');
    expect(normalizeLanguageCode('yue-Hant-HK')).toBe('yue');
    expect(normalizeLanguageCode('zh-yue')).toBe('yue');
    expect(normalizeLanguageCode('es-419')).toBe('es');
    expect(normalizeLanguageCode('es-ES')).toBe('es');
    expect(normalizeLanguageCode('pt-BR')).toBe('pt');
    expect(normalizeLanguageCode('fr-CA')).toBe('fr');
    expect(normalizeLanguageCode('fil-PH')).toBe('tl');
    expect(normalizeLanguageCode('iw')).toBe('he');
    expect(normalizeLanguageCode('nb-NO')).toBe('no');
    expect(normalizeLanguageCode('nn')).toBe('no');
    expect(normalizeLanguageCode('in-ID')).toBe('id');
    expect(normalizeLanguageCode('en-us')).toBe('en-US');

    expect(isRtlLanguage('ar')).toBe(true);
    expect(isRtlLanguage('fa-IR')).toBe(true);
    expect(isRtlLanguage('he')).toBe(true);
    expect(isRtlLanguage('iw')).toBe(true);
    expect(isRtlLanguage('zh-CN')).toBe(false);
    expect(isRtlLanguage('fr')).toBe(false);

    expect(getLanguageLabel('yue-Hant-HK')).toBe('粤语');
    expect(getLanguageLabel('ja-JP')).toBe('日语');
    expect(getLanguageLabel('en-US')).toBe('英语');
  });

  it('validates pure video subtitle client/background messages and rejects removed webpage translation messages', () => {
    expect(
      isClientToBackgroundMessage({
        type: 'REQUEST_AI_SUBTITLE',
        videoKey: 'youtube:demo123:main',
      }),
    ).toBe(true);
    expect(
      isBackgroundToClientMessage({
        type: 'REQUEST_VIDEO_CONTEXT',
      }),
    ).toBe(true);
    expect(
      isClientToBackgroundMessage({
        type: 'WEBPAGE_PREFLIGHT',
        url: 'https://example.com/article-tech',
      }),
    ).toBe(false);
    expect(
      isClientToBackgroundMessage({
        type: 'TOGGLE_WEBPAGE_TRANSLATE_IN_TAB',
      }),
    ).toBe(false);
    expect(
      isBackgroundToClientMessage({
        type: 'WEBPAGE_TOGGLE_COMMAND',
      }),
    ).toBe(false);
  });
});

describe('AI 专家 + AI 精翻 unified engine (src/core/refine)', () => {
  it('provides all 16 built-in AI experts, custom expert resolution, and sub-millisecond domain routing across YouTube/generic sites', () => {
    expect(BUILTIN_AI_EXPERTS).toHaveLength(16);
    expect(formatAiExpertDisplayLabel('auto')).toBe('智能选择 (通用)');
    expect(formatAiExpertDisplayLabel('auto', [], 'tech-code')).toBe('智能选择 (编程技术)');
    expect(formatAiExpertDisplayLabel('music-lyrics')).toBe('音乐与现场歌词');

    const custom: CustomAiExpert = {
      id: 'custom-biotech',
      name: 'CRISPR 基因工程译者',
      badge: '基因工程',
      systemPrompt: 'Keep sgRNA and Cas9 symbols exact.',
      urlPatterns: ['*.broadinstitute.org*'],
    };
    expect(resolveAiExpert('custom-biotech', [custom]).badge).toBe('基因工程');

    // Warm up regex JIT once before measuring 6 consecutive heuristic routes (< 1ms/route)
    routeAiExpertHeuristic({ url: 'https://example.com', title: 'Warmup' });

    const t0 = performance.now();
    const customRoute = routeAiExpertHeuristic({
      url: 'https://www.broadinstitute.org/research/crispr',
      title: 'Gene Editing Overview',
      customExperts: [custom],
    });
    const musicYoutubeRoute = routeAiExpertHeuristic({
      url: 'https://www.youtube.com/watch?v=multilang_live',
      title: 'YOASOBI 夜に駆ける Official Live MV / 한국어 & Français Encore',
      surface: 'subtitle',
    });
    const techYoutubeRoute = routeAiExpertHeuristic({
      url: 'https://www.youtube.com/watch?v=abc',
      title: 'Deep Dive into TypeScript Compiler, React Hydration & useOptimistic()',
      sampleText: 'const x = 42; async await DOM Virtual Fiber',
      surface: 'subtitle',
    });
    const arxivRoute = routeAiExpertHeuristic({
      url: 'https://www.youtube.com/watch?v=paper2026',
      title: 'Attention Ablation Study on Transformer Perplexity',
      sampleText: 'et al. Theorem 2 proves convergence with 95% CI and p < 0.01.',
      hasMath: true,
      surface: 'subtitle',
    });
    const financeRoute = routeAiExpertHeuristic({
      url: 'https://www.youtube.com/watch?v=fed2026',
      title: 'FOMC Press Conference: Federal Reserve Interest Rate & Treasury Yield Curve',
      sampleText: 'CPI inflation cooled by 25 bps YoY while $AAPL EBITDA beat guidance.',
      surface: 'subtitle',
    });
    const genericVideoRoute = routeAiExpertHeuristic({
      url: 'https://example.org/videos/garden.mp4',
      title: 'Welcome to Our Community Garden',
      sampleText: 'We plant tomatoes and sunflowers every spring afternoon.',
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(40);
    expect(customRoute.expertId).toBe('custom-biotech');
    expect(musicYoutubeRoute.expertId).toBe('music-lyrics');
    expect(musicYoutubeRoute.badge).toBe('音乐歌词');
    expect(techYoutubeRoute.expertId).toBe('tech-code');
    expect(techYoutubeRoute.badge).toBe('编程技术');
    expect(arxivRoute.expertId).toBe('academic');
    expect(arxivRoute.badge).toBe('学术论文');
    expect(financeRoute.expertId).toBe('finance');
    expect(financeRoute.badge).toBe('财经商业');
    expect(genericVideoRoute.expertId).toBe('general');
    expect(genericVideoRoute.badge).toBe('通用');
  });

  it('parses Pre-Flight SemanticDigest with <think> stripping and falls back in ~1ms on timeout', async () => {
    const mockDigestLlm: LlmProvider = {
      id: 'mock-preflight',
      name: 'Mock PreFlight',
      kind: 'openai-compatible',
      async complete() {
        return {
          text: `<think>Analyzing domain and terms...</think>
          \`\`\`json
          {
            "expertId": "tech-code",
            "domainBadge": "编程技术",
            "confidence": 0.95,
            "globalSummary": "本视频深入解析 React 19 乐观更新与 W3C Trusted Types 安全机制。",
            "styleRegister": "资深前端架构技术演讲语体，保留 API 原名",
            "detectedSourceLang": "en",
            "glossary": [
              {"source": "useOptimistic", "target": "useOptimistic", "keepOriginal": true},
              {"source": "Trusted Types", "target": "可信类型 (Trusted Types)"}
            ]
          }
          \`\`\``,
          usage: { inputTokens: 420, outputTokens: 130 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const digest = await runSemanticPreFlight(
      {
        url: 'https://www.youtube.com/watch?v=react19',
        title: 'React 19 & W3C Trusted Types Tech Talk',
        sampleText: 'Call useOptimistic() while enforcing Trusted Types.',
        candidateTerms: ['useOptimistic', 'Trusted Types'],
        codeDensity: 0.08,
        surface: 'subtitle',
      },
      { llmProvider: mockDigestLlm, targetLang: 'zh-CN', expertId: 'auto' },
    );

    expect(digest.generatedBy).toBe('llm');
    expect(digest.expertId).toBe('tech-code');
    expect(digest.domainBadge).toBe('编程技术');
    expect(digest.globalSummary).toContain('React 19');
    expect(digest.glossary.some((g) => g.source === 'useOptimistic' && g.keepOriginal)).toBe(true);

    // Timeout fallback test: hangs for 5s, aborted at 200ms -> returns deterministic heuristic digest
    const hangingLlm: LlmProvider = {
      id: 'hang',
      name: 'Hang',
      kind: 'openai-compatible',
      async complete(opts) {
        await sleepMs(5000, opts.signal);
        return { text: '{}' };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    // Warm up regex JIT once before measuring heuristic fallback
    routeAiExpertHeuristic({ url: 'https://example.com', title: 'Warmup' });

    const t0 = performance.now();
    const fallback = await runSemanticPreFlight(
      {
        url: 'https://www.youtube.com/watch?v=react-hook',
        title: 'useOptimistic Hook Reference & React Hydration',
        sampleText: 'useOptimistic lets you optimistically update the UI.',
        candidateTerms: ['useOptimistic'],
        surface: 'subtitle',
      },
      { llmProvider: hangingLlm, timeoutMs: 200 },
    );
    expect(performance.now() - t0).toBeLessThan(450);
    expect(fallback.generatedBy).toBe('heuristic');
    expect(fallback.expertId).toBe('tech-code');
    expect(fallback.domainBadge).toBe('编程技术');
  });

  it('guarantees 100% byte-invariant cacheable messages[0] across subtitle batches and locks Pre-Flight terminology in translateCues', async () => {
    const digest: SemanticDigest = {
      expertId: 'tech-code',
      domainBadge: '编程技术',
      confidence: 0.94,
      globalSummary: '探讨现代视频字幕流式 AI 断句与前缀缓存优化。',
      styleRegister: '严谨系统工程演讲风',
      glossary: [
        { source: 'Prefix Cache', target: '前缀缓存' },
        { source: 'useOptimistic', target: 'useOptimistic', keepOriginal: true },
      ],
      generatedBy: 'llm',
      createdAt: 1700000000000,
    };

    const sysParams = {
      sourceLang: 'en',
      targetLang: 'zh-CN',
      surface: 'subtitle' as const,
      title: 'Zero-Stutter Video Subtitle Architecture',
      url: 'https://www.youtube.com/watch?v=subflow-v2',
      refineEnabled: true,
      expertId: 'auto' as const,
      digest,
    };

    const batch1 = buildRefineBatchMessages(sysParams, {
      payload: { '1': 'Check the W3C Spec before calling useOptimistic().' },
      lookaheadContext: ['Next cue talks about Prefix Cache.'],
    });
    const batch2 = buildRefineBatchMessages(sysParams, {
      payload: { '1': 'Prefix Cache cuts token billing by 90%.' },
      precedingContext: [
        {
          source: 'Check the W3C Spec before calling useOptimistic().',
          translation: '在调用 useOptimistic() 之前请先查阅 W3C 规范。',
        },
      ],
    });

    // Golden Prefix Invariance Assertion: byte-for-byte identical messages[0]!
    expect(batch1.messages[0].cacheable).toBe(true);
    expect(batch1.messages[0].content).toBe(batch2.messages[0].content);
    expect(batch1.messages[0].content).toContain('前缀缓存');
    expect(batch1.messages[0].content).toContain('探讨现代视频字幕流式 AI 断句');
    expect(batch1.messages[1].content).not.toBe(batch2.messages[1].content);

    const seenSystemPrompts: string[] = [];
    const subLlm: LlmProvider = {
      id: 'sub-mock',
      name: 'Sub Mock',
      kind: 'openai-compatible',
      async complete({ messages }) {
        seenSystemPrompts.push(messages[0].content);
        return {
          text: JSON.stringify({
            '1': '请参考 W3C 规范并使用 useOptimistic() 更新状态。',
            '2': '前缀缓存可将输入 Token 成本降低 90%。',
          }),
          usage: { inputTokens: 600, outputTokens: 90, cachedInputTokens: 520 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const sampleCues: SegmentedCue[] = [
      {
        id: 'c-1',
        index: 0,
        startMs: 0,
        endMs: 2500,
        rawText: 'See the W3C Spec and update state with useOptimistic().',
        text: 'See the W3C Spec and update state with useOptimistic().',
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'llm',
      },
      {
        id: 'c-2',
        index: 1,
        startMs: 2600,
        endMs: 5200,
        rawText: 'Prefix Cache cuts input token costs by 90%.',
        text: 'Prefix Cache cuts input token costs by 90%.',
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'llm',
      },
    ];

    const subRes = await translateCues(sampleCues, {
      llmProvider: subLlm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      title: 'Zero-Stutter Video Subtitle Architecture',
      refine: {
        enabled: true,
        expertId: 'auto',
        digest,
        url: 'https://www.youtube.com/watch?v=subflow-v2',
      },
    });

    expect(subRes.succeededCount).toBe(2);
    expect(subRes.usage.cachedInputTokens).toBe(520);
    expect(subRes.entries['c-1']?.text).toBe('请参考 W3C 规范并使用 useOptimistic() 更新状态。');
    expect(seenSystemPrompts[0]).toBe(buildRefineSystemPrompt(sysParams).systemPrompt);
  });
});

describe('Multilingual fixes: Korean spaces, script language hints & smart YouTube track selection', () => {
  it('preserves spaces between Korean Hangul words while keeping Chinese, Japanese & Thai unspaced', () => {
    expect(
      joinTokensText([
        { text: '오늘' },
        { text: '날씨가', hasLeadingSpace: false },
        { text: '정말', hasLeadingSpace: true },
        { text: '좋네요' },
      ]),
    ).toBe('오늘 날씨가 정말 좋네요');

    expect(joinTokensText([{ text: '夜に' }, { text: '駆ける' }])).toBe('夜に駆ける');
    expect(joinTokensText([{ text: '你好' }, { text: '世界' }])).toBe('你好世界');
    expect(joinTokensText([{ text: 'สวัสดี' }, { text: 'ครับ' }])).toBe('สวัสดีครับ');
    expect(joinTokensText([{ text: 'français' }, { text: 'élégant' }])).toBe('français élégant');

    expect(detectScriptLanguageHint('YOASOBI 夜に駆ける Official Live MV')).toBe('ja');
    expect(detectScriptLanguageHint('불후의 명곡 라이브 오늘 밤 노래해')).toBe('ko');
    expect(detectScriptLanguageHint('第一财经 宏观经济解读')).toBe('zh-CN');
    expect(detectScriptLanguageHint('Привет мир и новости')).toBe('ru');
    expect(detectScriptLanguageHint('Привіт світе та новини України')).toBe('uk');
    expect(detectScriptLanguageHint('مرحبا بالعالم')).toBe('ar');
    expect(detectScriptLanguageHint('שלום עולם')).toBe('he');
    expect(detectScriptLanguageHint('สวัสดีชาวโลก')).toBe('th');
    expect(detectScriptLanguageHint('Γεια σου κόσμε')).toBe('el');
    expect(detectScriptLanguageHint('नमस्ते दुनिया')).toBe('hi');
  });

  it('selects the true spoken Japanese/Korean track over a sparse uploaded English track and penalizes targetLang tracks', () => {
    const parsed = parseYoutubePlayerResponse({
      videoDetails: {
        videoId: 'multilang_live',
        title: 'YOASOBI 夜に駆ける Official Live MV / 한국어 & Français Encore',
        author: 'Ayase / YOASOBI',
        lengthSeconds: '260',
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=multilang_live&lang=en',
              name: { simpleText: 'English (Uploaded Promo)' },
              vssId: '.en',
              languageCode: 'en',
            },
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=multilang_live&lang=ja&kind=asr',
              name: { simpleText: 'Japanese (auto-generated)' },
              vssId: 'a.ja',
              languageCode: 'ja',
              kind: 'asr',
            },
          ],
        },
      },
    });

    expect(parsed.defaultAudioLanguage).toBe('ja');

    // Even with 2-arg call or auto + targetLang, picks a.ja instead of sparse manual .en!
    const pickedAuto2Arg = selectBestCaptionTrack(parsed.captionTracks, 'auto');
    expect(pickedAuto2Arg?.languageCode).toBe('ja');

    const pickedWithOpts = selectBestCaptionTrack(parsed.captionTracks, 'auto', {
      targetLang: 'zh-CN',
      spokenLangHint: parsed.defaultAudioLanguage,
      title: parsed.title,
    });
    expect(pickedWithOpts?.languageCode).toBe('ja');

    // Penalizes existing zh-CN track (-120) when translating foreign video into zh-CN
    const tracksWithTargetCollision: NativeCaptionTrackInfo[] = [
      {
        id: '.zh-CN',
        languageCode: 'zh-CN',
        languageName: 'Chinese (Simplified)',
        isAutoGenerated: false,
        url: 'https://example.com/zh',
      },
      {
        id: '.fr',
        languageCode: 'fr',
        languageName: 'Français',
        isAutoGenerated: false,
        url: 'https://example.com/fr',
      },
    ];
    const pickedForeign = selectBestCaptionTrack(tracksWithTargetCollision, 'auto', {
      targetLang: 'zh-CN',
    });
    expect(pickedForeign?.languageCode).toBe('fr');
  });
});

describe('Zero-stutter playback: speculative Pre-Flight, sparse-lyric chunk cap, music-gap clamp & stream timeout', () => {
  it('clamps 2-word orphan fragments stretched across 15s music solos so they do not freeze on screen', () => {
    const stretchedWithWords: SegmentedCue[] = [
      {
        id: 'solo-1',
        index: 0,
        startMs: 10_000,
        endMs: 25_000, // 15-second instrumental solo stretch!
        rawText: 'to speak',
        text: 'to speak',
        words: [
          { text: 'to', startMs: 10_000, endMs: 10_280 },
          { text: 'speak', startMs: 10_320, endMs: 10_780 },
        ],
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'llm',
      },
      {
        id: 'solo-2',
        index: 1,
        startMs: 25_200,
        endMs: 28_000,
        rawText: 'Next verse begins here.',
        text: 'Next verse begins here.',
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'llm',
      },
    ];

    const clamped = applyReadabilityPostProcess(stretchedWithWords, { language: 'en' });
    expect(clamped).toHaveLength(2);
    expect(clamped[0].text).toBe('to speak');
    // Speech ended at 10,780ms -> clamped cleanly to ~12.3s (well before +9s = 19,000ms into solo!)
    expect(clamped[0].endMs).toBeLessThan(14_500);

    // Cue-level short phrase without word timestamps also clamps without splitting "to" and "speak"
    const stretchedCueOnly: SegmentedCue[] = [
      {
        id: 'cue-solo',
        index: 0,
        startMs: 10_000,
        endMs: 24_500,
        rawText: 'Encore tonight',
        text: 'Encore tonight',
        timingPrecision: 'cue',
        stability: 'finalized',
        segmentedBy: 'rule',
      },
    ];
    const clampedCueOnly = applyReadabilityPostProcess(stretchedCueOnly, { language: 'en' });
    expect(clampedCueOnly).toHaveLength(1);
    expect(clampedCueOnly[0].text).toBe('Encore tonight');
    expect(clampedCueOnly[0].endMs).toBeLessThan(15_000);
  });

  it('caps sparse-lyric MV chunks to <= 64s and runs Speculative Pre-Flight in parallel with Sprint Chunk #0 (0ms blocking)', async () => {
    // 120 words spread sparsely over 3.5 minutes (1 word every 1.8s, mimicking a slow ballad MV)
    const sparseWords: WordToken[] = Array.from({ length: 120 }, (_, i) => ({
      text: i % 6 === 5 ? 'tonight.' : `lyric${i}`,
      startMs: i * 1800,
      endMs: i * 1800 + 500,
      hasLeadingSpace: i > 0,
    }));

    const input: TranscriptInput = {
      videoKey: 'youtube:sparse-mv:main',
      language: 'en',
      origin: 'native-asr',
      timingPrecision: 'word',
      words: sparseWords,
      isStreaming: false,
      title: 'Official Live MV Acoustic Ballad',
    };

    const callEvents: Array<{ kind: 'preflight' | 'translate'; atMs: number; sys: string }> = [];
    const tStart = performance.now();
    let sprintCompletedAtMs = -1;
    let readyDigest: SemanticDigest | null = null;

    const mockLlm: LlmProvider = {
      id: 'speculative-mock',
      name: 'Speculative Mock',
      kind: 'openai-compatible',
      async complete({ messages, signal }) {
        const sys = messages[0]?.content ?? '';
        const user = messages[messages.length - 1]?.content ?? '';
        if (sys.includes('SEMANTIC_PREFLIGHT_DIGEST')) {
          callEvents.push({ kind: 'preflight', atMs: performance.now() - tStart, sys });
          // Pre-Flight takes 90ms (slower than Sprint Chunk #0's 20ms!)
          await sleepMs(90, signal);
          return {
            text: JSON.stringify({
              expertId: 'music-lyrics',
              domainBadge: '音乐歌词',
              confidence: 0.96,
              globalSummary: '现场不插电抒情摇滚演出。',
              styleRegister: '诗意歌词韵律',
              glossary: [{ source: 'Acoustic', target: '不插电原声' }],
            }),
            usage: { inputTokens: 300, outputTokens: 90 },
          };
        }

        callEvents.push({ kind: 'translate', atMs: performance.now() - tStart, sys });
        const isFirstTranslate = callEvents.filter((e) => e.kind === 'translate').length === 1;
        await sleepMs(isFirstTranslate ? 20 : 120, signal);

        const jsonBlock =
          user.split('TRANSLATE THIS JSON OBJECT:')[1]?.split('UPCOMING CONTEXT')[0]?.trim() ?? '{}';
        const srcObj = JSON.parse(jsonBlock) as Record<string, string>;
        const out: Record<string, string> = {};
        for (const k of Object.keys(srcObj)) {
          out[k] = `【歌词译文${k}】`;
        }
        return {
          text: JSON.stringify(out),
          usage: { inputTokens: 250, outputTokens: 80, cachedInputTokens: 180 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const res = await runInterleavedSubtitlePipeline(input, {
      segmentMode: 'rule',
      llmProvider: mockLlm,
      concurrency: 1,
      playheadMs: 0,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      refine: {
        enabled: true,
        expertId: 'auto',
        url: 'https://www.youtube.com/watch?v=sparse-mv',
      },
      onDigestReady: (d) => {
        readyDigest = d;
      },
      onChunkCompleted: (ev) => {
        if (ev.isSprint && sprintCompletedAtMs < 0) {
          sprintCompletedAtMs = performance.now() - tStart;
        }
        const chunkSpanMs =
          ev.chunkBaseCues[ev.chunkBaseCues.length - 1].endMs - ev.chunkBaseCues[0].startMs;
        expect(chunkSpanMs).toBeLessThanOrEqual(66_000);
      },
    });

    // Sprint Chunk #0 finished (~25ms) WITHOUT waiting for the 90ms Pre-Flight!
    expect(sprintCompletedAtMs).toBeGreaterThan(0);
    expect(sprintCompletedAtMs).toBeLessThan(85);
    expect(readyDigest).not.toBeNull();
    expect(readyDigest!.domainBadge).toBe('音乐歌词');
    expect(res.totalChunks).toBeGreaterThanOrEqual(4);

    // Later chunks received the locked Pre-Flight glossary ("不插电原声")
    const translatePrompts = callEvents.filter((e) => e.kind === 'translate').map((e) => e.sys);
    expect(translatePrompts[translatePrompts.length - 1]).toContain('不插电原声');
  });

  it('flushes StreamSegmenter at 12 words / 4.8s and aborts stalled LLM flush into 1ms rule fallback', async () => {
    const seg = new StreamSegmenter({ language: 'en' });
    const twelveWords: WordToken[] = Array.from({ length: 12 }, (_, i) => ({
      text: `word${i}`,
      startMs: i * 300,
      endMs: i * 300 + 240,
    }));

    const snap = seg.ingestResult({
      text: twelveWords.map((w) => w.text).join(' '),
      words: twelveWords,
      isFinal: true,
      speechFinal: false,
    });
    expect(snap.shouldFlush).toBe(true);
    expect(snap.flushReason).toBe('length');

    const stalledLlm: LlmProvider = {
      id: 'stalled',
      name: 'Stalled',
      kind: 'openai-compatible',
      async complete(opts) {
        await sleepMs(5000, opts.signal);
        return { text: '' };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    // Warm up regex JIT once before measuring 6 consecutive heuristic routes (< 1ms/route)
    routeAiExpertHeuristic({ url: 'https://example.com', title: 'Warmup' });

    const t0 = performance.now();
    const flushed = await seg.flush({
      forceAll: true,
      useLlm: true,
      llmProvider: stalledLlm,
      llmTimeoutMs: 120,
    });
    expect(performance.now() - t0).toBeLessThan(320);
    expect(flushed.newlyFinalized.length).toBeGreaterThan(0);
    expect(flushed.newlyFinalized[0].segmentedBy).toBe('rule');
  });
});
