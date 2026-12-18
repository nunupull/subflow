import { buildVideoKey } from '@/shared/constants';
import type { NativeCaptionTrackInfo, VideoContext } from '@/shared/types';
import {
  applyNativeCaptionVisibility,
  extractDomTextTrackInfos,
  hasVideoMediaSource,
  isVideoInPictureInPicture,
  measureVideoDimensions,
  observeGenericUrlChanges,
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

export type XPlayerVariant = 'compact-feed' | 'detail';

export function detectXPlayerVariant(doc: Document, container: HTMLElement): XPlayerVariant {
  const video = container.querySelector('video');
  if (video) {
    const { width } = measureVideoDimensions(doc, video);
    if (width > 0 && width < 460) {
      return 'compact-feed';
    }
    if (width >= 460) {
      return 'detail';
    }
  }
  const rect = container.getBoundingClientRect();
  if (rect.width > 0 && rect.width < 460) {
    return 'compact-feed';
  }
  if (container.dataset.subflowXVariant === 'compact-feed') {
    return 'compact-feed';
  }
  return 'detail';
}

function extractTweetStatusId(url: URL, video: HTMLVideoElement | null, doc: Document): string {
  if (video) {
    const explicit =
      video.dataset.videoId ||
      video.closest<HTMLElement>('[data-subflow-video-id]')?.dataset.subflowVideoId ||
      video.closest<HTMLElement>('[data-tweet-id]')?.dataset.tweetId;
    if (explicit && explicit.trim()) return explicit.trim();

    const article = video.closest('article');
    if (article) {
      const statusLink = article.querySelector<HTMLAnchorElement>('a[href*="/status/"]');
      const href = statusLink?.getAttribute('href') || '';
      const linkMatch = href.match(/\/status\/(\d+)/);
      if (linkMatch?.[1]) return linkMatch[1];
    }
  }

  const urlStatusMatch = url.pathname.match(/\/status\/(\d+)/);
  if (urlStatusMatch?.[1]) return urlStatusMatch[1];

  const broadcastMatch = url.pathname.match(/\/i\/broadcasts\/([^/?#]+)/);
  if (broadcastMatch?.[1]) return `broadcast_${broadcastMatch[1]}`;

  const mockId = doc.documentElement.dataset.subflowMockVideoId;
  if (mockId && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
    return mockId;
  }

  const src = video?.currentSrc || video?.getAttribute('src') || '';
  return `x_${hashShort(`${url.pathname}|${src.startsWith('blob:') ? '' : src}`)}`;
}

function readXTitle(doc: Document, video: HTMLVideoElement | null): string {
  const article = video?.closest('article') ?? doc.querySelector('article');
  const tweetText = article
    ?.querySelector<HTMLElement>('[data-testid="tweetText"]')
    ?.textContent?.trim();
  if (tweetText) {
    return tweetText.length > 80 ? `${tweetText.slice(0, 77)}...` : tweetText;
  }
  const cleaned = doc.title.replace(/\s*(?:\/\s*X|on X|\/\s*Twitter)\s*$/i, '').trim();
  return cleaned || 'X Video';
}

export class XTwitterAdapter implements PlayerAdapter {
  readonly platform = 'x' as const;

  getVideoContext(doc: Document, url: URL): VideoContext | null {
    const video = this.findVideoElement(doc);
    if (!video) return null;

    const videoId = extractTweetStatusId(url, video, doc);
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
      videoKey: buildVideoKey('x', videoId, 'main'),
      platform: 'x',
      videoId,
      partId: 'main',
      url: url.href,
      title: readXTitle(doc, video),
      durationMs,
      hasNativeSubtitles: nativeTracks.length > 0,
      nativeTracks,
      isLive: video.duration === Infinity || url.pathname.includes('/i/broadcasts/'),
      isFullscreen: Boolean(fsEl),
    };
  }

  findVideoElement(doc: Document): HTMLVideoElement | null {
    const scopedVideos = Array.from(
      doc.querySelectorAll<HTMLVideoElement>(
        '[data-testid="videoPlayer"] video, [data-testid="videoComponent"] video',
      ),
    );
    const candidates =
      scopedVideos.length > 0 ? scopedVideos : Array.from(doc.querySelectorAll<HTMLVideoElement>('video'));

    let best: HTMLVideoElement | null = null;
    let bestScore = -1;

    for (const video of candidates) {
      const metrics = measureVideoDimensions(doc, video);
      // Filter tiny avatar / emoji / GIF micro-videos while allowing 380x214 feed cards
      if (metrics.width < 180 || metrics.height < 100) continue;
      if (!hasVideoMediaSource(video) && scopedVideos.length === 0) continue;

      const isPlaying = !video.paused && !video.ended;
      const isPip = isVideoInPictureInPicture(doc, video);
      const isDetailSize = metrics.width >= 460;

      let score = metrics.visibleArea > 0 ? metrics.visibleArea : metrics.area * 0.4;
      if (isPip) score += 20_000_000;
      if (isPlaying) score += 10_000_000;
      if (isDetailSize) score += 250_000;
      if (!video.muted) score += 100_000;

      if (score > bestScore) {
        bestScore = score;
        best = video;
      }
    }

    return best;
  }

  findPlayerContainer(_doc: Document, video: HTMLVideoElement): HTMLElement | null {
    return (
      video.closest<HTMLElement>('[data-testid="videoPlayer"]') ??
      video.closest<HTMLElement>('[data-testid="videoComponent"]') ??
      video.parentElement
    );
  }

  findControlBarSlot(_doc: Document, container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>('[data-subflow-control-slot], [data-testid="videoControls"]');
  }

  findNativeCaptionElements(_doc: Document, container: HTMLElement): HTMLElement[] {
    const nodes = container.querySelectorAll<HTMLElement>(
      '[data-testid="captions"], [data-testid="videoCaptions"], [data-subflow-native-captions], .vjs-text-track-display',
    );
    return Array.from(nodes);
  }

  isControlBarVisible(_doc: Document, container: HTMLElement): boolean {
    const ctrl = container.querySelector<HTMLElement>(
      '[data-testid="videoControls"], [role="slider"]',
    );
    if (!ctrl) return false;
    const style = ctrl.ownerDocument.defaultView?.getComputedStyle(ctrl);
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
