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
    // 1. Active Shorts reel player first when Shorts DOM is present
    const shortsVideo = doc.querySelector<HTMLVideoElement>(
      'ytd-reel-video-renderer[is-active] #shorts-player video.html5-main-video, ' +
        'ytd-reel-video-renderer[is-active] video.html5-main-video, ' +
        'ytd-reel-video-renderer[is-active] video, ' +
        '#shorts-player video.html5-main-video, ' +
        '#shorts-player video',
    );
    if (shortsVideo) return shortsVideo;

    // 2. Watch / Live / Embed (including youtube-nocookie.com/embed/*)
    const playerVideo = doc.querySelector<HTMLVideoElement>(
      '#movie_player video.html5-main-video, #movie_player video, ytd-player video.html5-main-video, .html5-video-player video',
    );
    if (playerVideo) return playerVideo;

    return pickLargestVideo(doc, 180, 140);
  }

  findPlayerContainer(doc: Document, video: HTMLVideoElement): HTMLElement | null {
    const shortsContainer =
      video.closest<HTMLElement>('#shorts-player') ??
      video.closest<HTMLElement>('ytd-reel-video-renderer[is-active] .html5-video-player') ??
      video.closest<HTMLElement>('ytd-reel-player-overlay-renderer');
    if (shortsContainer) return shortsContainer;

    const player =
      video.closest<HTMLElement>('#movie_player') ??
      video.closest<HTMLElement>('.html5-video-player') ??
      doc.querySelector<HTMLElement>('#movie_player, #shorts-player, .html5-video-player');
    return player ?? video.parentElement;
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
    const notify = (next: string, prev: string) => {
      if (next === lastHref) return;
      const actualPrev = prev || lastHref;
      lastHref = next;
      cb(next, actualPrev);
    };

    const cleanupGeneric = observeGenericUrlChanges(win, notify, [
      'yt-navigate-start',
      'yt-navigate-finish',
      'yt-page-data-updated',
    ]);

    const onDocEvent = () => {
      notify(win.location.href, lastHref);
    };
    win.document.addEventListener('yt-navigate-start', onDocEvent);
    win.document.addEventListener('yt-navigate-finish', onDocEvent);
    win.document.addEventListener('yt-page-data-updated', onDocEvent);

    return () => {
      cleanupGeneric();
      win.document.removeEventListener('yt-navigate-start', onDocEvent);
      win.document.removeEventListener('yt-navigate-finish', onDocEvent);
      win.document.removeEventListener('yt-page-data-updated', onDocEvent);
    };
  }
}
