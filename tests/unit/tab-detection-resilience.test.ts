import { describe, expect, it } from 'vitest';
import { resolveAdapter, YouTubeAdapter } from '@/adapters';
import {
  deriveVideoContextFromTabUrl,
  extractYoutubePlayerResponseFromHtml,
  fetchYoutubeCaptionContextFallback,
  isAutoInjectableVideoTabUrl,
  isSameTabVideoContext,
} from '@/runtime/tab-url-context';

interface MockElOpts {
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  textContent?: string;
  rect?: { width: number; height: number; left?: number; top?: number };
  src?: string;
  duration?: number;
  loop?: boolean;
  muted?: boolean;
  defaultMuted?: boolean;
  controls?: boolean;
  children?: MockEl[];
}

interface MockEl {
  tagName: string;
  id: string;
  className: string;
  classList: { contains: (cls: string) => boolean };
  dataset: Record<string, string>;
  style: {
    getPropertyValue: (prop: string) => string;
    pointerEvents?: string;
    zIndex?: string;
  };
  parentElement: MockEl | null;
  children: MockEl[];
  textContent: string;
  src: string;
  currentSrc: string;
  duration: number;
  readyState: number;
  paused: boolean;
  ended: boolean;
  muted: boolean;
  defaultMuted: boolean;
  volume: number;
  loop: boolean;
  controls: boolean;
  textTracks: { length: number };
  getAttribute: (name: string) => string | null;
  getBoundingClientRect: () => DOMRect;
  closest: (selector: string) => MockEl | null;
  querySelector: (selector: string) => MockEl | null;
  querySelectorAll: (selector: string) => MockEl[];
}

function matchesSimple(node: MockEl, token: string): boolean {
  const t = token.trim();
  if (!t) return false;
  const tagMatch = t.match(/^[a-z0-9-]+/i);
  if (tagMatch && node.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) {
    return false;
  }
  const idMatch = t.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch && node.id !== idMatch[1]) {
    return false;
  }
  for (const m of t.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!node.classList.contains(m[1])) return false;
  }
  for (const m of t.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]/g)) {
    const attrVal = node.getAttribute(m[1]);
    if (attrVal === null) return false;
    if (m[2] !== undefined && attrVal !== m[2]) return false;
  }
  return true;
}

function matchesSelectorChain(node: MockEl, chain: string): boolean {
  const parts = chain.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimple(node, parts[parts.length - 1])) return false;
  let cur: MockEl | null = node.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    let matched = false;
    while (cur) {
      if (matchesSimple(cur, parts[i])) {
        matched = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!matched) return false;
  }
  return true;
}

function matchesSelectorList(node: MockEl, selector: string): boolean {
  return selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((chain) => matchesSelectorChain(node, chain));
}

function collectDescendants(root: MockEl): MockEl[] {
  const out: MockEl[] = [];
  const walk = (node: MockEl) => {
    for (const child of node.children) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function el(tag: string, opts: MockElOpts = {}): MockEl {
  const classSet = new Set(opts.classes ?? []);
  const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
  if (opts.id) attrs.set('id', opts.id);
  if (opts.src) attrs.set('src', opts.src);
  if (opts.loop) attrs.set('loop', '');
  if (opts.muted) attrs.set('muted', '');
  if (opts.controls) attrs.set('controls', '');

  const rect = opts.rect ?? { width: 0, height: 0, left: 0, top: 0 };
  const node: MockEl = {
    tagName: tag.toUpperCase(),
    id: opts.id ?? '',
    className: Array.from(classSet).join(' '),
    classList: { contains: (cls: string) => classSet.has(cls) },
    dataset: {},
    style: {
      getPropertyValue: () => '',
    },
    parentElement: null,
    children: [],
    textContent: opts.textContent ?? '',
    src: opts.src ?? '',
    currentSrc: opts.src ?? '',
    duration: opts.duration ?? 307,
    readyState: opts.src ? 4 : 0,
    paused: false,
    ended: false,
    muted: Boolean(opts.muted),
    defaultMuted: Boolean(opts.defaultMuted),
    volume: opts.muted ? 0 : 1,
    loop: Boolean(opts.loop),
    controls: Boolean(opts.controls),
    textTracks: { length: 0 },
    getAttribute: (name: string) => (attrs.has(name) ? (attrs.get(name) ?? '') : null),
    getBoundingClientRect: () =>
      ({
        width: rect.width,
        height: rect.height,
        left: rect.left ?? 0,
        top: rect.top ?? 0,
        right: (rect.left ?? 0) + rect.width,
        bottom: (rect.top ?? 0) + rect.height,
        x: rect.left ?? 0,
        y: rect.top ?? 0,
        toJSON: () => ({}),
      }) as DOMRect,
    closest(selector: string) {
      let cur: MockEl | null = node;
      while (cur) {
        if (matchesSelectorList(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector: string) {
      return collectDescendants(node).find((n) => matchesSelectorList(n, selector)) ?? null;
    },
    querySelectorAll(selector: string) {
      return collectDescendants(node).filter((n) => matchesSelectorList(n, selector));
    },
  };

  for (const child of opts.children ?? []) {
    child.parentElement = node;
    node.children.push(child);
  }
  return node;
}

function docOf(opts: {
  href?: string;
  title?: string;
  children?: MockEl[];
}): Document {
  const body = el('body', { children: opts.children ?? [] });
  const documentElement = el('html', { children: [body] });
  const parsed = opts.href ? new URL(opts.href) : undefined;
  return {
    title: opts.title ?? '',
    body,
    documentElement,
    fullscreenElement: null,
    location: parsed
      ? {
          href: parsed.href,
          pathname: parsed.pathname,
          search: parsed.search,
          hostname: parsed.hostname,
        }
      : undefined,
    defaultView: {
      innerWidth: 1440,
      innerHeight: 900,
      getComputedStyle: () => ({ zIndex: 'auto', pointerEvents: 'auto' }),
    },
    querySelector: (selector: string) => documentElement.querySelector(selector),
    querySelectorAll: (selector: string) => documentElement.querySelectorAll(selector),
  } as unknown as Document;
}

class MiniEventTarget {
  private listeners = new Map<string, Set<(ev: Event) => void>>();

  addEventListener(type: string, fn: (ev: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string): void {
    const ev = { type } as Event;
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn(ev);
    }
  }
}

describe('SubFlow v1.0.5 Tab Detection & YouTube SPA Resilience (3-Tier)', () => {
  describe('Worst tier: YouTube Watch / Radio Mix DOM with dormant Shorts + Inline Preview + SPA race', () => {
    it('selects #movie_player video over earlier dormant #shorts-player and #inline-preview-player videos', () => {
      const dormantShortsVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/dormant-short',
        rect: { width: 0, height: 0 },
      });
      const previewVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/hover-preview',
        rect: { width: 320, height: 180 },
      });
      const realWatchVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/pCTQkFpznKU',
        rect: { width: 1280, height: 720 },
        duration: 307,
      });

      const doc = docOf({
        href: 'https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1',
        title: '鈴木愛理 LIVE "別の人の彼女になったよ" - YouTube',
        children: [
          el('ytd-shorts', {
            children: [
              el('ytd-reel-video-renderer', {
                attrs: { 'is-active': '' },
                children: [
                  el('div', {
                    id: 'shorts-player',
                    classes: ['html5-video-player'],
                    children: [dormantShortsVideo],
                  }),
                ],
              }),
            ],
          }),
          el('ytd-video-preview', {
            children: [
              el('div', {
                id: 'inline-preview-player',
                classes: ['html5-video-player'],
                children: [previewVideo],
              }),
            ],
          }),
          el('ytd-watch-flexy', {
            children: [
              el('div', {
                id: 'movie_player',
                classes: ['html5-video-player'],
                children: [realWatchVideo],
              }),
            ],
          }),
        ],
      });

      const adapter = new YouTubeAdapter();
      const found = adapter.findVideoElement(doc);
      expect(found).toBe(realWatchVideo);

      const container = adapter.findPlayerContainer(doc, found!);
      expect(container?.id).toBe('movie_player');

      const ctx = adapter.getVideoContext(
        doc,
        new URL('https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1'),
      );
      expect(ctx?.videoKey).toBe('youtube:pCTQkFpznKU:main');
      expect(ctx?.durationMs).toBe(307000);
    });

    it('returns null instead of latching onto dormant Shorts/Preview while #movie_player has not mounted on /watch', () => {
      const dormantShortsVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/dormant-short',
        rect: { width: 315, height: 560 },
      });
      const previewVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/hover-preview',
        rect: { width: 360, height: 202 },
      });

      const doc = docOf({
        href: 'https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1',
        children: [
          el('ytd-shorts', {
            children: [
              el('div', {
                id: 'shorts-player',
                classes: ['html5-video-player'],
                children: [dormantShortsVideo],
              }),
            ],
          }),
          el('ytd-video-preview', {
            children: [
              el('div', {
                id: 'inline-preview-player',
                classes: ['html5-video-player'],
                children: [previewVideo],
              }),
            ],
          }),
        ],
      });

      const adapter = new YouTubeAdapter();
      expect(adapter.findVideoElement(doc)).toBeNull();
    });

    it('fires observeSpaNavigation callback on yt-navigate-finish / yt-page-data-updated even when href already changed', () => {
      const docEvents = new MiniEventTarget();
      const winEvents = new MiniEventTarget();
      const mockLocation = {
        href: 'https://www.youtube.com/watch?v=d8-2p0D2Hfk&list=RDd8-2p0D2Hfk&start_radio=1',
      };
      const mockWin = {
        location: mockLocation,
        document: docEvents,
        addEventListener: winEvents.addEventListener.bind(winEvents),
        removeEventListener: winEvents.removeEventListener.bind(winEvents),
      } as unknown as Window;

      const adapter = new YouTubeAdapter();
      const calls: Array<{ href: string; prev: string }> = [];
      const stop = adapter.observeSpaNavigation(mockWin, (href, prev) => {
        calls.push({ href, prev });
      });

      // pushState updates location.href BEFORE DOM hydration, triggering yt-navigate-start first
      mockLocation.href =
        'https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1';
      docEvents.dispatch('yt-navigate-start');
      expect(calls).toHaveLength(1);

      // 800ms later #movie_player mounts and YouTube fires yt-navigate-finish & yt-page-data-updated with SAME href
      docEvents.dispatch('yt-navigate-finish');
      docEvents.dispatch('yt-page-data-updated');
      winEvents.dispatch('yt-player-updated');

      expect(calls).toHaveLength(4);
      expect(calls[1]?.href).toContain('v=pCTQkFpznKU');
      expect(calls[2]?.href).toContain('v=pCTQkFpznKU');
      expect(calls[3]?.href).toContain('v=pCTQkFpznKU');

      stop();
      docEvents.dispatch('yt-navigate-finish');
      expect(calls).toHaveLength(4);
    });
  });

  describe('Medium tier: URL-derived VideoContext & Watch-HTML caption fallback', () => {
    it('derives accurate VideoContext for YouTube Watch/Mix/Music/Shorts/Live/Embed and Bilibili URLs', () => {
      const ytMix = deriveVideoContextFromTabUrl(
        'https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1',
        '(3) 鈴木愛理 LIVE "別の人の彼女になったよ" - YouTube',
      );
      expect(ytMix?.videoKey).toBe('youtube:pCTQkFpznKU:main');
      expect(ytMix?.title).toBe('鈴木愛理 LIVE "別の人の彼女になったよ"');
      expect(ytMix?.platform).toBe('youtube');

      const ytMusic = deriveVideoContextFromTabUrl(
        'https://music.youtube.com/watch?v=pCTQkFpznKU&list=RDAMVMpCTQkFpznKU',
        '別の人の彼女になったよ - YouTube Music',
      );
      expect(ytMusic?.videoKey).toBe('youtube:pCTQkFpznKU:main');
      expect(ytMusic?.title).toBe('別の人の彼女になったよ');

      const ytShorts = deriveVideoContextFromTabUrl('https://www.youtube.com/shorts/sh987xyz');
      expect(ytShorts?.videoKey).toBe('youtube:sh987xyz:main');

      const ytLive = deriveVideoContextFromTabUrl('https://www.youtube.com/live/live777');
      expect(ytLive?.videoKey).toBe('youtube:live777:main');
      expect(ytLive?.isLive).toBe(true);

      const ytEmbed = deriveVideoContextFromTabUrl('https://www.youtube-nocookie.com/embed/emb42');
      expect(ytEmbed?.videoKey).toBe('youtube:emb42:main');

      const biliP2 = deriveVideoContextFromTabUrl(
        'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
        '测试分P视频_哔哩哔哩_bilibili',
      );
      expect(biliP2?.videoKey).toBe('bilibili:BV1xx411c7mD:p2');
      expect(biliP2?.title).toBe('测试分P视频');

      const biliMain = deriveVideoContextFromTabUrl('https://www.bilibili.com/video/BV1xx411c7mD');
      expect(biliMain?.videoKey).toBe('bilibili:BV1xx411c7mD:main');
      expect(isSameTabVideoContext('bilibili:BV1xx411c7mD:98765432', biliMain!)).toBe(true);
      expect(isSameTabVideoContext('bilibili:BV1xx411c7mD:p1', biliMain!)).toBe(true);
      expect(isSameTabVideoContext('bilibili:BV1other0000:98765432', biliMain!)).toBe(false);

      expect(deriveVideoContextFromTabUrl('https://www.noemamag.com/some-essay')).toBeUndefined();
      expect(deriveVideoContextFromTabUrl('chrome://extensions')).toBeUndefined();
    });

    it('extracts a.ja caption track from watch HTML ytInitialPlayerResponse with escaped quotes', async () => {
      const baseCtx = deriveVideoContextFromTabUrl(
        'https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1',
      )!;
      const sampleHtml = [
        '<!doctype html><html><head><script>',
        'var ytInitialPlayerResponse = {"videoDetails":{"videoId":"pCTQkFpznKU","title":"鈴木愛理 LIVE \\"別の人の彼女になったよ\\"","lengthSeconds":"307","author":"鈴木愛理 Official"},',
        '"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[',
        '{"baseUrl":"https://www.youtube.com/api/timedtext?v=pCTQkFpznKU&lang=ja&kind=asr","name":{"simpleText":"日本語 (自動生成)"},"vssId":"a.ja","languageCode":"ja","kind":"asr","isTranslatable":true}',
        ']}}};',
        '</script></head><body></body></html>',
      ].join('');

      expect(extractYoutubePlayerResponseFromHtml(sampleHtml)).toBeTruthy();

      const mockFetch = (async () =>
        new Response(sampleHtml, { status: 200, headers: { 'Content-Type': 'text/html' } })) as typeof fetch;

      const enriched = await fetchYoutubeCaptionContextFallback(baseCtx, 1500, mockFetch);
      expect(enriched.hasNativeSubtitles).toBe(true);
      expect(enriched.nativeTracks).toHaveLength(1);
      expect(enriched.nativeTracks[0]?.id).toBe('a.ja');
      expect(enriched.nativeTracks[0]?.languageCode).toBe('ja');
      expect(enriched.nativeTracks[0]?.isAutoGenerated).toBe(true);
      expect(enriched.durationMs).toBe(307000);
      expect(enriched.title).toContain('別の人の彼女になったよ');

      // Graceful failure on HTTP 500 or network error
      const failFetch = (async () => new Response('err', { status: 500 })) as typeof fetch;
      const unchanged = await fetchYoutubeCaptionContextFallback(baseCtx, 1500, failFetch);
      expect(unchanged).toEqual(baseCtx);
    });

    it('classifies auto-injectable video tabs accurately without touching unrelated sites', () => {
      expect(
        isAutoInjectableVideoTabUrl(
          'https://www.youtube.com/watch?v=pCTQkFpznKU&list=RDpCTQkFpznKU&index=1',
        ),
      ).toBe(true);
      expect(isAutoInjectableVideoTabUrl('https://music.youtube.com/watch?v=pCTQkFpznKU')).toBe(
        true,
      );
      expect(isAutoInjectableVideoTabUrl('https://www.bilibili.com/video/BV1xx411c7mD')).toBe(true);
      expect(isAutoInjectableVideoTabUrl('https://x.com/user/status/123')).toBe(true);
      expect(isAutoInjectableVideoTabUrl('http://127.0.0.1:4173/youtube?v=demo123')).toBe(true);
      expect(isAutoInjectableVideoTabUrl('https://www.noemamag.com/')).toBe(false);
      expect(isAutoInjectableVideoTabUrl('chrome://extensions/')).toBe(false);
    });
  });

  describe('Best tier: Shorts priority & NOEMA ambient hero exclusion remain intact', () => {
    it('still prefers #shorts-player on /shorts/* even when a hidden #movie_player exists', () => {
      const hiddenWatchVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/hidden-watch',
        rect: { width: 0, height: 0 },
      });
      const activeShortsVideo = el('video', {
        classes: ['html5-main-video'],
        src: 'blob:https://www.youtube.com/active-short',
        rect: { width: 315, height: 560 },
      });

      const doc = docOf({
        href: 'https://www.youtube.com/shorts/sh987xyz',
        children: [
          el('div', {
            id: 'movie_player',
            classes: ['html5-video-player'],
            children: [hiddenWatchVideo],
          }),
          el('ytd-reel-video-renderer', {
            attrs: { 'is-active': '' },
            children: [
              el('div', {
                id: 'shorts-player',
                classes: ['html5-video-player'],
                children: [activeShortsVideo],
              }),
            ],
          }),
        ],
      });

      const adapter = new YouTubeAdapter();
      const found = adapter.findVideoElement(doc);
      expect(found).toBe(activeShortsVideo);
      expect(adapter.findPlayerContainer(doc, found!)?.id).toBe('shorts-player');
    });

    it('keeps NOEMA-style silent looping ambient <video> excluded on generic pages', () => {
      const ambientVideo = el('video', {
        src: 'https://cdn.noemamag.com/hero-bg.mp4',
        rect: { width: 1280, height: 640 },
        loop: true,
        muted: true,
        defaultMuted: true,
        controls: false,
      });
      const doc = docOf({
        href: 'https://www.noemamag.com/',
        title: 'NOEMA Magazine',
        children: [el('section', { classes: ['hero-bg'], children: [ambientVideo] })],
      });

      expect(resolveAdapter(new URL('https://www.noemamag.com/'), doc)).toBeNull();
    });
  });
});
