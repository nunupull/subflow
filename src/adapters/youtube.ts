import { buildVideoKey } from '@/shared/constants';
import type { VideoContext } from '@/shared/types';
import {
  applyNativeCaptionVisibility,
  extractDomTextTrackInfos,
  isVideoInPictureInPicture,
  observeGenericUrlChanges,
  pickLargestVideo,
  resolveDefaultFullscreenContainer,
  type PlayerAdapter,
} from './types';

function parseYouTubeVideoId(
  url: URL,
  doc: Document,
): { videoId: string; isLive: boolean; isShorts: boolean; isEmbed: boolean } | null {
  const v = url.searchParams.get('v');
  if (v && v.trim()) {
    return { videoId: v.trim(), isLive: false, isShorts: false, isEmbed: false };
  }

  const shortsMatch = url.pathname.match(/\/shorts\/([^/?#]+)/);
  if (shortsMatch?.[1]) {
    return { videoId: shortsMatch[1], isLive: false, isShorts: true, isEmbed: false };
  }

  const liveMatch = url.pathname.match(/\/live\/([^/?#]+)/);
  if (liveMatch?.[1]) {
    return { videoId: liveMatch[1], isLive: true, isShorts: false, isEmbed: false };
  }

  const embedMatch = url.pathname.match(/\/embed\/([^/?#]+)/);
  if (embedMatch?.[1]) {
    return { videoId: embedMatch[1], isLive: false, isShorts: false, isEmbed: true };
  }

  // 支持本地 E2E mock 页面通过 data 属性指定 videoId
  const mockId = doc.documentElement.dataset.subflowMockVideoId;
  if (mockId && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
    return {
      videoId: mockId,
      isLive: false,
      isShorts: url.pathname.startsWith('/shorts/'),
      isEmbed: url.pathname.startsWith('/embed/'),
    };
  }

  return null;
}

function readYouTubeTitle(doc: Document): string {
  const selectors = [
    'ytd-reel-video-renderer[is-active] h2.title',
    'ytd-reel-player-header-renderer h2',
    'h1.ytd-watch-metadata yt-formatted-string',
    'h1.ytd-video-primary-info-renderer',
    'ytd-watch-metadata #title h1',
    'h1.title',
    '.ytp-title-link',
  ];
  for (const sel of selectors) {
    const text = doc.querySelector(sel)?.textContent?.trim();
    if (text) return text;
  }
  return doc.title.replace(/\s*-\s*YouTube\s*$/i, '').trim() || 'YouTube Video';
}

const SHORTS_VIDEO_SELECTORS = [
  'ytd-reel-video-renderer[is-active] #shorts-player video.html5-main-video',
  'ytd-reel-video-renderer[is-active] video.html5-main-video',
  'ytd-reel-video-renderer[is-active] video',
  '#shorts-player video.html5-main-video',
  '#shorts-player video',
] as const;

const WATCH_VIDEO_SELECTORS = [
  '#movie_player video.html5-main-video',
  '#movie_player video',
  'ytd-watch-flexy ytd-player video.html5-main-video',
  'ytd-player video.html5-main-video',
] as const;

const GENERIC_YT_PLAYER_SELECTORS = ['.html5-video-player video'] as const;

const YT_LIFECYCLE_EVENTS = [
  'yt-navigate-finish',
  'yt-page-data-updated',
  'yt-player-updated',
] as const;

function isInlinePreviewVideo(video: HTMLVideoElement): boolean {
  if (typeof video.closest !== 'function') return false;
  return Boolean(
    video.closest('#inline-preview-player, ytd-video-preview, ytd-inline-player-controls'),
  );
}

function isShortsDomVideo(video: HTMLVideoElement): boolean {
  if (typeof video.closest !== 'function') return false;
  return Boolean(video.closest('#shorts-player, ytd-shorts, ytd-reel-video-renderer'));
}

function isVideoVisible(video: HTMLVideoElement): boolean {
  if (typeof video.getBoundingClientRect !== 'function') return false;
  const rect = video.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function pickPreferredVideo(
  doc: Document,
  selectors: readonly string[],
  excludeShorts: boolean,
): HTMLVideoElement | null {
  let fallback: HTMLVideoElement | null = null;
  for (const sel of selectors) {
    const matches =
      typeof doc.querySelectorAll === 'function'
        ? Array.from(doc.querySelectorAll<HTMLVideoElement>(sel))
        : (() => {
            const single = doc.querySelector<HTMLVideoElement>(sel);
            return single ? [single] : [];
          })();
    for (const candidate of matches) {
      if (isInlinePreviewVideo(candidate)) continue;
      if (excludeShorts && isShortsDomVideo(candidate)) continue;
      if (isVideoVisible(candidate)) return candidate;
      if (!fallback) fallback = candidate;
    }
  }
  return fallback;
}

export class YouTubeAdapter implements PlayerAdapter {
  readonly platform = 'youtube' as const;

  getVideoContext(doc: Document, url: URL): VideoContext | null {
    const parsed = parseYouTubeVideoId(url, doc);
    if (!parsed) return null;

    const video = this.findVideoElement(doc);
    const durationMs =
      video && Number.isFinite(video.duration) && video.duration > 0
        ? Math.round(video.duration * 1000)
        : undefined;
    const isLive =
      parsed.isLive ||
      Boolean(doc.querySelector('.ytp-live-badge[disabled], .ytp-live')) ||
      (video !== null && video.duration === Infinity);

    const nativeTracks = video ? extractDomTextTrackInfos(video) : [];
    const videoId = parsed.videoId;
    const partId = 'main';
    const fsEl =
      doc.fullscreenElement ??
      (doc as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
      null;

    return {
      videoKey: buildVideoKey('youtube', videoId, partId),
      platform: 'youtube',
      videoId,
      partId,
      url: url.href,
      title: readYouTubeTitle(doc),
      durationMs,
      hasNativeSubtitles: nativeTracks.length > 0,
      nativeTracks,
      isLive,
      isFullscreen: Boolean(fsEl),
    };
  }

  findVideoElement(doc: Document): HTMLVideoElement | null {
    const pathname = doc.location?.pathname ?? '';
    const isShortsUrl = pathname.startsWith('/shorts/');
    const isWatchUrl = pathname === '/watch' || pathname.startsWith('/watch/');

    if (isShortsUrl) {
      const shortsVideo = pickPreferredVideo(doc, SHORTS_VIDEO_SELECTORS, false);
      if (shortsVideo) return shortsVideo;
    }

    const watchVideo = pickPreferredVideo(doc, WATCH_VIDEO_SELECTORS, isWatchUrl);
    if (watchVideo) return watchVideo;

    const genericPlayerVideo = pickPreferredVideo(doc, GENERIC_YT_PLAYER_SELECTORS, isWatchUrl);
    if (genericPlayerVideo) return genericPlayerVideo;

    if (!isWatchUrl) {
      const shortsFallback = pickPreferredVideo(doc, SHORTS_VIDEO_SELECTORS, false);
      if (shortsFallback) return shortsFallback;
    }

    const largest = pickLargestVideo(doc, 180, 140);
    if (largest && !isInlinePreviewVideo(largest) && (!isWatchUrl || !isShortsDomVideo(largest))) {
      return largest;
    }
    return null;
  }

  findPlayerContainer(doc: Document, video: HTMLVideoElement): HTMLElement | null {
    const pathname = doc.location?.pathname ?? '';
    const isShortsUrl = pathname.startsWith('/shorts/');

    if (isShortsUrl || !doc.querySelector('#movie_player')) {
      const shortsContainer =
        video.closest<HTMLElement>('#shorts-player') ??
        video.closest<HTMLElement>('ytd-reel-video-renderer[is-active] .html5-video-player') ??
        video.closest<HTMLElement>('ytd-reel-player-overlay-renderer');
      if (shortsContainer) return shortsContainer;
    }

    const directMovie = video.closest<HTMLElement>('#movie_player');
    if (directMovie) return directMovie;

    const closestPlayer = video.closest<HTMLElement>('.html5-video-player');
    if (closestPlayer && closestPlayer.id !== 'inline-preview-player') {
      return closestPlayer;
    }

    const fallbackPlayer =
      doc.querySelector<HTMLElement>('#movie_player') ??
      (isShortsUrl ? doc.querySelector<HTMLElement>('#shorts-player') : null) ??
      Array.from(doc.querySelectorAll<HTMLElement>('.html5-video-player')).find(
        (el) => el.id !== 'inline-preview-player',
      ) ??
      null;
    return fallbackPlayer ?? video.parentElement;
  }

  findControlBarSlot(doc: Document, container: HTMLElement): HTMLElement | null {
    // Shorts compact control bar / header action slot
    const isShorts =
      container.id === 'shorts-player' ||
      Boolean(container.closest('ytd-reel-video-renderer, ytd-shorts'));
    if (isShorts) {
      const reelRoot = container.closest<HTMLElement>('ytd-reel-video-renderer') ?? container;
      return (
        reelRoot.querySelector<HTMLElement>(
          '[data-subflow-shorts-slot], ytd-reel-player-header-renderer #menu, .ytp-shorts-TopBar-controls, .ytp-right-controls',
        ) ??
        doc.querySelector<HTMLElement>(
          'ytd-reel-video-renderer[is-active] ytd-reel-player-header-renderer #menu',
        )
      );
    }

    return (
      container.querySelector<HTMLElement>('.ytp-right-controls') ??
      container.querySelector<HTMLElement>('.ytp-chrome-controls')
    );
  }

  findNativeCaptionElements(_doc: Document, container: HTMLElement): HTMLElement[] {
    const nodes = container.querySelectorAll<HTMLElement>(
      '.ytp-caption-window-container, .caption-window',
    );
    return Array.from(nodes);
  }

  isControlBarVisible(_doc: Document, container: HTMLElement): boolean {
    if (container.id === 'shorts-player' || container.closest('ytd-reel-video-renderer')) {
      return true;
    }
    if (container.classList.contains('ytp-autohide')) return false;
    const chromeBottom = container.querySelector<HTMLElement>('.ytp-chrome-bottom');
    if (!chromeBottom) return false;
    const style = chromeBottom.ownerDocument.defaultView?.getComputedStyle(chromeBottom);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
      return false;
    }
    return true;
  }

  getFullscreenContainer(doc: Document, container: HTMLElement): HTMLElement | null {
    return resolveDefaultFullscreenContainer(doc, container);
  }

  setNativeCaptionsHidden(
    doc: Document,
    container: HTMLElement,
    video: HTMLVideoElement | null,
    hidden: boolean,
  ): void {
    const els = this.findNativeCaptionElements(doc, container);
    applyNativeCaptionVisibility(els, video, hidden);
  }

  isPictureInPicture(doc: Document, video: HTMLVideoElement | null): boolean {
    return isVideoInPictureInPicture(doc, video);
  }

  isAdPlaying(_doc: Document, container: HTMLElement): boolean {
    return (
      container.classList.contains('ad-showing') ||
      container.classList.contains('ad-interrupting') ||
      Boolean(container.querySelector('.ytp-ad-player-overlay, .ytp-ad-player-overlay-layout'))
    );
  }

  observeSpaNavigation(win: Window, cb: (href: string, prevHref: string) => void): () => void {
    let lastHref = win.location.href;
    const seenEvents = new WeakSet<Event>();

    const notifyOnChange = (next: string, prev: string) => {
      if (next === lastHref) return;
      const actualPrev = prev || lastHref;
      lastHref = next;
      cb(next, actualPrev);
    };

    const cleanupGeneric = observeGenericUrlChanges(win, notifyOnChange, ['yt-navigate-start']);

    const onNavigateStart = () => {
      notifyOnChange(win.location.href, lastHref);
    };

    // YouTube SPA 的 pushState 往往早于 #movie_player DOM 水合 400~1500ms；
    // yt-navigate-finish / yt-page-data-updated / yt-player-updated 即使 href 未再变也必须触发重扫。
    const onLifecycleReady = (event: Event) => {
      if (seenEvents.has(event)) return;
      seenEvents.add(event);
      const prev = lastHref;
      lastHref = win.location.href;
      cb(lastHref, prev);
    };

    win.document.addEventListener('yt-navigate-start', onNavigateStart);
    for (const evt of YT_LIFECYCLE_EVENTS) {
      win.addEventListener(evt, onLifecycleReady);
      win.document.addEventListener(evt, onLifecycleReady);
    }

    return () => {
      cleanupGeneric();
      win.document.removeEventListener('yt-navigate-start', onNavigateStart);
      for (const evt of YT_LIFECYCLE_EVENTS) {
        win.removeEventListener(evt, onLifecycleReady);
        win.document.removeEventListener(evt, onLifecycleReady);
      }
    };
  }
}
