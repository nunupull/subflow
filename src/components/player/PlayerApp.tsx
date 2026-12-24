import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  getDeepFullscreenElement,
  isWebkitVideoDisplayingFullscreen,
  resolveDefaultFullscreenContainer,
  resolveFullscreenTopology,
  type PlayerAdapter,
} from '@/adapters/types';
import { findActiveCueIndex, findNearestCueIndex } from '@/core/utils/cue-search';
import type {
  BilingualDisplayMode,
  DeepPartial,
  ExtensionSettings,
  JobError,
  SubtitleCue,
  SubtitleExportFormat,
  VideoContext,
} from '@/shared/types';
import { ControlBarButton } from './ControlBarButton';
import { ErrorToast, type TransientNotice } from './ErrorToast';
import { PermissionBubble } from './PermissionBubble';
import { QuickPopover } from './QuickPopover';
import { SubtitleOverlay } from './SubtitleOverlay';
import { TranscriptSidebar, type SaveCueEditPayload } from './TranscriptSidebar';
import { TriggerPill } from './TriggerPill';
import { WordPopover, type WordLookupAnchor } from './WordPopover';
import { OVERLAY_COPY, SIDEBAR_COPY, TOAST_COPY, type CopyActionId } from './copy';
import {
  DEFAULT_PLAYER_LOCAL_PREFS,
  clamp,
  loadPlayerLocalPrefs,
  savePlayerLocalPrefs,
  sendBgMessage,
  startVisibilityAwareInterval,
  triggerFileDownload,
  type PlayerLocalPrefs,
} from './runtime';
import { useDisplayMediaFallback } from './useDisplayMediaFallback';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { usePlayerBridge, type PlayerBridgeCommand } from './usePlayerBridge';

export interface PlayerAppProps {
  adapter: PlayerAdapter;
  video: HTMLVideoElement;
  playerContainer: HTMLElement;
  initialContext: VideoContext;
  overlayHost: HTMLElement;
  sidebarHost: HTMLElement;
  sidebarPortalEl: HTMLElement | null;
  controlBarPortalEl: HTMLElement | null;
  onUrlChanged?: (href: string) => void;
}

const MODE_CYCLE: readonly BilingualDisplayMode[] = [
  'bilingual-trans-top',
  'translation-only',
  'original-only',
];

export function PlayerApp(props: PlayerAppProps): React.ReactElement {
  const {
    adapter,
    video,
    playerContainer,
    initialContext,
    overlayHost,
    sidebarHost,
    sidebarPortalEl,
    controlBarPortalEl,
    onUrlChanged,
  } = props;

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pillDismissed, setPillDismissed] = useState(false);
  const [errorCardOpen, setErrorCardOpen] = useState(false);
  const [notice, setNotice] = useState<TransientNotice | null>(null);
  const [localPrefs, setLocalPrefs] = useState<PlayerLocalPrefs>(DEFAULT_PLAYER_LOCAL_PREFS);
  const [loopCue, setLoopCue] = useState<SubtitleCue | null>(null);
  const [wordAnchor, setWordAnchor] = useState<WordLookupAnchor | null>(null);
  const [glossaryRefreshToken, setGlossaryRefreshToken] = useState(0);

  const [isUserActive, setIsUserActive] = useState(true);
  const [isControlBarVisible, setIsControlBarVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isBareVideoFullscreen, setIsBareVideoFullscreen] = useState(false);
  const [containerSize, setContainerSize] = useState(() => {
    const rect = playerContainer.getBoundingClientRect();
    return {
      width: Math.round(rect.width) || 960,
      height: Math.round(rect.height) || 540,
    };
  });

  const noticeIdRef = useRef(0);
  const noticeTimerRef = useRef<number>(0);
  const lastErrorStampRef = useRef('');
  const sidebarInitRef = useRef(false);
  const pausedByWordLookupRef = useRef(false);

  const showNotice = useCallback(
    (message: string, severity: 'info' | 'warning' | 'error' | 'success' = 'info') => {
      const id = ++noticeIdRef.current;
      setNotice({ id, message, severity });
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice((prev) => (prev?.id === id ? null : prev));
      }, 3200);
    },
    [],
  );

  // 加载轻量本地播放器偏好（译文模糊 / 悬停自动暂停）
  useEffect(() => {
    let active = true;
    void loadPlayerLocalPrefs().then((prefs) => {
      if (active) setLocalPrefs(prefs);
    });
    return () => {
      active = false;
    };
  }, []);

  const updateLocalPrefs = useCallback((patch: Partial<PlayerLocalPrefs>) => {
    setLocalPrefs((prev) => {
      const next = { ...prev, ...patch };
      void savePlayerLocalPrefs(next);
      return next;
    });
  }, []);

  const commandHandlerRef = useRef<(cmd: PlayerBridgeCommand) => void>(() => undefined);
  const displayMediaStartRef = useRef<() => Promise<boolean>>(async () => false);
  const checkAdPlaying = useCallback(
    () => Boolean(adapter.isAdPlaying?.(document, playerContainer, video)),
    [adapter, playerContainer, video],
  );
  const bridge = usePlayerBridge({
    video,
    initialContext,
    isBareVideoFullscreen,
    isAdPlaying: checkAdPlaying,
    onUrlChanged,
    onCommand: (cmd) => commandHandlerRef.current(cmd),
    onRequestDisplayMediaFallback: () => {
      setPillDismissed(false);
      bridge.setJobState((prev) => ({
        ...prev,
        uiPhase: 'awaiting_permission',
        jobPhase: 'awaiting-auth',
      }));
    },
    onCacheHitToast: () => showNotice(TOAST_COPY.cacheHit, 'success'),
  });

  const {
    videoContext,
    jobState,
    settings,
    cues,
    trackCuesByKey,
    coveredRanges,
    isPictureInPicture,
    getEpochId,
    setJobState,
    setSettings,
    setCues,
    applyEditedCue,
    loadTrackCues,
    syncTimelineNow,
  } = bridge;

  const displayMedia = useDisplayMediaFallback({
    video,
    videoKey: videoContext.videoKey,
    getEpochId,
    onStatusMessage: (msg, sev) => showNotice(msg, sev ?? 'info'),
  });
  displayMediaStartRef.current = displayMedia.start;

  // 切换视频时重置本地瞬态 UI、单句循环与查词浮层
  useEffect(() => {
    setPillDismissed(false);
    setPopoverOpen(false);
    setErrorCardOpen(false);
    setLoopCue(null);
    setWordAnchor(null);
    pausedByWordLookupRef.current = false;
    lastErrorStampRef.current = '';
  }, [initialContext.videoKey]);

  // 字幕内容更新时（例如内联修改后），同步刷新当前正在循环的 cue 引用
  useEffect(() => {
    if (!loopCue) return;
    const latest = cues.find((item) => item.id === loopCue.id);
    if (latest && latest !== loopCue) {
      setLoopCue(latest);
    }
  }, [cues, loopCue]);

  // 单句 A-B 循环精听守卫：播放或拖动越过 endMs 时自动平滑跳回 startMs
  useEffect(() => {
    if (!loopCue) return;
    const offset = settings.display.offsetMs || 0;
    const startSec = Math.max(0, (loopCue.startMs + offset) / 1000);
    const endSec = Math.max(startSec + 0.1, (loopCue.endMs + offset) / 1000);

    const enforceLoop = () => {
      const curSec = video.currentTime || 0;
      if (curSec >= endSec) {
        video.currentTime = startSec;
      }
    };

    video.addEventListener('timeupdate', enforceLoop);
    video.addEventListener('seeked', enforceLoop);
    const stopLoopTimer = startVisibilityAwareInterval(enforceLoop, 60, { runOnResume: true, isPaused: () => video.paused });
    return () => {
      video.removeEventListener('timeupdate', enforceLoop);
      video.removeEventListener('seeked', enforceLoop);
      stopLoopTimer();
    };
  }, [loopCue, settings.display.offsetMs, video]);

  // 根据设置首次打开侧边栏（若用户启用了 sidebarOpenByDefault）
  useEffect(() => {
    if (!sidebarInitRef.current && settings.display.sidebarOpenByDefault) {
      sidebarInitRef.current = true;
      setSidebarOpen(true);
    }
  }, [settings.display.sidebarOpenByDefault]);

  // 新错误到达时自动展开错误卡片；离开 error 态自动收起
  useEffect(() => {
    if (jobState.uiPhase === 'error' && jobState.error) {
      const stamp = `${jobState.error.code}:${jobState.updatedAt}`;
      if (stamp !== lastErrorStampRef.current) {
        lastErrorStampRef.current = stamp;
        setErrorCardOpen(true);
      }
    } else if (jobState.uiPhase !== 'error') {
      setErrorCardOpen(false);
    }
  }, [jobState.error, jobState.uiPhase, jobState.updatedAt]);

  // 优先测量实际渲染覆盖层（回退 playerContainer / video），严禁直接测量 <ytd-app> 等长滚动祖先容器
  const measureContainerSize = useCallback(() => {
    const candidates: Array<HTMLElement | null | undefined> = [
      overlayHost.isConnected ? overlayHost : null,
      playerContainer,
      video,
    ];
    for (const target of candidates) {
      if (!target) continue;
      const rect = target.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const nextWidth = Math.round(rect.width);
        const nextHeight = Math.round(rect.height);
        setContainerSize((prev) =>
          prev.width === nextWidth && prev.height === nextHeight
            ? prev
            : { width: nextWidth, height: nextHeight },
        );
        return;
      }
    }
  }, [overlayHost, playerContainer, video]);

  // 监听播放器容器、视频元素与覆盖层尺寸变化
  useEffect(() => {
    measureContainerSize();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        measureContainerSize();
      });
      ro.observe(playerContainer);
      if (video !== playerContainer) {
        ro.observe(video);
      }
      if (overlayHost !== playerContainer) {
        ro.observe(overlayHost);
      }
      window.addEventListener('resize', measureContainerSize);
      return () => {
        ro.disconnect();
        window.removeEventListener('resize', measureContainerSize);
      };
    }
    window.addEventListener('resize', measureContainerSize);
    return () => window.removeEventListener('resize', measureContainerSize);
  }, [isFullscreen, measureContainerSize, overlayHost, playerContainer, video]);

  // 监听全屏切换：按 5 种 Top-Layer 全屏 DOM 拓扑精准管理 overlayHost 与 sidebarHost
  useEffect(() => {
    let rafId = 0;
    let timer120 = 0;
    let timer320 = 0;
    let modifiedExternalParent: { el: HTMLElement; prevPosition: string } | null = null;

    const clearPendingMeasurements = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timer120) {
        window.clearTimeout(timer120);
        timer120 = 0;
      }
      if (timer320) {
        window.clearTimeout(timer320);
        timer320 = 0;
      }
    };

    const restoreModifiedExternalParent = (keepEl: HTMLElement | null) => {
      if (modifiedExternalParent && modifiedExternalParent.el !== keepEl) {
        if (modifiedExternalParent.el.isConnected) {
          modifiedExternalParent.el.style.position = modifiedExternalParent.prevPosition;
        }
        modifiedExternalParent = null;
      }
    };

    const applyOverlayStandardBox = (fullscreen: boolean) => {
      overlayHost.removeAttribute('data-subflow-fixed-viewport');
      if (fullscreen) {
        overlayHost.setAttribute('data-subflow-fullscreen', 'true');
        overlayHost.style.setProperty('z-index', '2147483600', 'important');
      } else {
        overlayHost.removeAttribute('data-subflow-fullscreen');
        overlayHost.style.setProperty('z-index', '900', 'important');
      }
      overlayHost.style.setProperty('position', 'absolute', 'important');
      overlayHost.style.setProperty('inset', '0px', 'important');
      overlayHost.style.setProperty('width', '100%', 'important');
      overlayHost.style.setProperty('height', '100%', 'important');
    };

    const applyOverlayFixedViewportBox = () => {
      overlayHost.setAttribute('data-subflow-fullscreen', 'true');
      overlayHost.setAttribute('data-subflow-fixed-viewport', 'true');
      overlayHost.style.setProperty('position', 'fixed', 'important');
      overlayHost.style.setProperty('inset', 'auto', 'important');
      overlayHost.style.setProperty('top', '0px', 'important');
      overlayHost.style.setProperty('left', '0px', 'important');
      overlayHost.style.setProperty('right', 'auto', 'important');
      overlayHost.style.setProperty('bottom', 'auto', 'important');
      overlayHost.style.setProperty('width', '100vw', 'important');
      overlayHost.style.setProperty('height', '100vh', 'important');
      overlayHost.style.setProperty('z-index', '2147483600', 'important');
    };

    const applySidebarNormalBox = () => {
      if (document.body && sidebarHost.parentElement !== document.body) {
        document.body.append(sidebarHost);
      }
      sidebarHost.removeAttribute('data-subflow-fullscreen');
      sidebarHost.style.setProperty('position', 'fixed', 'important');
      sidebarHost.style.setProperty('inset', '0px', 'important');
      sidebarHost.style.setProperty('width', '100%', 'important');
      sidebarHost.style.setProperty('height', '100%', 'important');
      sidebarHost.style.setProperty('z-index', '2147483645', 'important');
    };

    const applySidebarFullscreenBox = (sidebarParent: HTMLElement) => {
      if (sidebarHost.parentElement !== sidebarParent) {
        sidebarParent.append(sidebarHost);
      }
      sidebarHost.setAttribute('data-subflow-fullscreen', 'true');
      sidebarHost.style.setProperty('position', 'fixed', 'important');
      sidebarHost.style.setProperty('inset', 'auto', 'important');
      sidebarHost.style.setProperty('top', '0px', 'important');
      sidebarHost.style.setProperty('left', '0px', 'important');
      sidebarHost.style.setProperty('right', 'auto', 'important');
      sidebarHost.style.setProperty('bottom', 'auto', 'important');
      sidebarHost.style.setProperty('width', '100vw', 'important');
      sidebarHost.style.setProperty('height', '100vh', 'important');
      sidebarHost.style.setProperty('z-index', '2147483645', 'important');
    };

    const reconcileFullscreenTopology = () => {
      const deepFsEl = getDeepFullscreenElement(document);
      const topology = resolveFullscreenTopology(document, playerContainer, video);
      const adapterTarget = adapter.getFullscreenContainer(document, playerContainer, video);
      const defaultTarget = resolveDefaultFullscreenContainer(document, playerContainer, video);
      const activeFs = Boolean(deepFsEl) || isWebkitVideoDisplayingFullscreen(video);

      setIsFullscreen(activeFs);

      // 拓扑 1：未全屏 (!activeFs)
      if (!activeFs || topology.kind === 'none') {
        setIsBareVideoFullscreen(false);
        restoreModifiedExternalParent(null);
        if (playerContainer.isConnected && overlayHost.parentElement !== playerContainer) {
          if (window.getComputedStyle(playerContainer).position === 'static') {
            playerContainer.style.position = 'relative';
          }
          playerContainer.append(overlayHost);
        }
        applyOverlayStandardBox(false);
        applySidebarNormalBox();
        measureContainerSize();
        return;
      }

      // 拓扑 2：裸 <video> 全屏或 Safari webkitDisplayingFullscreen -> 原生 TextTrack + VTTCue 降级
      if (topology.kind === 'bare-video' || adapterTarget === null) {
        setIsBareVideoFullscreen(true);
        restoreModifiedExternalParent(null);
        if (playerContainer.isConnected && overlayHost.parentElement !== playerContainer) {
          playerContainer.append(overlayHost);
        }
        applyOverlayStandardBox(false);
        applySidebarNormalBox();
        measureContainerSize();
        return;
      }

      setIsBareVideoFullscreen(false);

      const rawOverlayParent =
        adapterTarget && adapterTarget !== defaultTarget
          ? adapterTarget
          : topology.overlayContainer;
      const desiredOverlayParent =
        rawOverlayParent === document.documentElement && document.body
          ? document.body
          : rawOverlayParent;

      restoreModifiedExternalParent(desiredOverlayParent);

      if (desiredOverlayParent && overlayHost.parentElement !== desiredOverlayParent) {
        if (
          !topology.useFixedViewportOverlay &&
          desiredOverlayParent !== playerContainer &&
          window.getComputedStyle(desiredOverlayParent).position === 'static'
        ) {
          modifiedExternalParent = {
            el: desiredOverlayParent,
            prevPosition: desiredOverlayParent.style.position,
          };
          desiredOverlayParent.style.position = 'relative';
        } else if (
          desiredOverlayParent === playerContainer &&
          window.getComputedStyle(playerContainer).position === 'static'
        ) {
          playerContainer.style.position = 'relative';
        }
        desiredOverlayParent.append(overlayHost);
      }

      // 拓扑 3b：祖先全屏且 <video> 脱离小 playerContainer -> fixed 100vw × 100vh 锁定当前视口
      if (topology.useFixedViewportOverlay) {
        applyOverlayFixedViewportBox();
      } else {
        // 拓扑 3a（YouTube <ytd-app> / Bilibili .bpx-player-container）或拓扑 4（内部子级全屏层）
        applyOverlayStandardBox(true);
      }

      const desiredSidebarParent =
        topology.sidebarContainer ??
        (deepFsEl instanceof HTMLElement && deepFsEl !== document.documentElement
          ? deepFsEl
          : document.body);
      if (desiredSidebarParent) {
        applySidebarFullscreenBox(desiredSidebarParent);
      }

      measureContainerSize();
    };

    const syncFullscreen = () => {
      clearPendingMeasurements();
      reconcileFullscreenTopology();
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        reconcileFullscreenTopology();
      });
      timer120 = window.setTimeout(() => {
        timer120 = 0;
        reconcileFullscreenTopology();
      }, 120);
      timer320 = window.setTimeout(() => {
        timer320 = 0;
        reconcileFullscreenTopology();
      }, 320);
    };

    syncFullscreen();
    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('webkitfullscreenchange', syncFullscreen);
    video.addEventListener('webkitbeginfullscreen', syncFullscreen);
    video.addEventListener('webkitendfullscreen', syncFullscreen);
    return () => {
      clearPendingMeasurements();
      document.removeEventListener('fullscreenchange', syncFullscreen);
      document.removeEventListener('webkitfullscreenchange', syncFullscreen);
      video.removeEventListener('webkitbeginfullscreen', syncFullscreen);
      video.removeEventListener('webkitendfullscreen', syncFullscreen);
      restoreModifiedExternalParent(null);
      if (
        overlayHost.parentElement &&
        overlayHost.parentElement !== playerContainer &&
        playerContainer.isConnected
      ) {
        playerContainer.append(overlayHost);
      }
      applyOverlayStandardBox(false);
      if (sidebarHost.parentElement) {
        applySidebarNormalBox();
      }
    };
  }, [adapter, measureContainerSize, overlayHost, playerContainer, sidebarHost, video]);

  // 追踪鼠标活跃态与宿主控制栏显隐（用于字幕上移避让与胶囊淡出）
  useEffect(() => {
    let idleTimer = 0;
    const markActive = () => {
      setIsUserActive(true);
      setIsControlBarVisible(adapter.isControlBarVisible(document, playerContainer));
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        setIsUserActive(false);
        setIsControlBarVisible(adapter.isControlBarVisible(document, playerContainer));
      }, 2800);
    };

    const syncBar = () => {
      setIsControlBarVisible(adapter.isControlBarVisible(document, playerContainer));
    };

    const onMouseLeave = () => {
      window.clearTimeout(idleTimer);
      setIsUserActive(false);
      syncBar();
    };

    markActive();
    playerContainer.addEventListener('mousemove', markActive, { passive: true });
    playerContainer.addEventListener('mouseenter', markActive, { passive: true });
    playerContainer.addEventListener('mouseleave', onMouseLeave);

    const mo = new MutationObserver(syncBar);
    mo.observe(playerContainer, { attributes: true, attributeFilter: ['class'] });

    return () => {
      window.clearTimeout(idleTimer);
      playerContainer.removeEventListener('mousemove', markActive);
      playerContainer.removeEventListener('mouseenter', markActive);
      playerContainer.removeEventListener('mouseleave', onMouseLeave);
      mo.disconnect();
    };
  }, [adapter, playerContainer]);

  // 非破坏性隐藏/还原宿主原生 CC 字幕（兼容裸 <video> 全屏与 PiP 画中画 VTTCue 轨道）
  useEffect(() => {
    const pluginShowing =
      settings.display.visible &&
      settings.display.hideNativeCaptions &&
      (jobState.uiPhase === 'ready' || jobState.uiPhase === 'partial_ready') &&
      cues.length > 0;

    if (isBareVideoFullscreen || isPictureInPicture) {
      adapter.setNativeCaptionsHidden(document, playerContainer, null, pluginShowing);
      if (video.textTracks) {
        for (let i = 0; i < video.textTracks.length; i++) {
          const t = video.textTracks[i];
          if (!t || t.label?.startsWith('SubFlow')) continue;
          if (pluginShowing && t.mode === 'showing') {
            t.mode = 'hidden';
          }
        }
      }
      return;
    }

    adapter.setNativeCaptionsHidden(document, playerContainer, video, pluginShowing);
    return () => {
      adapter.setNativeCaptionsHidden(document, playerContainer, video, false);
    };
  }, [
    adapter,
    cues.length,
    isBareVideoFullscreen,
    isPictureInPicture,
    jobState.uiPhase,
    playerContainer,
    settings.display.hideNativeCaptions,
    settings.display.visible,
    video,
  ]);

  // 点击外部关闭 QuickPopover（跨 Shadow DOM 使用 composedPath）
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      for (const node of path) {
        if (node instanceof Element) {
          const tid = node.getAttribute('data-testid');
          if (
            tid === 'sf-quick-popover' ||
            tid === 'sf-control-btn' ||
            tid === 'sf-trigger-pill'
          ) {
            return;
          }
        }
      }
      setPopoverOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [popoverOpen]);

  // 各类业务操作
  const updateSettings = useCallback(
    async (patch: DeepPartial<ExtensionSettings>) => {
      setSettings((prev) => ({
        ...prev,
        ...(patch.display ? { display: { ...prev.display, ...patch.display } } : {}),
        ...(patch.segmentation
          ? { segmentation: { ...prev.segmentation, ...patch.segmentation } }
          : {}),
        ...(patch.translation
          ? { translation: { ...prev.translation, ...patch.translation } }
          : {}),
      }));
      const res = await sendBgMessage({ type: 'UPDATE_SETTINGS', patch });
      if (res.ok && res.data) {
        setSettings(res.data);
      }
    },
    [setSettings],
  );

  const requestSubtitle = useCallback(
    async (forceMode: 'auto' | 'native' | 'stream' | 'batch' = 'auto', regenerate = false) => {
      if (!videoContext.videoKey) return;
      setPillDismissed(false);
      setErrorCardOpen(false);
      if (!settings.display.visible) {
        void updateSettings({ display: { visible: true } });
      }
      const res = await sendBgMessage({
        type: 'REQUEST_AI_SUBTITLE',
        videoKey: videoContext.videoKey,
        forceMode,
        regenerate,
        context: videoContext,
      });
      if (res.ok && res.data?.state) {
        setJobState(res.data.state);
      } else if (!res.ok) {
        setJobState((prev) => ({
          ...prev,
          uiPhase: 'error',
          jobPhase: 'error',
          error: res.error,
          updatedAt: Date.now(),
        }));
      }
    },
    [setJobState, settings.display.visible, updateSettings, videoContext],
  );

  const stopSubtitle = useCallback(async () => {
    if (displayMedia.isCapturing) {
      displayMedia.stop(true);
    }
    void sendBgMessage({ type: 'SET_CAPTURE_READY_BADGE', ready: false });
    const res = await sendBgMessage({
      type: 'STOP_AI_SUBTITLE',
      videoKey: videoContext.videoKey,
    });
    if (res.ok && res.data?.state) {
      setJobState(res.data.state);
    } else {
      setJobState((prev) => ({
        ...prev,
        uiPhase: cues.length > 0 ? 'ready' : 'idle',
        jobPhase: cues.length > 0 ? 'ready' : 'idle',
      }));
    }
  }, [cues.length, displayMedia, setJobState, videoContext.videoKey]);

  const switchTrack = useCallback(
    async (baseKey: string) => {
      if (!videoContext.videoKey) return;
      const res = await sendBgMessage({
        type: 'SWITCH_TRACK',
        videoKey: videoContext.videoKey,
        baseKey,
      });
      if (res.ok && res.data) {
        setJobState(res.data.state);
        setCues(res.data.cues);
      }
    },
    [setCues, setJobState, videoContext.videoKey],
  );

  const regenerateVideo = useCallback(
    async (scope: 'all' | 'translation-only' | 'segmentation-only' = 'all') => {
      if (!videoContext.videoKey) return;
      if (scope === 'all') {
        showNotice(TOAST_COPY.regenerating, 'info');
      }
      setPopoverOpen(false);
      setErrorCardOpen(false);
      const res = await sendBgMessage({
        type: 'REGENERATE_VIDEO',
        videoKey: videoContext.videoKey,
        scope,
      });
      if (res.ok && res.data?.state) {
        setJobState(res.data.state);
      } else if (!res.ok) {
        setJobState((prev) => ({
          ...prev,
          uiPhase: 'error',
          jobPhase: 'error',
          error: res.error,
          updatedAt: Date.now(),
        }));
      }
    },
    [setJobState, showNotice, videoContext.videoKey],
  );

  const retryFailedTranslations = useCallback(async () => {
    if (!videoContext.videoKey) return;
    const res = await sendBgMessage({
      type: 'RETRY_FAILED_TRANSLATIONS',
      videoKey: videoContext.videoKey,
    });
    if (res.ok && res.data?.state) {
      setJobState(res.data.state);
    }
  }, [setJobState, videoContext.videoKey]);

  const handleSaveCueEdit = useCallback(
    async (payload: SaveCueEditPayload): Promise<boolean> => {
      if (!videoContext.videoKey) return false;

      // 乐观更新本地状态，使播放器画面字幕 0ms 立即刷新
      const optimisticCue: SubtitleCue = {
        ...payload.cue,
        text: payload.text,
        ...(payload.translation !== undefined
          ? {
              translation: payload.translation,
              translationStatus: payload.translation ? 'done' : 'none',
            }
          : {}),
      };
      applyEditedCue(payload.baseKey, optimisticCue);

      const res = await sendBgMessage({
        type: 'UPDATE_CUE_TEXT',
        videoKey: videoContext.videoKey,
        baseKey: payload.baseKey,
        cueId: payload.cue.id,
        text: payload.text,
        ...(payload.translation !== undefined ? { translation: payload.translation } : {}),
        targetLang: settings.translation.targetLang,
        translationKey:
          payload.baseKey === jobState.activeTrackBaseKey
            ? jobState.activeTranslationKey
            : undefined,
      });

      if (res.ok && res.data?.cue) {
        applyEditedCue(res.data.baseKey, res.data.cue);
        showNotice(SIDEBAR_COPY.cueSavedToast, 'success');
        return true;
      }

      if (!res.ok) {
        showNotice(res.error.message, 'error');
        return false;
      }

      showNotice(SIDEBAR_COPY.cueSavedToast, 'success');
      return true;
    },
    [
      applyEditedCue,
      jobState.activeTrackBaseKey,
      jobState.activeTranslationKey,
      settings.translation.targetLang,
      showNotice,
      videoContext.videoKey,
    ],
  );

  const handleExport = useCallback(
    async (format: SubtitleExportFormat, explicitBaseKey?: string) => {
      const baseKey =
        explicitBaseKey ||
        jobState.activeTrackBaseKey ||
        jobState.availableTracks[0]?.baseKey;
      if (!baseKey) {
        showNotice(TOAST_COPY.exportFailed, 'warning');
        return;
      }
      const res = await sendBgMessage({
        type: 'EXPORT_TRACK',
        baseKey,
        translationKey:
          baseKey === jobState.activeTrackBaseKey ? jobState.activeTranslationKey : undefined,
        format,
        content: settings.display.mode,
      });
      if (res.ok && res.data) {
        triggerFileDownload(res.data.filename, res.data.content, res.data.mimeType);
        showNotice(TOAST_COPY.exportSuccess, 'success');
      } else {
        showNotice(TOAST_COPY.exportFailed, 'error');
      }
    },
    [
      jobState.activeTrackBaseKey,
      jobState.activeTranslationKey,
      jobState.availableTracks,
      settings.display.mode,
      showNotice,
    ],
  );

  const openOptions = useCallback((tab?: string) => {
    void sendBgMessage({ type: 'OPEN_OPTIONS', tab });
  }, []);

  const toggleSubtitles = useCallback(() => {
    if (jobState.uiPhase === 'idle' && cues.length === 0) {
      void requestSubtitle('auto');
      return;
    }
    const nextVisible = !settings.display.visible;
    void updateSettings({ display: { visible: nextVisible } });
  }, [cues.length, jobState.uiPhase, requestSubtitle, settings.display.visible, updateSettings]);

  const cycleMode = useCallback(() => {
    const cur = settings.display.mode;
    const normalized = cur === 'bilingual-orig-top' ? 'bilingual-trans-top' : cur;
    const idx = MODE_CYCLE.indexOf(normalized);
    const next = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
    void updateSettings({ display: { mode: next } });
  }, [settings.display.mode, updateSettings]);

  const toggleOrder = useCallback(() => {
    const next: BilingualDisplayMode =
      settings.display.mode === 'bilingual-orig-top'
        ? 'bilingual-trans-top'
        : 'bilingual-orig-top';
    void updateSettings({ display: { mode: next } });
  }, [settings.display.mode, updateSettings]);

  const handleSeek = useCallback(
    (timeMs: number, preserveLoop = false) => {
      if (!preserveLoop && loopCue) {
        const offset = settings.display.offsetMs || 0;
        if (timeMs < loopCue.startMs + offset - 50 || timeMs > loopCue.endMs + offset + 50) {
          setLoopCue(null);
        }
      }
      setWordAnchor(null);
      video.currentTime = Math.max(0, timeMs / 1000);
      syncTimelineNow(true);
    },
    [loopCue, settings.display.offsetMs, syncTimelineNow, video],
  );

  const toggleLoopCue = useCallback(() => {
    if (loopCue) {
      setLoopCue(null);
      showNotice(TOAST_COPY.loopDisabled, 'info');
      return;
    }
    if (cues.length === 0) return;
    const curMs = Math.max(0, (video.currentTime || 0) * 1000);
    const offset = settings.display.offsetMs || 0;
    const exact = findActiveCueIndex(cues, curMs, offset);
    const targetIdx = exact >= 0 ? exact : findNearestCueIndex(cues, curMs, offset);
    const target = cues[clamp(targetIdx, 0, cues.length - 1)];
    if (!target) return;
    setLoopCue(target);
    const effStart = Math.max(0, target.startMs + offset);
    const effEnd = Math.max(effStart + 100, target.endMs + offset);
    if (curMs < effStart || curMs >= effEnd) {
      video.currentTime = effStart / 1000;
      syncTimelineNow(true);
    }
    showNotice(TOAST_COPY.loopEnabled, 'info');
  }, [cues, loopCue, settings.display.offsetMs, showNotice, syncTimelineNow, video]);

  const stepCue = useCallback(
    (delta: -1 | 1) => {
      if (cues.length === 0) return;
      const curMs = Math.max(0, (video.currentTime || 0) * 1000);
      const offset = settings.display.offsetMs || 0;
      const exact = findActiveCueIndex(cues, curMs, offset);
      const base = exact >= 0 ? exact : findNearestCueIndex(cues, curMs, offset);
      const targetIdx = clamp(base + delta, 0, cues.length - 1);
      const nextCue = cues[targetIdx];
      if (!nextCue) return;
      if (loopCue) {
        setLoopCue(nextCue);
      }
      handleSeek(Math.max(0, nextCue.startMs + offset), true);
    },
    [cues, handleSeek, loopCue, settings.display.offsetMs, video],
  );

  const adjustOffset = useCallback(
    (deltaMs: number) => {
      const next = clamp((settings.display.offsetMs || 0) + deltaMs, -5000, 5000);
      void updateSettings({ display: { offsetMs: next } });
      showNotice(`字幕偏移：${next >= 0 ? '+' : ''}${(next / 1000).toFixed(2)}s`, 'info');
    },
    [settings.display.offsetMs, showNotice, updateSettings],
  );

  const resetOffset = useCallback(() => {
    if ((settings.display.offsetMs || 0) === 0) return;
    void updateSettings({ display: { offsetMs: 0 } });
    showNotice('字幕偏移：0.00s', 'info');
  }, [settings.display.offsetMs, showNotice, updateSettings]);

  const handleWordClick = useCallback(
    (anchor: WordLookupAnchor) => {
      setWordAnchor(anchor);
      if (!video.paused && !video.ended) {
        pausedByWordLookupRef.current = true;
        video.pause();
      }
    },
    [video],
  );

  const handleCloseWordPopover = useCallback(() => {
    setWordAnchor(null);
    if (pausedByWordLookupRef.current) {
      pausedByWordLookupRef.current = false;
      void video.play().catch(() => undefined);
    }
  }, [video]);

  const dismissError = useCallback(async () => {
    setErrorCardOpen(false);
    await sendBgMessage({ type: 'CLEAR_JOB_ERROR' });
    setJobState((prev) =>
      prev.uiPhase === 'error'
        ? { ...prev, uiPhase: cues.length > 0 ? 'partial_ready' : 'idle' }
        : prev,
    );
  }, [cues.length, setJobState]);

  const handleErrorAction = useCallback(
    async (action: CopyActionId, error?: JobError) => {
      switch (action) {
        case 'retry': {
          await sendBgMessage({ type: 'CLEAR_JOB_ERROR' });
          await requestSubtitle('auto');
          break;
        }
        case 'open_settings':
        case 'use_companion': {
          openOptions('providers');
          break;
        }
        case 'use_rule_segment': {
          await sendBgMessage({ type: 'CLEAR_JOB_ERROR' });
          await updateSettings({ segmentation: { enabled: true, mode: 'rule' } });
          showNotice(TOAST_COPY.ruleFallbackStarted, 'info');
          await requestSubtitle('native', true);
          break;
        }
        case 'start_realtime_asr': {
          await sendBgMessage({ type: 'CLEAR_JOB_ERROR' });
          await requestSubtitle('stream');
          break;
        }
        case 'use_display_media': {
          await sendBgMessage({ type: 'CLEAR_JOB_ERROR' });
          await displayMediaStartRef.current();
          break;
        }
        case 'retry_failed_translations': {
          await sendBgMessage({ type: 'CLEAR_JOB_ERROR' });
          await retryFailedTranslations();
          break;
        }
        case 'request_host_permission': {
          if (error?.origin) {
            const res = await sendBgMessage({
              type: 'REQUEST_HOST_PERMISSION',
              origin: error.origin,
            });
            if (res.ok && res.data?.granted) {
              showNotice(TOAST_COPY.hostPermissionGranted, 'success');
              await requestSubtitle('auto');
            } else {
              showNotice(TOAST_COPY.hostPermissionDenied, 'warning');
            }
          } else {
            openOptions('providers');
          }
          break;
        }
        case 'cancel': {
          await stopSubtitle();
          break;
        }
        case 'dismiss': {
          await dismissError();
          break;
        }
      }
    },
    [
      dismissError,
      openOptions,
      requestSubtitle,
      retryFailedTranslations,
      showNotice,
      stopSubtitle,
      updateSettings,
    ],
  );

  // 绑定来自 Background 的快捷命令
  commandHandlerRef.current = (command) => {
    switch (command) {
      case 'toggle-subtitles':
        toggleSubtitles();
        break;
      case 'toggle-sidebar':
        setSidebarOpen((prev) => !prev);
        break;
      case 'toggle-mode':
        cycleMode();
        break;
      case 'toggle-loop-cue':
        toggleLoopCue();
        break;
      case 'prev-cue':
        stepCue(-1);
        break;
      case 'next-cue':
        stepCue(1);
        break;
      case 'toggle-capture':
        if (
          displayMedia.isCapturing ||
          (jobState.mode === 'stream' &&
            (jobState.uiPhase === 'queued_transcribing' || jobState.uiPhase === 'partial_ready'))
        ) {
          void stopSubtitle();
        } else {
          void requestSubtitle('stream');
        }
        break;
    }
  };

  useKeyboardShortcuts({
    shortcuts: settings.shortcuts,
    enabled: true,
    onToggleSubtitles: toggleSubtitles,
    onCycleMode: cycleMode,
    onRequestSubtitle: () => {
      if (jobState.uiPhase === 'idle' || jobState.uiPhase === 'error') {
        void requestSubtitle('auto');
      } else {
        setPopoverOpen((prev) => !prev);
      }
    },
    onToggleSidebar: () => setSidebarOpen((prev) => !prev),
    onToggleOrder: toggleOrder,
    onToggleLoopCue: toggleLoopCue,
    onPrevCue: () => stepCue(-1),
    onNextCue: () => stepCue(1),
    onAdjustOffset: adjustOffset,
  });

  const effectiveBlur = settings.display.blurTranslation || localPrefs.blurTranslation;
  const effectiveHoverPause = settings.display.hoverPause || localPrefs.hoverPause;

  const controlButton = (
    <ControlBarButton
      jobState={jobState}
      subtitlesVisible={settings.display.visible}
      popoverOpen={popoverOpen}
      variant={controlBarPortalEl ? 'inline' : 'floating'}
      isUserActive={isUserActive}
      onClick={() => setPopoverOpen((prev) => !prev)}
      onQuickToggle={toggleSubtitles}
    />
  );

  const sidebarNode = (
    <TranscriptSidebar
      open={sidebarOpen}
      isFullscreen={isFullscreen}
      video={video}
      videoKey={videoContext.videoKey}
      videoTitle={videoContext.title}
      targetLang={settings.translation.targetLang}
      jobState={jobState}
      activeCues={cues}
      trackCuesByKey={trackCuesByKey}
      displayMode={settings.display.mode}
      offsetMs={settings.display.offsetMs}
      autoScrollEnabled={settings.display.sidebarAutoScroll}
      glossaryRefreshToken={glossaryRefreshToken}
      onClose={() => setSidebarOpen(false)}
      onSeek={(ms) => handleSeek(ms, false)}
      onLoadTrackCues={loadTrackCues}
      onRequestSubtitle={() => void requestSubtitle('auto')}
      onRetranslateVideo={() => void regenerateVideo('translation-only')}
      onSaveCueEdit={handleSaveCueEdit}
      onExport={(fmt, baseKey) => void handleExport(fmt, baseKey)}
      onCopied={() => showNotice(TOAST_COPY.copied, 'success')}
      onNotify={showNotice}
    />
  );

  return (
    <div
      data-testid="sf-player-root"
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
      }}
    >
      {!isBareVideoFullscreen && (
        <SubtitleOverlay
          video={video}
          cues={cues}
          coveredRanges={coveredRanges}
          jobState={jobState}
          display={settings.display}
          blurTranslation={effectiveBlur}
          hoverPause={effectiveHoverPause}
          loopCue={loopCue}
          activeLookupWord={wordAnchor?.word ?? null}
          isControlBarVisible={isControlBarVisible}
          isAdPlaying={checkAdPlaying}
          containerWidth={containerSize.width}
          containerHeight={containerSize.height}
          onCommitPosition={(x, y) => void updateSettings({ display: { positionXPercent: x, positionYPercent: y } })}
          onResetPosition={() => showNotice(OVERLAY_COPY.resetPositionToast, 'info')}
          onExitLoop={() => { setLoopCue(null); showNotice(TOAST_COPY.loopDisabled, 'info'); }}
          onWordClick={handleWordClick}
        />
      )}

      {/* 点击单词 AI 语境释义微卡片 */}
      {!isBareVideoFullscreen && (
        <WordPopover
          anchor={wordAnchor}
          videoKey={videoContext.videoKey}
          sourceLang={settings.translation.sourceLang}
          targetLang={settings.translation.targetLang}
          containerWidth={containerSize.width}
          containerHeight={containerSize.height}
          onClose={handleCloseWordPopover}
          onAddedToGlossary={() => {
            setGlossaryRefreshToken((n) => n + 1);
            showNotice(TOAST_COPY.wordAddedGlossary, 'success');
          }}
          onCopied={() => showNotice(TOAST_COPY.copied, 'success')}
        />
      )}

      {/* 深色毛玻璃胶囊（< 460px 自动折叠为 32×32px 星标小圆钮，悬停展开） */}
      <TriggerPill
        videoContext={videoContext}
        jobState={jobState}
        autoHidePill={settings.display.autoHidePill}
        isUserActive={isUserActive}
        companionReady={settings.companion.enabled}
        compact={containerSize.width < 460}
        containerWidth={containerSize.width}
        hasInlineControlSlot={Boolean(controlBarPortalEl)}
        dismissed={pillDismissed}
        onDismiss={() => setPillDismissed(true)}
        onRequest={() => void requestSubtitle('auto')}
        onCancel={() => void stopSubtitle()}
        onOpenPopover={() => setPopoverOpen((prev) => !prev)}
        onErrorPillClick={() => {
          if (errorCardOpen) {
            void handleErrorAction('retry', jobState.error);
          } else {
            setErrorCardOpen(true);
          }
        }}
      />

      {/* MV3 tabCapture / 全屏 getDisplayMedia 音频授权引导 */}
      <PermissionBubble
        visible={jobState.uiPhase === 'awaiting_permission'}
        isFullscreen={isFullscreen}
        companionEnabled={settings.companion.enabled}
        onUseDisplayMedia={() => void displayMedia.start()}
        onOpenSettings={() => openOptions('providers')}
        onCancel={() => void stopSubtitle()}
      />

      {/* 控制栏图标按钮（Portal 注入宿主控制栏，或无槽位时退化为右下角悬浮圆钮） */}
      {controlBarPortalEl ? createPortal(controlButton, controlBarPortalEl) : controlButton}

      {/* 播放器内快捷控制抽屉 */}
      <QuickPopover
        open={popoverOpen}
        jobState={jobState}
        settings={settings}
        localPrefs={localPrefs}
        sidebarOpen={sidebarOpen}
        isLoopingCue={Boolean(loopCue)}
        isControlBarVisible={isControlBarVisible}
        hasInlineControlSlot={Boolean(controlBarPortalEl)}
        onClose={() => setPopoverOpen(false)}
        onUpdateSettings={(patch) => void updateSettings(patch)}
        onUpdateLocalPrefs={updateLocalPrefs}
        onRequestSubtitle={(fm) => void requestSubtitle(fm)}
        onStopSubtitle={() => void stopSubtitle()}
        onSwitchTrack={(key) => void switchTrack(key)}
        onRegenerate={() => void regenerateVideo('all')}
        onRetryFailedTranslations={() => void retryFailedTranslations()}
        onToggleLoopCue={toggleLoopCue}
        onAdjustOffset={adjustOffset}
        onResetOffset={resetOffset}
        onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        onExport={(fmt) => void handleExport(fmt)}
        onResetPosition={() => showNotice(OVERLAY_COPY.resetPositionToast, 'info')}
        onOpenOptions={() => openOptions('providers')}
      />

      {/* 错误恢复卡片与轻量通知条 */}
      <ErrorToast
        jobError={jobState.error}
        showErrorCard={errorCardOpen}
        notice={notice}
        onAction={(act, err) => void handleErrorAction(act, err)}
        onDismissError={() => setErrorCardOpen(false)}
        onDismissNotice={() => setNotice(null)}
      />

      {/* 侧边字幕栏（经 body 级 ShadowRoot Portal 渲染，避免被播放器 overflow:hidden 裁切） */}
      {sidebarPortalEl ? createPortal(sidebarNode, sidebarPortalEl) : sidebarNode}
    </div>
  );
}
