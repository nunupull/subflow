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

function readDomCid(doc: Document): string | undefined {
  return (
    doc.querySelector<HTMLElement>('.bpx-player-container')?.dataset.cid ||
    doc.documentElement.dataset.subflowBiliCid ||
    doc.documentElement.dataset.subflowMockCid ||
    undefined
  );
}

function parseBilibiliIds(url: URL, doc: Document): { videoId: string; partId: string } | null {
  const domCid = readDomCid(doc);

  const bvMatch = url.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
  if (bvMatch?.[1]) {
    const p = url.searchParams.get('p') || '1';
    return {
      videoId: bvMatch[1],
      partId: domCid ? domCid : `p${p}`,
    };
  }

  const avMatch = url.pathname.match(/\/video\/(av\d+)/i);
  if (avMatch?.[1]) {
    const p = url.searchParams.get('p') || '1';
    return { videoId: avMatch[1].toLowerCase(), partId: domCid || `p${p}` };
  }

  const epMatch = url.pathname.match(/\/bangumi\/play\/((?:ep|ss)\d+)/i);
  if (epMatch?.[1]) {
    return {
      videoId: epMatch[1].toLowerCase(),
      partId: domCid || 'main',
    };
  }

  const festivalMatch = url.pathname.match(/\/festival\/([^/?#]+)/i);
  if (festivalMatch?.[1]) {
    const queryBvid = url.searchParams.get('bvid');
    const domBvid =
      doc.querySelector<HTMLElement>('.bpx-player-container')?.dataset.bvid ||
      doc.documentElement.dataset.subflowBiliBvid;
    const queryCid = url.searchParams.get('cid');
    const p = url.searchParams.get('p');
    const videoId =
      (queryBvid && /^BV[0-9A-Za-z]+$/i.test(queryBvid) ? queryBvid : undefined) ||
      domBvid ||
      `festival_${festivalMatch[1]}`;
    const partId = domCid || queryCid || (p ? `p${p}` : 'main');
    return { videoId, partId };
  }

  const listBvid = url.searchParams.get('bvid');
  if (listBvid && /^BV[0-9A-Za-z]+$/i.test(listBvid)) {
    const p = url.searchParams.get('p') || '1';
    const queryCid = url.searchParams.get('cid');
    return { videoId: listBvid, partId: domCid || queryCid || `p${p}` };
  }

  // 支持 player.bilibili.com/player.html?aid=...&cid=... 嵌入播放器
  const queryAid = url.searchParams.get('aid');
  if (queryAid && /^\d+$/.test(queryAid)) {
    const p = url.searchParams.get('p') || '1';
    const queryCid = url.searchParams.get('cid');
    return { videoId: `av${queryAid}`, partId: domCid || queryCid || `p${p}` };
  }

  const mockId = doc.documentElement.dataset.subflowMockVideoId;
  if (mockId && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
    const p = url.searchParams.get('p') || '1';
    const mockCid = doc.documentElement.dataset.subflowMockCid || `p${p}`;
    return { videoId: mockId, partId: mockCid };
  }

  return null;
}

function readBilibiliTitle(doc: Document): string {
  const selectors = [
    'h1.video-title',
    '.video-info-title h1',
    '.mediainfo_mediaTitle__Zyiqh',
    'a.media-title',
    '.festival-video-title',
    '.bpx-player-top-issue-title',
    'h1[title]',
  ];
  for (const sel of selectors) {
    const text = doc.querySelector(sel)?.textContent?.trim();
    if (text) return text;
  }
  return doc.title.replace(/_哔哩哔哩_bilibili\s*$/i, '').trim() || 'Bilibili Video';
}

export class BilibiliAdapter implements PlayerAdapter {
  readonly platform = 'bilibili' as const;

  getVideoContext(doc: Document, url: URL): VideoContext | null {
    const parsed = parseBilibiliIds(url, doc);
    if (!parsed) return null;

    const video = this.findVideoElement(doc);
    const durationMs =
      video && Number.isFinite(video.duration) && video.duration > 0
        ? Math.round(video.duration * 1000)
        : undefined;
    const nativeTracks = video ? extractDomTextTrackInfos(video) : [];
    const fsEl =
      doc.fullscreenElement ??
      (doc as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
      null;

    return {
      videoKey: buildVideoKey('bilibili', parsed.videoId, parsed.partId),
      platform: 'bilibili',
      videoId: parsed.videoId,
      partId: parsed.partId,
      url: url.href,
      title: readBilibiliTitle(doc),
      durationMs,
      hasNativeSubtitles: nativeTracks.length > 0,
      nativeTracks,
      isLive: url.hostname === 'live.bilibili.com',
      isFullscreen: Boolean(fsEl),
    };
  }

  findVideoElement(doc: Document): HTMLVideoElement | null {
    const bpxVideo = doc.querySelector<HTMLVideoElement>(
      '.bpx-player-video-wrap video, .bpx-player-video-area video, #bilibili-player video, #bilibiliPlayer video',
    );
    if (bpxVideo) return bpxVideo;
    return pickLargestVideo(doc, 240, 140);
  }

  findPlayerContainer(doc: Document, video: HTMLVideoElement): HTMLElement | null {
    return (
      video.closest<HTMLElement>('.bpx-player-video-area') ??
      video.closest<HTMLElement>('.bpx-player-container') ??
      doc.querySelector<HTMLElement>('.bpx-player-video-area, .bpx-player-container, #bilibili-player') ??
      video.parentElement
    );
  }

  findControlBarSlot(doc: Document, container: HTMLElement): HTMLElement | null {
    const root = container.closest<HTMLElement>('.bpx-player-container') ?? container;
    return (
      root.querySelector<HTMLElement>('.bpx-player-control-bottom-right') ??
      doc.querySelector<HTMLElement>('.bpx-player-control-bottom-right')
    );
  }

  findNativeCaptionElements(doc: Document, container: HTMLElement): HTMLElement[] {
    const root = container.closest<HTMLElement>('.bpx-player-container') ?? container;
    const nodes = root.querySelectorAll<HTMLElement>(
      '.bpx-player-subtitle-wrap, .bpx-player-subtitle-panel-wrap, .bilibili-player-video-subtitle',
    );
    if (nodes.length > 0) return Array.from(nodes);
    return Array.from(doc.querySelectorAll<HTMLElement>('.bpx-player-subtitle-wrap'));
  }

  isControlBarVisible(doc: Document, container: HTMLElement): boolean {
    const root = container.closest<HTMLElement>('.bpx-player-container') ?? container;
    if (root.classList.contains('bpx-state-no-cursor')) return false;
    const ctrl =
      root.querySelector<HTMLElement>('.bpx-player-control-wrap') ??
      root.querySelector<HTMLElement>('.bpx-player-control-bottom') ??
      doc.querySelector<HTMLElement>('.bpx-player-control-bottom');
    if (!ctrl) return false;
    if (ctrl.classList.contains('bpx-state-control-hide')) return false;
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
}
