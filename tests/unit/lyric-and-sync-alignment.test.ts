// 三层外部真实样本音画同步回归测试（最坏演唱边缘 / 中等日常广告与旧缓存 / 最好标准演讲基线）

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { YouTubeAdapter } from '@/adapters/youtube';
import { parseYoutubeJson3, type YoutubeJson3Payload } from '@/core/parsers/youtube-json3';
import { runInterleavedSubtitlePipeline } from '@/core/pipeline/chunk-runner';
import { buildPauseHintedText } from '@/core/segmentation/llm-segmenter';
import { applyReadabilityPostProcess } from '@/core/segmentation/readability';
import { splitCuesOnInternalSilence } from '@/core/segmentation/silence-split';
import { inferVideoSourceLanguage } from '@/runtime/orchestrator';
import {
  buildBaseKey,
  buildVideoKey,
  IDB_NAME,
  SEGMENT_VERSION,
} from '@/shared/constants';
import type { LlmProvider, SegmentedCue, SubtitleTrack } from '@/shared/types';
import { closeCacheDb, getBestTrackForVideo, putBaseTrack } from '@/storage/cache';

// Tier 1 (Worst): 真实 YouTube 日语 Live 演唱会 json3 节选（含 [拍手]/[音楽]、d=0 硬清屏、持续 3s 拖音、1.7s 前奏停顿、7.3s/15.8s 器乐间奏）
const REAL_LIVE_CONCERT_JSON3: YoutubeJson3Payload = {
  events: [
    { tStartMs: 0, dDurationMs: 240200 },
    { tStartMs: 40, dDurationMs: 3760, wWinId: 1, segs: [{ utf8: '[拍手]' }] },
    { tStartMs: 510, dDurationMs: 3290, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 520,
      dDurationMs: 4200,
      wWinId: 1,
      segs: [
        { utf8: 'オッケー' },
        { utf8: 'じゃ', tOffsetMs: 399 },
        { utf8: '最後', tOffsetMs: 640 },
        { utf8: 'この', tOffsetMs: 1040 },
        { utf8: '曲', tOffsetMs: 1199 },
        { utf8: '撮っ', tOffsetMs: 1480 },
        { utf8: 'て', tOffsetMs: 1680 },
        { utf8: 'いこう', tOffsetMs: 1840 },
        { utf8: '最強', tOffsetMs: 2840 },
      ],
    },
    { tStartMs: 3790, dDurationMs: 930, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 3800, dDurationMs: 6130, wWinId: 1, segs: [{ utf8: 'の' }] },
    { tStartMs: 4710, dDurationMs: 5220, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 4720, dDurationMs: 5210, wWinId: 1, segs: [{ utf8: '[拍手]' }] },
    { tStartMs: 11870, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 11880, dDurationMs: 5120, wWinId: 1, segs: [{ utf8: '足' }] },
    { tStartMs: 13789, dDurationMs: 3211, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 13799,
      dDurationMs: 6001,
      wWinId: 1,
      segs: [{ utf8: 'あなた' }, { utf8: 'の', tOffsetMs: 1000 }],
    },
    { tStartMs: 16990, dDurationMs: 2810, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 17000,
      dDurationMs: 5599,
      wWinId: 1,
      segs: [{ utf8: '存' }, { utf8: 'が', tOffsetMs: 1199 }],
    },
    { tStartMs: 19790, dDurationMs: 2809, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 19800,
      dDurationMs: 6840,
      wWinId: 1,
      segs: [{ utf8: '世界' }, { utf8: 'を', tOffsetMs: 1000 }],
    },
    { tStartMs: 22589, dDurationMs: 4051, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 22599,
      dDurationMs: 7881,
      wWinId: 1,
      segs: [
        { utf8: 'らし' },
        { utf8: 'てく', tOffsetMs: 1201 },
        { utf8: 'の', tOffsetMs: 2361 },
      ],
    },
    { tStartMs: 26630, dDurationMs: 3850, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 26640,
      dDurationMs: 9960,
      wWinId: 1,
      segs: [
        { utf8: 'りえ' },
        { utf8: 'た', tOffsetMs: 1360 },
        { utf8: 'あなた', tOffsetMs: 2360 },
        { utf8: 'は', tOffsetMs: 2959 },
      ],
    },
    { tStartMs: 30470, dDurationMs: 6130, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 30480,
      dDurationMs: 6120,
      wWinId: 1,
      segs: [
        { utf8: '私' },
        { utf8: 'に', tOffsetMs: 799 },
        { utf8: 'とっ', tOffsetMs: 1160 },
        { utf8: 'て', tOffsetMs: 1640 },
        { utf8: '最高', tOffsetMs: 3120 },
      ],
    },
    { tStartMs: 37709, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 37719, dDurationMs: 5680, wWinId: 1, segs: [{ utf8: 'の' }] },
    { tStartMs: 39590, dDurationMs: 3809, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 39600,
      dDurationMs: 3799,
      wWinId: 1,
      segs: [
        { utf8: '足' },
        { utf8: '一緒', tOffsetMs: 1000 },
        { utf8: 'に', tOffsetMs: 1279 },
        { utf8: '洗っ', tOffsetMs: 1400 },
        { utf8: 'て', tOffsetMs: 1680 },
      ],
    },
    { tStartMs: 50910, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 70840,
      dDurationMs: 8639,
      wWinId: 1,
      segs: [
        { utf8: '世界', tOffsetMs: 1639 },
        { utf8: 'を', tOffsetMs: 2639 },
        { utf8: '照らし', tOffsetMs: 3279 },
        { utf8: 'てく', tOffsetMs: 4279 },
        { utf8: 'の', tOffsetMs: 5040 },
        { utf8: 'に', tOffsetMs: 6040 },
        { utf8: '会え', tOffsetMs: 6279 },
      ],
    },
    { tStartMs: 84830, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 84840,
      dDurationMs: 11959,
      wWinId: 1,
      segs: [
        { utf8: 'た' },
        { utf8: '全部', tOffsetMs: 1000 },
        { utf8: 'や', tOffsetMs: 1800 },
        { utf8: 'こと', tOffsetMs: 2560 },
        { utf8: 'が', tOffsetMs: 3200 },
        { utf8: 'さ', tOffsetMs: 5080 },
        { utf8: 'れ', tOffsetMs: 5520 },
        { utf8: 'てく', tOffsetMs: 5760 },
      ],
    },
    { tStartMs: 97230, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 97240,
      dDurationMs: 8519,
      wWinId: 1,
      segs: [
        { utf8: 'あなた', tOffsetMs: 1000 },
        { utf8: 'は', tOffsetMs: 1440 },
        { utf8: '私', tOffsetMs: 1760 },
        { utf8: 'に', tOffsetMs: 2360 },
        { utf8: 'とっ', tOffsetMs: 2600 },
        { utf8: 'て', tOffsetMs: 2839 },
        { utf8: '者', tOffsetMs: 3440 },
      ],
    },
    { tStartMs: 102759, dDurationMs: 3000, wWinId: 1, segs: [{ utf8: 'の' }] },
    { tStartMs: 111850, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 111860, dDurationMs: 3109, wWinId: 1, segs: [{ utf8: '[音楽]' }] },
    { tStartMs: 118830, dDurationMs: 0, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 118840, dDurationMs: 5559, wWinId: 1, segs: [{ utf8: '足' }] },
  ],
};

// Tier 3 (Best): 干净标准英文技术演讲词级 json3 基线
const CLEAN_SPOKEN_ENGLISH_JSON3: YoutubeJson3Payload = {
  events: [
    {
      tStartMs: 1000,
      dDurationMs: 4200,
      wWinId: 1,
      segs: [
        { utf8: 'welcome' },
        { utf8: ' back', tOffsetMs: 340 },
        { utf8: ' to', tOffsetMs: 560 },
        { utf8: ' the', tOffsetMs: 700 },
        { utf8: ' talk', tOffsetMs: 840 },
        { utf8: ' today', tOffsetMs: 1850 },
        { utf8: ' we', tOffsetMs: 2150 },
        { utf8: ' ship', tOffsetMs: 2340 },
        { utf8: ' clean', tOffsetMs: 2620 },
        { utf8: ' sync', tOffsetMs: 2900 },
      ],
    },
  ],
};

async function deleteTestDb(): Promise<void> {
  await closeCacheDb();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(IDB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

describe('Tier 1 (Worst): Real Japanese Live Concert ASR timing & silence split', () => {
  it('strips [拍手]/[音楽], preserves sustained vocal notes, and prevents early-onset cross-pause gluing in rule mode', async () => {
    const parsed = parseYoutubeJson3(REAL_LIVE_CONCERT_JSON3);
    expect(parsed.hasWordTimestamps).toBe(true);
    expect(parsed.words.some((w) => /拍手|音楽/.test(w.text))).toBe(false);
    expect(parsed.cues.some((c) => /拍手|音楽/.test(c.text))).toBe(false);

    // 持续长音「最高」(33.60s) 保持 >= 1.1s 驻留，不在 440ms 提前熄灭
    const saikou = parsed.words.find((w) => w.text === '最高');
    expect(saikou).toBeDefined();
    expect(saikou!.endMs - saikou!.startMs).toBeGreaterThanOrEqual(1100);

    // 同一词「りえ」+「た」不再产生 > 450ms 伪停顿
    const rie = parsed.words.find((w) => w.text === 'りえ');
    const taAfterRie = parsed.words.find((w) => w.text === 'た' && w.startMs === 28000);
    expect(rie && taAfterRie).toBeTruthy();
    expect(taAfterRie!.startMs - rie!.endMs).toBeLessThan(450);

    const ruleRes = await runInterleavedSubtitlePipeline(
      {
        videoKey: 'youtube:live_concert_test:main',
        language: 'ja',
        origin: 'native-asr',
        timingPrecision: parsed.timingPrecision,
        durationMs: 125000,
        words: parsed.words,
        cues: parsed.cues,
        isStreaming: false,
        title: '【ネタバレ注意】最強の推し！LIVE映像',
      },
      {
        segmentMode: 'rule',
        translateEnabled: false,
        playheadMs: 0,
      },
    );

    expect(ruleRes.cues.some((c) => /拍手|音楽/.test(c.text))).toBe(false);

    // 主歌/副歌首句「あなたの...」不得被前奏「足」(11.88s) 提前 1.92s 拽早
    const chorusCue = ruleRes.cues.find((c) => c.text.includes('あなた'));
    expect(chorusCue).toBeDefined();
    expect(chorusCue!.startMs).toBeGreaterThanOrEqual(13700);

    // 「一緒に洗って」(40.60s) 不得被「の」(37.72s) 提前 2.88s 拽早
    const isshoCue = ruleRes.cues.find((c) => c.text.includes('一緒'));
    expect(isshoCue).toBeDefined();
    expect(isshoCue!.startMs).toBeGreaterThanOrEqual(40500);

    // 任意字幕不得跨越长间奏超过 10.5s，时间轴严格单调不重叠
    for (let i = 0; i < ruleRes.cues.length; i++) {
      const c = ruleRes.cues[i];
      expect(c.endMs - c.startMs).toBeLessThanOrEqual(10500);
      if (i > 0) {
        expect(c.startMs).toBeGreaterThanOrEqual(ruleRes.cues[i - 1].endMs);
      }
    }
  });

  it('accepts homophone-repaired Japanese LLM lyrics and splits/clamps >= 2.4s internal instrumental gaps', async () => {
    const parsed = parseYoutubeJson3(REAL_LIVE_CONCERT_JSON3);
    const llmProvider: LlmProvider = {
      id: 'mock-lyric-llm',
      name: 'Mock Lyric LLM',
      kind: 'openai-compatible',
      complete: async (opts) => {
        const userMsg = opts.messages[opts.messages.length - 1]?.content ?? '';
        const body = userMsg.split('Transcript to segment:\n')[1] ?? userMsg;
        if (body.includes('オッケー')) {
          return {
            text: [
              'オッケー、じゃあ最後この曲撮っていこう！最強の推し！',
              'あなたの存在が世界を照らしてくの',
            ].join('<br>'),
            usage: { inputTokens: 80, outputTokens: 40 },
          };
        }
        if (body.includes('りえ')) {
          return {
            text: [
              '巡り逢えた あなたは私にとって最高',
              'の推し！',
              '一緒に笑って！',
              '世界を',
            ].join('<br>'),
            usage: { inputTokens: 80, outputTokens: 45 },
          };
        }
        if (body.includes('照らし')) {
          return {
            text: [
              '照らしてくのに会えた',
              '全部嫌なことがされてく',
              'あなたは私にとって最強の推し！',
            ].join('<br>'),
            usage: { inputTokens: 80, outputTokens: 45 },
          };
        }
        return {
          text: body.replace(/\s*\/\s*/g, '<br>'),
          usage: { inputTokens: 40, outputTokens: 20 },
        };
      },
      healthCheck: async () => ({ ok: true, latencyMs: 1 }),
    };

    const res = await runInterleavedSubtitlePipeline(
      {
        videoKey: 'youtube:live_concert_llm:main',
        language: 'ja',
        origin: 'native-asr',
        timingPrecision: parsed.timingPrecision,
        durationMs: 125000,
        words: parsed.words,
        cues: parsed.cues,
        isStreaming: false,
        title: '【ネタバレ注意】最強の推し！LIVE映像',
      },
      {
        segmentMode: 'llm',
        llmProvider,
        model: 'deepseek-chat',
        translateEnabled: false,
        homophoneCorrection: true,
        cleanDisfluencies: true,
        playheadMs: 0,
      },
    );

    expect(res.effectiveSegmentMode).toBe('llm');
    expect(res.fallbackChunks).toBe(0);

    // 验证 LLM 纠错行未把「世界」拦腰劈开为「世 | 界」
    expect(res.cues.some((c) => c.text.endsWith('世'))).toBe(false);

    // 验证 7.3s 间奏与 15.8s 间奏均无超长冻结字幕
    for (const c of res.cues) {
      expect(c.endMs - c.startMs).toBeLessThanOrEqual(10500);
    }

    // 直接验证 silence-split 针对 7.3s 残尾「た」与 15.8s 吉他独奏的切分/收敛
    const bridgedCue: SegmentedCue = {
      id: 'bridge-1',
      index: 0,
      startMs: 75880,
      endMs: 85060,
      rawText: 'のに会えた',
      text: 'のに会えた',
      words: [
        { text: 'の', startMs: 75880, endMs: 76500 },
        { text: 'に', startMs: 76880, endMs: 77080 },
        { text: '会え', startMs: 77120, endMs: 78100 },
        { text: 'た', startMs: 84840, endMs: 85060 },
      ],
      timingPrecision: 'word',
      stability: 'finalized',
      segmentedBy: 'llm',
    };
    const clamped = splitCuesOnInternalSilence([bridgedCue], true);
    expect(clamped).toHaveLength(1);
    expect(clamped[0].endMs).toBeLessThanOrEqual(78200);

    const guitarGapCue: SegmentedCue = {
      id: 'guitar-1',
      index: 0,
      startMs: 98240,
      endMs: 119060,
      rawText: 'あなたは私にとって者の足',
      text: 'あなたは私にとって者の足',
      words: [
        { text: 'あなた', startMs: 98240, endMs: 98680 },
        { text: 'は', startMs: 98680, endMs: 98960 },
        { text: '私', startMs: 99000, endMs: 99560 },
        { text: 'にとって', startMs: 99600, endMs: 100400 },
        { text: '者', startMs: 100680, endMs: 101200 },
        { text: 'の', startMs: 102759, endMs: 103500 },
        { text: '足', startMs: 118840, endMs: 119060 },
      ],
      timingPrecision: 'word',
      stability: 'finalized',
      segmentedBy: 'llm',
    };
    const splitGuitar = applyReadabilityPostProcess([guitarGapCue], { language: 'ja' });
    expect(splitGuitar.length).toBeGreaterThanOrEqual(2);
    expect(splitGuitar[0].endMs).toBeLessThanOrEqual(105000);
    expect(splitGuitar[1].startMs).toBeGreaterThanOrEqual(118800);
  });
});

describe('Tier 2 (Medium): YouTube ad-showing guard, v3 cache invalidation & Japanese title language inference', () => {
  beforeEach(async () => {
    await deleteTestDb();
  });

  afterEach(async () => {
    await deleteTestDb();
  });

  it('detects YouTube pre-roll/mid-roll ad-showing state on Radio Mix watch URLs', () => {
    const adapter = new YouTubeAdapter();
    const classes = new Set<string>(['html5-video-player', 'ad-showing']);
    const fakeContainer = {
      classList: { contains: (cls: string) => classes.has(cls) },
      querySelector: () => null,
    } as unknown as HTMLElement;
    const fakeDoc = {} as Document;
    expect(adapter.isAdPlaying(fakeDoc, fakeContainer)).toBe(true);

    classes.delete('ad-showing');
    expect(adapter.isAdPlaying(fakeDoc, fakeContainer)).toBe(false);

    classes.add('ad-interrupting');
    expect(adapter.isAdPlaying(fakeDoc, fakeContainer)).toBe(true);
  });

  it('ignores stale SEGMENT_VERSION=2 tracks and incomplete asr-stream fragments when native captions exist', async () => {
    const videoKey = buildVideoKey('youtube', 'd8-2p0D2Hfk', 'main');
    const staleV2Track: SubtitleTrack = {
      baseKey: buildBaseKey({
        videoKey,
        sourceLang: 'ja',
        origin: 'native-asr',
        segmentMode: 'llm',
        segmentVersion: 2,
      }),
      videoKey,
      platform: 'youtube',
      title: 'Live Concert',
      sourceLang: 'ja',
      origin: 'native-asr',
      timingPrecision: 'word',
      segmentMode: 'llm',
      segmentVersion: 2,
      coveredRanges: [[0, 60000]],
      isComplete: true,
      cues: [
        {
          id: 'stale-0',
          index: 0,
          startMs: 11880,
          endMs: 15340,
          rawText: '足あなたの',
          text: '足あなたの',
          timingPrecision: 'word',
          stability: 'finalized',
          segmentedBy: 'llm',
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
      lastAccessedAt: 1000,
    };
    const partialStreamTrack: SubtitleTrack = {
      ...staleV2Track,
      baseKey: buildBaseKey({
        videoKey,
        sourceLang: 'en',
        origin: 'asr-stream',
        segmentMode: 'llm',
        segmentVersion: SEGMENT_VERSION,
      }),
      sourceLang: 'en',
      origin: 'asr-stream',
      segmentVersion: SEGMENT_VERSION,
      isComplete: false,
      cues: [
        {
          id: 'stream-0',
          index: 0,
          startMs: 1000,
          endMs: 2500,
          rawText: 'to speak',
          text: 'to speak',
          timingPrecision: 'word',
          stability: 'finalized',
          segmentedBy: 'llm',
        },
      ],
    };

    await putBaseTrack(staleV2Track);
    await putBaseTrack(partialStreamTrack);

    const hitWhenNativeExists = await getBestTrackForVideo(videoKey, 'zh-CN', {
      excludeNativeBaseline: true,
      hasNativeSubtitles: true,
      touchAccessTime: false,
    });
    expect(hitWhenNativeExists).toBeNull();

    // 当存入新版 SEGMENT_VERSION=3 完整轨后正常命中
    const freshV3Track: SubtitleTrack = {
      ...staleV2Track,
      baseKey: buildBaseKey({
        videoKey,
        sourceLang: 'ja',
        origin: 'native-asr',
        segmentMode: 'llm',
        segmentVersion: SEGMENT_VERSION,
      }),
      segmentVersion: SEGMENT_VERSION,
      cues: [
        {
          id: 'fresh-0',
          index: 0,
          startMs: 13800,
          endMs: 19300,
          rawText: 'あなたの存在が',
          text: 'あなたの存在が',
          timingPrecision: 'word',
          stability: 'finalized',
          segmentedBy: 'llm',
        },
      ],
    };
    await putBaseTrack(freshV3Track);

    const hitFresh = await getBestTrackForVideo(videoKey, 'zh-CN', {
      excludeNativeBaseline: true,
      hasNativeSubtitles: true,
      touchAccessTime: false,
    });
    expect(hitFresh?.track.segmentVersion).toBe(SEGMENT_VERSION);
    expect(hitFresh?.track.cues[0].startMs).toBe(13800);
  });

  it('infers ja from Japanese concert title even when native tracks are not hydrated yet', () => {
    const inferred = inferVideoSourceLanguage(
      {
        videoKey: 'youtube:d8-2p0D2Hfk:main',
        platform: 'youtube',
        videoId: 'd8-2p0D2Hfk',
        partId: 'main',
        url: 'https://www.youtube.com/watch?v=d8-2p0D2Hfk&list=RDd8-2p0D2Hfk&start_radio=1',
        title: '【ネタバレ注意】最強の推し！LIVE映像-AIRI SUZUKI LIVE PARTY',
        hasNativeSubtitles: false,
        nativeTracks: [],
        isLive: false,
        isFullscreen: false,
      },
      'auto',
      'multi',
    );
    expect(inferred).toBe('ja');
  });
});

describe('Tier 3 (Best): Clean spoken English lecture baseline preserves pause hints & zero regression', () => {
  it('retains real spoken pause marker between clauses without stretching normal speech words', () => {
    const parsed = parseYoutubeJson3(CLEAN_SPOKEN_ENGLISH_JSON3);
    expect(parsed.hasWordTimestamps).toBe(true);
    const talk = parsed.words.find((w) => w.text === 'talk');
    const today = parsed.words.find((w) => w.text === 'today');
    expect(talk && today).toBeTruthy();
    // "talk" (1840ms) -> "today" (2850ms): 真实演讲停顿 >= 600ms 必须保留
    expect(today!.startMs - talk!.endMs).toBeGreaterThanOrEqual(600);

    const hinted = buildPauseHintedText(parsed.words, true, 450);
    expect(hinted).toBe('welcome back to the talk / today we ship clean sync');
  });
});
