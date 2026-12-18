import { BilibiliAdapter } from './bilibili';
import { GenericHtml5Adapter } from './generic-html5';
import { MoocVimeoAdapter } from './mooc-vimeo';
import type { PlayerAdapter } from './types';
import { XTwitterAdapter } from './x-twitter';
import { YouTubeAdapter } from './youtube';

export type { DiscoveredTextTrack, PlayerAdapter, VideoBoxMetrics } from './types';
export { isVideoInPictureInPicture } from './types';
export { BilibiliAdapter } from './bilibili';
export { GenericHtml5Adapter } from './generic-html5';
export { MoocVimeoAdapter } from './mooc-vimeo';
export { XTwitterAdapter, detectXPlayerVariant, type XPlayerVariant } from './x-twitter';
export { YouTubeAdapter } from './youtube';

const youtubeAdapter = new YouTubeAdapter();
const bilibiliAdapter = new BilibiliAdapter();
const xTwitterAdapter = new XTwitterAdapter();
const moocAdapter = new MoocVimeoAdapter('mooc');
const vimeoAdapter = new MoocVimeoAdapter('vimeo');
const genericAdapter = new GenericHtml5Adapter();

function isHostOrSubdomain(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`);
}

export function resolveAdapter(url: URL, doc: Document): PlayerAdapter | null {
  const host = url.hostname.toLowerCase();

  // E2E 钩子：仅限 127.0.0.1 / localhost 通过 dataset 指定模拟平台，不影响生产域名
  if (host === '127.0.0.1' || host === 'localhost') {
    const mockPlatform = doc.documentElement.dataset.subflowMockPlatform?.toLowerCase();
    if (mockPlatform === 'youtube') return youtubeAdapter;
    if (mockPlatform === 'bilibili') return bilibiliAdapter;
    if (mockPlatform === 'x' || mockPlatform === 'twitter') return xTwitterAdapter;
    if (mockPlatform === 'vimeo') return vimeoAdapter;
    if (
      mockPlatform === 'coursera' ||
      mockPlatform === 'udemy' ||
      mockPlatform === 'ted' ||
      mockPlatform === 'mooc'
    ) {
      return moocAdapter;
    }
  }

  if (
    isHostOrSubdomain(host, 'youtube.com') ||
    isHostOrSubdomain(host, 'youtube-nocookie.com')
  ) {
    return youtubeAdapter;
  }

  if (isHostOrSubdomain(host, 'bilibili.com') && host !== 'live.bilibili.com') {
    return bilibiliAdapter;
  }
  if (host === 'live.bilibili.com') {
    return bilibiliAdapter;
  }

  if (isHostOrSubdomain(host, 'x.com') || isHostOrSubdomain(host, 'twitter.com')) {
    return xTwitterAdapter;
  }

  if (isHostOrSubdomain(host, 'vimeo.com')) {
    return vimeoAdapter;
  }

  if (
    isHostOrSubdomain(host, 'coursera.org') ||
    isHostOrSubdomain(host, 'udemy.com') ||
    isHostOrSubdomain(host, 'ted.com')
  ) {
    return moocAdapter;
  }

  if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'file:') {
    return genericAdapter.findVideoElement(doc) ? genericAdapter : null;
  }

  return null;
}
