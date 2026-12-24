import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detectXPlayerVariant,
  GenericHtml5Adapter,
  resolveAdapter,
} from '@/adapters';
import {
  getDeepFullscreenElement,
  isDecorativeAmbientVideo,
  resolveDefaultFullscreenContainer,
  resolveFullscreenTopology,
} from '@/adapters/types';
import { ProviderError } from '@/providers/errors';
import {
  createResilientLlmProvider,
  parseYoutubeTranscriptXml,
  SeekPreemptiveBatchQueue,
  SubtitleOrchestrator,
} from '@/runtime/orchestrator';
import {
  buildBaseKey,
  buildTranslationKey,
  buildVideoKey,
  createDefaultSettings,
  IDB_NAME,
  SEGMENT_VERSION,
} from '@/shared/constants';
import type {
  LlmProfile,
  LlmProvider,
  SegmentedCue,
  SubtitleCue,
  SubtitleTrack,
  VideoSummary,
} from '@/shared/types';
import { normalizeSettings, saveSettings } from '@/storage/settings';
import {
  clearAllCache,
  closeCacheDb,
  deleteVideoCache,
  getBaseTrack,
  getGlossary,
  getTranslationLayer,
  getVideoGlossary,
  getVideoSummary,
  putBaseTrack,
  putVideoGlossary,
  putVideoSummary,
  togglePin,
  updateCueTextInCache,
  upsertTranslationEntries,
} from '@/storage/cache';
import {
  getTelemetry,
  recordAsrUsage,
  recordCacheHit,
  recordJobCompleted,
  recordLlmUsage,
  resetTelemetry,
} from '@/storage/telemetry';

// ============================================================
// Lightweight pure-TS DOM mock for Node Vitest environment
// ============================================================

class MockStyle {
  private readonly props = new Map<string, { value: string; priority: string }>();

  public get position(): string {
    return this.getPropertyValue('position');
  }

  public set position(val: string) {
    this.setProperty('position', val);
  }

  public get width(): string {
    return this.getPropertyValue('width');
  }

  public set width(val: string) {
    this.setProperty('width', val);
  }

  public get height(): string {
    return this.getPropertyValue('height');
  }

  public set height(val: string) {
    this.setProperty('height', val);
  }

  public get display(): string {
    return this.getPropertyValue('display') || 'block';
  }

  public get visibility(): string {
    return this.getPropertyValue('visibility') || 'visible';
  }

  public get opacity(): string {
    return this.getPropertyValue('opacity') || '1';
  }

  public get pointerEvents(): string {
    return this.getPropertyValue('pointer-events') || 'auto';
  }

  public getPropertyValue(name: string): string {
    return this.props.get(name)?.value ?? '';
  }

  public getPropertyPriority(name: string): string {
    return this.props.get(name)?.priority ?? '';
  }

  public setProperty(name: string, value: string, priority = ''): void {
    this.props.set(name, { value, priority });
  }

  public removeProperty(name: string): void {
    this.props.delete(name);
  }
}

interface MockElementInit {
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  dataset?: Record<string, string>;
  textContent?: string;
  rect?: { width: number; height: number; left?: number; top?: number };
  children?: MockElement[];
  // Video-specific properties
  src?: string;
  currentSrc?: string;
  duration?: number;
  paused?: boolean;
  ended?: boolean;
  muted?: boolean;
  defaultMuted?: boolean;
  loop?: boolean;
  volume?: number;
  controls?: boolean;
  readyState?: number;
  videoWidth?: number;
  videoHeight?: number;
  textTracks?: Array<{ kind: string; label?: string; language?: string; mode: TextTrackMode }>;
}

function toCamelDatasetKey(attrName: string): string {
  return attrName
    .slice('data-'.length)
    .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

class MockElement {
  public readonly tagName: string;
  public id: string;
  public readonly classSet: Set<string>;
  public readonly attrs = new Map<string, string>();
  public readonly dataset: Record<string, string> = {};
  public readonly style = new MockStyle();
  public textContent: string;
  public parentElement: MockElement | null = null;
  public ownerDocument!: MockDocument;
  public readonly children: MockElement[] = [];

  public src = '';
  public currentSrc = '';
  public duration = 60;
  public paused = true;
  public ended = false;
  public muted = false;
  public defaultMuted = false;
  public loop = false;
  public volume = 1;
  public controls = false;
  public readyState = 4;
  public videoWidth = 0;
  public videoHeight = 0;
  public width = 0;
  public height = 0;
  public webkitDisplayingFullscreen = false;
  public shadowRoot: {
    host: MockElement;
    fullscreenElement?: Element | null;
    webkitFullscreenElement?: Element | null;
  } | null = null;
  public textTracks: Array<{ kind: string; label?: string; language?: string; mode: TextTrackMode }> =
    [];

  private rect: { width: number; height: number; left: number; top: number };

  constructor(tagName: string, init: MockElementInit = {}) {
    this.tagName = tagName.toUpperCase();
    this.id = init.id ?? '';
    this.classSet = new Set(init.classes ?? []);
    this.textContent = init.textContent ?? '';
    this.rect = {
      width: init.rect?.width ?? 0,
      height: init.rect?.height ?? 0,
      left: init.rect?.left ?? 0,
      top: init.rect?.top ?? 0,
    };

    if (init.attrs) {
      for (const [k, v] of Object.entries(init.attrs)) {
        this.attrs.set(k, v);
        if (k.startsWith('data-')) {
          this.dataset[toCamelDatasetKey(k)] = v;
        }
      }
    }
    if (init.dataset) {
      for (const [k, v] of Object.entries(init.dataset)) {
        this.dataset[k] = v;
      }
    }

    if (init.src !== undefined) {
      this.src = init.src;
      this.attrs.set('src', init.src);
    }
    if (init.currentSrc !== undefined) this.currentSrc = init.currentSrc;
    else if (init.src !== undefined) this.currentSrc = init.src;
    if (init.duration !== undefined) this.duration = init.duration;
    if (init.paused !== undefined) this.paused = init.paused;
    if (init.ended !== undefined) this.ended = init.ended;
    if (init.muted !== undefined) this.muted = init.muted;
    if (init.defaultMuted !== undefined) this.defaultMuted = init.defaultMuted;
    if (init.loop !== undefined) this.loop = init.loop;
    if (init.volume !== undefined) this.volume = init.volume;
    if (init.controls !== undefined) this.controls = init.controls;
    if (init.readyState !== undefined) this.readyState = init.readyState;
    if (init.videoWidth !== undefined) this.videoWidth = init.videoWidth;
    if (init.videoHeight !== undefined) this.videoHeight = init.videoHeight;
    if (init.textTracks !== undefined) this.textTracks = init.textTracks;

    for (const child of init.children ?? []) {
      this.appendChild(child);
    }
  }

  public get classList() {
    return {
      contains: (cls: string) => this.classSet.has(cls),
    };
  }

  public appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    if (this.ownerDocument) {
      child.setOwnerDocument(this.ownerDocument);
    }
    this.children.push(child);
    return child;
  }

  public setOwnerDocument(doc: MockDocument): void {
    this.ownerDocument = doc;
    for (const c of this.children) {
      c.setOwnerDocument(doc);
    }
  }

  public contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.children) {
      if (child === target || child.contains(target)) {
        return true;
      }
    }
    return false;
  }

  public setRect(next: { width: number; height: number; left?: number; top?: number }): void {
    this.rect = {
      width: next.width,
      height: next.height,
      left: next.left ?? 0,
      top: next.top ?? 0,
    };
  }

  public getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  public getBoundingClientRect() {
    const right = this.rect.left + this.rect.width;
    const bottom = this.rect.top + this.rect.height;
    return {
      left: this.rect.left,
      top: this.rect.top,
      width: this.rect.width,
      height: this.rect.height,
      right,
      bottom,
      x: this.rect.left,
      y: this.rect.top,
      toJSON: () => ({}),
    };
  }

  public querySelector<T = MockElement>(selector: string): T | null {
    const all = this.querySelectorAll<T>(selector);
    return all[0] ?? null;
  }

  public querySelectorAll<T = MockElement>(selector: string): T[] {
    const groups = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (groups.some((g) => matchesCompoundChain(child, g))) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out as unknown as T[];
  }

  public closest<T = MockElement>(selector: string): T | null {
    const groups = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let cur: MockElement | null = this;
    while (cur) {
      if (groups.some((g) => matchesCompoundChain(cur!, g))) {
        return cur as unknown as T;
      }
      cur = cur.parentElement;
    }
    return null;
  }
}

function matchesSimpleSelector(el: MockElement, token: string): boolean {
  let rem = token.trim();
  if (!rem) return false;

  // Extract attribute selectors [...]
  const attrChecks: Array<(e: MockElement) => boolean> = [];
  rem = rem.replace(/\[([^\]]+)\]/g, (_, inner: string) => {
    const starEq = inner.match(/^([a-zA-Z0-9_-]+)\*=["']?([^"']+)["']?$/);
    if (starEq) {
      const [, attr, sub] = starEq;
      attrChecks.push((e) => (e.getAttribute(attr) ?? '').includes(sub));
      return '';
    }
    const exactEq = inner.match(/^([a-zA-Z0-9_-]+)=["']?([^"']+)["']?$/);
    if (exactEq) {
      const [, attr, expected] = exactEq;
      attrChecks.push((e) => e.getAttribute(attr) === expected);
      return '';
    }
    const attrName = inner.trim();
    attrChecks.push((e) => e.attrs.has(attrName));
    return '';
  });

  // Extract ID #foo
  let requiredId: string | null = null;
  rem = rem.replace(/#([a-zA-Z0-9_-]+)/g, (_, idVal: string) => {
    requiredId = idVal;
    return '';
  });

  // Extract classes .bar
  const requiredClasses: string[] = [];
  rem = rem.replace(/\.([a-zA-Z0-9_-]+)/g, (_, clsVal: string) => {
    requiredClasses.push(clsVal);
    return '';
  });

  const tagPart = rem.trim();
  if (tagPart && tagPart !== '*' && el.tagName !== tagPart.toUpperCase()) {
    return false;
  }
  if (requiredId !== null && el.id !== requiredId) {
    return false;
  }
  for (const cls of requiredClasses) {
    if (!el.classSet.has(cls)) return false;
  }
  for (const check of attrChecks) {
    if (!check(el)) return false;
  }
  return true;
}

function matchesCompoundChain(el: MockElement, chainSelector: string): boolean {
  const parts = chainSelector.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;

  let cur: MockElement | null = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesSimpleSelector(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

class MockDocument {
  public title: string;
  public readonly documentElement: MockElement;
  public readonly body: MockElement;
  public fullscreenElement: Element | null = null;
  public webkitFullscreenElement: Element | null = null;
  public pictureInPictureElement: Element | null = null;
  public readonly defaultView = {
    innerWidth: 1440,
    innerHeight: 900,
    getComputedStyle: (el: MockElement) => el.style,
  };

  constructor(init: {
    title?: string;
    dataset?: Record<string, string>;
    children?: MockElement[];
  } = {}) {
    this.title = init.title ?? '';
    this.body = new MockElement('body', { children: init.children ?? [] });
    this.documentElement = new MockElement('html', {
      dataset: init.dataset,
      children: [this.body],
    });
    this.documentElement.setOwnerDocument(this);
  }

  public querySelector<T = MockElement>(selector: string): T | null {
    return this.documentElement.querySelector<T>(selector);
  }

  public querySelectorAll<T = MockElement>(selector: string): T[] {
    return this.documentElement.querySelectorAll<T>(selector);
  }
}

function el(tag: string, init?: MockElementInit): MockElement {
  return new MockElement(tag, init);
}

function docOf(init?: ConstructorParameters<typeof MockDocument>[0]): Document {
  return new MockDocument(init) as unknown as Document;
}

// ============================================================
// IndexedDB Test Helpers
// ============================================================

function makeCue(index: number, startMs: number, endMs: number, text: string): SegmentedCue {
  return {
    id: `cue-${index}`,
    index,
    startMs,
    endMs,
    rawText: text.toLowerCase(),
    text,
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  };
}

function makeTrack(videoId: string, overrides: Partial<SubtitleTrack> = {}): SubtitleTrack {
  const videoKey = overrides.videoKey ?? buildVideoKey('youtube', videoId, 'main');
  const now = Date.now();
  return {
    baseKey:
      overrides.baseKey ??
      buildBaseKey({
        videoKey,
        sourceLang: 'en',
        origin: 'native-asr',
        segmentMode: 'llm',
      }),
    videoKey,
    platform: overrides.platform ?? 'youtube',
    title: overrides.title ?? `Lecture ${videoId}`,
    sourceLang: 'en',
    origin: overrides.origin ?? 'native-asr',
    timingPrecision: 'word',
    segmentMode: overrides.segmentMode ?? 'llm',
    segmentVersion: overrides.segmentVersion ?? SEGMENT_VERSION,
    coveredRanges: [[0, 6000]],
    isComplete: true,
    cues: overrides.cues ?? [
      makeCue(0, 500, 2800, 'Welcome to SubFlow.'),
      makeCue(1, 3000, 5800, ' original timing stays intact.'),
    ],
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    pinned: overrides.pinned ?? false,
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

// ============================================================
// Test Suites
// ============================================================

describe('IndexedDB v2 upgrade, summaries, glossaries & inline cue editing', () => {
  beforeEach(async () => {
    await deleteTestDb();
  });

  afterEach(async () => {
    await deleteTestDb();
  });

  it('migrates seamlessly from v1 schema to v2 without losing v1 tracks or legacy glossaries', async () => {
    const legacyTrack = makeTrack('legacy-v1');
    // Seed a real v1 database first (without 'summaries' store, legacy GlossaryRecord.items)
    const v1Db = await openDB(IDB_NAME, 1, {
      upgrade(db) {
        const s = db.createObjectStore('baseTracks', { keyPath: 'baseKey' });
        s.createIndex('videoKey', 'videoKey', { unique: false });
        s.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
        s.createIndex('pinned', 'pinned', { unique: false });
        const tl = db.createObjectStore('translationLayers', { keyPath: 'translationKey' });
        tl.createIndex('baseKey', 'baseKey', { unique: false });
        tl.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
        db.createObjectStore('glossaries', { keyPath: 'videoKey' });
        const jobs = db.createObjectStore('jobs', { keyPath: 'jobId' });
        jobs.createIndex('videoKey', 'videoKey', { unique: false });
        jobs.createIndex('updatedAt', 'updatedAt', { unique: false });
        db.createObjectStore('meta', { keyPath: 'key' });
      },
    });
    await v1Db.put('baseTracks', legacyTrack);
    await v1Db.put('glossaries', {
      videoKey: legacyTrack.videoKey,
      items: [{ source: 'Myers Diff', target: 'Myers 差分算法', userEdited: true }],
      updatedAt: 1700000000000,
    });
    v1Db.close();

    // Open via v2 storage module
    const upgradedTrack = await getBaseTrack(legacyTrack.baseKey);
    expect(upgradedTrack?.title).toBe('Lecture legacy-v1');

    const upgradedGlossary = await getVideoGlossary(legacyTrack.videoKey);
    expect(upgradedGlossary.entries).toHaveLength(1);
    expect(upgradedGlossary.entries[0]?.source).toBe('Myers Diff');
    expect(upgradedGlossary.entries[0]?.target).toBe('Myers 差分算法');

    const summary: VideoSummary = {
      videoKey: legacyTrack.videoKey,
      tldr: ['Myers 差分实现零时间漂移'],
      chapters: [{ id: 'ch-1', title: '开场导论', startMs: 500, cueId: 'cue-0' }],
      keywords: ['SubFlow', 'Myers Diff'],
      model: 'deepseek-flash',
      generatedBy: 'llm',
      createdAt: Date.now(),
    };
    await putVideoSummary(summary);
    const loadedSummary = await getVideoSummary(legacyTrack.videoKey);
    expect(loadedSummary?.chapters[0]?.startMs).toBe(500);
  });

  it('stores VideoGlossary & VideoSummary and cascades deletion while respecting pinned videos', async () => {
    const tPinned = makeTrack('pinned-vid');
    const tTemp = makeTrack('temp-vid');
    await putBaseTrack(tPinned);
    await putBaseTrack(tTemp);
    await togglePin(tPinned.videoKey, true);

    await putVideoGlossary({
      videoKey: tPinned.videoKey,
      entries: [{ source: 'SubFlow', target: 'SubFlow', keepOriginal: true, pinned: true }],
      updatedAt: Date.now(),
    });
    await putVideoGlossary({
      videoKey: tTemp.videoKey,
      entries: [{ source: 'ASR', target: '语音识别', autoExtracted: true }],
      updatedAt: Date.now(),
    });
    await putVideoSummary({
      videoKey: tPinned.videoKey,
      tldr: ['Pinned summary'],
      chapters: [],
      keywords: ['SubFlow'],
      model: 'rule',
      generatedBy: 'rule',
      createdAt: Date.now(),
    });
    await putVideoSummary({
      videoKey: tTemp.videoKey,
      tldr: ['Temp summary'],
      chapters: [],
      keywords: ['ASR'],
      model: 'rule',
      generatedBy: 'rule',
      createdAt: Date.now(),
    });

    // Legacy v1 getGlossary stays in sync with v2 putVideoGlossary
    const legacyItems = await getGlossary(tPinned.videoKey);
    expect(legacyItems[0]?.source).toBe('SubFlow');

    await clearAllCache(true);
    expect(await getVideoSummary(tPinned.videoKey)).not.toBeNull();
    expect((await getVideoGlossary(tPinned.videoKey)).entries).toHaveLength(1);
    expect(await getVideoSummary(tTemp.videoKey)).toBeNull();
    expect((await getVideoGlossary(tTemp.videoKey)).entries).toHaveLength(0);

    await deleteVideoCache(tPinned.videoKey);
    expect(await getVideoSummary(tPinned.videoKey)).toBeNull();
  });

  it('atomically updates inline-edited cue text and translation in IndexedDB without mutating timestamps', async () => {
    const track = makeTrack('edit-vid');
    await putBaseTrack(track);

    const transKey = buildTranslationKey({
      baseKey: track.baseKey,
      targetLang: 'zh-CN',
      providerId: 'deepseek',
      model: 'deepseek-flash',
    });
    await upsertTranslationEntries(transKey, track.baseKey, 'zh-CN', 'deepseek', 'deepseek-flash', [
      { cueId: 'cue-0', text: '旧译文', status: 'done' },
    ]);

    const res = await updateCueTextInCache({
      videoKey: track.videoKey,
      baseKey: track.baseKey,
      cueId: 'cue-0',
      text: 'Welcome back to SubFlow v1.0!',
      translation: '欢迎回到 SubFlow v1.0 旗舰版！',
      targetLang: 'zh-CN',
    });

    expect(res.cue.text).toBe('Welcome back to SubFlow v1.0!');
    expect(res.cue.translation).toBe('欢迎回到 SubFlow v1.0 旗舰版！');
    expect(res.cue.translationStatus).toBe('done');
    // Timestamps and rawText must stay strictly immutable
    expect(res.cue.startMs).toBe(500);
    expect(res.cue.endMs).toBe(2800);
    expect(res.cue.rawText).toBe('welcome to subflow.');

    // Verify persistence across fresh DB reads (simulating page reload)
    const persistedTrack = await getBaseTrack(track.baseKey);
    const persistedLayer = await getTranslationLayer(transKey);
    expect(persistedTrack?.cues[0]?.text).toBe('Welcome back to SubFlow v1.0!');
    expect(persistedLayer?.entries['cue-0']?.text).toBe('欢迎回到 SubFlow v1.0 旗舰版！');
  });
});

describe('UsageTelemetry accumulation, concurrency safety & reset', () => {
  beforeEach(async () => {
    await resetTelemetry();
  });

  it('accumulates concurrent LLM/ASR/cache metrics accurately and resets cleanly', async () => {
    await Promise.all([
      recordLlmUsage({
        providerId: 'deepseek',
        model: 'deepseek-flash',
        usage: { inputTokens: 1000, outputTokens: 400, cachedInputTokens: 600 },
        latencyMs: 300,
      }),
      recordLlmUsage({
        providerId: 'deepseek',
        model: 'deepseek-flash',
        usage: { inputTokens: 2000, outputTokens: 600, cachedInputTokens: 1000 },
        latencyMs: 500,
      }),
      recordAsrUsage({
        providerId: 'deepgram-nova3',
        model: 'nova-3',
        durationSeconds: 30,
        latencyMs: 180,
      }),
      recordCacheHit(3),
      recordJobCompleted(2),
    ]);

    const snap = await getTelemetry();
    expect(snap.totalLlmInputTokens).toBe(3000);
    expect(snap.totalLlmOutputTokens).toBe(1000);
    expect(snap.totalLlmCachedTokens).toBe(1600);
    expect(snap.totalAsrSeconds).toBe(30);
    expect(snap.cacheHits).toBe(3);
    expect(snap.jobsCompleted).toBe(2);
    expect(snap.estimatedCostUsd).toBeGreaterThan(0);
    expect(snap.byProvider.deepseek?.requests).toBe(2);
    expect(snap.byProvider.deepseek?.avgLatencyMs).toBe(400);
    expect(snap.byProvider['deepgram-nova3']?.asrSeconds).toBe(30);

    const afterReset = await resetTelemetry();
    expect(afterReset.totalLlmInputTokens).toBe(0);
    expect(afterReset.totalAsrSeconds).toBe(0);
    expect(afterReset.cacheHits).toBe(0);
    expect(afterReset.estimatedCostUsd).toBe(0);
    expect(Object.keys(afterReset.byProvider)).toHaveLength(0);
  });

  it('records telemetry.cacheHits on same-tab reload (jobPhase=ready) and Studio local:* GET_TRACK_CUES', async () => {
    await deleteTestDb();
    await resetTelemetry();

    const ytTrack = makeTrack('reload123');
    await putBaseTrack(ytTrack);

    const localTrack = makeTrack('wavhash', {
      videoKey: 'local:wavhash:main',
      platform: 'local',
      baseKey: buildBaseKey({
        videoKey: 'local:wavhash:main',
        sourceLang: 'en',
        origin: 'asr-batch',
        segmentMode: 'llm',
      }),
    });
    const localNative = makeTrack('wavhash', {
      videoKey: 'local:wavhash:main',
      platform: 'local',
      segmentMode: 'native',
      baseKey: buildBaseKey({
        videoKey: 'local:wavhash:main',
        sourceLang: 'en',
        origin: 'asr-batch',
        segmentMode: 'native',
      }),
    });
    await putBaseTrack(localTrack);
    await putBaseTrack(localNative);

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

    const ctx = {
      videoKey: ytTrack.videoKey,
      platform: 'youtube' as const,
      videoId: 'reload123',
      partId: 'main',
      url: 'https://www.youtube.com/watch?v=reload123',
      title: 'Reload Video',
      hasNativeSubtitles: true,
      nativeTracks: [],
    };

    // Initial page load hits cache (+1) and coalesces immediate metadata re-report (+0)
    await orchestrator.handleVideoDetected(7, ctx);
    await orchestrator.handleVideoDetected(7, { ...ctx, title: 'Reload Video Updated' });
    expect((await getTelemetry()).cacheHits).toBe(1);

    // Same-tab page.reload() triggers handleTabLoading while jobPhase was 'ready' -> hits cache (+1)
    orchestrator.handleTabLoading(7);
    const reloaded = await orchestrator.handleVideoDetected(7, ctx);
    expect(reloaded.state.cached).toBe(true);
    expect((await getTelemetry()).cacheHits).toBe(2);

    // Studio second upload of local:* file fetches AI track & native baseline track via GET_TRACK_CUES (+1, debounced)
    await orchestrator.handleGetTrackCues(localTrack.baseKey);
    await orchestrator.handleGetTrackCues(localNative.baseKey);
    await orchestrator.handleGetTrackCues(localTrack.baseKey);
    expect((await getTelemetry()).cacheHits).toBe(3);

    await deleteTestDb();
  });
});

describe('Runtime scheduling: Seek preemption & LLM primary->fallback failover', () => {
  it('reprioritizes pending translation batches immediately when user seeks > 5s', () => {
    const cues = Array.from({ length: 20 }, (_, i) =>
      makeCue(i, i * 5000, i * 5000 + 4500, `Line ${i}`),
    );
    // 10 batches of 2 cues each (0..10s, 10..20s, ..., 90..100s)
    const queue = new SeekPreemptiveBatchQueue(cues, 2, 0);
    expect(queue.next()?.batchIndex).toBe(0);

    // User drags timeline to 62s -> batch 6 (60_000..69_500ms) must jump to queue head
    queue.reprioritize(62_000);
    expect(queue.peekPendingBatchIndices().slice(0, 3)).toEqual([6, 7, 8]);
    expect(queue.next()?.batchIndex).toBe(6);
  });

  it('fails over transparently from rate-limited primary LLM to fallback profile and records telemetry', async () => {
    await resetTelemetry();

    const primaryProfile: LlmProfile = {
      id: 'openai',
      name: 'OpenAI Primary',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-primary',
      model: 'gpt-5-mini',
    };
    const fallbackProfile: LlmProfile = {
      id: 'anthropic-claude',
      name: 'Claude Fallback',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'mock-ant-fallback',
      model: 'claude-haiku-4-5',
    };

    let primaryCalls = 0;
    let fallbackModelSeen = '';

    const bundle = createResilientLlmProvider({
      primaryProfile,
      fallbackProfile,
      createProviderFn: (profile): LlmProvider => ({
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        healthCheck: async () => ({ ok: true }),
        complete: async (opts) => {
          if (profile.id === 'openai') {
            primaryCalls++;
            throw new ProviderError({
              code: 'LLM_RATE_LIMITED',
              message: '429 Too Many Requests',
              status: 429,
              retryable: true,
            });
          }
          fallbackModelSeen = opts.model ?? '';
          return {
            text: '{"1": "备用模型译文"}',
            usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 80 },
          };
        },
      }),
    });

    const result = await bundle.provider.complete({
      model: 'gpt-5-mini',
      messages: [{ role: 'user', content: 'Translate' }],
    });

    expect(primaryCalls).toBe(1);
    expect(bundle.didFailover()).toBe(true);
    expect(fallbackModelSeen).toBe('claude-haiku-4-5');
    expect(result.text).toContain('备用模型译文');

    const telemetry = await getTelemetry();
    expect(telemetry.byProvider.openai?.errors).toBe(1);
    expect(telemetry.byProvider['anthropic-claude']?.requests).toBe(1);
    expect(telemetry.byProvider['anthropic-claude']?.inputTokens).toBe(120);
  });
});

describe('6-Category Platform Adapters (YouTube Shorts/Embed, Bilibili Festival, X, MOOC/Vimeo, HTML5)', () => {
  it('identifies YouTube Shorts & youtube-nocookie.com Embed players and compact Shorts slot', () => {
    const shortsVideo = el('video', {
      classes: ['html5-main-video'],
      src: 'blob:https://www.youtube.com/short-1',
      rect: { width: 315, height: 560 },
    });
    const shortsMenuSlot = el('div', { id: 'menu' });
    const shortsPlayer = el('div', {
      id: 'shorts-player',
      classes: ['html5-video-player'],
      children: [shortsVideo],
    });
    const activeReel = el('ytd-reel-video-renderer', {
      attrs: { 'is-active': '' },
      children: [
        el('ytd-reel-player-header-renderer', {
          children: [
            el('h2', { classes: ['title'], textContent: 'Shorts AI Demo' }),
            shortsMenuSlot,
          ],
        }),
        shortsPlayer,
      ],
    });
    const shortsDoc = docOf({ children: [activeReel] });
    const shortsUrl = new URL('https://www.youtube.com/shorts/sh987xyz');

    const ytAdapter = resolveAdapter(shortsUrl, shortsDoc)!;
    expect(ytAdapter.platform).toBe('youtube');
    const ctx = ytAdapter.getVideoContext(shortsDoc, shortsUrl);
    expect(ctx?.videoKey).toBe('youtube:sh987xyz:main');
    expect(ctx?.title).toBe('Shorts AI Demo');

    const foundVideo = ytAdapter.findVideoElement(shortsDoc)!;
    const container = ytAdapter.findPlayerContainer(shortsDoc, foundVideo)!;
    expect(container.id).toBe('shorts-player');
    expect(ytAdapter.findControlBarSlot(shortsDoc, container)).toBe(shortsMenuSlot);

    // youtube-nocookie.com/embed/<id>
    const embedDoc = docOf({
      title: 'Embedded Lecture - YouTube',
      children: [
        el('div', {
          classes: ['html5-video-player'],
          children: [
            el('video', {
              src: 'blob:https://www.youtube-nocookie.com/1',
              rect: { width: 640, height: 360 },
            }),
          ],
        }),
      ],
    });
    const embedUrl = new URL('https://www.youtube-nocookie.com/embed/nocookie42');
    const embedAdapter = resolveAdapter(embedUrl, embedDoc)!;
    expect(embedAdapter.getVideoContext(embedDoc, embedUrl)?.videoKey).toBe(
      'youtube:nocookie42:main',
    );
  });

  it('identifies Bilibili bangumi & festival pages', () => {
    const festDoc = docOf({
      children: [
        el('div', {
          classes: ['festival-video-title'],
          textContent: '2026 拜年纪特别节目',
        }),
        el('div', {
          classes: ['bpx-player-container'],
          attrs: { 'data-cid': '998877' },
          children: [
            el('div', {
              classes: ['bpx-player-video-area'],
              children: [
                el('video', {
                  src: 'blob:https://www.bilibili.com/f1',
                  rect: { width: 960, height: 540 },
                }),
              ],
            }),
          ],
        }),
      ],
    });
    const festUrl = new URL('https://www.bilibili.com/festival/2026bnj?bvid=BV1fest2026');
    const biliAdapter = resolveAdapter(festUrl, festDoc)!;
    const ctx = biliAdapter.getVideoContext(festDoc, festUrl);
    expect(ctx?.videoKey).toBe('bilibili:BV1fest2026:998877');
    expect(ctx?.title).toBe('2026 拜年纪特别节目');
  });

  it('adapts X / Twitter feed cards vs detail players and non-destructively hides captions', () => {
    const feedVideo = el('video', {
      src: 'https://video.twimg.com/feed.mp4',
      paused: true,
      rect: { width: 380, height: 214 },
    });
    const feedPlayer = el('div', {
      attrs: { 'data-testid': 'videoPlayer' },
      rect: { width: 380, height: 214 },
      children: [feedVideo],
    });
    const feedArticle = el('article', {
      children: [
        el('a', { attrs: { href: '/alice/status/111111' } }),
        el('div', { attrs: { 'data-testid': 'tweetText' }, textContent: 'Compact feed clip' }),
        feedPlayer,
      ],
    });

    const nativeCaptionLayer = el('div', { attrs: { 'data-testid': 'captions' } });
    const detailVideo = el('video', {
      src: 'https://video.twimg.com/detail.mp4',
      paused: true,
      rect: { width: 800, height: 450 },
      textTracks: [{ kind: 'captions', language: 'en', mode: 'showing' }],
    });
    const detailPlayer = el('div', {
      attrs: { 'data-testid': 'videoPlayer' },
      rect: { width: 800, height: 450 },
      children: [detailVideo, nativeCaptionLayer],
    });
    const detailArticle = el('article', {
      children: [
        el('a', { attrs: { href: '/bob/status/222222' } }),
        el('div', { attrs: { 'data-testid': 'tweetText' }, textContent: 'Main X keynote video' }),
        detailPlayer,
      ],
    });

    const xDoc = docOf({
      dataset: { subflowMockPlatform: 'x' },
      children: [feedArticle, detailArticle],
    });
    const mockXUrl = new URL('http://127.0.0.1:4321/x-feed');
    const xAdapter = resolveAdapter(mockXUrl, xDoc)!;
    expect(xAdapter.platform).toBe('x');

    expect(detectXPlayerVariant(xDoc, feedPlayer as unknown as HTMLElement)).toBe('compact-feed');
    expect(detectXPlayerVariant(xDoc, detailPlayer as unknown as HTMLElement)).toBe('detail');

    // When both paused, larger detail player wins
    const pickedDefault = xAdapter.findVideoElement(xDoc)!;
    expect(pickedDefault).toBe(detailVideo as unknown as HTMLVideoElement);
    expect(xAdapter.getVideoContext(xDoc, mockXUrl)?.videoKey).toBe('x:222222:main');

    // When compact feed card starts playing, playing state wins
    feedVideo.paused = false;
    const pickedPlaying = xAdapter.findVideoElement(xDoc)!;
    expect(pickedPlaying).toBe(feedVideo as unknown as HTMLVideoElement);
    expect(xAdapter.getVideoContext(xDoc, mockXUrl)?.videoKey).toBe('x:111111:main');

    // Non-destructive native caption hide & restore
    xAdapter.setNativeCaptionsHidden(
      xDoc,
      detailPlayer as unknown as HTMLElement,
      detailVideo as unknown as HTMLVideoElement,
      true,
    );
    expect(nativeCaptionLayer.style.getPropertyValue('opacity')).toBe('0');
    expect(detailVideo.textTracks[0]?.mode).toBe('hidden');

    xAdapter.setNativeCaptionsHidden(
      xDoc,
      detailPlayer as unknown as HTMLElement,
      detailVideo as unknown as HTMLVideoElement,
      false,
    );
    expect(nativeCaptionLayer.style.getPropertyValue('opacity')).toBe('');
    expect(detailVideo.textTracks[0]?.mode).toBe('showing');
  });

  it('adapts Coursera / Udemy / TED (mooc) and Vimeo players (including localhost E2E mock hooks)', () => {
    const courseraDoc = docOf({
      title: 'Attention Mechanisms | Coursera',
      children: [
        el('div', {
          classes: ['rc-VideoControlsContainer'],
          children: [
            el('video', {
              src: 'https://cdn.coursera.org/lec1.mp4',
              rect: { width: 960, height: 540 },
            }),
            el('div', { classes: ['rc-SubtitleOverlay'] }),
          ],
        }),
      ],
    });
    const courseraUrl = new URL('https://www.coursera.org/learn/deep-learning/lecture/attn01/overview');
    const moocAdapter = resolveAdapter(courseraUrl, courseraDoc)!;
    expect(moocAdapter.platform).toBe('mooc');
    expect(moocAdapter.getVideoContext(courseraDoc, courseraUrl)?.videoKey).toBe(
      'mooc:coursera_attn01:main',
    );

    const vimeoDoc = docOf({
      dataset: { subflowMockPlatform: 'vimeo', subflowMockVideoId: 'vm777' },
      children: [
        el('div', {
          classes: ['vp-video-wrapper'],
          children: [
            el('video', {
              src: 'https://player.vimeo.com/v.mp4',
              rect: { width: 800, height: 450 },
            }),
          ],
        }),
      ],
    });
    const mockVimeoUrl = new URL('http://localhost:3000/vimeo-mock');
    const vimeoAdapter = resolveAdapter(mockVimeoUrl, vimeoDoc)!;
    expect(vimeoAdapter.platform).toBe('vimeo');
    expect(vimeoAdapter.getVideoContext(vimeoDoc, mockVimeoUrl)?.videoKey).toBe('vimeo:vm777:main');
  });

  it('scores multiple HTML5 videos by visible area + playing + PiP state while filtering tiny videos', () => {
    const tinyAd = el('video', {
      src: 'https://example.com/ad.mp4',
      paused: false,
      rect: { width: 200, height: 120 },
    });
    const bigPausedHero = el('video', {
      src: 'https://example.com/hero.mp4',
      paused: true,
      muted: true,
      rect: { width: 960, height: 540 },
    });
    const mediumPlayingLesson = el('video', {
      src: 'https://example.com/lesson.mp4',
      paused: false,
      muted: false,
      rect: { width: 640, height: 360 },
    });

    const genericDoc = new MockDocument({
      title: 'Online HTML5 Course',
      children: [tinyAd, bigPausedHero, mediumPlayingLesson],
    });
    const adapter = new GenericHtml5Adapter();

    // Tiny playing ad (< 300x180) is filtered out; medium actively playing lesson beats paused hero
    const selected = adapter.findVideoElement(genericDoc as unknown as Document);
    expect(selected).toBe(mediumPlayingLesson as unknown as HTMLVideoElement);

    // Picture-in-Picture detection & boost
    genericDoc.pictureInPictureElement = bigPausedHero as unknown as Element;
    expect(
      adapter.isPictureInPicture(
        genericDoc as unknown as Document,
        bigPausedHero as unknown as HTMLVideoElement,
      ),
    ).toBe(true);
    expect(adapter.findVideoElement(genericDoc as unknown as Document)).toBe(
      bigPausedHero as unknown as HTMLVideoElement,
    );
  });

  it('excludes decorative/ambient hero <video autoplay loop muted> on article sites while preserving real custom players and <track>/<video controls>', () => {
    const adapter = new GenericHtml5Adapter();

    // 1. NOEMA Magazine style 1200x600 silent looping hero video (no controls, no tracks, no player container)
    const noemaAmbientHero = el('video', {
      src: 'https://cdn.noemamag.com/hero-loop.mp4',
      paused: false,
      muted: true,
      defaultMuted: true,
      loop: true,
      controls: false,
      rect: { width: 1200, height: 600 },
    });
    const noemaDoc = new MockDocument({
      title: 'NOEMA | Philosophy & Governance Essay',
      children: [el('header', { classes: ['article-hero'], children: [noemaAmbientHero] })],
    });
    expect(isDecorativeAmbientVideo(noemaDoc as unknown as Document, noemaAmbientHero as unknown as HTMLVideoElement)).toBe(true);
    expect(adapter.findVideoElement(noemaDoc as unknown as Document)).toBeNull();
    expect(resolveAdapter(new URL('https://www.noemamag.com/the-world-to-come/'), noemaDoc as unknown as Document)).toBeNull();

    // 2. aria-hidden="true", role="presentation", pointer-events: none, and z-index < 0 background videos
    const ariaHiddenVid = el('video', {
      src: 'https://example.com/bg1.mp4',
      attrs: { 'aria-hidden': 'true' },
      controls: true,
      rect: { width: 1280, height: 720 },
    });
    const presentationVid = el('video', {
      src: 'https://example.com/bg2.mp4',
      attrs: { role: 'presentation' },
      rect: { width: 1280, height: 720 },
    });
    const pointerNoneVid = el('video', {
      src: 'https://example.com/bg3.mp4',
      rect: { width: 1280, height: 720 },
    });
    pointerNoneVid.style.setProperty('pointer-events', 'none');
    const negativeZVid = el('video', {
      src: 'https://example.com/wallpaper.mp4',
      rect: { width: 1920, height: 1080 },
    });
    negativeZVid.style.setProperty('z-index', '-1');

    const bgDoc = new MockDocument({
      children: [ariaHiddenVid, presentationVid, pointerNoneVid, negativeZVid],
    });
    expect(adapter.findVideoElement(bgDoc as unknown as Document)).toBeNull();

    // 3. Article with BOTH a 1200x600 silent looping hero banner AND a real 800x450 playable <video controls>
    const embeddedDocumentary = el('video', {
      src: 'https://cdn.noemamag.com/interview.mp4',
      paused: true,
      muted: false,
      loop: false,
      controls: true,
      rect: { width: 800, height: 450 },
    });
    const mixedArticleDoc = new MockDocument({
      children: [
        el('div', { classes: ['hero-banner'], children: [noemaAmbientHero] }),
        el('figure', { classes: ['article-media'], children: [embeddedDocumentary] }),
      ],
    });
    expect(adapter.findVideoElement(mixedArticleDoc as unknown as Document)).toBe(
      embeddedDocumentary as unknown as HTMLVideoElement,
    );

    // 4. Muted looping video INSIDE a real custom player (.video-js / .plyr / [data-player] / [class*="video-player"]) or WITH <track> is NOT excluded!
    const plyrLoopVideo = el('video', {
      src: 'https://example.com/course-clip.mp4',
      muted: true,
      loop: true,
      controls: false,
      rect: { width: 854, height: 480 },
    });
    // Even if custom player sets pointer-events: none on inner <video> so overlay handles clicks
    plyrLoopVideo.style.setProperty('pointer-events', 'none');
    const plyrContainer = el('div', {
      classes: ['plyr', 'plyr--video'],
      rect: { width: 854, height: 480 },
      children: [plyrLoopVideo],
    });
    const plyrDoc = new MockDocument({ children: [plyrContainer] });
    expect(adapter.findVideoElement(plyrDoc as unknown as Document)).toBe(
      plyrLoopVideo as unknown as HTMLVideoElement,
    );

    const trackedLoopVideo = el('video', {
      src: 'https://example.com/subtitled-loop.mp4',
      muted: true,
      loop: true,
      controls: false,
      rect: { width: 800, height: 450 },
      children: [el('track', { attrs: { kind: 'subtitles', srclang: 'en', src: '/en.vtt' } })],
    });
    const trackedDoc = new MockDocument({ children: [trackedLoopVideo] });
    expect(adapter.findVideoElement(trackedDoc as unknown as Document)).toBe(
      trackedLoopVideo as unknown as HTMLVideoElement,
    );
  });
});

describe('MV3 runtime hardening: legacy model migration, SW keepalive & YouTube timedtext fallback', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await saveSettings(createDefaultSettings());
    await deleteTestDb();
  });

  it('migrates legacy deepseek-flash and unconfigured SiliconFlow Qwen/Qwen3-32B while preserving user-configured Qwen3', () => {
    const migratedUnconfigured = normalizeSettings({
      llm: {
        activeProfileId: 'deepseek',
        profiles: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            kind: 'openai-compatible',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'mock-user-deepseek-token',
            model: 'deepseek-flash',
            availableModels: ['deepseek-flash', 'deepseek-v4-pro'],
            isPreset: true,
          },
          {
            id: 'siliconflow',
            name: 'SiliconFlow',
            kind: 'openai-compatible',
            baseUrl: 'https://api.siliconflow.cn/v1',
            apiKey: '',
            model: 'Qwen/Qwen3-32B',
            isPreset: true,
          },
        ],
      },
    });

    const ds = migratedUnconfigured.llm.profiles.find((p) => p.id === 'deepseek');
    const sf = migratedUnconfigured.llm.profiles.find((p) => p.id === 'siliconflow');
    expect(ds?.model).toBe('deepseek-chat');
    expect(ds?.apiKey).toBe('mock-user-deepseek-token');
    expect(ds?.availableModels).toContain('deepseek-chat');
    expect(ds?.availableModels).not.toContain('deepseek-flash');
    expect(sf?.model).toBe('deepseek-ai/DeepSeek-V3');

    // When user already filled an API key on SiliconFlow, keep their chosen Qwen/Qwen3-32B model
    const migratedConfiguredSf = normalizeSettings({
      llm: {
        activeProfileId: 'siliconflow',
        profiles: [
          {
            id: 'siliconflow',
            name: 'SiliconFlow',
            kind: 'openai-compatible',
            baseUrl: 'https://api.siliconflow.cn/v1',
            apiKey: 'mock-sf-custom-token',
            model: 'Qwen/Qwen3-32B',
            isPreset: true,
          },
        ],
      },
    });
    expect(
      migratedConfiguredSf.llm.profiles.find((p) => p.id === 'siliconflow')?.model,
    ).toBe('Qwen/Qwen3-32B');
  });

  it('parses YouTube classic <transcript><text start dur> XML including double-encoded entities', () => {
    const xml = `<?xml version="1.0" encoding="utf-8" ?>
      <transcript>
        <text start="1.25" dur="2.5">Welcome to SubFlow&amp;#39;s &lt;b&gt;live&lt;/b&gt; demo &amp;amp; test.</text>
        <text start="3.2" dur="2.0">Overlap clamped &amp;quot;cleanly&amp;quot;!</text>
      </transcript>`;
    const parsed = parseYoutubeTranscriptXml(xml);
    expect(parsed.cues).toHaveLength(2);
    expect(parsed.cues[0]?.startMs).toBe(1250);
    // Clamped to next cue's startMs (3200ms)
    expect(parsed.cues[0]?.endMs).toBe(3200);
    expect(parsed.cues[0]?.text).toBe("Welcome to SubFlow's live demo & test.");
    expect(parsed.cues[1]?.startMs).toBe(3200);
    expect(parsed.cues[1]?.endMs).toBe(5200);
    expect(parsed.cues[1]?.text).toBe('Overlap clamped "cleanly"!');
  });

  it('recovers via MAIN world timedtext fallback when SW fetch returns empty body and maintains SW self-keepalive timer', async () => {
    await deleteTestDb();
    const baseSettings = createDefaultSettings();
    // Rule segmentation without LLM key so pipeline runs deterministically
    baseSettings.segmentation.mode = 'rule';
    baseSettings.translation.enabled = false;
    await saveSettings(baseSettings);

    const emittedCues: SubtitleCue[][] = [];
    let mainFallbackRequestedUrl = '';

    let orchestrator!: SubtitleOrchestrator;
    orchestrator = new SubtitleOrchestrator({
      sendToTab: async (_tabId, msg) => {
        if (msg.type === 'CUES_UPDATED' && msg.cues.length > 0) {
          emittedCues.push(msg.cues);
        }
      },
      broadcast: () => {},
      updateBadge: async () => {},
      setTabPopupEnabled: async () => {},
      startOffscreenCapture: async () => {},
      stopOffscreenCapture: async () => {},
      sendToOffscreen: () => {},
      closeOffscreenIfIdle: async () => {},
      tryImmediateTabCapture: async () => null,
      requestMainTimedtext: async (tabId, payload) => {
        mainFallbackRequestedUrl = payload.url;
        // Simulate active job count & self-keepalive timer being active while waiting on MAIN world
        expect(orchestrator.getActiveJobCount()).toBeGreaterThan(0);
        expect(orchestrator.hasSelfKeepaliveTimer()).toBe(true);
        setTimeout(() => {
          void orchestrator.handleNativeCaptionData(tabId, {
            type: 'NATIVE_CAPTION_DATA',
            videoKey: payload.videoKey,
            platform: 'youtube',
            format: 'youtube-srv3',
            language: 'en',
            isAutoGenerated: true,
            payload:
              '<?xml version="1.0" encoding="utf-8" ?><transcript><text start="0.5" dur="2.2">Recovered from MAIN world pot token.</text><text start="3.0" dur="2.4">Second line works seamlessly.</text></transcript>',
            sourceUrl: payload.url,
          });
        }, 15);
      },
    });

    // Cold Tab snapshot before session exists returns idle for watchdog reconciliation
    expect(orchestrator.getTabStateSnapshot(42, 'youtube:pot123:main').jobPhase).toBe('idle');

    // Mock global fetch returning 200 OK with empty string "" (simulating YouTube missing pot token in SW)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );

    const videoKey = 'youtube:pot123:main';
    await orchestrator.handleVideoDetected(42, {
      videoKey,
      platform: 'youtube',
      videoId: 'pot123',
      partId: 'main',
      url: 'https://www.youtube.com/watch?v=pot123',
      title: 'YouTube POT Fallback Video',
      hasNativeSubtitles: true,
      nativeTracks: [
        {
          id: 'a.en',
          languageCode: 'en',
          languageName: 'English (auto)',
          isAutoGenerated: true,
          url: 'https://www.youtube.com/api/timedtext?v=pot123&lang=en&fmt=json3',
          format: 'youtube-json3',
        },
      ],
    });

    await orchestrator.handleRequestAiSubtitle(42, {
      type: 'REQUEST_AI_SUBTITLE',
      tabId: 42,
      videoKey,
    });

    // Wait for async runNativePipeline to finish
    for (let i = 0; i < 40; i++) {
      if (orchestrator.getTabStateSnapshot(42, videoKey).jobPhase === 'ready') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const finalSnap = orchestrator.getTabStateSnapshot(42, videoKey);
    expect(mainFallbackRequestedUrl).toContain('timedtext?v=pot123');
    expect(finalSnap.jobPhase).toBe('ready');
    expect(finalSnap.uiPhase).toBe('ready');
    expect(orchestrator.getActiveJobCount()).toBe(0);
    expect(orchestrator.hasSelfKeepaliveTimer()).toBe(false);
    expect(emittedCues[emittedCues.length - 1]?.some((c) => c.text.includes('Recovered from MAIN world'))).toBe(
      true,
    );
  });

  it('reuses cached IndexedDB TranslationLayer entries on resume without re-translating completed chunks', async () => {
    await deleteTestDb();
    const videoKey = 'youtube:resume42:main';
    const baseKey = buildBaseKey({
      videoKey,
      sourceLang: 'en',
      origin: 'native-manual',
      segmentMode: 'rule',
    });

    // Two distinct time regions (>35s apart so chunk-runner splits into Sprint Chunk 0 and Regular Chunk 1)
    const rawInputCues = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `r0-${i}`,
        startMs: i * 3000,
        endMs: i * 3000 + 2500,
        text: `Cached sprint line ${i + 1}.`,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `r1-${i}`,
        startMs: 60_000 + i * 3500,
        endMs: 60_000 + i * 3500 + 2800,
        text: `Pending second line ${i + 1}.`,
      })),
    ];

    const seedCues: SegmentedCue[] = rawInputCues
      .slice(0, 10)
      .map((c, idx) => ({
        ...makeCue(idx, c.startMs, c.endMs, c.text),
        segmentedBy: 'rule' as const,
        timingPrecision: 'cue' as const,
      }));

    await putBaseTrack({
      baseKey,
      videoKey,
      platform: 'youtube',
      title: 'Resume Demo',
      sourceLang: 'en',
      origin: 'native-manual',
      timingPrecision: 'cue',
      segmentMode: 'rule',
      segmentVersion: SEGMENT_VERSION,
      coveredRanges: [[0, 31_400]],
      // Partial / interrupted track from previous session before SW restart
      isComplete: false,
      cues: seedCues,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastAccessedAt: Date.now(),
    });

    const transKey = buildTranslationKey({
      baseKey,
      targetLang: 'zh-CN',
      providerId: 'custom-llm',
      model: 'mock-fast',
    });
    await upsertTranslationEntries(
      transKey,
      baseKey,
      'zh-CN',
      'custom-llm',
      'mock-fast',
      seedCues.map((c, idx) => ({
        cueId: c.id,
        text: `已缓存首段译文第${idx + 1}句`,
        status: 'done' as const,
      })),
    );

    const cfg = createDefaultSettings();
    cfg.segmentation.mode = 'rule';
    cfg.translation.enabled = true;
    cfg.translation.targetLang = 'zh-CN';
    cfg.llm.activeProfileId = 'custom-llm';
    cfg.llm.profiles = cfg.llm.profiles.map((p) =>
      p.id === 'custom-llm'
        ? { ...p, baseUrl: 'http://127.0.0.1:19999/v1', apiKey: 'sk-test', model: 'mock-fast' }
        : p,
    );
    await saveSettings(cfg);

    const translatedPayloadsSeen: Array<Record<string, string>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/chat/completions')) {
        const body = JSON.parse(String(init?.body || '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = body.messages?.find((m) => m.role === 'user')?.content || '';
        const marker = 'TRANSLATE THIS JSON OBJECT:\n';
        const markerIdx = userMsg.indexOf(marker);
        let payloadObj: Record<string, string> = {};
        if (markerIdx >= 0) {
          const after = userMsg.slice(markerIdx + marker.length);
          const endBrace = after.indexOf('\n}');
          const jsonSlice = endBrace >= 0 ? after.slice(0, endBrace + 2) : after;
          payloadObj = JSON.parse(jsonSlice) as Record<string, string>;
        }
        translatedPayloadsSeen.push(payloadObj);
        const outMap: Record<string, string> = {};
        for (const key of Object.keys(payloadObj)) {
          outMap[key] = `续传补齐译文_${key}`;
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(outMap) } }],
            usage: { prompt_tokens: 45, completion_tokens: 18 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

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

    const pipelineRes = await orchestrator.handleRunTextPipeline({
      type: 'RUN_TEXT_PIPELINE',
      input: {
        videoKey,
        language: 'en',
        origin: 'native-manual',
        timingPrecision: 'cue',
        isStreaming: false,
        cues: rawInputCues,
      },
      targetLang: 'zh-CN',
    });

    expect(pipelineRes.cues).toHaveLength(14);
    expect(pipelineRes.cues[0]?.translation).toBe('已缓存首段译文第1句');
    expect(pipelineRes.cues[9]?.translation).toBe('已缓存首段译文第10句');
    expect(pipelineRes.cues[13]?.translation).toContain('续传补齐译文_');
    // Cached Sprint Chunk 0 (10 cues) triggered ZERO LLM requests; only Chunk 1 (4 cues) was requested!
    expect(translatedPayloadsSeen).toHaveLength(1);
    expect(Object.keys(translatedPayloadsSeen[0] ?? {})).toHaveLength(4);
  });
});

describe('Fullscreen Top-Layer DOM Topology Resolver (5 Topologies + ShadowRoot Penetration)', () => {
  it('keeps overlayHost inside #movie_player when YouTube <ytd-app> (5000px scroll root) or Bilibili .bpx-player-container enters fullscreen', () => {
    const ytVideo = el('video', {
      classes: ['html5-main-video'],
      src: 'blob:https://www.youtube.com/watch-fs',
      rect: { width: 854, height: 480 },
    });
    const moviePlayer = el('div', {
      id: 'movie_player',
      classes: ['html5-video-player'],
      rect: { width: 854, height: 480 },
      children: [ytVideo],
    });
    const watchFlexy = el('ytd-watch-flexy', {
      rect: { width: 1280, height: 720 },
      children: [moviePlayer],
    });
    const ytdApp = el('ytd-app', {
      rect: { width: 1920, height: 5200 },
      children: [watchFlexy, el('div', { id: 'comments', rect: { width: 1280, height: 4200 } })],
    });
    const rawDoc = new MockDocument({ children: [ytdApp] });
    const doc = rawDoc as unknown as Document;

    // Topology 1: Not fullscreen -> stays in #movie_player, sidebar in document.body
    const normalTopo = resolveFullscreenTopology(
      doc,
      moviePlayer as unknown as HTMLElement,
      ytVideo as unknown as HTMLVideoElement,
    );
    expect(normalTopo.kind).toBe('none');
    expect(normalTopo.overlayContainer).toBe(moviePlayer as unknown as HTMLElement);
    expect(normalTopo.sidebarContainer).toBe(rawDoc.body as unknown as HTMLElement);
    expect(resolveDefaultFullscreenContainer(doc, moviePlayer as unknown as HTMLElement)).toBe(
      moviePlayer as unknown as HTMLElement,
    );

    // Topology 3a: YouTube enters fullscreen on <ytd-app> (5200px tall), #movie_player fills 1920x1080 viewport
    rawDoc.fullscreenElement = ytdApp as unknown as Element;
    moviePlayer.setRect({ width: 1920, height: 1080 });
    ytVideo.setRect({ width: 1920, height: 1080 });

    const ytFsTopo = resolveFullscreenTopology(
      doc,
      moviePlayer as unknown as HTMLElement,
      ytVideo as unknown as HTMLVideoElement,
    );
    expect(ytFsTopo.kind).toBe('ancestor-or-self');
    // Critical invariant: NEVER pull overlayHost out of #movie_player onto 5200px <ytd-app>!
    expect(ytFsTopo.overlayContainer).toBe(moviePlayer as unknown as HTMLElement);
    expect(ytFsTopo.sidebarContainer).toBe(ytdApp as unknown as HTMLElement);
    expect(ytFsTopo.useFixedViewportOverlay).toBe(false);
    expect(resolveDefaultFullscreenContainer(doc, moviePlayer as unknown as HTMLElement)).toBe(
      moviePlayer as unknown as HTMLElement,
    );

    // Topology 3a (Bilibili): .bpx-player-container enters fullscreen wrapping .bpx-player-video-area
    const biliVideo = el('video', {
      src: 'blob:https://www.bilibili.com/fs',
      rect: { width: 1920, height: 1034 },
    });
    const biliVideoArea = el('div', {
      classes: ['bpx-player-video-area'],
      rect: { width: 1920, height: 1034 },
      children: [biliVideo],
    });
    const biliContainer = el('div', {
      classes: ['bpx-player-container'],
      rect: { width: 1920, height: 1080 },
      children: [biliVideoArea],
    });
    const biliRawDoc = new MockDocument({ children: [biliContainer] });
    biliRawDoc.fullscreenElement = biliContainer as unknown as Element;

    const biliTopo = resolveFullscreenTopology(
      biliRawDoc as unknown as Document,
      biliVideoArea as unknown as HTMLElement,
      biliVideo as unknown as HTMLVideoElement,
    );
    expect(biliTopo.kind).toBe('ancestor-or-self');
    expect(biliTopo.overlayContainer).toBe(biliVideoArea as unknown as HTMLElement);
    expect(biliTopo.sidebarContainer).toBe(biliContainer as unknown as HTMLElement);
  });

  it('detects bare <video> fullscreen (standard, webkitFullscreenElement & Safari webkitDisplayingFullscreen)', () => {
    const video = el('video', {
      src: 'https://example.com/lecture.mp4',
      rect: { width: 1920, height: 1080 },
    });
    const container = el('div', {
      classes: ['player-box'],
      rect: { width: 800, height: 450 },
      children: [video],
    });
    const rawDoc = new MockDocument({ children: [container] });
    const doc = rawDoc as unknown as Document;

    // 1. Standard video.requestFullscreen()
    rawDoc.fullscreenElement = video as unknown as Element;
    expect(resolveDefaultFullscreenContainer(doc, container as unknown as HTMLElement)).toBeNull();
    expect(
      resolveFullscreenTopology(
        doc,
        container as unknown as HTMLElement,
        video as unknown as HTMLVideoElement,
      ).kind,
    ).toBe('bare-video');

    // 2. WebKit document.webkitFullscreenElement = video
    rawDoc.fullscreenElement = null;
    rawDoc.webkitFullscreenElement = video as unknown as Element;
    expect(resolveDefaultFullscreenContainer(doc, container as unknown as HTMLElement)).toBeNull();

    // 3. Safari native video.webkitDisplayingFullscreen === true (even when document.fullscreenElement is null)
    rawDoc.webkitFullscreenElement = null;
    video.webkitDisplayingFullscreen = true;
    const safariTopo = resolveFullscreenTopology(
      doc,
      container as unknown as HTMLElement,
      video as unknown as HTMLVideoElement,
    );
    expect(safariTopo.kind).toBe('bare-video');
    expect(safariTopo.overlayContainer).toBeNull();
    expect(resolveDefaultFullscreenContainer(doc, container as unknown as HTMLElement)).toBeNull();
  });

  it('locks overlayHost to fixed 100vw×100vh on document.body when documentElement enters fullscreen and <video> escapes small playerContainer', () => {
    const video = el('video', {
      src: 'https://example.com/custom.mp4',
      rect: { width: 1920, height: 1080 },
    });
    video.style.position = 'fixed';
    const smallInlineContainer = el('div', {
      classes: ['inline-small-wrapper'],
      rect: { width: 640, height: 360 },
      children: [video],
    });
    const rawDoc = new MockDocument({ children: [smallInlineContainer] });
    const doc = rawDoc as unknown as Document;

    // Website calls document.documentElement.requestFullscreen() and sets video to fixed 1920x1080
    rawDoc.fullscreenElement = rawDoc.documentElement as unknown as Element;

    const escapedTopo = resolveFullscreenTopology(
      doc,
      smallInlineContainer as unknown as HTMLElement,
      video as unknown as HTMLVideoElement,
    );
    expect(escapedTopo.kind).toBe('ancestor-escaped-video');
    // Must mount to document.body (NEVER <html> documentElement!) and enable fixed viewport 100vw×100vh
    expect(escapedTopo.overlayContainer).toBe(rawDoc.body as unknown as HTMLElement);
    expect(escapedTopo.sidebarContainer).toBe(rawDoc.body as unknown as HTMLElement);
    expect(escapedTopo.useFixedViewportOverlay).toBe(true);
  });

  it('migrates overlayHost into descendant/external fullscreen container (Topology 4) and penetrates open ShadowRoot fullscreen chains', () => {
    const video = el('video', {
      src: 'https://example.com/stage.mp4',
      rect: { width: 1920, height: 1080 },
    });
    const innerStage = el('div', {
      classes: ['inner-fs-stage'],
      rect: { width: 1920, height: 1080 },
      children: [video],
    });
    const outerPlayerContainer = el('div', {
      classes: ['outer-player'],
      rect: { width: 960, height: 540 },
      children: [innerStage],
    });
    const rawDoc = new MockDocument({ children: [outerPlayerContainer] });
    const doc = rawDoc as unknown as Document;

    // Topology 4: Inner child stage enters fullscreen while outer playerContainer stays outside Top-Layer
    rawDoc.fullscreenElement = innerStage as unknown as Element;
    const innerTopo = resolveFullscreenTopology(
      doc,
      outerPlayerContainer as unknown as HTMLElement,
      video as unknown as HTMLVideoElement,
    );
    expect(innerTopo.kind).toBe('descendant-or-external');
    expect(innerTopo.overlayContainer).toBe(innerStage as unknown as HTMLElement);
    expect(innerTopo.useFixedViewportOverlay).toBe(false);

    // Exiting fullscreen restores overlayContainer back to outerPlayerContainer
    rawDoc.fullscreenElement = null;
    expect(
      resolveDefaultFullscreenContainer(doc, outerPlayerContainer as unknown as HTMLElement),
    ).toBe(outerPlayerContainer as unknown as HTMLElement);

    // Deep open ShadowRoot fullscreen penetration (2 levels deep)
    const deepShadowStage = el('div', {
      classes: ['deep-shadow-stage'],
      rect: { width: 1920, height: 1080 },
    });
    const midShadowHost = el('custom-video-core');
    midShadowHost.shadowRoot = {
      host: midShadowHost,
      fullscreenElement: deepShadowStage as unknown as Element,
    };
    const outerShadowHost = el('custom-player-shell');
    outerShadowHost.shadowRoot = {
      host: outerShadowHost,
      fullscreenElement: midShadowHost as unknown as Element,
    };
    rawDoc.body.appendChild(outerShadowHost);
    rawDoc.fullscreenElement = outerShadowHost as unknown as Element;

    expect(getDeepFullscreenElement(doc)).toBe(deepShadowStage as unknown as Element);
    const shadowTopo = resolveFullscreenTopology(
      doc,
      outerPlayerContainer as unknown as HTMLElement,
      video as unknown as HTMLVideoElement,
    );
    expect(shadowTopo.kind).toBe('descendant-or-external');
    expect(shadowTopo.overlayContainer).toBe(deepShadowStage as unknown as HTMLElement);
  });
});
