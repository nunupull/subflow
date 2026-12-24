import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBaseKey, buildTranslationKey, buildVideoKey, IDB_NAME, SEGMENT_VERSION } from '@/shared/constants';
import type { SegmentedCue, SubtitleTrack, TranslationEntry } from '@/shared/types';
import {
  clearAllCache,
  closeCacheDb,
  deleteVideoCache,
  evictLruIfNeeded,
  getBaseTrack,
  getBestTrackForVideo,
  getCacheStats,
  getGlossary,
  getTracksForVideo,
  getTranslationLayer,
  listCacheSummaries,
  loadJobSnapshot,
  loadLatestJobSnapshotByVideoKey,
  putBaseTrack,
  putGlossary,
  saveJobSnapshot,
  togglePin,
  upsertTranslationEntries,
} from '@/storage/cache';
import { createIdleJobState } from '@/shared/constants';

function makeCue(index: number, startMs: number, endMs: number, text: string): SegmentedCue {
  return {
    id: `cue-${index}`,
    index,
    startMs,
    endMs,
    rawText: text,
    text,
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  };
}

function makeTrack(overrides: Partial<SubtitleTrack> & { videoId: string }): SubtitleTrack {
  const { videoId, ...rest } = overrides;
  const videoKey = rest.videoKey ?? buildVideoKey('youtube', videoId, 'main');
  const origin = rest.origin ?? 'native-asr';
  const segmentMode = rest.segmentMode ?? 'llm';
  const sourceLang = rest.sourceLang ?? 'en';
  const now = rest.updatedAt ?? Date.now();
  return {
    baseKey:
      rest.baseKey ??
      buildBaseKey({
        videoKey,
        sourceLang,
        origin,
        segmentMode,
      }),
    videoKey,
    platform: rest.platform ?? 'youtube',
    title: rest.title ?? `Video ${videoId}`,
    sourceLang,
    origin,
    timingPrecision: rest.timingPrecision ?? 'word',
    segmentMode,
    segmentVersion: rest.segmentVersion ?? SEGMENT_VERSION,
    coveredRanges: rest.coveredRanges ?? [[0, 6000]],
    isComplete: rest.isComplete ?? true,
    cues: rest.cues ?? [makeCue(0, 0, 3000, 'Hello world.'), makeCue(1, 3100, 6000, 'Second line.')],
    createdAt: rest.createdAt ?? now,
    updatedAt: now,
    lastAccessedAt: rest.lastAccessedAt ?? now,
    pinned: rest.pinned ?? false,
  };
}

async function deleteTestDb(): Promise<void> {
  await closeCacheDb();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(IDB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

describe('storage/cache (IndexedDB)', () => {
  beforeEach(async () => {
    await deleteTestDb();
  });

  afterEach(async () => {
    await deleteTestDb();
  });

  it('splits baseTracks and translationLayers independently across target languages', async () => {
    const track = makeTrack({ videoId: 'abc123' });
    await putBaseTrack(track);

    const zhKey = buildTranslationKey({
      baseKey: track.baseKey,
      targetLang: 'zh-CN',
      providerId: 'deepseek',
      model: 'deepseek-flash',
    });
    const jaKey = buildTranslationKey({
      baseKey: track.baseKey,
      targetLang: 'ja',
      providerId: 'deepseek',
      model: 'deepseek-flash',
    });

    const zhEntries: TranslationEntry[] = [
      { cueId: 'cue-0', text: '你好世界。', status: 'done' },
    ];
    await upsertTranslationEntries(zhKey, track.baseKey, 'zh-CN', 'deepseek', 'deepseek-flash', zhEntries, [0]);
    await upsertTranslationEntries(
      zhKey,
      track.baseKey,
      'zh-CN',
      'deepseek',
      'deepseek-flash',
      [{ cueId: 'cue-1', text: '第二行。', status: 'done' }],
      [1],
    );
    await upsertTranslationEntries(jaKey, track.baseKey, 'ja', 'deepseek', 'deepseek-flash', [
      { cueId: 'cue-0', text: 'こんにちは世界。', status: 'done' },
    ]);

    const zhLayer = await getTranslationLayer(zhKey);
    const jaLayer = await getTranslationLayer(jaKey);
    expect(zhLayer?.entries['cue-0']?.text).toBe('你好世界。');
    expect(zhLayer?.entries['cue-1']?.text).toBe('第二行。');
    expect(zhLayer?.completedBatches).toEqual([0, 1]);
    expect(jaLayer?.entries['cue-0']?.text).toBe('こんにちは世界。');

    const bestZh = await getBestTrackForVideo(track.videoKey, 'zh-CN', { touchAccessTime: false });
    expect(bestZh?.track.baseKey).toBe(track.baseKey);
    expect(bestZh?.translationLayer?.translationKey).toBe(zhKey);

    const summaries = await listCacheSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.targetLangs.sort()).toEqual(['ja', 'zh-CN']);
  });

  it('coexists multiple tracks (AI vs native) for the same video and prioritizes LLM over native', async () => {
    const nativeTrack = makeTrack({
      videoId: 'dual1',
      origin: 'native-asr',
      segmentMode: 'native',
      cues: [makeCue(0, 0, 2000, 'raw text')],
    });
    const aiTrack = makeTrack({
      videoId: 'dual1',
      origin: 'native-asr',
      segmentMode: 'llm',
      cues: [makeCue(0, 0, 2000, 'Raw text.')],
    });
    await putBaseTrack(nativeTrack);
    await putBaseTrack(aiTrack);

    const tracks = await getTracksForVideo(nativeTrack.videoKey);
    expect(tracks.map((t) => t.segmentMode)).toEqual(['llm', 'native']);

    const best = await getBestTrackForVideo(nativeTrack.videoKey, undefined, { touchAccessTime: false });
    expect(best?.track.segmentMode).toBe('llm');

    const forcedNative = await getBestTrackForVideo(nativeTrack.videoKey, undefined, {
      preferredSegmentMode: 'native',
      touchAccessTime: false,
    });
    expect(forcedNative?.track.segmentMode).toBe('native');
  });

  it('evicts oldest unpinned tracks via LRU without deleting pinned tracks', async () => {
    const t1 = makeTrack({ videoId: 'v1', updatedAt: 1000 });
    const t2 = makeTrack({ videoId: 'v2', updatedAt: 2000 });
    const t3 = makeTrack({ videoId: 'v3', updatedAt: 3000 });
    await putBaseTrack(t1);
    await new Promise((r) => setTimeout(r, 10));
    await putBaseTrack(t2);
    await new Promise((r) => setTimeout(r, 10));
    await putBaseTrack(t3);

    // Pin the oldest track (t1) by videoKey
    await togglePin(t1.videoKey, true);

    const res = await evictLruIfNeeded(2, 100 * 1024 * 1024);
    expect(res.evictedCount).toBe(1);

    expect(await getBaseTrack(t1.baseKey)).toBeDefined();
    expect(await getBaseTrack(t2.baseKey)).toBeUndefined();
    expect(await getBaseTrack(t3.baseKey)).toBeDefined();

    // Verify clearAllCache(keepPinned = true) preserves pinned track only
    const cleared = await clearAllCache(true);
    expect(cleared).toBe(1);
    expect(await getBaseTrack(t1.baseKey)).toBeDefined();
    expect(await getBaseTrack(t3.baseKey)).toBeUndefined();
  });

  it('cascades deletion across baseTracks, translationLayers, glossaries, and jobs', async () => {
    const tNative = makeTrack({ videoId: 'del1', segmentMode: 'native' });
    const tAi = makeTrack({ videoId: 'del1', segmentMode: 'llm' });
    const tOther = makeTrack({ videoId: 'keep1', segmentMode: 'llm' });
    await putBaseTrack(tNative);
    await putBaseTrack(tAi);
    await putBaseTrack(tOther);

    const layerKey = buildTranslationKey({
      baseKey: tAi.baseKey,
      targetLang: 'zh-CN',
      providerId: 'openai',
      model: 'gpt-5-mini',
    });
    await upsertTranslationEntries(layerKey, tAi.baseKey, 'zh-CN', 'openai', 'gpt-5-mini', [
      { cueId: 'cue-0', text: '测试', status: 'done' },
    ]);
    await putGlossary(tAi.videoKey, [{ source: 'SubFlow', target: 'SubFlow', keepOriginal: true }]);
    await saveJobSnapshot({ ...createIdleJobState(1, tAi.videoKey), jobId: 'job-del1' });

    const deleted = await deleteVideoCache(tAi.videoKey);
    expect(deleted).toBe(2);
    expect(await getTracksForVideo(tAi.videoKey)).toHaveLength(0);
    expect(await getTranslationLayer(layerKey)).toBeUndefined();
    expect(await getGlossary(tAi.videoKey)).toEqual([]);

    const stats = await getCacheStats();
    expect(stats.trackCount).toBe(1);
    expect(stats.translationLayerCount).toBe(0);
    expect(stats.estimatedBytes).toBeGreaterThan(0);
  });

  it('persists and reloads job snapshots across simulated MV3 service worker restarts', async () => {
    const videoKey = buildVideoKey('youtube', 'sw-recover-1', 'main');
    const snap1 = {
      ...createIdleJobState(7, videoKey),
      jobId: 'job-sw-1',
      jobPhase: 'ready' as const,
      uiPhase: 'ready' as const,
      completedCues: 12,
      totalCues: 12,
      activeTrackBaseKey: 'base-1',
    };
    await saveJobSnapshot(snap1);

    // Simulate MV3 service worker restart by closing the IDB handle
    await closeCacheDb();

    const byId = await loadJobSnapshot('job-sw-1');
    expect(byId?.jobPhase).toBe('ready');
    expect(byId?.completedCues).toBe(12);

    const latest = await loadLatestJobSnapshotByVideoKey(videoKey);
    expect(latest?.jobId).toBe('job-sw-1');
    expect(latest?.activeTrackBaseKey).toBe('base-1');
  });
});
