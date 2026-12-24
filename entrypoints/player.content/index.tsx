import React from 'react';
import ReactDOM from 'react-dom/client';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import type { ShadowRootContentScriptUi } from 'wxt/utils/content-script-ui/shadow-root';
import { resolveAdapter, type PlayerAdapter } from '@/adapters';
import { PlayerApp } from '@/components/player/PlayerApp';
import { isExtensionContextValid, sendBgMessage } from '@/components/player/runtime';
import type { VideoContext } from '@/shared/types';
import './style.css';

interface MountedSession {
  adapter: PlayerAdapter;
  video: HTMLVideoElement;
  playerContainer: HTMLElement;
  videoKey: string;
  overlayUi: ShadowRootContentScriptUi<ReactDOM.Root>;
  sidebarUi: ShadowRootContentScriptUi<HTMLElement>;
  controlHost: HTMLSpanElement | null;
  controlPortalEl: HTMLDivElement | null;
  savedPosition: string | null;
  render: (context: VideoContext, controlPortalEl: HTMLDivElement | null) => void;
  dispose: () => void;
}

function isKnownVideoHost(url: URL, doc: Document): boolean {
  const host = url.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost') {
    return Boolean(doc.documentElement.dataset.subflowMockPlatform);
  }
  return (
    host.includes('youtube.com') ||
    host.includes('youtube-nocookie.com') ||
    host.includes('bilibili.com') ||
    host === 'x.com' ||
    host.endsWith('.x.com') ||
    host.includes('twitter.com') ||
    host.includes('vimeo.com') ||
    host.includes('coursera.org') ||
    host.includes('udemy.com') ||
    host.includes('ted.com')
  );
}

function createControlBarPortal(slot: HTMLElement): {
  host: HTMLSpanElement;
  portalEl: HTMLDivElement;
} {
  const existing = slot.querySelector('[data-subflow-host="control-btn"]');
  if (existing) existing.remove();

  const host = document.createElement('span');
  host.setAttribute('data-subflow-host', 'control-btn');
  host.style.display = 'inline-flex';
  host.style.alignItems = 'center';
  host.style.justifyContent = 'center';
  host.style.height = '100%';
  host.style.verticalAlign = 'top';
  host.style.pointerEvents = 'auto';
  host.style.flexShrink = '0';

  const shadow = host.attachShadow({ mode: 'open' });
  const portalEl = document.createElement('div');
  portalEl.style.display = 'inline-flex';
  portalEl.style.alignItems = 'center';
  portalEl.style.justifyContent = 'center';
  portalEl.style.height = '100%';
  shadow.append(portalEl);

  slot.prepend(host);
  return { host, portalEl };
}

function removeStaleHosts(root: ParentNode): void {
  const stale = root.querySelectorAll('[data-subflow-host]');
  stale.forEach((el) => el.remove());
}

interface SubflowPlayerGlobal {
  isAlive: () => boolean;
  rescan: () => void;
  dispose: () => void;
}

const PLAYER_GLOBAL_KEY = '__subflowPlayerInstance__';
const SPA_RESCAN_DELAYS_MS = [80, 350, 950, 2200] as const;
const KNOWN_HOST_RESCAN_DELAYS_MS = [300, 1000, 2200] as const;

function getPlayerGlobal(): SubflowPlayerGlobal | undefined {
  return (window as unknown as Record<string, unknown>)[PLAYER_GLOBAL_KEY] as
    | SubflowPlayerGlobal
    | undefined;
}

function setPlayerGlobal(instance: SubflowPlayerGlobal | undefined): void {
  const winRecord = window as unknown as Record<string, unknown>;
  if (instance) {
    winRecord[PLAYER_GLOBAL_KEY] = instance;
  } else {
    delete winRecord[PLAYER_GLOBAL_KEY];
  }
}

export default defineContentScript({
  matches: ['https://*/*', 'http://*/*'],
  allFrames: true,
  runAt: 'document_idle',
  cssInjectionMode: 'ui',
  async main(ctx) {
    if (!isExtensionContextValid()) return;

    const existingInstance = getPlayerGlobal();
    if (existingInstance) {
      let alive = false;
      try {
        alive = existingInstance.isAlive();
      } catch {
        alive = false;
      }
      if (alive) {
        try {
          existingInstance.rescan();
        } catch {
          // 忽略既有实例重扫异常
        }
        return;
      }
      try {
        existingInstance.dispose();
      } catch {
        // 扩展重载后旧实例清理容错
      }
      removeStaleHosts(document);
    }

    let session: MountedSession | null = null;
    let spaUnsub: (() => void) | null = null;
    let spaPlatform: string | null = null;
    let rescanTimer = 0;
    const stagedTimers = new Set<number>();
    let mounting = false;
    let pendingRescanAfterMount = false;
    let fullWatchersAttached = false;

    const clearStagedRescans = () => {
      for (const timer of stagedTimers) {
        window.clearTimeout(timer);
      }
      stagedTimers.clear();
    };

    const cleanupSession = (notifyStop: boolean) => {
      const current = session;
      session = null;
      if (!current) return;
      if (notifyStop && current.videoKey) {
        void sendBgMessage({ type: 'STOP_AI_SUBTITLE', videoKey: current.videoKey });
        void sendBgMessage({ type: 'SET_CAPTURE_READY_BADGE', ready: false });
      }
      current.dispose();
    };

    const ensureSpaObserver = (adapter: PlayerAdapter | null) => {
      const nextPlatform = adapter?.platform ?? null;
      if (nextPlatform === spaPlatform) return;
      spaUnsub?.();
      spaUnsub = null;
      spaPlatform = nextPlatform;
      if (adapter) {
        spaUnsub = adapter.observeSpaNavigation(window, () => {
          scheduleStagedRescans(SPA_RESCAN_DELAYS_MS);
        });
      }
    };

    const mountForTarget = async (
      csCtx: ContentScriptContext,
      adapter: PlayerAdapter,
      video: HTMLVideoElement,
      playerContainer: HTMLElement,
      context: VideoContext,
    ) => {
      if (csCtx.isInvalid) return;
      if (mounting) {
        pendingRescanAfterMount = true;
        return;
      }
      mounting = true;

      try {
        removeStaleHosts(playerContainer);
        removeStaleHosts(document.body);

        let savedPosition: string | null = null;
        if (window.getComputedStyle(playerContainer).position === 'static') {
          savedPosition = playerContainer.style.position;
          playerContainer.style.position = 'relative';
        }

        let sidebarPortalEl: HTMLElement | null = null;
        const sidebarUi = await createShadowRootUi(csCtx, {
          name: 'subflow-transcript-sidebar',
          position: 'inline',
          anchor: document.body,
          append: 'last',
          inheritStyles: true,
          onMount(container, _shadow, shadowHost) {
            shadowHost.setAttribute('data-subflow-host', 'sidebar');
            shadowHost.style.setProperty('display', 'block', 'important');
            shadowHost.style.setProperty('position', 'fixed', 'important');
            shadowHost.style.setProperty('inset', '0px', 'important');
            shadowHost.style.setProperty('width', '100%', 'important');
            shadowHost.style.setProperty('height', '100%', 'important');
            shadowHost.style.setProperty('pointer-events', 'none', 'important');
            shadowHost.style.setProperty('z-index', '2147483645', 'important');

            container.style.width = '100%';
            container.style.height = '100%';
            container.style.pointerEvents = 'none';

            const el = document.createElement('div');
            el.style.width = '100%';
            el.style.height = '100%';
            el.style.pointerEvents = 'none';
            container.append(el);
            sidebarPortalEl = el;
            return el;
          },
          onRemove(el) {
            el?.remove();
          },
        });
        sidebarUi.mount();

        const slot = adapter.findControlBarSlot(document, playerContainer);
        const controlBundle = slot ? createControlBarPortal(slot) : null;

        let reactRoot: ReactDOM.Root | null = null;
        let overlayHostEl: HTMLElement | null = null;

        const buildElement = (nextContext: VideoContext, nextControlPortal: HTMLDivElement | null) =>
          React.createElement(PlayerApp, {
            key: nextContext.videoKey,
            adapter,
            video,
            playerContainer,
            initialContext: nextContext,
            overlayHost: overlayHostEl as HTMLElement,
            sidebarHost: sidebarUi.shadowHost,
            sidebarPortalEl,
            controlBarPortalEl: nextControlPortal,
            onUrlChanged: () => scheduleStagedRescans(SPA_RESCAN_DELAYS_MS),
          });

        const overlayUi = await createShadowRootUi(csCtx, {
          name: 'subflow-player-overlay',
          position: 'inline',
          anchor: playerContainer,
          append: 'last',
          inheritStyles: true,
          onMount(container, _shadow, shadowHost) {
            overlayHostEl = shadowHost;
            shadowHost.setAttribute('data-subflow-host', 'overlay');
            shadowHost.style.setProperty('display', 'block', 'important');
            shadowHost.style.setProperty('position', 'absolute', 'important');
            shadowHost.style.setProperty('inset', '0px', 'important');
            shadowHost.style.setProperty('width', '100%', 'important');
            shadowHost.style.setProperty('height', '100%', 'important');
            shadowHost.style.setProperty('pointer-events', 'none', 'important');
            shadowHost.style.setProperty('z-index', '900', 'important');

            container.style.width = '100%';
            container.style.height = '100%';
            container.style.pointerEvents = 'none';

            const mountEl = document.createElement('div');
            mountEl.style.width = '100%';
            mountEl.style.height = '100%';
            mountEl.style.pointerEvents = 'none';
            container.append(mountEl);

            reactRoot = ReactDOM.createRoot(mountEl);
            reactRoot.render(buildElement(context, controlBundle?.portalEl ?? null));
            return reactRoot;
          },
          onRemove(root) {
            root?.unmount();
          },
        });
        overlayUi.mount();

        if (csCtx.isInvalid) {
          overlayUi.remove();
          sidebarUi.remove();
          controlBundle?.host.remove();
          return;
        }

        const mounted: MountedSession = {
          adapter,
          video,
          playerContainer,
          videoKey: context.videoKey,
          overlayUi,
          sidebarUi,
          controlHost: controlBundle?.host ?? null,
          controlPortalEl: controlBundle?.portalEl ?? null,
          savedPosition,
          render(nextCtx, nextControlPortal) {
            mounted.videoKey = nextCtx.videoKey;
            reactRoot?.render(buildElement(nextCtx, nextControlPortal));
          },
          dispose() {
            try {
              adapter.setNativeCaptionsHidden(document, playerContainer, video, false);
            } catch {
              // 忽略卸载还原异常
            }
            mounted.controlHost?.remove();
            mounted.controlHost = null;
            mounted.controlPortalEl = null;
            try {
              overlayUi.remove();
            } catch {
              overlayUi.shadowHost?.remove();
            }
            try {
              sidebarUi.remove();
            } catch {
              sidebarUi.shadowHost?.remove();
            }
            if (savedPosition !== null && playerContainer.isConnected) {
              playerContainer.style.position = savedPosition;
            }
          },
        };

        session = mounted;
      } finally {
        mounting = false;
        if (pendingRescanAfterMount) {
          pendingRescanAfterMount = false;
          scheduleRescan(60);
        }
      }
    };

    const rescan = () => {
      if (ctx.isInvalid || !isExtensionContextValid()) return;
      let url: URL;
      try {
        url = new URL(window.location.href);
      } catch {
        return;
      }

      const known = isKnownVideoHost(url, document);
      const liveVideos = document.getElementsByTagName('video');
      if (!known && liveVideos.length === 0) {
        if (session) cleanupSession(true);
        return;
      }

      const adapter = resolveAdapter(url, document);
      ensureSpaObserver(adapter);

      if (!adapter) {
        if (session) cleanupSession(true);
        return;
      }

      const context = adapter.getVideoContext(document, url);
      const video = context ? adapter.findVideoElement(document) : null;
      const playerContainer = video ? adapter.findPlayerContainer(document, video) : null;

      if (!context || !video || !playerContainer) {
        if (session) cleanupSession(true);
        return;
      }

      // 同一播放器与视频元素：若 videoKey 变了则中止旧任务并重渲染
      if (
        session &&
        session.adapter.platform === adapter.platform &&
        session.video === video &&
        session.playerContainer === playerContainer &&
        session.overlayUi.shadowHost.isConnected
      ) {
        // 控制栏槽位如果后续动态出现或被宿主重建，则补挂
        const slot = adapter.findControlBarSlot(document, playerContainer);
        if (slot && (!session.controlHost || !session.controlHost.isConnected)) {
          const bundle = createControlBarPortal(slot);
          session.controlHost = bundle.host;
          session.controlPortalEl = bundle.portalEl;
          session.render(context, session.controlPortalEl);
        }

        if (session.videoKey !== context.videoKey) {
          void sendBgMessage({ type: 'STOP_AI_SUBTITLE', videoKey: session.videoKey });
          void sendBgMessage({ type: 'SET_CAPTURE_READY_BADGE', ready: false });
          adapter.setNativeCaptionsHidden(document, playerContainer, video, false);
          session.render(context, session.controlPortalEl);
        }
        return;
      }

      // 视频元素或容器发生变化：完整销毁旧会话并重新挂载
      cleanupSession(true);
      void mountForTarget(ctx, adapter, video, playerContainer, context);
    };

    const scheduleRescan = (delayMs = 200) => {
      window.clearTimeout(rescanTimer);
      rescanTimer = ctx.setTimeout(rescan, delayMs);
    };

    const scheduleStagedRescans = (delays: readonly number[]) => {
      clearStagedRescans();
      for (const delay of delays) {
        const id = ctx.setTimeout(() => {
          stagedTimers.delete(id);
          rescan();
        }, delay);
        stagedTimers.add(id);
      }
    };

    const selfInstance: SubflowPlayerGlobal = {
      isAlive: () => !ctx.isInvalid && isExtensionContextValid(),
      rescan: () => {
        attachFullWatchers();
        rescan();
      },
      dispose: () => {
        window.clearTimeout(rescanTimer);
        clearStagedRescans();
        spaUnsub?.();
        spaUnsub = null;
        cleanupSession(false);
      },
    };
    setPlayerGlobal(selfInstance);

    const onRuntimeMessage = (
      message: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | void => {
      if (!message || typeof message !== 'object') return;
      const rec = message as { type?: unknown };
      if (rec.type === 'SUBFLOW_CONTENT_PING') {
        if (!session) {
          attachFullWatchers();
          rescan();
        }
        sendResponse({
          alive: true,
          hasSession: Boolean(session),
          videoKey: session?.videoKey ?? '',
        });
        return false;
      }
      if (rec.type === 'PROBE_NATIVE_SUBTITLES' && !session) {
        attachFullWatchers();
        rescan();
        let fallbackContext: VideoContext | undefined;
        try {
          const url = new URL(window.location.href);
          const adapter = resolveAdapter(url, document);
          fallbackContext = adapter?.getVideoContext(document, url) ?? undefined;
        } catch {
          fallbackContext = undefined;
        }
        if (fallbackContext?.videoKey) {
          sendResponse({ context: fallbackContext });
          return false;
        }
        return;
      }
    };

    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    }

    ctx.onInvalidated(() => {
      if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage && isExtensionContextValid()) {
        chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      }
      if (getPlayerGlobal() === selfInstance) {
        setPlayerGlobal(undefined);
      }
      selfInstance.dispose();
    });

    // 首次快速扫描（普通无 <video> 网页几乎零开销）
    let initialUrl: URL | null = null;
    try {
      initialUrl = new URL(window.location.href);
    } catch {
      initialUrl = null;
    }
    const isKnown = initialUrl ? isKnownVideoHost(initialUrl, document) : false;
    const hasInitialVideo = document.getElementsByTagName('video').length > 0;

    if (!isKnown && !hasInitialVideo) {
      // 无 <video> 的普通网页：极轻量退出，仅监听首帧后一次延迟复查与动态插入
      const quickObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.addedNodes.length > 0 && document.getElementsByTagName('video').length > 0) {
            quickObserver.disconnect();
            attachFullWatchers();
            scheduleRescan(150);
            return;
          }
        }
      });
      if (document.body) {
        quickObserver.observe(document.body, { childList: true, subtree: true });
        ctx.onInvalidated(() => quickObserver.disconnect());
      }
      return;
    }

    function attachFullWatchers() {
      if (fullWatchersAttached) return;
      fullWatchersAttached = true;

      const domObserver = new MutationObserver(() => {
        const isNonShortsYouTubeWatch =
          session?.adapter.platform === 'youtube' &&
          !window.location.pathname.startsWith('/shorts/');
        const activeWatchVideo = isNonShortsYouTubeWatch
          ? document.querySelector<HTMLVideoElement>('#movie_player video.html5-main-video')
          : null;
        const watchVideoSwapped = Boolean(
          activeWatchVideo && session && session.video !== activeWatchVideo,
        );
        if (
          !session ||
          !session.video.isConnected ||
          !session.overlayUi.shadowHost.isConnected ||
          watchVideoSwapped
        ) {
          scheduleRescan(220);
        }
      });
      if (document.body) {
        domObserver.observe(document.body, { childList: true, subtree: true });
      }
      const onLoadedMeta = () => scheduleRescan(120);
      const onVideoActiveChange = (event: Event) => {
        if (
          event.target instanceof HTMLVideoElement &&
          (!session || session.video !== event.target)
        ) {
          scheduleRescan(60);
        }
      };
      document.addEventListener('loadedmetadata', onLoadedMeta, true);
      document.addEventListener('play', onVideoActiveChange, true);
      document.addEventListener('enterpictureinpicture', onVideoActiveChange, true);

      ctx.onInvalidated(() => {
        domObserver.disconnect();
        document.removeEventListener('loadedmetadata', onLoadedMeta, true);
        document.removeEventListener('play', onVideoActiveChange, true);
        document.removeEventListener('enterpictureinpicture', onVideoActiveChange, true);
      });
    }

    attachFullWatchers();
    rescan();

    // 已知站点分阶段补扫以覆盖异步渲染的播放器 DOM / mock dataset
    if (isKnown) {
      scheduleStagedRescans(KNOWN_HOST_RESCAN_DELAYS_MS);
    }
  },
});
