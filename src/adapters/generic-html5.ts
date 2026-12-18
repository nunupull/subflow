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

export class GenericHtml5Adapter implements PlayerAdapter {
  readonly platform = 'web' as const;

  getVideoContext(doc: Document, url: URL): VideoContext | null {
    const video = this.findVideoElement(doc);
    if (!video) return null;

    const mediaSrc = video.currentSrc || video.src || video.getAttribute('src') || '';
    const videoId =
      doc.documentElement.dataset.subflowMockVideoId ||
      hashShort(`${url.origin}${url.pathname}|${mediaSrc.startsWith('blob:') ? '' : mediaSrc}`);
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
      videoKey: buildVideoKey(url.protocol === 'file:' ? 'local' : 'web', videoId, 'main'),
      platform: url.protocol === 'file:' ? 'local' : 'web',
      videoId,
      partId: 'main',
      url: url.href,
      title: doc.title.trim() || url.hostname || 'HTML5 Video',
      durationMs,
      hasNativeSubtitles: nativeTracks.length > 0,
      nativeTracks,
      isLive: video.duration === Infinity,
      isFullscreen: Boolean(fsEl),
    };
  }

  /**
   * 多视频页面按可见面积 + 播放态 + 画中画态动态评分选择主视频，
   * 同时过滤 < 300x180 的小视频以及文章/着陆页的静音循环背景氛围 <video>。
   */
  findVideoElement(doc: Document): HTMLVideoElement | null {
    return pickBestScoredVideo(doc, 300, 180, true, { excludeAmbient: true });
  }

  findPlayerContainer(_doc: Document, video: HTMLVideoElement): HTMLElement | null {
    const parent = video.parentElement;
    if (!parent || parent === video.ownerDocument.body || parent === video.ownerDocument.documentElement) {
      return video.ownerDocument.body;
    }
    return parent;
  }

  findControlBarSlot(_doc: Document, container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>('[data-subflow-control-slot], .vjs-control-bar');
  }

  findNativeCaptionElements(_doc: Document, container: HTMLElement): HTMLElement[] {
    return Array.from(
      container.querySelectorAll<HTMLElement>('.vjs-text-track-display, .plyr__captions'),
    );
  }

  isControlBarVisible(_doc: Document, container: HTMLElement): boolean {
    const video = container.querySelector('video');
    if (video && video.controls) {
      return true;
    }
    const bar = container.querySelector<HTMLElement>('.vjs-control-bar, .plyr__controls');
    if (!bar) return false;
    const style = bar.ownerDocument.defaultView?.getComputedStyle(bar);
    return !(style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0'));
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
