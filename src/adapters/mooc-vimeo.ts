import { buildVideoKey } from '@/shared/constants';
import type { NativeCaptionTrackInfo, VideoContext } from '@/shared/types';
import {
  applyNativeCaptionVisibility,
  extractDomTextTrackInfos,
  isVideoInPictureInPicture,
  observeGenericUrlChanges,
  pickBestScoredVideo,
  readLoadedTextTracks,
  resolveDefaultFullscreenContainer,
  type DiscoveredTextTrack,
  type PlayerAdapter,
} from './types';

function hashShort(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function parseMoocOrVimeoVideoId(
  platform: 'mooc' | 'vimeo',
  url: URL,
  doc: Document,
  video: HTMLVideoElement | null,
): string {
  const mockId = doc.documentElement.dataset.subflowMockVideoId;
  if (mockId && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
    return mockId;
  }

  if (platform === 'vimeo') {
    const embedMatch = url.pathname.match(/\/video\/(\d+)/);
    if (embedMatch?.[1]) return embedMatch[1];
    const channelMatch = url.pathname.match(/\/(?:channels|groups|album)\/[^/]+\/(?:videos\/)?(\d+)/);
    if (channelMatch?.[1]) return channelMatch[1];
    const directMatch = url.pathname.match(/^\/(\d+)(?:\/|$)/);
    if (directMatch?.[1]) return directMatch[1];
  } else {
    // Coursera: /learn/<course>/lecture/<id>/<slug>
    const courseraMatch = url.pathname.match(/\/lecture\/([^/?#]+)/);
    if (courseraMatch?.[1]) return `coursera_${courseraMatch[1]}`;

    // Udemy: /course/<slug>/learn/lecture/<id>
    const udemyMatch = url.pathname.match(/\/learn\/lecture\/(\d+)/);
    if (udemyMatch?.[1]) return `udemy_${udemyMatch[1]}`;

    // TED: /talks/<slug>
    const tedMatch = url.pathname.match(/\/talks\/([^/?#]+)/);
    if (tedMatch?.[1]) return `ted_${tedMatch[1]}`;
  }

  const src = video?.currentSrc || video?.getAttribute('src') || '';
  return hashShort(`${url.hostname}${url.pathname}|${src.startsWith('blob:') ? '' : src}`);
}

function readMoocVimeoTitle(doc: Document, url: URL): string {
  const selectors = [
    '.vp-title-header h1',
    '[data-purpose="course-header-title"]',
    '.rc-VideoItemWithHighlighting h1',
    'h1.video-name',
    '[data-testid="talk-title"]',
    'h1',
  ];
  for (const sel of selectors) {
    const text = doc.querySelector(sel)?.textContent?.trim();
    if (text) return text;
  }
  return (
    doc.title
      .replace(/\s*\|\s*(?:Coursera|Udemy|TED|Vimeo).*$/i, '')
      .replace(/\s*-\s*Vimeo\s*$/i, '')
      .trim() ||
    url.hostname ||
    'Course Video'
  );
}

const CONTAINER_SELECTORS = [
  // Vimeo
  '.vp-video-wrapper',
  '.vp-player-ui-container',
  '.player[data-vimeo-initialized]',
  '.js-player-fullscreen',
  // Coursera & Video.js
  '.rc-VideoControlsContainer',
  '.video-js',
  '.vjs-player',
  // Udemy & Shaka
  '[data-purpose="video-player"]',
  '.shaka-video-container',
  // TED & Plyr
  '[data-testid="ted-player"]',
  '.plyr--video',
  '.plyr',
].join(', ');

const CONTROL_BAR_SELECTORS = [
  '[data-subflow-control-slot]',
  '.vp-controls .vp-prefs',
  '.vp-controls',
  '[data-purpose="video-controls"]',
  '.rc-VideoControls',
  '.vjs-control-bar',
  '.shaka-controls-button-panel',
  '.plyr__controls',
].join(', ');

const NATIVE_CAPTION_SELECTORS = [
  '.vp-captions',
  '.vp-teleprompter',
  '.rc-SubtitleOverlay',
  '[data-purpose="captions-cue-text"]',
  '[class*="captions-display--captions-container"]',
  '.shaka-text-container',
  '[data-testid="captions"]',
  '.plyr__captions',
  '.vjs-text-track-display',
].join(', ');

export class MoocVimeoAdapter implements PlayerAdapter {
  readonly platform: 'mooc' | 'vimeo';

  constructor(platform: 'mooc' | 'vimeo' = 'mooc') {
    this.platform = platform;
  }

  getVideoContext(doc: Document, url: URL): VideoContext | null {
    const video = this.findVideoElement(doc);
    if (!video) return null;

    const videoId = parseMoocOrVimeoVideoId(this.platform, url, doc, video);
    const durationMs =
      Number.isFinite(video.duration) && video.duration > 0
        ? Math.round(video.duration * 1000)
        : undefined;
    const nativeTracks = extractDomTextTrackInfos(video);
    const fsEl =
      doc.fullscreenElement ??
      (doc as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
      null;

    return {
      videoKey: buildVideoKey(this.platform, videoId, 'main'),
      platform: this.platform,
      videoId,
      partId: 'main',
      url: url.href,
      title: readMoocVimeoTitle(doc, url),
      durationMs,
      hasNativeSubtitles: nativeTracks.length > 0,
      nativeTracks,
      isLive: video.duration === Infinity,
      isFullscreen: Boolean(fsEl),
    };
  }

  findVideoElement(doc: Document): HTMLVideoElement | null {
    const knownPlayerVideo = doc.querySelector<HTMLVideoElement>(
      '.vp-video-wrapper video, [data-purpose="video-player"] video, .rc-VideoControlsContainer video, ' +
        '[data-testid="ted-player"] video, .video-js video, .plyr video',
    );
    if (knownPlayerVideo) return knownPlayerVideo;
    return pickBestScoredVideo(doc, 260, 150, true);
  }

  findPlayerContainer(_doc: Document, video: HTMLVideoElement): HTMLElement | null {
    return video.closest<HTMLElement>(CONTAINER_SELECTORS) ?? video.parentElement;
  }

  findControlBarSlot(_doc: Document, container: HTMLElement): HTMLElement | null {
    const root = container.closest<HTMLElement>('.player, .video-js, .plyr') ?? container;
    return root.querySelector<HTMLElement>(CONTROL_BAR_SELECTORS);
  }

  findNativeCaptionElements(_doc: Document, container: HTMLElement): HTMLElement[] {
    const root = container.closest<HTMLElement>('.player, .video-js, .plyr') ?? container;
    return Array.from(root.querySelectorAll<HTMLElement>(NATIVE_CAPTION_SELECTORS));
  }

  isControlBarVisible(_doc: Document, container: HTMLElement): boolean {
    const root = container.closest<HTMLElement>('.player, .video-js, .plyr') ?? container;
    if (
      root.classList.contains('vjs-user-inactive') ||
      root.classList.contains('plyr--hide-controls')
    ) {
      return false;
    }
    const bar = root.querySelector<HTMLElement>(CONTROL_BAR_SELECTORS);
    if (!bar) {
      const video = container.querySelector('video');
      return Boolean(video?.controls);
    }
    const style = bar.ownerDocument.defaultView?.getComputedStyle(bar);
    return !(
      style &&
      (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
    );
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

  observeSpaNavigation(win: Window, cb: (href: string, prevHref: string) => void): () => void {
    return observeGenericUrlChanges(win, cb);
  }

  readTextTracks(video: HTMLVideoElement): DiscoveredTextTrack[] {
    return readLoadedTextTracks(video);
  }

  extractNativeTrackInfos(video: HTMLVideoElement): NativeCaptionTrackInfo[] {
    return extractDomTextTrackInfos(video);
  }
}
