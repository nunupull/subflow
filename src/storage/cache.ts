import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { mergeCuesWithTranslations } from '@/core/exporters/shared';
import {
  CACHE_DEFAULTS,
  IDB_NAME,
  IDB_VERSION,
  PROMPT_VERSION,
  buildTranslationKey,
  formatTrackLabel,
  getTrackPriority,
  normalizeLanguageCode,
} from '@/shared/constants';
import type {
  CacheEntrySummary,
  CacheStats,
  GlossaryEntry,
  GlossaryItem,
  SegmentMode,
  SubtitleCue,
  SubtitleJobState,
  SubtitleTrack,
  TrackSummary,
  TranslationEntry,
  TranslationLayer,
  VideoGlossary,
  VideoSummary,
} from '@/shared/types';

export interface GlossaryRecord {
  videoKey: string;
  /** v1 backward-compatible field */
  items?: GlossaryItem[];
  /** v2 canonical field */
  entries?: GlossaryEntry[];
  updatedAt: number;
}

export interface JobSnapshotRecord {
  jobId: string;
  videoKey: string;
  state: SubtitleJobState;
  updatedAt: number;
}

export interface MetaRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

interface SubflowDbSchema extends DBSchema {
  baseTracks: {
    key: string;
    value: SubtitleTrack;
    indexes: {
      videoKey: string;
      lastAccessedAt: number;
      pinned: number;
    };
  };
  translationLayers: {
    key: string;
    value: TranslationLayer;
    indexes: {
      baseKey: string;
      lastAccessedAt: number;
    };
  };
  glossaries: {
    key: string;
    value: GlossaryRecord;
  };
  summaries: {
    key: string;
    value: VideoSummary;
  };
  jobs: {
    key: string;
    value: JobSnapshotRecord;
    indexes: {
      videoKey: string;
      updatedAt: number;
    };
  };
  meta: {
    key: string;
    value: MetaRecord;
  };
}

let dbPromise: Promise<IDBPDatabase<SubflowDbSchema>> | null = null;
const textEncoder = new TextEncoder();

export function estimateJsonBytes(value: unknown): number {
  try {
    return textEncoder.encode(JSON.stringify(value)).byteLength;
  } catch {
    return 0;
  }
}

export function getCacheDb(): Promise<IDBPDatabase<SubflowDbSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<SubflowDbSchema>(IDB_NAME, IDB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('baseTracks')) {
          const store = db.createObjectStore('baseTracks', { keyPath: 'baseKey' });
          store.createIndex('videoKey', 'videoKey', { unique: false });
          store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
          store.createIndex('pinned', 'pinned', { unique: false });
        }
        if (!db.objectStoreNames.contains('translationLayers')) {
          const store = db.createObjectStore('translationLayers', { keyPath: 'translationKey' });
          store.createIndex('baseKey', 'baseKey', { unique: false });
          store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('glossaries')) {
          db.createObjectStore('glossaries', { keyPath: 'videoKey' });
        }
        if (!db.objectStoreNames.contains('summaries')) {
          db.createObjectStore('summaries', { keyPath: 'videoKey' });
        }
        if (!db.objectStoreNames.contains('jobs')) {
          const store = db.createObjectStore('jobs', { keyPath: 'jobId' });
          store.createIndex('videoKey', 'videoKey', { unique: false });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      },
      blocked() {
        // Older connection still closing
      },
      blocking() {
        // Close stale DB handle if another context upgrades schema in future
        if (dbPromise) {
          void dbPromise.then((d) => d.close()).catch(() => {});
          dbPromise = null;
        }
      },
      terminated() {
        dbPromise = null;
      },
    });
  }
  return dbPromise;
}

export async function closeCacheDb(): Promise<void> {
  if (!dbPromise) return;
  const db = await dbPromise;
  db.close();
  dbPromise = null;
}

export function toTrackSummary(track: SubtitleTrack): TrackSummary {
  return {
    baseKey: track.baseKey,
    label: formatTrackLabel(track.origin, track.segmentMode),
    sourceLang: track.sourceLang,
    origin: track.origin,
    segmentMode: track.segmentMode,
    timingPrecision: track.timingPrecision,
    cueCount: track.cues.length,
    isComplete: track.isComplete,
    isNativeBaseline: track.segmentMode === 'native',
    updatedAt: track.updatedAt,
  };
}

export function sortTracksByPriority(tracks: SubtitleTrack[]): SubtitleTrack[] {
  return tracks.slice().sort((a, b) => {
    const prioDiff =
      getTrackPriority(b.origin, b.segmentMode) - getTrackPriority(a.origin, a.segmentMode);
    if (prioDiff !== 0) return prioDiff;
    if (a.isComplete !== b.isComplete) return a.isComplete ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

export async function getBaseTrack(baseKey: string): Promise<SubtitleTrack | undefined> {
  const db = await getCacheDb();
  return db.get('baseTracks', baseKey);
}

export async function getTracksForVideo(videoKey: string): Promise<SubtitleTrack[]> {
  const db = await getCacheDb();
  const rows = await db.getAllFromIndex('baseTracks', 'videoKey', videoKey);
  return sortTracksByPriority(rows);
}

export async function getTranslationLayer(
  translationKey: string,
): Promise<TranslationLayer | undefined> {
  const db = await getCacheDb();
  return db.get('translationLayers', translationKey);
}

export async function getTranslationsForBase(baseKey: string): Promise<TranslationLayer[]> {
  const db = await getCacheDb();
  return db.getAllFromIndex('translationLayers', 'baseKey', baseKey);
}

export async function findBestTranslationForBase(
  baseKey: string,
  targetLang: string,
  preferredProviderId?: string,
  preferredModel?: string,
): Promise<TranslationLayer | undefined> {
  const layers = await getTranslationsForBase(baseKey);
  const normTarget = normalizeLanguageCode(targetLang);
  const matching = layers.filter((l) => normalizeLanguageCode(l.targetLang) === normTarget);
  if (matching.length === 0) return undefined;

  matching.sort((a, b) => {
    const aExact =
      preferredProviderId && preferredModel
        ? Number(a.providerId === preferredProviderId && a.model === preferredModel)
        : 0;
    const bExact =
      preferredProviderId && preferredModel
        ? Number(b.providerId === preferredProviderId && b.model === preferredModel)
        : 0;
    if (aExact !== bExact) return bExact - aExact;
    const aDone = Object.values(a.entries).filter((e) => e.status === 'done').length;
    const bDone = Object.values(b.entries).filter((e) => e.status === 'done').length;
    if (aDone !== bDone) return bDone - aDone;
    return b.updatedAt - a.updatedAt;
  });

  return matching[0];
}

export interface BestTrackPreference {
  preferredBaseKey?: string;
  preferredSegmentMode?: SegmentMode;
  preferredProviderId?: string;
  preferredModel?: string;
  excludeNativeBaseline?: boolean;
  touchAccessTime?: boolean;
}

export async function getBestTrackForVideo(
  videoKey: string,
  targetLang?: string,
  preference?: BestTrackPreference,
): Promise<{ track: SubtitleTrack; translationLayer?: TranslationLayer } | null> {
  const tracks = await getTracksForVideo(videoKey);
  if (tracks.length === 0) return null;

  let chosen: SubtitleTrack | undefined;
  if (preference?.preferredBaseKey) {
    chosen = tracks.find((t) => t.baseKey === preference.preferredBaseKey);
  }
  if (!chosen && preference?.preferredSegmentMode) {
    chosen = tracks.find((t) => t.segmentMode === preference.preferredSegmentMode);
  }
  if (!chosen && preference?.excludeNativeBaseline) {
    chosen = tracks.find((t) => t.segmentMode !== 'native');
  }
  if (!chosen) {
    chosen = tracks[0];
  }
  if (!chosen) return null;

  let translationLayer: TranslationLayer | undefined;
  if (targetLang) {
    translationLayer = await findBestTranslationForBase(
      chosen.baseKey,
      targetLang,
      preference?.preferredProviderId,
      preference?.preferredModel,
    );
  }

  if (preference?.touchAccessTime !== false) {
    const now = Date.now();
    const db = await getCacheDb();
    chosen.lastAccessedAt = now;
    await db.put('baseTracks', chosen);
    if (translationLayer) {
      translationLayer.lastAccessedAt = now;
      await db.put('translationLayers', translationLayer);
    }
  }

  return { track: chosen, translationLayer };
}

export async function putBaseTrack(track: SubtitleTrack): Promise<void> {
  const db = await getCacheDb();
  const now = Date.now();
  const existing = await db.get('baseTracks', track.baseKey);
  const record: SubtitleTrack = {
    ...track,
    pinned: track.pinned ?? existing?.pinned ?? false,
    createdAt: existing?.createdAt ?? track.createdAt ?? now,
    updatedAt: track.updatedAt || now,
    lastAccessedAt: now,
  };
  await db.put('baseTracks', record);
}

export async function putTranslationLayer(layer: TranslationLayer): Promise<void> {
  const db = await getCacheDb();
  const now = Date.now();
  await db.put('translationLayers', {
    ...layer,
    updatedAt: layer.updatedAt || now,
    lastAccessedAt: now,
  });
}

export async function upsertTranslationEntries(
  translationKey: string,
  baseKey: string,
  targetLang: string,
  providerId: string,
  model: string,
  entries: Record<string, TranslationEntry> | ReadonlyArray<TranslationEntry>,
  completedBatches?: ReadonlyArray<number>,
): Promise<TranslationLayer> {
  const db = await getCacheDb();
  const tx = db.transaction('translationLayers', 'readwrite');
  const existing = await tx.store.get(translationKey);
  const now = Date.now();

  const mergedEntries: Record<string, TranslationEntry> = existing ? { ...existing.entries } : {};
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      mergedEntries[entry.cueId] = entry;
    }
  } else {
    for (const [cueId, entry] of Object.entries(entries)) {
      mergedEntries[cueId] = entry;
    }
  }

  const batchSet = new Set<number>(existing?.completedBatches ?? []);
  if (completedBatches) {
    for (const b of completedBatches) batchSet.add(b);
  }

  const next: TranslationLayer = {
    translationKey,
    baseKey,
    targetLang: normalizeLanguageCode(targetLang),
    providerId,
    model,
    promptVersion: existing?.promptVersion ?? PROMPT_VERSION,
    entries: mergedEntries,
    completedBatches: Array.from(batchSet).sort((a, b) => a - b),
    updatedAt: now,
    lastAccessedAt: now,
  };

  await tx.store.put(next);
  await tx.done;
  return next;
}

export interface UpdateCueTextParams {
  videoKey: string;
  baseKey: string;
  cueId: string;
  text?: string;
  translation?: string;
  targetLang?: string;
  translationKey?: string;
  providerId?: string;
  model?: string;
}

export interface UpdateCueTextResult {
  track: SubtitleTrack;
  cue: SubtitleCue;
  baseKey: string;
  translationKey?: string;
  translationEntries?: Record<string, TranslationEntry>;
}

/**
 * 原子更新 IndexedDB 中的单条字幕原文（baseTracks）与/或译文（translationLayers）。
 * 严禁修改 startMs / endMs / rawText，确保时间轴基准不可变。
 */
export async function updateCueTextInCache(
  params: UpdateCueTextParams,
): Promise<UpdateCueTextResult> {
  const db = await getCacheDb();
  const tx = db.transaction(['baseTracks', 'translationLayers'], 'readwrite');
  const trackStore = tx.objectStore('baseTracks');
  const layerStore = tx.objectStore('translationLayers');
  const now = Date.now();

  let track = params.baseKey ? await trackStore.get(params.baseKey) : undefined;
  if (!track && params.videoKey) {
    const candidates = sortTracksByPriority(
      await trackStore.index('videoKey').getAll(params.videoKey),
    );
    track = candidates.find((t) => t.segmentMode !== 'native') ?? candidates[0];
  }
  if (!track) {
    await tx.done;
    throw new Error(`Subtitle track not found for baseKey="${params.baseKey}".`);
  }

  const cueIdx = track.cues.findIndex((c) => c.id === params.cueId);
  if (cueIdx < 0) {
    await tx.done;
    throw new Error(`Cue "${params.cueId}" not found in track "${track.baseKey}".`);
  }

  const targetCue = { ...track.cues[cueIdx] };
  if (params.text !== undefined) {
    targetCue.text = params.text;
    const nextCues = track.cues.slice();
    nextCues[cueIdx] = targetCue;
    track = {
      ...track,
      cues: nextCues,
      updatedAt: now,
      lastAccessedAt: now,
    };
    await trackStore.put(track);
  }

  const normLang = normalizeLanguageCode(params.targetLang || 'zh-CN');
  const existingLayers = await layerStore.index('baseKey').getAll(track.baseKey);
  const matchingLangLayers = existingLayers.filter(
    (l) => normalizeLanguageCode(l.targetLang) === normLang,
  );

  let activeLayer: TranslationLayer | undefined;
  if (params.translationKey) {
    activeLayer =
      existingLayers.find((l) => l.translationKey === params.translationKey) ??
      (await layerStore.get(params.translationKey));
  }
  if (!activeLayer && matchingLangLayers.length > 0) {
    matchingLangLayers.sort((a, b) => b.updatedAt - a.updatedAt);
    activeLayer = matchingLangLayers[0];
  }

  if (params.translation !== undefined) {
    const newEntry: TranslationEntry = {
      cueId: targetCue.id,
      text: params.translation,
      status: 'done',
    };

    if (matchingLangLayers.length > 0) {
      for (const layer of matchingLangLayers) {
        const updatedLayer: TranslationLayer = {
          ...layer,
          entries: {
            ...layer.entries,
            [targetCue.id]: newEntry,
          },
          updatedAt: now,
          lastAccessedAt: now,
        };
        await layerStore.put(updatedLayer);
        if (!activeLayer || activeLayer.translationKey === updatedLayer.translationKey) {
          activeLayer = updatedLayer;
        }
      }
      if (
        activeLayer &&
        !matchingLangLayers.some((l) => l.translationKey === activeLayer!.translationKey)
      ) {
        const updatedExplicit: TranslationLayer = {
          ...activeLayer,
          entries: {
            ...activeLayer.entries,
            [targetCue.id]: newEntry,
          },
          updatedAt: now,
          lastAccessedAt: now,
        };
        await layerStore.put(updatedExplicit);
        activeLayer = updatedExplicit;
      }
    } else if (activeLayer) {
      const updatedLayer: TranslationLayer = {
        ...activeLayer,
        entries: {
          ...activeLayer.entries,
          [targetCue.id]: newEntry,
        },
        updatedAt: now,
        lastAccessedAt: now,
      };
      await layerStore.put(updatedLayer);
      activeLayer = updatedLayer;
    } else {
      const providerId = params.providerId || 'manual';
      const model = params.model || 'user-edit';
      const generatedKey =
        params.translationKey ||
        buildTranslationKey({
          baseKey: track.baseKey,
          targetLang: normLang,
          providerId,
          model,
          promptVersion: PROMPT_VERSION,
        });
      const createdLayer: TranslationLayer = {
        translationKey: generatedKey,
        baseKey: track.baseKey,
        targetLang: normLang,
        providerId,
        model,
        promptVersion: PROMPT_VERSION,
        entries: {
          [targetCue.id]: newEntry,
        },
        completedBatches: [],
        updatedAt: now,
        lastAccessedAt: now,
      };
      await layerStore.put(createdLayer);
      activeLayer = createdLayer;
    }
  }

  await tx.done;

  const [mergedCue] = mergeCuesWithTranslations([targetCue], activeLayer?.entries);
  return {
    track,
    cue: mergedCue,
    baseKey: track.baseKey,
    ...(activeLayer ? { translationKey: activeLayer.translationKey, translationEntries: activeLayer.entries } : {}),
  };
}

export async function deleteTranslationsForVideo(videoKey: string): Promise<number> {
  const db = await getCacheDb();
  const tracks = await db.getAllFromIndex('baseTracks', 'videoKey', videoKey);
  const tx = db.transaction('translationLayers', 'readwrite');
  let deleted = 0;
  for (const track of tracks) {
    const keys = await tx.store.index('baseKey').getAllKeys(track.baseKey);
    for (const key of keys) {
      await tx.store.delete(key);
      deleted++;
    }
  }
  await tx.done;
  return deleted;
}

export async function listCacheSummaries(
  query?: string,
  limit?: number,
): Promise<CacheEntrySummary[]> {
  const db = await getCacheDb();
  const [tracks, layers] = await Promise.all([
    db.getAll('baseTracks'),
    db.getAll('translationLayers'),
  ]);

  const layersByBase = new Map<string, TranslationLayer[]>();
  for (const layer of layers) {
    const list = layersByBase.get(layer.baseKey);
    if (list) list.push(layer);
    else layersByBase.set(layer.baseKey, [layer]);
  }

  const normQuery = query?.trim().toLowerCase() ?? '';
  let summaries: CacheEntrySummary[] = tracks.map((track) => {
    const trackLayers = layersByBase.get(track.baseKey) ?? [];
    const targetLangs = Array.from(new Set(trackLayers.map((l) => l.targetLang)));
    const estimatedBytes =
      estimateJsonBytes(track) +
      trackLayers.reduce((sum, l) => sum + estimateJsonBytes(l), 0);
    return {
      videoKey: track.videoKey,
      baseKey: track.baseKey,
      platform: track.platform,
      title: track.title || track.videoKey,
      sourceLang: track.sourceLang,
      targetLangs,
      origin: track.origin,
      segmentMode: track.segmentMode,
      cueCount: track.cues.length,
      isComplete: track.isComplete,
      pinned: track.pinned === true,
      estimatedBytes,
      updatedAt: track.updatedAt,
      lastAccessedAt: track.lastAccessedAt,
    };
  });

  if (normQuery) {
    summaries = summaries.filter(
      (s) =>
        s.title.toLowerCase().includes(normQuery) ||
        s.videoKey.toLowerCase().includes(normQuery) ||
        s.platform.toLowerCase().includes(normQuery) ||
        s.sourceLang.toLowerCase().includes(normQuery) ||
        s.targetLangs.some((lang) => lang.toLowerCase().includes(normQuery)),
    );
  }

  summaries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.lastAccessedAt - a.lastAccessedAt;
  });

  if (typeof limit === 'number' && limit > 0) {
    return summaries.slice(0, limit);
  }
  return summaries;
}

/** 支持按 baseKey 或 videoKey 切换收藏状态 */
export async function togglePin(videoKeyOrBaseKey: string, pinned: boolean): Promise<boolean> {
  const db = await getCacheDb();
  const tx = db.transaction('baseTracks', 'readwrite');
  const direct = await tx.store.get(videoKeyOrBaseKey);
  if (direct) {
    direct.pinned = pinned;
    await tx.store.put(direct);
    await tx.done;
    return pinned;
  }

  const byVideo = await tx.store.index('videoKey').getAll(videoKeyOrBaseKey);
  for (const track of byVideo) {
    track.pinned = pinned;
    await tx.store.put(track);
  }
  await tx.done;
  return pinned;
}

export async function deleteVideoCache(videoKey: string, baseKey?: string): Promise<number> {
  const db = await getCacheDb();
  const tx = db.transaction(
    ['baseTracks', 'translationLayers', 'glossaries', 'summaries', 'jobs'],
    'readwrite',
  );
  const trackStore = tx.objectStore('baseTracks');
  const layerStore = tx.objectStore('translationLayers');
  const glossaryStore = tx.objectStore('glossaries');
  const summaryStore = tx.objectStore('summaries');
  const jobStore = tx.objectStore('jobs');

  let deleted = 0;

  if (baseKey) {
    const existing = await trackStore.get(baseKey);
    if (existing) {
      await trackStore.delete(baseKey);
      deleted++;
    }
    const layerKeys = await layerStore.index('baseKey').getAllKeys(baseKey);
    for (const key of layerKeys) {
      await layerStore.delete(key);
    }
    const remaining = await trackStore.index('videoKey').count(videoKey);
    if (remaining === 0) {
      await glossaryStore.delete(videoKey);
      await summaryStore.delete(videoKey);
      const jobKeys = await jobStore.index('videoKey').getAllKeys(videoKey);
      for (const jk of jobKeys) await jobStore.delete(jk);
    }
  } else {
    const tracks = await trackStore.index('videoKey').getAll(videoKey);
    for (const track of tracks) {
      await trackStore.delete(track.baseKey);
      deleted++;
      const layerKeys = await layerStore.index('baseKey').getAllKeys(track.baseKey);
      for (const lk of layerKeys) {
        await layerStore.delete(lk);
      }
    }
    await glossaryStore.delete(videoKey);
    await summaryStore.delete(videoKey);
    const jobKeys = await jobStore.index('videoKey').getAllKeys(videoKey);
    for (const jk of jobKeys) {
      await jobStore.delete(jk);
    }
  }

  await tx.done;
  return deleted;
}

export async function clearAllCache(keepPinned = false): Promise<number> {
  const db = await getCacheDb();
  if (!keepPinned) {
    const tx = db.transaction(
      ['baseTracks', 'translationLayers', 'glossaries', 'summaries', 'jobs'],
      'readwrite',
    );
    const count = await tx.objectStore('baseTracks').count();
    await tx.objectStore('baseTracks').clear();
    await tx.objectStore('translationLayers').clear();
    await tx.objectStore('glossaries').clear();
    await tx.objectStore('summaries').clear();
    await tx.objectStore('jobs').clear();
    await tx.done;
    return count;
  }

  const tx = db.transaction(
    ['baseTracks', 'translationLayers', 'glossaries', 'summaries', 'jobs'],
    'readwrite',
  );
  const trackStore = tx.objectStore('baseTracks');
  const layerStore = tx.objectStore('translationLayers');
  const glossaryStore = tx.objectStore('glossaries');
  const summaryStore = tx.objectStore('summaries');
  const jobStore = tx.objectStore('jobs');

  const allTracks = await trackStore.getAll();
  const keptVideos = new Set<string>();
  let deleted = 0;

  for (const track of allTracks) {
    if (track.pinned === true) {
      keptVideos.add(track.videoKey);
      continue;
    }
    await trackStore.delete(track.baseKey);
    deleted++;
    const layerKeys = await layerStore.index('baseKey').getAllKeys(track.baseKey);
    for (const lk of layerKeys) {
      await layerStore.delete(lk);
    }
  }

  const glossaryKeys = await glossaryStore.getAllKeys();
  for (const vk of glossaryKeys) {
    if (!keptVideos.has(vk)) await glossaryStore.delete(vk);
  }
  const summaryKeys = await summaryStore.getAllKeys();
  for (const vk of summaryKeys) {
    if (!keptVideos.has(vk)) await summaryStore.delete(vk);
  }
  const allJobs = await jobStore.getAll();
  for (const job of allJobs) {
    if (!keptVideos.has(job.videoKey)) await jobStore.delete(job.jobId);
  }

  await tx.done;
  return deleted;
}

export async function evictLruIfNeeded(
  maxTracks: number,
  maxBytes: number,
): Promise<{ evictedCount: number }> {
  const db = await getCacheDb();
  const [tracks, layers] = await Promise.all([
    db.getAllFromIndex('baseTracks', 'lastAccessedAt'),
    db.getAll('translationLayers'),
  ]);

  const bytesByBase = new Map<string, number>();
  for (const layer of layers) {
    bytesByBase.set(layer.baseKey, (bytesByBase.get(layer.baseKey) ?? 0) + estimateJsonBytes(layer));
  }

  let totalTracks = tracks.length;
  let totalBytes = 0;
  for (const track of tracks) {
    const size = estimateJsonBytes(track) + (bytesByBase.get(track.baseKey) ?? 0);
    bytesByBase.set(track.baseKey, size);
    totalBytes += size;
  }

  if (totalTracks <= maxTracks && totalBytes <= maxBytes) {
    return { evictedCount: 0 };
  }

  const victims: SubtitleTrack[] = [];
  for (const track of tracks) {
    if (totalTracks <= maxTracks && totalBytes <= maxBytes) break;
    if (track.pinned === true) continue;
    victims.push(track);
    totalTracks--;
    totalBytes -= bytesByBase.get(track.baseKey) ?? 0;
  }

  for (const victim of victims) {
    await deleteVideoCache(victim.videoKey, victim.baseKey);
  }

  return { evictedCount: victims.length };
}

export async function getCacheStats(
  maxTracks: number = CACHE_DEFAULTS.maxTracks,
  maxSizeBytes: number = CACHE_DEFAULTS.maxSizeBytes,
): Promise<CacheStats> {
  const db = await getCacheDb();
  const [tracks, layers, summaries] = await Promise.all([
    db.getAll('baseTracks'),
    db.getAll('translationLayers'),
    db.getAll('summaries'),
  ]);

  let estimatedBytes = 0;
  for (const t of tracks) estimatedBytes += estimateJsonBytes(t);
  for (const l of layers) estimatedBytes += estimateJsonBytes(l);
  for (const s of summaries) estimatedBytes += estimateJsonBytes(s);

  return {
    trackCount: tracks.length,
    translationLayerCount: layers.length,
    estimatedBytes,
    maxTracks,
    maxSizeBytes,
  };
}

function entryToGlossaryItem(entry: GlossaryEntry): GlossaryItem {
  return {
    source: entry.source,
    target: entry.target,
    ...(entry.keepOriginal !== undefined ? { keepOriginal: entry.keepOriginal } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(entry.autoExtracted ? {} : { userEdited: true }),
  };
}

function itemToGlossaryEntry(item: GlossaryItem): GlossaryEntry {
  return {
    source: item.source,
    target: item.target,
    ...(item.keepOriginal !== undefined ? { keepOriginal: item.keepOriginal } : {}),
    ...(item.note ? { note: item.note } : {}),
    ...(item.userEdited ? { pinned: true } : {}),
  };
}

export async function getVideoGlossary(videoKey: string): Promise<VideoGlossary> {
  const db = await getCacheDb();
  const rec = await db.get('glossaries', videoKey);
  if (!rec) {
    return { videoKey, entries: [], updatedAt: 0 };
  }
  const entries: GlossaryEntry[] = Array.isArray(rec.entries)
    ? rec.entries
    : Array.isArray(rec.items)
      ? rec.items.map(itemToGlossaryEntry)
      : [];
  return {
    videoKey,
    entries,
    updatedAt: rec.updatedAt || 0,
  };
}

export async function putVideoGlossary(
  glossary: Pick<VideoGlossary, 'videoKey' | 'entries'> & { updatedAt?: number },
): Promise<VideoGlossary> {
  const db = await getCacheDb();
  const updatedAt = glossary.updatedAt ?? Date.now();
  const entries = glossary.entries.map((e) => ({ ...e }));
  const items = entries.map(entryToGlossaryItem);
  await db.put('glossaries', {
    videoKey: glossary.videoKey,
    entries,
    items,
    updatedAt,
  });
  return {
    videoKey: glossary.videoKey,
    entries,
    updatedAt,
  };
}

/** v1 兼容读取接口 */
export async function getGlossary(videoKey: string): Promise<GlossaryItem[]> {
  const db = await getCacheDb();
  const rec = await db.get('glossaries', videoKey);
  if (!rec) return [];
  if (Array.isArray(rec.items)) return rec.items;
  if (Array.isArray(rec.entries)) return rec.entries.map(entryToGlossaryItem);
  return [];
}

/** v1 兼容写入接口 */
export async function putGlossary(videoKey: string, items: GlossaryItem[]): Promise<void> {
  const db = await getCacheDb();
  const updatedAt = Date.now();
  await db.put('glossaries', {
    videoKey,
    items: items.map((i) => ({ ...i })),
    entries: items.map(itemToGlossaryEntry),
    updatedAt,
  });
}

export async function getVideoSummary(videoKey: string): Promise<VideoSummary | null> {
  const db = await getCacheDb();
  const summary = await db.get('summaries', videoKey);
  return summary ?? null;
}

export async function putVideoSummary(summary: VideoSummary): Promise<VideoSummary> {
  const db = await getCacheDb();
  const record: VideoSummary = {
    ...summary,
    createdAt: summary.createdAt || Date.now(),
  };
  await db.put('summaries', record);
  return record;
}

export async function deleteVideoSummary(videoKey: string): Promise<void> {
  const db = await getCacheDb();
  await db.delete('summaries', videoKey);
}

export async function saveJobSnapshot(state: SubtitleJobState): Promise<void> {
  if (!state.jobId || !state.videoKey) return;
  const db = await getCacheDb();
  await db.put('jobs', {
    jobId: state.jobId,
    videoKey: state.videoKey,
    state,
    updatedAt: Date.now(),
  });
}

export async function loadJobSnapshot(jobId: string): Promise<SubtitleJobState | undefined> {
  if (!jobId) return undefined;
  const db = await getCacheDb();
  const rec = await db.get('jobs', jobId);
  return rec?.state;
}

export async function loadLatestJobSnapshotByVideoKey(
  videoKey: string,
): Promise<SubtitleJobState | undefined> {
  if (!videoKey) return undefined;
  const db = await getCacheDb();
  const matches = await db.getAllFromIndex('jobs', 'videoKey', videoKey);
  if (matches.length === 0) return undefined;
  matches.sort((a, b) => b.updatedAt - a.updatedAt);
  return matches[0]?.state;
}

export async function getMeta<T = unknown>(key: string): Promise<T | undefined> {
  const db = await getCacheDb();
  const rec = await db.get('meta', key);
  return rec?.value as T | undefined;
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  const db = await getCacheDb();
  await db.put('meta', { key, value, updatedAt: Date.now() });
}
