import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDeepgramWsUrl,
  normalizeDeepgramLanguage,
} from '@/providers/asr/deepgram';
import {
  normalizeWhisperLanguage,
  OpenAiCompatAsrProvider,
} from '@/providers/asr/openai-compat';
import { AudioCaptureController } from '@/runtime/audio-capture';
import {
  inferVideoSourceLanguage,
  SubtitleOrchestrator,
} from '@/runtime/orchestrator';
import {
  createDefaultSettings,
  DEFAULT_SETTINGS,
  IDB_NAME,
  SCHEMA_VERSION,
  SETTINGS_STORAGE_KEY,
} from '@/shared/constants';
import type { BackgroundToClientMessage } from '@/shared/messages';
import type { AsrProfile, AsrResult, SubtitleCue } from '@/shared/types';
import { closeCacheDb, getVideoGlossary, putVideoGlossary } from '@/storage/cache';
import { getSettings, normalizeSettings, saveSettings } from '@/storage/settings';
import { resetTelemetry } from '@/storage/telemetry';

async function deleteTestDb(): Promise<void> {
  await closeCacheDb();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(IDB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

function makePcmFrame(durationMs = 100, sampleRate = 16000): Int16Array {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const frame = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    frame[i] = (i % 64) * 120 - 3840;
  }
  return frame;
}

describe('Settings SCHEMA_VERSION = 4 migration (AI Refine & Custom Experts)', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await saveSettings(createDefaultSettings());
  });

  it('defaults refine settings to enabled=true, expertId=auto, customExperts=[]', () => {
    expect(SCHEMA_VERSION).toBe(4);
    expect(DEFAULT_SETTINGS.refine).toEqual({
      enabled: true,
      expertId: 'auto',
      customExperts: [],
    });

    const fresh = normalizeSettings(null);
    expect(fresh.schemaVersion).toBe(4);
    expect(fresh.refine.enabled).toBe(true);
    expect(fresh.refine.expertId).toBe('auto');
  });

  it('preserves v1->v2->v3 migrations while upgrading schemaVersion to 4 and sanitizing customExperts', async () => {
    // v1 narrow segmentation + legacy capsule -> v4 bluray + standard segmentation + default refine
    const fromV1 = normalizeSettings({
      schemaVersion: 1,
      segmentation: {
        granularity: 'standard',
        maxCharsLatin: 42,
      },
      display: {
        preset: 'capsule',
      },
    });
    expect(fromV1.schemaVersion).toBe(4);
    expect(fromV1.segmentation.maxCharsLatin).toBeGreaterThan(50);
    expect(fromV1.display.preset).toBe('bluray');
    expect(fromV1.display.stripTrailingPeriod).toBe(true);
    expect(fromV1.refine).toEqual({
      enabled: true,
      expertId: 'auto',
      customExperts: [],
    });

    // v3 explicit user preferences (capsule + stripTrailingPeriod: false) remain strictly untouched during v3->v4
    const fromV3Custom = normalizeSettings({
      schemaVersion: 3,
      display: {
        preset: 'capsule',
        stripTrailingPeriod: false,
        blurayTheme: 'imax-ice',
      },
      refine: {
        enabled: false,
        expertId: '  tech-code  ',
        customExperts: [
          null,
          { id: '', name: 'Bad', systemPrompt: 'x' },
          {
            id: 'custom-chip',
            name: '半导体芯片架构专家',
            badge: '芯片架构',
            systemPrompt: '保持 RTL / Verilog / SoC 术语原名。',
            urlPatterns: ['https://semianalysis.com/*', '  '],
          },
          // Duplicate id ignored
          {
            id: 'custom-chip',
            name: 'Dup',
            badge: 'Dup',
            systemPrompt: 'Dup',
          },
        ],
      },
    });
    expect(fromV3Custom.schemaVersion).toBe(4);
    expect(fromV3Custom.display.preset).toBe('capsule');
    expect(fromV3Custom.display.stripTrailingPeriod).toBe(false);
    expect(fromV3Custom.display.blurayTheme).toBe('imax-ice');
    expect(fromV3Custom.refine.enabled).toBe(false);
    expect(fromV3Custom.refine.expertId).toBe('tech-code');
    expect(fromV3Custom.refine.customExperts).toEqual([
      {
        id: 'custom-chip',
        name: '半导体芯片架构专家',
        badge: '芯片架构',
        systemPrompt: '保持 RTL / Verilog / SoC 术语原名。',
        urlPatterns: ['https://semianalysis.com/*'],
      },
    ]);

    // Persists upgraded v4 settings when reading legacy v3 from chrome.storage.local
    let storedBox: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        schemaVersion: 3,
        display: { preset: 'outline' },
      },
    };
    const setSpy = vi.fn(async (items: Record<string, unknown>) => {
      storedBox = { ...storedBox, ...items };
    });
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storedBox[key] })),
          set: setSpy,
        },
      },
    });

    const loaded = await getSettings();
    expect(loaded.schemaVersion).toBe(4);
    expect(loaded.display.preset).toBe('outline');
    expect(loaded.refine.enabled).toBe(true);
    expect(setSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Adaptive Music/Singing Noise-Floor VAD (AudioCaptureController)', () => {
  let fetchCalls: Array<{ durationSecApprox: number; lang: string | null }>;

  function makeMockBatchProfile(): AsrProfile {
    return {
      id: 'groq-whisper-turbo',
      name: 'Groq Whisper',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:19876/v1',
      apiKey: 'gsk-test',
      model: 'whisper-large-v3-turbo',
      streaming: false,
      wordTimestamps: true,
      language: 'auto',
    };
  }

  beforeEach(() => {
    fetchCalls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const form = init?.body as FormData;
      const file = form.get('file') as Blob;
      const lang = form.get('language') as string | null;
      // 16kHz mono PCM16 = 32,000 bytes/sec + 44-byte WAV header
      const durationSecApprox = Math.max(0, (file.size - 44) / 32000);
      fetchCalls.push({ durationSecApprox, lang });
      return new Response(
        JSON.stringify({
          text: `Lyrics chunk ${fetchCalls.length}`,
          language: lang || 'ja',
          words: [{ word: '歌', start: 0.1, end: 0.5 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects vocal breath dips over continuous background music (> energyThreshold 0.012) instead of stalling to 15s', async () => {
    const results: AsrResult[] = [];
    const controller = new AudioCaptureController(
      {
        tabId: 1,
        videoKey: 'youtube:music_mv:main',
        asrProfile: makeMockBatchProfile(),
        sourceLang: 'auto',
        vad: {
          energyThreshold: 0.012,
          silenceMs: 650,
          minChunkMs: 4000,
          maxChunkMs: 15000,
          overlapMs: 1000,
        },
        initialTimeline: { epochId: 1, videoTimeMs: 0, playbackRate: 1, paused: false },
      },
      {
        onResult: (r) => results.push(r),
        onUtteranceEnd: () => {},
        onAudioLevel: () => {},
        onError: () => {},
      },
    );

    await controller.start();
    const frame100ms = makePcmFrame(100);

    // 2.2s of active singing over background music (RMS = 0.082)
    for (let i = 0; i < 22; i++) {
      controller.pushPcmFrame(frame100ms, 0.082, i * 100);
    }
    expect(controller.getNoiseFloorRms()).toBeGreaterThanOrEqual(0.025);
    expect(controller.getNoiseFloorRms()).toBeLessThanOrEqual(0.08);
    expect(fetchCalls).toHaveLength(0);

    // 700ms vocal breath dip where background music STILL plays at RMS = 0.028 (>> 0.012 fixed threshold!)
    for (let i = 0; i < 7; i++) {
      controller.pushPcmFrame(frame100ms, 0.028, 2200 + i * 100);
    }

    await new Promise((r) => setTimeout(r, 20));
    // Must flush right at the breath dip (~2.9s) instead of freezing until 15s!
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.durationSecApprox).toBeGreaterThanOrEqual(2.5);
    expect(fetchCalls[0]!.durationSecApprox).toBeLessThanOrEqual(3.2);
    // Whisper omitted 'language' when sourceLang='auto'
    expect(fetchCalls[0]!.lang).toBeNull();
    expect(results).toHaveLength(1);

    // Noise floor remains strictly clamped within [0.004, 0.08] even under extreme signals
    for (let i = 0; i < 40; i++) {
      controller.pushPcmFrame(frame100ms, 0.45, 3000 + i * 100);
    }
    expect(controller.getNoiseFloorRms()).toBeLessThanOrEqual(0.08);
    for (let i = 0; i < 60; i++) {
      controller.pushPcmFrame(frame100ms, 0.0001, 7000 + i * 100);
    }
    expect(controller.getNoiseFloorRms()).toBeGreaterThanOrEqual(0.004);

    await controller.stop();
  });

  it('flushes first active chunk at <= 3.8s (fast startup) and caps subsequent continuous chunks at <= 6.5s preferring micro-dips in [4.5s..6.5s]', async () => {
    const controller = new AudioCaptureController(
      {
        tabId: 2,
        videoKey: 'youtube:nonstop_rap:main',
        asrProfile: makeMockBatchProfile(),
        sourceLang: 'ko',
        vad: {
          energyThreshold: 0.015,
          silenceMs: 700,
          minChunkMs: 4000,
          maxChunkMs: 15000,
          overlapMs: 800,
        },
        initialTimeline: { epochId: 1, videoTimeMs: 0, playbackRate: 1, paused: false },
      },
      {
        onResult: () => {},
        onUtteranceEnd: () => {},
        onAudioLevel: () => {},
        onError: () => {},
      },
    );

    await controller.start();
    const frame100ms = makePcmFrame(100);

    // Continuous non-stop vocal stream (RMS = 0.075, zero breath pauses)
    // First chunk must flush right at ~3800ms (38 frames of 100ms)!
    for (let i = 0; i < 38; i++) {
      controller.pushPcmFrame(frame100ms, 0.075, i * 100);
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.durationSecApprox).toBeCloseTo(3.8, 1);
    expect(fetchCalls[0]!.lang).toBe('ko');

    // Second chunk carries 800ms overlap. Feed 4300ms more steady 0.075 (accum = 5100ms),
    // then a 1-frame micro-dip valley (RMS = 0.052) at accum = 5200ms followed by rebound to 0.075 at 5300ms!
    for (let i = 0; i < 43; i++) {
      controller.pushPcmFrame(frame100ms, 0.075, 3800 + i * 100);
    }
    expect(fetchCalls).toHaveLength(1);
    controller.pushPcmFrame(frame100ms, 0.052, 8100); // accum = 5200ms (micro-dip valley inside [4500..6500ms])
    controller.pushPcmFrame(frame100ms, 0.078, 8200); // rebound confirms local minimum at 5200ms!

    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.durationSecApprox).toBeGreaterThanOrEqual(4.5);
    expect(fetchCalls[1]!.durationSecApprox).toBeLessThanOrEqual(5.5);

    // Third chunk: pure constant RMS (0.075) with zero micro-dips must still hard-cap at effectiveMaxChunkMs = 6.5s (never 15s!)
    for (let i = 0; i < 70; i++) {
      controller.pushPcmFrame(frame100ms, 0.075, 8300 + i * 100);
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCalls.length).toBeGreaterThanOrEqual(3);
    expect(fetchCalls[2]!.durationSecApprox).toBeLessThanOrEqual(6.6);

    await controller.stop();
  });
});

describe('Multilingual ASR language normalization (Deepgram & Whisper)', () => {
  const dgProfile: AsrProfile = {
    id: 'deepgram-nova3',
    name: 'Deepgram',
    kind: 'deepgram',
    baseUrl: 'wss://api.deepgram.com/v1/listen',
    apiKey: 'dg-test',
    model: 'nova-3',
    streaming: true,
    wordTimestamps: true,
    language: 'multi',
  };

  it('passes explicit ISO language codes (ko, ja, zh, ru, th, ar, vi) to Deepgram instead of unsupported language=multi', () => {
    expect(normalizeDeepgramLanguage('ko', 'multi')).toBe('ko');
    expect(normalizeDeepgramLanguage('ko-KR', 'multi')).toBe('ko');
    expect(normalizeDeepgramLanguage('zh-CN', 'multi')).toBe('zh');
    expect(normalizeDeepgramLanguage('zh-TW', 'multi')).toBe('zh');
    expect(normalizeDeepgramLanguage('yue', 'multi')).toBe('zh');
    expect(normalizeDeepgramLanguage('ja-JP', 'multi')).toBe('ja');
    expect(normalizeDeepgramLanguage('th', 'multi')).toBe('th');
    expect(normalizeDeepgramLanguage('ar-SA', 'multi')).toBe('ar');
    expect(normalizeDeepgramLanguage('vi', 'multi')).toBe('vi');
    expect(normalizeDeepgramLanguage('ru', 'multi')).toBe('ru');
    expect(normalizeDeepgramLanguage('auto', 'multi')).toBe('multi');
    expect(normalizeDeepgramLanguage('auto', 'ko')).toBe('ko');

    const koUrl = new URL(
      buildDeepgramWsUrl(dgProfile, {
        language: 'ko-KR',
        onResult: () => {},
        onError: () => {},
        onClose: () => {},
      }),
    );
    expect(koUrl.searchParams.get('language')).toBe('ko');

    const zhUrl = new URL(
      buildDeepgramWsUrl(dgProfile, {
        language: 'zh-CN',
        onResult: () => {},
        onError: () => {},
        onClose: () => {},
      }),
    );
    expect(zhUrl.searchParams.get('language')).toBe('zh');
  });

  it('omits Whisper language parameter on auto/multi for native 99-language detection while normalizing explicit languages', async () => {
    expect(normalizeWhisperLanguage('auto', 'en')).toBeUndefined();
    expect(normalizeWhisperLanguage('multi', 'multi')).toBeUndefined();
    expect(normalizeWhisperLanguage(undefined, 'auto')).toBeUndefined();
    expect(normalizeWhisperLanguage('zh-CN', 'auto')).toBe('zh');
    expect(normalizeWhisperLanguage('ko-KR', 'auto')).toBe('ko');
    expect(normalizeWhisperLanguage('fil', 'auto')).toBe('tl');
    expect(normalizeWhisperLanguage('iw', 'auto')).toBe('he');

    const seenLangs: Array<string | null> = [];
    const whisper = new OpenAiCompatAsrProvider(
      {
        id: 'groq',
        name: 'Groq',
        kind: 'openai-compatible',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: 'gsk-test',
        model: 'whisper-large-v3-turbo',
        streaming: false,
        wordTimestamps: true,
        language: 'multi',
      },
      {
        fetchImpl: vi.fn(async (_url, init) => {
          const form = init?.body as FormData;
          seenLangs.push(form.get('language') as string | null);
          return new Response(JSON.stringify({ text: '오늘 밤 노래해', language: 'ko' }), {
            status: 200,
          });
        }),
      },
    );

    await whisper.transcribeBatch(new Uint8Array([1, 2, 3]), { language: 'auto' });
    await whisper.transcribeBatch(new Uint8Array([1, 2, 3]), { language: 'multi' });
    await whisper.transcribeBatch(new Uint8Array([1, 2, 3]), { language: 'zh-CN' });
    expect(seenLangs).toEqual([null, null, 'zh']);
  });
});

describe('SubtitleOrchestrator v2.0: Multilingual Routing, AI Refine Digest, Non-Blocking Stream Flush & Stale Navigation Reset', () => {
  beforeEach(async () => {
    await deleteTestDb();
    await resetTelemetry();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await saveSettings(createDefaultSettings());
    await deleteTestDb();
  });

  it('infers non-Latin source languages from defaultAudioLanguage, native ASR track, or title/channel script hints when sourceLang=auto', () => {
    expect(
      inferVideoSourceLanguage(
        {
          videoKey: 'youtube:kpop1:main',
          platform: 'youtube',
          videoId: 'kpop1',
          partId: 'main',
          url: 'https://www.youtube.com/watch?v=kpop1',
          title: 'IU (아이유) - Love wins all Official Live Clip',
          hasNativeSubtitles: false,
          nativeTracks: [],
        },
        'auto',
        'multi',
      ),
    ).toBe('ko');

    expect(
      inferVideoSourceLanguage(
        {
          videoKey: 'youtube:jpop1:main',
          platform: 'youtube',
          videoId: 'jpop1',
          partId: 'main',
          url: 'https://www.youtube.com/watch?v=jpop1',
          title: 'YOASOBI 夜に駆ける Official MV',
          hasNativeSubtitles: false,
          nativeTracks: [],
        },
        'auto',
        'multi',
      ),
    ).toBe('ja');

    expect(
      inferVideoSourceLanguage(
        {
          videoKey: 'youtube:cpop1:main',
          platform: 'youtube',
          videoId: 'cpop1',
          partId: 'main',
          url: 'https://www.youtube.com/watch?v=cpop1',
          title: 'Live Performance Clip',
          channelName: '周深官方频道',
          hasNativeSubtitles: false,
          nativeTracks: [],
        },
        'auto',
        'multi',
      ),
    ).toBe('zh-CN');

    // Explicit defaultAudioLanguage takes highest priority over ambiguous Latin title
    expect(
      inferVideoSourceLanguage(
        {
          videoKey: 'youtube:fr1:main',
          platform: 'youtube',
          videoId: 'fr1',
          partId: 'main',
          url: 'https://www.youtube.com/watch?v=fr1',
          title: 'Stromae - Formidable',
          defaultAudioLanguage: 'fr-FR',
          hasNativeSubtitles: false,
          nativeTracks: [],
        },
        'auto',
        'multi',
      ),
    ).toBe('fr');
  });

  it('selects original Japanese spoken track over sparse English track, emits immediate 音乐歌词 expert badge, and merges Pre-Flight digest glossary with pinned entries', async () => {
    const cfg = createDefaultSettings();
    cfg.segmentation.mode = 'rule';
    cfg.translation.enabled = true;
    cfg.translation.sourceLang = 'auto';
    cfg.translation.targetLang = 'zh-CN';
    cfg.refine.enabled = true;
    cfg.refine.expertId = 'auto';
    cfg.llm.activeProfileId = 'deepseek';
    cfg.llm.profiles = cfg.llm.profiles.map((p) =>
      p.id === 'deepseek'
        ? { ...p, baseUrl: 'http://127.0.0.1:19991/v1', apiKey: 'sk-ds-test', model: 'deepseek-chat' }
        : p,
    );
    await saveSettings(cfg);

    const videoKey = 'youtube:yoasobi_live:main';
    // Seed a user-pinned glossary entry that MUST survive Pre-Flight auto-glossary merging
    await putVideoGlossary({
      videoKey,
      entries: [
        {
          source: 'YOASOBI',
          target: 'YOASOBI（夜游）',
          pinned: true,
          autoExtracted: false,
        },
      ],
    });

    const fetchedTrackUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/timedtext')) {
        fetchedTrackUrls.push(url);
        return new Response(
          JSON.stringify({
            events: Array.from({ length: 16 }, (_, idx) => ({
              tStartMs: idx * 3200,
              dDurationMs: 2600,
              segs: [
                {
                  utf8:
                    idx % 2 === 0
                      ? '沈むように溶けてゆくように 夜に駆ける'
                      : '二人だけの空が広がる夜に さよならだけだった',
                },
              ],
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/chat/completions')) {
        const body = JSON.parse(String(init?.body || '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const sys = body.messages?.[0]?.content ?? '';
        const user = body.messages?.[body.messages.length - 1]?.content ?? '';

        // Pre-Flight SemanticDigest request
        if (sys.includes('domainBadge') || sys.includes('globalSummary')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      expertId: 'music-lyrics',
                      domainBadge: '音乐歌词',
                      confidence: 0.96,
                      globalSummary: 'YOASOBI《向夜晚奔去》现场演唱版歌词，描绘夏夜星空的浪漫意境。',
                      styleRegister: '优美抒情歌词体，保持韵律感',
                      detectedSourceLang: 'ja',
                      glossary: [
                        { source: 'YOASOBI', target: '被覆盖测试（不应覆盖用户置顶）', keepOriginal: true },
                        { source: '夜に駆ける', target: '向夜晚奔去' },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 280, completion_tokens: 95 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        // Translation JSON ID-Map batch request
        const jsonMatch = /\{[\s\S]*\}/.exec(user);
        const payload = jsonMatch ? (JSON.parse(jsonMatch[0]) as Record<string, string>) : { '1': '' };
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(payload)) {
          out[k] = `【精翻歌词#${k}】${v.slice(0, 8)}`;
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(out) } }],
            usage: { prompt_tokens: 420, completion_tokens: 60, prompt_cache_hit_tokens: 320 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const tabMessages: BackgroundToClientMessage[] = [];
    const orchestrator = new SubtitleOrchestrator({
      sendToTab: async (_tabId, msg) => {
        tabMessages.push(msg);
      },
      broadcast: () => {},
      updateBadge: async () => {},
      setTabPopupEnabled: async () => {},
      startOffscreenCapture: async () => {},
      stopOffscreenCapture: async () => {},
      sendToOffscreen: () => {},
      closeOffscreenIfIdle: async () => {},
      tryImmediateTabCapture: async () => null,
    });

    const detected = await orchestrator.handleVideoDetected(11, {
      videoKey,
      platform: 'youtube',
      videoId: 'yoasobi_live',
      partId: 'main',
      url: 'https://www.youtube.com/watch?v=yoasobi_live',
      title: 'YOASOBI 夜に駆ける Official Live MV',
      defaultAudioLanguage: 'ja',
      hasNativeSubtitles: true,
      nativeTracks: [
        {
          id: 'en-manual',
          languageCode: 'en',
          languageName: 'English',
          isAutoGenerated: false,
          url: 'https://www.youtube.com/api/timedtext?v=yoasobi_live&lang=en&fmt=json3',
          format: 'youtube-json3',
        },
        {
          id: 'a.ja',
          languageCode: 'ja',
          languageName: 'Japanese (auto)',
          isAutoGenerated: true,
          url: 'https://www.youtube.com/api/timedtext?v=yoasobi_live&lang=ja&kind=asr&fmt=json3',
          format: 'youtube-json3',
        },
      ],
    });

    // Immediate Stage-1 heuristic expert badge even before job starts!
    expect(detected.state.resolvedExpertId).toBe('music-lyrics');
    expect(detected.state.resolvedExpertBadge).toBe('音乐歌词');
    expect(detected.state.detectedSourceLang).toBe('ja');

    await orchestrator.handleRequestAiSubtitle(11, {
      type: 'REQUEST_AI_SUBTITLE',
      tabId: 11,
      videoKey,
    });

    for (let i = 0; i < 60; i++) {
      if (orchestrator.getTabStateSnapshot(11, videoKey).jobPhase === 'ready') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finalState = orchestrator.getTabStateSnapshot(11, videoKey);
    expect(finalState.jobPhase).toBe('ready');
    // Picked the true spoken Japanese track (lang=ja), NOT the sparse English track!
    expect(fetchedTrackUrls).toHaveLength(1);
    expect(fetchedTrackUrls[0]).toContain('lang=ja');
    expect(finalState.resolvedExpertBadge).toBe('音乐歌词');

    // Persisted VideoGlossary merges Pre-Flight terms while keeping user-pinned term intact
    const savedGlossary = await getVideoGlossary(videoKey);
    const yoasobiTerm = savedGlossary.entries.find((e) => e.source === 'YOASOBI');
    expect(yoasobiTerm?.target).toBe('YOASOBI（夜游）');
    expect(yoasobiTerm?.pinned).toBe(true);
    expect(finalState.refineSummary).toContain('向夜晚奔去');
    expect(finalState.refineTermCount).toBeGreaterThanOrEqual(2);
    expect(savedGlossary.entries.some((e) => e.source === '夜に駆ける' && e.target === '向夜晚奔去')).toBe(
      true,
    );
  });

  it('decouples flushStreamSegmenter from slow LLM translation so newlyFinalized cues emit immediately without blocking next stream flush', async () => {
    const cfg = createDefaultSettings();
    cfg.segmentation.mode = 'rule';
    cfg.translation.enabled = true;
    cfg.translation.sourceLang = 'auto';
    cfg.translation.targetLang = 'zh-CN';
    cfg.asr.activeProfileId = 'deepgram-nova3';
    cfg.asr.profiles = cfg.asr.profiles.map((p) =>
      p.id === 'deepgram-nova3' ? { ...p, apiKey: 'dg-live-key' } : p,
    );
    cfg.llm.activeProfileId = 'deepseek';
    cfg.llm.profiles = cfg.llm.profiles.map((p) =>
      p.id === 'deepseek'
        ? { ...p, baseUrl: 'http://127.0.0.1:19992/v1', apiKey: 'sk-ds', model: 'deepseek-chat' }
        : p,
    );
    await saveSettings(cfg);

    let releaseTranslation!: () => void;
    const translationGate = new Promise<void>((resolve) => {
      releaseTranslation = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      await translationGate;
      const body = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const user = body.messages?.[body.messages.length - 1]?.content ?? '';
      const jsonMatch = /\{[\s\S]*\}/.exec(user);
      const payload = jsonMatch ? (JSON.parse(jsonMatch[0]) as Record<string, string>) : { '1': '' };
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(payload)) {
        out[k] = `【异步流式译文】${v}`;
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(out) } }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    let capturedStartLang = '';
    const cueUpdates: SubtitleCue[][] = [];
    const orchestrator = new SubtitleOrchestrator({
      sendToTab: async (_tabId, msg) => {
        if (msg.type === 'CUES_UPDATED') {
          cueUpdates.push(msg.cues);
        }
      },
      broadcast: () => {},
      updateBadge: async () => {},
      setTabPopupEnabled: async () => {},
      startOffscreenCapture: async (payload) => {
        capturedStartLang = payload.sourceLang;
      },
      stopOffscreenCapture: async () => {},
      sendToOffscreen: () => {},
      closeOffscreenIfIdle: async () => {},
      tryImmediateTabCapture: async () => null,
    });

    const videoKey = 'youtube:ko_live_stream:main';
    await orchestrator.handleVideoDetected(21, {
      videoKey,
      platform: 'youtube',
      videoId: 'ko_live_stream',
      partId: 'main',
      url: 'https://www.youtube.com/watch?v=ko_live_stream',
      title: '아이유 Live Concert Encore',
      hasNativeSubtitles: false,
      nativeTracks: [],
    });

    await orchestrator.startCaptureWithStreamId(21, 'stream-ko-1');
    // Inferred 'ko' from Korean Hangul title instead of 'multi'!
    expect(capturedStartLang).toBe('ko');

    // Push first speech-final ASR utterance while LLM translation is gated/blocked!
    await orchestrator.handleOffscreenMessage({
      type: 'OFFSCREEN_ASR_RESULT',
      tabId: 21,
      videoKey,
      result: {
        text: '오늘 밤 노래해.',
        isFinal: true,
        speechFinal: true,
        epochId: 0,
        words: [
          { text: '오늘', startMs: 100, endMs: 400 },
          { text: '밤', startMs: 450, endMs: 750 },
          { text: '노래해.', startMs: 800, endMs: 1400 },
        ],
      },
    });

    // Wait just 25ms (translationGate is STILL blocked!): finalized cue MUST already be committed!
    await new Promise((r) => setTimeout(r, 25));
    const midTabState = await orchestrator.handleGetTabState(21);
    expect(midTabState.cues.length).toBeGreaterThanOrEqual(1);
    expect(midTabState.cues[0]?.status).toBe('finalized');
    expect(midTabState.cues[0]?.text).toContain('오늘');

    // Second ASR utterance arrives while first translation is STILL in flight — must NOT be blocked!
    await orchestrator.handleOffscreenMessage({
      type: 'OFFSCREEN_ASR_RESULT',
      tabId: 21,
      videoKey,
      result: {
        text: '별빛이 내린다.',
        isFinal: true,
        speechFinal: true,
        epochId: 0,
        words: [
          { text: '별빛이', startMs: 2200, endMs: 2700 },
          { text: '내린다.', startMs: 2750, endMs: 3300 },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    const secondState = await orchestrator.handleGetTabState(21);
    expect(secondState.cues.length).toBeGreaterThanOrEqual(2);

    // Release slow LLM translation -> async translations resolve and update cachedCues!
    releaseTranslation();
    for (let i = 0; i < 30; i++) {
      const cur = await orchestrator.handleGetTabState(21);
      if (cur.cues.every((c) => c.translationStatus === 'done')) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const doneState = await orchestrator.handleGetTabState(21);
    expect(doneState.cues[0]?.translation).toContain('【异步流式译文】');
    expect(doneState.cues[1]?.translation).toContain('【异步流式译文】');
    expect(cueUpdates.length).toBeGreaterThanOrEqual(3);
  });

  it('clears stale videoContext when a video tab navigates to a non-video article URL', async () => {
    const orchestrator = new SubtitleOrchestrator({
      sendToTab: async () => {},
      broadcast: () => {},
      updateBadge: async () => {},
      setTabPopupEnabled: async () => {},
      startOffscreenCapture: async () => {},
      stopOffscreenCapture: async () => {},
      sendToOffscreen: () => {},
      closeOffscreenIfIdle: async () => {},
      tryImmediateTabCapture: async () => null,
    });

    await orchestrator.handleVideoDetected(55, {
      videoKey: 'youtube:abc123:main',
      platform: 'youtube',
      videoId: 'abc123',
      partId: 'main',
      url: 'https://www.youtube.com/watch?v=abc123',
      title: 'Tech Lecture',
      hasNativeSubtitles: true,
      nativeTracks: [],
    });

    const beforeNav = await orchestrator.handleGetTabState(55);
    expect(beforeNav.videoContext?.videoKey).toBe('youtube:abc123:main');

    // Navigate same tab to an article website -> stale videoContext & videoKey are cleared immediately
    orchestrator.handleTabLoading(55, 'https://www.noemamag.com/the-world-to-come/');
    const afterNav = await orchestrator.handleGetTabState(55);
    expect(afterNav.videoContext).toBeUndefined();
    expect(afterNav.state.videoKey).toBe('');
  });
});
