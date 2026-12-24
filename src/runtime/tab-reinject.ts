import type { VideoContext } from '@/shared/types';
import {
  deriveVideoContextFromTabUrl,
  fetchYoutubeCaptionContextFallback,
  isAutoInjectableVideoTabUrl,
  isSameTabVideoContext,
} from './tab-url-context';

const OPEN_VIDEO_TAB_PATTERNS = [
  'https://*.youtube.com/*',
  'https://*.youtube-nocookie.com/*',
  'https://*.bilibili.com/*',
  'https://x.com/*',
  'https://*.x.com/*',
  'https://twitter.com/*',
  'https://*.twitter.com/*',
];

const inFlightReinjections = new Map<number, Promise<boolean>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendTabMessageWithTimeout<T>(
  tabId: number,
  message: unknown,
  timeoutMs: number,
  options?: chrome.tabs.MessageSendOptions,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    try {
      const promise = options
        ? (chrome.tabs.sendMessage(tabId, message, options) as Promise<T | undefined>)
        : (chrome.tabs.sendMessage(tabId, message) as Promise<T | undefined>);
      Promise.resolve(promise)
        .then((res) => finish(res))
        .catch(() => finish(undefined));
    } catch {
      finish(undefined);
    }
  });
}

export async function pingTabContentScript(tabId: number, timeoutMs = 300): Promise<boolean> {
  const res = await sendTabMessageWithTimeout<{ alive?: unknown }>(
    tabId,
    { type: 'SUBFLOW_CONTENT_PING' },
    timeoutMs,
    { frameId: 0 },
  );
  return Boolean(res && typeof res === 'object' && res.alive === true);
}

/**
 * 确认目标标签页 frame 0 的 SubFlow 内容脚本存活；若已因扩展更新/重载失效，
 * 按需补注 MAIN world 桥接脚本与 ISOLATED 播放器入口并短暂等待挂载就绪。
 */
export async function ensureTabContentScripts(
  tabId: number,
  tabUrl?: string,
): Promise<boolean> {
  if (typeof tabId !== 'number' || tabId < 0) return false;
  const existing = inFlightReinjections.get(tabId);
  if (existing) return existing;

  const task = (async (): Promise<boolean> => {
    if (await pingTabContentScript(tabId, 300)) {
      return true;
    }

    let resolvedUrl = tabUrl;
    if (!resolvedUrl) {
      try {
        const tab = await chrome.tabs.get(tabId);
        resolvedUrl = tab?.url;
      } catch {
        return false;
      }
    }

    if (!isAutoInjectableVideoTabUrl(resolvedUrl)) {
      return false;
    }
    if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript) {
      return false;
    }

    try {
      await chrome.scripting
        .executeScript({
          target: { tabId, frameIds: [0] },
          files: ['content-scripts/main-bridge.js'],
          world: 'MAIN',
        })
        .catch(() => {});

      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ['content-scripts/player.js'],
      });
      await sleep(180);
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    inFlightReinjections.delete(tabId);
  });

  inFlightReinjections.set(tabId, task);
  return task;
}

/** 扩展安装/更新或 Service Worker 启动后，为已打开的主流视频标签页自愈补注脚本 */
export async function reinjectOpenVideoTabs(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query || !chrome.scripting?.executeScript) {
    return;
  }
  try {
    const tabs = await chrome.tabs.query({ url: OPEN_VIDEO_TAB_PATTERNS });
    await Promise.all(
      tabs.map((tab) => {
        if (typeof tab.id !== 'number' || tab.discarded || tab.status === 'unloaded') {
          return Promise.resolve();
        }
        return ensureTabContentScripts(tab.id, tab.url).then(() => undefined);
      }),
    );
  } catch {
    // 忽略标签页查询或受限页面异常
  }
}

/**
 * 探测标签页的视频与原生字幕上下文：
 * 1) 优先自愈失活的内容脚本并定向探测 frame 0（避免子 iframe 抢答）
 * 2) 若 frame 0 无结果则回退全帧探测（兼容站外嵌入播放器 iframe）
 * 3) 若 DOM 尚未水合但 tab.url 已是明确视频页，回退 URL 推导并补拉 YouTube watch HTML 字幕轨
 */
export async function probeTabVideoContext(
  tabId: number,
  videoKey?: string,
): Promise<VideoContext | undefined> {
  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    tab = undefined;
  }

  const urlCtx = deriveVideoContextFromTabUrl(tab?.url, tab?.title);
  if (tab?.url && isAutoInjectableVideoTabUrl(tab.url)) {
    await ensureTabContentScripts(tabId, tab.url);
  }

  const targetKey = urlCtx
    ? isSameTabVideoContext(videoKey, urlCtx)
      ? videoKey
      : urlCtx.videoKey
    : videoKey;

  const payload = {
    type: 'PROBE_NATIVE_SUBTITLES',
    ...(targetKey ? { videoKey: targetKey } : {}),
  };

  const frameZeroRes = await sendTabMessageWithTimeout<{ context?: VideoContext }>(
    tabId,
    payload,
    1100,
    { frameId: 0 },
  );
  let probed =
    frameZeroRes && typeof frameZeroRes === 'object' && frameZeroRes.context?.videoKey
      ? frameZeroRes.context
      : undefined;

  if (probed && urlCtx && !isSameTabVideoContext(probed.videoKey, urlCtx)) {
    probed = undefined;
  }

  if (!probed) {
    const allFramesRes = await sendTabMessageWithTimeout<{ context?: VideoContext }>(
      tabId,
      payload,
      700,
    );
    const candidate =
      allFramesRes && typeof allFramesRes === 'object' && allFramesRes.context?.videoKey
        ? allFramesRes.context
        : undefined;
    if (candidate && (!urlCtx || isSameTabVideoContext(candidate.videoKey, urlCtx))) {
      probed = candidate;
    }
  }

  if (probed) {
    if (probed.platform === 'youtube' && !probed.hasNativeSubtitles) {
      return fetchYoutubeCaptionContextFallback(probed);
    }
    return probed;
  }

  if (urlCtx) {
    return fetchYoutubeCaptionContextFallback(urlCtx);
  }

  return undefined;
}
