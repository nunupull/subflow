import { parseYoutubePlayerResponse } from '@/core/parsers/youtube-player';
import { buildVideoKey } from '@/shared/constants';
import type { VideoContext } from '@/shared/types';

const YT_PLAYER_MARKERS = [
  'var ytInitialPlayerResponse =',
  'window["ytInitialPlayerResponse"] =',
  "window['ytInitialPlayerResponse'] =",
  'ytInitialPlayerResponse =',
] as const;

function isHostOrSubdomain(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`);
}

function cleanYouTubeTabTitle(rawTitle?: string): string {
  if (!rawTitle) return 'YouTube Video';
  const cleaned = rawTitle
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*-\s*YouTube(?:\s+Music)?\s*$/i, '')
    .trim();
  return cleaned || 'YouTube Video';
}

function cleanBilibiliTabTitle(rawTitle?: string): string {
  if (!rawTitle) return 'Bilibili Video';
  const cleaned = rawTitle.replace(/_(?:哔哩哔哩|bilibili).*$/i, '').trim();
  return cleaned || 'Bilibili Video';
}

/**
 * 从标签页 URL 与标题推导最小可用的 VideoContext，用于在内容脚本尚未就绪、
 * 刚重载扩展或 SPA 路由竞态期间防止 Popup/后台误判为「未检测到视频」。
 */
export function deriveVideoContextFromTabUrl(
  rawUrl?: string,
  rawTitle?: string,
): VideoContext | undefined {
  if (!rawUrl) return undefined;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined;
  }

  const host = url.hostname.toLowerCase();

  if (
    isHostOrSubdomain(host, 'youtube.com') ||
    isHostOrSubdomain(host, 'youtube-nocookie.com')
  ) {
    let videoId = '';
    let isLive = false;
    const vParam = url.searchParams.get('v')?.trim();
    if (vParam) {
      videoId = vParam;
    } else {
      const shortsMatch = url.pathname.match(/\/shorts\/([^/?#]+)/);
      const liveMatch = url.pathname.match(/\/live\/([^/?#]+)/);
      const embedMatch = url.pathname.match(/\/embed\/([^/?#]+)/);
      if (shortsMatch?.[1]) {
        videoId = shortsMatch[1].trim();
      } else if (liveMatch?.[1]) {
        videoId = liveMatch[1].trim();
        isLive = true;
      } else if (embedMatch?.[1]) {
        videoId = embedMatch[1].trim();
      }
    }

    if (!videoId) return undefined;
    return {
      videoKey: buildVideoKey('youtube', videoId, 'main'),
      platform: 'youtube',
      videoId,
      partId: 'main',
      url: url.href,
      title: cleanYouTubeTabTitle(rawTitle),
      hasNativeSubtitles: false,
      nativeTracks: [],
      isLive,
      isFullscreen: false,
    };
  }

  if (isHostOrSubdomain(host, 'bilibili.com')) {
    const bvMatch = url.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
    const avMatch = url.pathname.match(/\/video\/(av\d+)/i);
    const rawId = bvMatch?.[1] ?? avMatch?.[1]?.toLowerCase();
    if (!rawId) return undefined;

    const pRaw = Number.parseInt(url.searchParams.get('p') || '', 10);
    const partId = Number.isFinite(pRaw) && pRaw > 1 ? `p${pRaw}` : 'main';
    return {
      videoKey: buildVideoKey('bilibili', rawId, partId),
      platform: 'bilibili',
      videoId: rawId,
      partId,
      url: url.href,
      title: cleanBilibiliTabTitle(rawTitle),
      hasNativeSubtitles: false,
      nativeTracks: [],
      isLive: false,
      isFullscreen: false,
    };
  }

  return undefined;
}

/**
 * 判断既有 session.videoKey 是否已对应 URL 推导出的同一视频，
 * 避免把 B 站已解析出具体 cid 或 p1 的会话误重置为占位 partId。
 */
export function isSameTabVideoContext(
  existingKey: string | undefined,
  urlCtx: VideoContext,
): boolean {
  if (!existingKey) return false;
  if (existingKey === urlCtx.videoKey) return true;
  if (urlCtx.platform === 'bilibili') {
    const parts = existingKey.split(':');
    if (
      parts.length >= 3 &&
      parts[0] === 'bilibili' &&
      parts[1]?.toLowerCase() === urlCtx.videoId.toLowerCase()
    ) {
      const existingPart = parts[2] ?? '';
      if (urlCtx.partId === 'main' && (existingPart === 'p1' || /^\d+$/.test(existingPart))) {
        return true;
      }
    }
  }
  return false;
}

/** 判断标签页 URL 是否属于扩展重启/更新后需要自动补注内容脚本的视频站点 */
export function isAutoInjectableVideoTabUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost') {
    return true;
  }
  return (
    isHostOrSubdomain(host, 'youtube.com') ||
    isHostOrSubdomain(host, 'youtube-nocookie.com') ||
    isHostOrSubdomain(host, 'bilibili.com') ||
    isHostOrSubdomain(host, 'x.com') ||
    isHostOrSubdomain(host, 'twitter.com')
  );
}

function extractBalancedJsonObject(source: string, startBraceIndex: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startBraceIndex; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startBraceIndex, i + 1);
      }
    }
  }
  return undefined;
}

export function extractYoutubePlayerResponseFromHtml(html: string): unknown | undefined {
  for (const marker of YT_PLAYER_MARKERS) {
    let searchFrom = 0;
    while (searchFrom < html.length) {
      const idx = html.indexOf(marker, searchFrom);
      if (idx === -1) break;
      const braceIdx = html.indexOf('{', idx + marker.length);
      if (braceIdx === -1 || braceIdx - (idx + marker.length) > 64) {
        searchFrom = idx + marker.length;
        continue;
      }
      const jsonSlice = extractBalancedJsonObject(html, braceIdx);
      if (jsonSlice) {
        try {
          return JSON.parse(jsonSlice) as unknown;
        } catch {
          // 继续尝试下一个候选位置
        }
      }
      searchFrom = braceIdx + 1;
    }
  }
  return undefined;
}

/**
 * 当页面 DOM / MAIN bridge 尚未回传 YouTube 字幕轨时，从 watch 页 HTML 兜底解析
 * ytInitialPlayerResponse 并补全标题、时长、原声语言与原生字幕轨列表。
 */
export async function fetchYoutubeCaptionContextFallback(
  ctx: VideoContext,
  timeoutMs = 1800,
  fetchImpl: typeof fetch = fetch,
): Promise<VideoContext> {
  if (ctx.platform !== 'youtube' || !ctx.videoId || ctx.hasNativeSubtitles) {
    return ctx;
  }
  try {
    const parsedUrl = new URL(ctx.url);
    const host = parsedUrl.hostname.toLowerCase();
    if (
      !isHostOrSubdomain(host, 'youtube.com') &&
      !isHostOrSubdomain(host, 'youtube-nocookie.com')
    ) {
      return ctx;
    }
  } catch {
    return ctx;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(ctx.videoId)}`;
    const res = await fetchImpl(watchUrl, {
      credentials: 'include',
      headers: { Accept: 'text/html' },
      signal: controller.signal,
    });
    if (!res.ok) return ctx;
    const html = await res.text();
    const rawResponse = extractYoutubePlayerResponseFromHtml(html);
    if (!rawResponse) return ctx;

    const info = parseYoutubePlayerResponse(rawResponse);
    if (info.videoId && info.videoId !== ctx.videoId) {
      return ctx;
    }

    const nextTracks = info.captionTracks.length > 0 ? info.captionTracks : ctx.nativeTracks;
    return {
      ...ctx,
      title: info.title || ctx.title,
      description: info.description ?? ctx.description,
      channelName: info.channelName ?? ctx.channelName,
      durationMs: info.durationMs ?? ctx.durationMs,
      isLive: info.isLive || ctx.isLive,
      defaultAudioLanguage: info.defaultAudioLanguage ?? ctx.defaultAudioLanguage,
      nativeTracks: nextTracks,
      hasNativeSubtitles: nextTracks.length > 0 || ctx.hasNativeSubtitles,
    };
  } catch {
    return ctx;
  } finally {
    clearTimeout(timer);
  }
}
