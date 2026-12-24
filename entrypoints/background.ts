import { createAsrProvider, createCompanionClient, createLlmProvider, ProviderError } from '@/providers';
import { SubtitleOrchestrator, type BadgeMode } from '@/runtime/orchestrator';
import { probeTabVideoContext, reinjectOpenVideoTabs } from '@/runtime/tab-reinject';
import { deriveVideoContextFromTabUrl, isSameTabVideoContext } from '@/runtime/tab-url-context';
import {
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_PORT_NAME,
  STUDIO_DOCUMENT_PATH,
} from '@/shared/constants';
import {
  errResponse,
  isClientToBackgroundMessage,
  isOffscreenToBackgroundMessage,
  okResponse,
  type BackgroundToClientMessage,
  type BackgroundToOffscreenMessage,
  type ClientToBackgroundMessage,
  type MessageResponse,
} from '@/shared/messages';
import type { VideoContext } from '@/shared/types';
import { getSettings, resetSettings, updateSettings } from '@/storage';

const POPUP_PATH = 'popup.html';
const KEEPALIVE_PORT_NAME = 'subflow-keepalive-port';

function isCapturableUrl(url?: string): boolean {
  if (!url) return false;
  return url.startsWith('http://') || url.startsWith('https://');
}

function normalizeOriginPattern(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed) throw new Error('Origin is empty.');
  const u = new URL(trimmed.endsWith('/*') ? trimmed.slice(0, -2) : trimmed);
  return `${u.origin}/*`;
}

export default defineBackground(() => {
  let creatingOffscreen: Promise<void> | null = null;
  let offscreenPort: chrome.runtime.Port | null = null;
  let offscreenReadyResolvers: Array<() => void> = [];
  const pendingOffscreenMessages: BackgroundToOffscreenMessage[] = [];
  const keepalivePortsByTab = new Map<number, Set<chrome.runtime.Port>>();
  const probedNoSubTabKeys = new Set<string>();

  function registerKeepalivePort(tabId: number, port: chrome.runtime.Port): void {
    let set = keepalivePortsByTab.get(tabId);
    if (!set) {
      set = new Set();
      keepalivePortsByTab.set(tabId, set);
    }
    set.add(port);
  }

  function unregisterKeepalivePort(port: chrome.runtime.Port): void {
    for (const [tabId, set] of keepalivePortsByTab.entries()) {
      set.delete(port);
      if (set.size === 0) {
        keepalivePortsByTab.delete(tabId);
      }
    }
  }

  async function hasOffscreenDocument(): Promise<boolean> {
    const url = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
    if ('getContexts' in chrome.runtime) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        documentUrls: [url],
      });
      return contexts.length > 0;
    }
    return false;
  }

  async function ensureOffscreenDocument(): Promise<void> {
    if (await hasOffscreenDocument()) {
      await waitForOffscreenPort();
      return;
    }
    if (!creatingOffscreen) {
      creatingOffscreen = chrome.offscreen
        .createDocument({
          url: OFFSCREEN_DOCUMENT_PATH,
          reasons: [chrome.offscreen.Reason.USER_MEDIA],
          justification: 'Capture tab audio stream for real-time ASR while keeping local playback audible.',
        })
        .finally(() => {
          creatingOffscreen = null;
        });
    }
    await creatingOffscreen;
    await waitForOffscreenPort();
  }

  function waitForOffscreenPort(timeoutMs = 3000): Promise<void> {
    if (offscreenPort) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        offscreenReadyResolvers = offscreenReadyResolvers.filter((fn) => fn !== done);
        resolve();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      offscreenReadyResolvers.push(done);
    });
  }

  function flushOffscreenQueue(): void {
    if (!offscreenPort) return;
    while (pendingOffscreenMessages.length > 0) {
      const next = pendingOffscreenMessages.shift();
      if (!next) break;
      try {
        offscreenPort.postMessage(next);
      } catch {
        pendingOffscreenMessages.unshift(next);
        break;
      }
    }
  }

  function sendToOffscreen(msg: BackgroundToOffscreenMessage): void {
    if (offscreenPort) {
      try {
        offscreenPort.postMessage(msg);
        return;
      } catch {
        offscreenPort = null;
      }
    }
    pendingOffscreenMessages.push(msg);
  }

  async function closeOffscreenIfIdle(): Promise<void> {
    try {
      if (await hasOffscreenDocument()) {
        await chrome.offscreen.closeDocument();
      }
    } catch {
      // ignore if already closed
    }
  }

  async function sendToTab(tabId: number, msg: BackgroundToClientMessage): Promise<void> {
    try {
      await chrome.tabs.sendMessage(tabId, msg);
    } catch {
      // Tab may not have content script loaded or was just closed.
    }
  }

  function broadcast(msg: BackgroundToClientMessage): void {
    try {
      const maybePromise = chrome.runtime.sendMessage(msg);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // No popup/options/studio listeners currently open.
    }
  }

  async function updateBadge(tabId: number, mode: BadgeMode): Promise<void> {
    try {
      switch (mode) {
        case 'ready-auth':
          await chrome.action.setBadgeText({ tabId, text: '1' });
          await chrome.action.setBadgeBackgroundColor({ tabId, color: '#6366F1' });
          break;
        case 'live':
          await chrome.action.setBadgeText({ tabId, text: 'LIVE' });
          await chrome.action.setBadgeBackgroundColor({ tabId, color: '#10B981' });
          break;
        case 'error':
          await chrome.action.setBadgeText({ tabId, text: '!' });
          await chrome.action.setBadgeBackgroundColor({ tabId, color: '#EF4444' });
          break;
        case 'clear':
          await chrome.action.setBadgeText({ tabId, text: '' });
          break;
      }
    } catch {
      // Tab closed or unavailable
    }
  }

  async function setTabPopupEnabled(tabId: number, enabled: boolean): Promise<void> {
    try {
      await chrome.action.setPopup({ tabId, popup: enabled ? POPUP_PATH : '' });
    } catch {
      // ignore
    }
  }

  function tryImmediateTabCapture(tabId: number): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
          if (chrome.runtime.lastError || !streamId) {
            resolve(null);
            return;
          }
          resolve(streamId);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function requestMainTimedtext(
    tabId: number,
    payload: { url: string; videoKey: string; languageCode?: string },
  ): Promise<void> {
    const msg = { type: 'REQUEST_MAIN_TIMEDTEXT' as const, ...payload };
    const ports = keepalivePortsByTab.get(tabId);
    if (ports) {
      for (const port of Array.from(ports)) {
        try {
          port.postMessage(msg);
        } catch {
          ports.delete(port);
        }
      }
    }
    try {
      await chrome.tabs.sendMessage(tabId, msg);
    } catch {
      // Content script may not be ready
    }
  }

  async function probeTabNativeSubtitles(
    tabId: number,
    videoKey?: string,
  ): Promise<VideoContext | undefined> {
    return probeTabVideoContext(tabId, videoKey);
  }

  async function syncTabVideoContextFromUrl(tabId: number): Promise<void> {
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return;
    }
    const urlCtx = deriveVideoContextFromTabUrl(tab?.url, tab?.title);
    if (!urlCtx) return;

    const snap = orchestrator.getTabStateSnapshot(tabId);
    const sameVideo = isSameTabVideoContext(snap.videoKey, urlCtx);
    const probeGuardKey = `${tabId}:${urlCtx.videoKey}`;
    if (sameVideo) {
      if (snap.hasNativeSubtitles || urlCtx.platform !== 'youtube' || probedNoSubTabKeys.has(probeGuardKey)) {
        return;
      }
      probedNoSubTabKeys.add(probeGuardKey);
      if (probedNoSubTabKeys.size > 120) {
        probedNoSubTabKeys.clear();
      }
    } else {
      probedNoSubTabKeys.delete(probeGuardKey);
    }

    const probed = await probeTabNativeSubtitles(tabId, urlCtx.videoKey);
    await orchestrator.handleVideoDetected(tabId, probed ?? urlCtx, 0);
  }

  const orchestrator = new SubtitleOrchestrator({
    sendToTab,
    broadcast,
    updateBadge,
    setTabPopupEnabled,
    startOffscreenCapture: async (payload) => {
      await ensureOffscreenDocument();
      sendToOffscreen({ type: 'OFFSCREEN_START_CAPTURE', ...payload });
    },
    stopOffscreenCapture: async (tabId, reason) => {
      sendToOffscreen({ type: 'OFFSCREEN_STOP_CAPTURE', tabId, reason });
    },
    sendToOffscreen,
    closeOffscreenIfIdle,
    tryImmediateTabCapture,
    requestMainTimedtext,
    probeTabNativeSubtitles,
  });

  void orchestrator.hydrateSessionState();
  setTimeout(() => {
    void reinjectOpenVideoTabs();
  }, 500);

  // Port connections:
  // 1) 'subflow-keepalive-port' from Player Content Script / UI (resets MV3 30s SW idle timer & reconciles state)
  // 2) OFFSCREEN_PORT_NAME from Offscreen Document
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === KEEPALIVE_PORT_NAME) {
      const senderTabId = port.sender?.tab?.id;
      if (typeof senderTabId === 'number') {
        registerKeepalivePort(senderTabId, port);
      }

      port.onMessage.addListener((raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const rec = raw as { type?: unknown; tabId?: unknown; videoKey?: unknown };
        if (rec.type !== 'KEEPALIVE_PING') return;

        const resolvedTabId =
          typeof rec.tabId === 'number' ? rec.tabId : port.sender?.tab?.id;
        const videoKey = typeof rec.videoKey === 'string' ? rec.videoKey : undefined;
        if (typeof resolvedTabId === 'number') {
          registerKeepalivePort(resolvedTabId, port);
        }

        const state = orchestrator.getTabStateSnapshot(resolvedTabId, videoKey);
        try {
          port.postMessage({ type: 'KEEPALIVE_PONG', state });
        } catch {
          unregisterKeepalivePort(port);
        }
      });

      port.onDisconnect.addListener(() => {
        unregisterKeepalivePort(port);
      });
      return;
    }

    if (port.name !== OFFSCREEN_PORT_NAME) return;
    offscreenPort = port;

    port.onMessage.addListener((raw: unknown) => {
      if (!isOffscreenToBackgroundMessage(raw)) return;
      if (raw.type === 'OFFSCREEN_READY') {
        flushOffscreenQueue();
      }
      void orchestrator.handleOffscreenMessage(raw);
    });

    port.onDisconnect.addListener(() => {
      if (offscreenPort === port) {
        offscreenPort = null;
      }
    });

    const resolvers = offscreenReadyResolvers;
    offscreenReadyResolvers = [];
    for (const fn of resolvers) fn();
    flushOffscreenQueue();
  });

  // 仅当 awaiting_permission 动态 setPopup({ tabId, popup: '' }) 时触发：
  // 必须在任何 await 之前同步调用 chrome.tabCapture.getMediaStreamId！
  chrome.action.onClicked.addListener((tab) => {
    const tabId = tab.id;
    if (tabId === undefined || !isCapturableUrl(tab.url)) return;

    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      const errMsg = chrome.runtime.lastError?.message;
      void setTabPopupEnabled(tabId, true);
      if (errMsg || !streamId) {
        void sendToTab(tabId, {
          type: 'REQUEST_DISPLAY_MEDIA_FALLBACK',
          videoKey: '',
          reason: errMsg || '无法获取标签页音频流 ID',
        });
        return;
      }
      void orchestrator.startCaptureWithStreamId(tabId, streamId);
    });
  });

  // 快捷键 toggle-capture (Alt+Shift+S)：同样在任何 await 之前同步拿 streamId
  function triggerSyncCaptureForTab(tabId: number, tabUrl?: string): void {
    if (orchestrator.isCapturing(tabId)) {
      void orchestrator.handleStopAiSubtitle(tabId);
      return;
    }
    if (!isCapturableUrl(tabUrl)) return;

    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      const errMsg = chrome.runtime.lastError?.message;
      void setTabPopupEnabled(tabId, true);
      if (errMsg || !streamId) {
        void sendToTab(tabId, {
          type: 'COMMAND_TRIGGERED',
          command: 'toggle-capture',
        });
        return;
      }
      void orchestrator.startCaptureWithStreamId(tabId, streamId);
    });
  }

  chrome.commands.onCommand.addListener((command, tab) => {
    if (command !== 'toggle-capture') return;
    if (tab?.id !== undefined) {
      triggerSyncCaptureForTab(tab.id, tab.url);
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const active = tabs[0];
      if (active?.id !== undefined) {
        triggerSyncCaptureForTab(active.id, active.url);
      }
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'loading') {
      orchestrator.handleTabLoading(tabId, changeInfo.url || tab?.url);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void orchestrator.handleTabRemoved(tabId);
  });

  chrome.runtime.onInstalled.addListener(() => {
    void getSettings();
    void reinjectOpenVideoTabs();
  });

  async function resolveTargetTabId(
    explicitTabId: number | undefined,
    sender: chrome.runtime.MessageSender,
  ): Promise<number | undefined> {
    if (typeof explicitTabId === 'number') return explicitTabId;
    if (typeof sender.tab?.id === 'number') return sender.tab.id;
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0]?.id;
  }

  async function dispatchMessage(
    msg: ClientToBackgroundMessage,
    sender: chrome.runtime.MessageSender,
  ): Promise<MessageResponse> {
    try {
      await orchestrator.hydrateSessionState();
      switch (msg.type) {
        case 'VIDEO_DETECTED': {
          const tabId = await resolveTargetTabId(undefined, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(
            await orchestrator.handleVideoDetected(tabId, msg.context, sender.frameId),
          );
        }
        case 'NATIVE_CAPTION_DATA': {
          const tabId = await resolveTargetTabId(undefined, sender);
          if (tabId === undefined) return okResponse({ accepted: false });
          return okResponse(await orchestrator.handleNativeCaptionData(tabId, msg));
        }
        case 'TEXT_TRACK_CUES': {
          const tabId = await resolveTargetTabId(undefined, sender);
          if (tabId === undefined) return okResponse({ accepted: false, cueCount: 0 });
          return okResponse(await orchestrator.handleTextTrackCues(tabId, msg));
        }
        case 'REQUEST_AI_SUBTITLE': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          if (!msg.context?.videoKey) {
            await syncTabVideoContextFromUrl(tabId);
          }
          return okResponse(await orchestrator.handleRequestAiSubtitle(tabId, msg));
        }
        case 'STOP_AI_SUBTITLE': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(await orchestrator.handleStopAiSubtitle(tabId));
        }
        case 'PAUSE_OR_RESUME_JOB': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(await orchestrator.handlePauseOrResume(tabId, msg.paused));
        }
        case 'GET_TAB_STATE': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          const isFromSelfTab = typeof sender.tab?.id === 'number' && sender.tab.id === tabId;
          if (!isFromSelfTab) {
            await syncTabVideoContextFromUrl(tabId);
          }
          return okResponse(
            await orchestrator.handleGetTabState(tabId, { skipProbe: isFromSelfTab }),
          );
        }
        case 'GET_TRACK_CUES':
          return okResponse(await orchestrator.handleGetTrackCues(msg.baseKey, msg.translationKey));
        case 'SWITCH_TRACK': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(await orchestrator.handleSwitchTrack(tabId, msg.videoKey, msg.baseKey));
        }
        case 'SWITCH_TARGET_LANG': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(
            await orchestrator.handleSwitchTargetLang(tabId, msg.videoKey, msg.targetLang),
          );
        }
        case 'REGENERATE_VIDEO': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(
            await orchestrator.handleRegenerateVideo(tabId, msg.videoKey, msg.scope),
          );
        }
        case 'RETRY_FAILED_TRANSLATIONS': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(
            await orchestrator.handleRetryFailedTranslations(tabId, msg.videoKey, msg.cueIds),
          );
        }
        case 'TIMELINE_SYNC': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return okResponse({ ok: true });
          return okResponse(await orchestrator.handleTimelineSync(tabId, msg.event));
        }
        case 'START_DISPLAY_MEDIA_SESSION': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(await orchestrator.handleStartDisplayMediaSession(tabId, msg));
        }
        case 'DISPLAY_MEDIA_AUDIO_CHUNK': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return okResponse({ accepted: false });
          return okResponse(await orchestrator.handleDisplayMediaAudioChunk(tabId, msg));
        }
        case 'STOP_DISPLAY_MEDIA_SESSION': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return okResponse({ stopped: true });
          return okResponse(await orchestrator.handleStopDisplayMediaSession(tabId));
        }
        case 'GET_SETTINGS':
          return okResponse(await getSettings());
        case 'UPDATE_SETTINGS': {
          const updated = await updateSettings(msg.patch);
          await orchestrator.handleSettingsChanged(updated);
          return okResponse(updated);
        }
        case 'RESET_SETTINGS': {
          const reset = await resetSettings();
          await orchestrator.handleSettingsChanged(reset);
          return okResponse(reset);
        }
        case 'TEST_LLM': {
          const provider = createLlmProvider(msg.profile);
          return okResponse(await provider.healthCheck());
        }
        case 'TEST_ASR': {
          const provider = createAsrProvider(msg.profile);
          return okResponse(await provider.healthCheck());
        }
        case 'TEST_COMPANION': {
          const client = createCompanionClient(msg.config);
          return okResponse(await client.healthCheck());
        }
        case 'LIST_CACHE':
          return okResponse(await orchestrator.handleCacheList(msg.query, msg.limit));
        case 'GET_CACHE_STATS':
          return okResponse(await orchestrator.handleCacheStats());
        case 'DELETE_CACHE_VIDEO':
          return okResponse(await orchestrator.handleDeleteCacheVideo(msg.videoKey, msg.baseKey));
        case 'PIN_CACHE_VIDEO':
          return okResponse(await orchestrator.handlePinCacheVideo(msg.baseKey, msg.pinned));
        case 'CLEAR_ALL_CACHE':
          return okResponse(await orchestrator.handleClearAllCache(msg.keepPinned));
        case 'EXPORT_TRACK':
          return okResponse(await orchestrator.handleExportTrack(msg));
        case 'IMPORT_SUBTITLE': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          return okResponse(await orchestrator.handleImportSubtitle(tabId, msg));
        }
        case 'REQUEST_HOST_PERMISSION': {
          const pattern = normalizeOriginPattern(msg.origin);
          const granted = await chrome.permissions.request({ origins: [pattern] });
          return okResponse({ granted, origin: pattern });
        }
        case 'CHECK_HOST_PERMISSION': {
          const pattern = normalizeOriginPattern(msg.origin);
          const granted = await chrome.permissions.contains({ origins: [pattern] });
          return okResponse({ granted, origin: pattern });
        }
        case 'SET_CAPTURE_READY_BADGE': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return okResponse({ ready: false });
          return okResponse(await orchestrator.handleSetCaptureReadyBadge(tabId, msg.ready));
        }
        case 'OPEN_OPTIONS': {
          if (msg.tab) {
            const targetUrl = chrome.runtime.getURL(`options.html#${encodeURIComponent(msg.tab)}`);
            const baseUrl = chrome.runtime.getURL('options.html');
            const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
            if (existing[0]?.id !== undefined) {
              await chrome.tabs.update(existing[0].id, { active: true, url: targetUrl });
              if (existing[0].windowId !== undefined) {
                await chrome.windows.update(existing[0].windowId, { focused: true });
              }
            } else {
              await chrome.tabs.create({ url: targetUrl });
            }
          } else {
            await chrome.runtime.openOptionsPage();
          }
          return okResponse({ opened: true });
        }
        case 'OPEN_STUDIO_PAGE': {
          const suffix = msg.demo ? '?demo=1' : '';
          const studioUrl = chrome.runtime.getURL(`/${STUDIO_DOCUMENT_PATH}${suffix}`);
          await chrome.tabs.create({ url: studioUrl });
          return okResponse({ opened: true });
        }
        case 'TOGGLE_SIDEBAR_IN_TAB': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId !== undefined) {
            await sendToTab(tabId, { type: 'COMMAND_TRIGGERED', command: 'toggle-sidebar' });
          }
          return okResponse({ ok: true });
        }
        case 'TOGGLE_SUBTITLES_IN_TAB': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId !== undefined) {
            await sendToTab(tabId, { type: 'COMMAND_TRIGGERED', command: 'toggle-subtitles' });
          }
          return okResponse({ ok: true });
        }
        case 'CLEAR_JOB_ERROR': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          if (tabId === undefined) return errResponse('NO_VIDEO', 'Missing tabId.');
          return okResponse(await orchestrator.handleClearJobError(tabId));
        }
        case 'GENERATE_VIDEO_SUMMARY':
          return okResponse(await orchestrator.handleGenerateVideoSummary(msg));
        case 'GET_VIDEO_SUMMARY':
          return okResponse(await orchestrator.handleGetVideoSummary(msg.videoKey));
        case 'GET_VIDEO_GLOSSARY':
          return okResponse(await orchestrator.handleGetVideoGlossary(msg.videoKey));
        case 'SAVE_VIDEO_GLOSSARY':
          return okResponse(await orchestrator.handleSaveVideoGlossary(msg));
        case 'EXTRACT_VIDEO_GLOSSARY':
          return okResponse(await orchestrator.handleExtractVideoGlossary(msg));
        case 'UPDATE_CUE_TEXT': {
          const tabId = await resolveTargetTabId(msg.tabId, sender);
          return okResponse(await orchestrator.handleUpdateCueText(tabId, msg));
        }
        case 'LOOKUP_WORD':
          return okResponse(await orchestrator.handleLookupWord(msg));
        case 'TRANSCRIBE_AUDIO_BLOB':
          return okResponse(await orchestrator.handleTranscribeAudioBlob(msg));
        case 'RUN_TEXT_PIPELINE':
          return okResponse(await orchestrator.handleRunTextPipeline(msg));
        case 'GET_TELEMETRY':
          return okResponse(await orchestrator.handleGetTelemetry());
        case 'RESET_TELEMETRY':
          return okResponse(await orchestrator.handleResetTelemetry());
      }
    } catch (err) {
      if (err instanceof ProviderError) {
        return errResponse(err.code, err.message, {
          detail: err.detail,
          retryable: err.retryable,
        });
      }
      return errResponse('UNKNOWN', err instanceof Error ? err.message : String(err), {
        retryable: false,
      });
    }
  }

  chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    if (!isClientToBackgroundMessage(raw)) return false;
    void dispatchMessage(raw, sender).then(sendResponse);
    return true;
  });
});
