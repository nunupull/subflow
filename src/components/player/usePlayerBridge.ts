import { useCallback, useEffect, useRef, useState } from 'react';
import { parseBilibiliPlayerInfo } from '@/core/parsers/bilibili';
import { parseYoutubePlayerResponse } from '@/core/parsers/youtube-player';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import {
  buildVideoKey,
  createDefaultSettings,
  createIdleJobState,
  normalizeLanguageCode,
} from '@/shared/constants';
import {
  createIsolatedMessage,
  isBackgroundToClientMessage,
  isMainToIsolatedMessage,
  type NativeCaptionPayloadFormat,
} from '@/shared/messages';
import type {
  ExtensionSettings,
  NativeCaptionTrackInfo,
  RawCue,
  SubtitleCue,
  SubtitleJobState,
  TimeRangeMs,
  VideoContext,
} from '@/shared/types';
import { isExtensionContextValid, mergeCues, sendBgMessage, startVisibilityAwareInterval } from './runtime';

const NATIVE_TRACK_LABEL_PREFIX = 'SubFlow';
const KEEPALIVE_PORT_NAME = 'subflow-keepalive-port';
const KEEPALIVE_PING_INTERVAL_MS = 14_000;
const TAB_STATE_RECONCILE_INTERVAL_MS = 8_000;
const MAX_AUTO_HEAL_ATTEMPTS = 2;
const ACTIVE_START_GRACE_MS = 2_400;

function isJobActivelyProcessing(state: SubtitleJobState): boolean {
  const { uiPhase, jobPhase, mode } = state;
  if (jobPhase === 'error' || jobPhase === 'cancelled' || jobPhase === 'paused') {
    return false;
  }
  const activeUi =
    uiPhase === 'fetching_source' ||
    uiPhase === 'queued_transcribing' ||
    uiPhase === 'segmenting_translating' ||
    uiPhase === 'partial_ready';
  if (!activeUi) return false;
  if (mode === 'stream') {
    return (
      jobPhase === 'capturing' ||
      jobPhase === 'transcribing' ||
      uiPhase === 'queued_transcribing' ||
      uiPhase === 'partial_ready'
    );
  }
  return true;
}

export type PlayerBridgeCommand =
  | 'toggle-capture'
  | 'toggle-subtitles'
  | 'toggle-sidebar'
  | 'toggle-mode'
  | 'toggle-loop-cue'
  | 'prev-cue'
  | 'next-cue';

export interface PlayerBridgeOptions {
  video: HTMLVideoElement;
  initialContext: VideoContext;
  isBareVideoFullscreen: boolean;
  onUrlChanged?: (href: string) => void;
  onCommand?: (command: PlayerBridgeCommand) => void;
  onRequestDisplayMediaFallback?: (reason: string) => void;
  onCacheHitToast?: () => void;
}

export interface PlayerBridgeState {
  videoContext: VideoContext;
  jobState: SubtitleJobState;
  settings: ExtensionSettings;
  cues: SubtitleCue[];
  trackCuesByKey: Record<string, SubtitleCue[]>;
  coveredRanges: TimeRangeMs[];
  isPictureInPicture: boolean;
  getEpochId: () => number;
  setJobState: React.Dispatch<React.SetStateAction<SubtitleJobState>>;
  setSettings: React.Dispatch<React.SetStateAction<ExtensionSettings>>;
  setCues: React.Dispatch<React.SetStateAction<SubtitleCue[]>>;
  applyEditedCue: (baseKey: string, updatedCue: SubtitleCue) => void;
  loadTrackCues: (baseKey: string) => Promise<SubtitleCue[]>;
  syncTimelineNow: (incrementEpoch?: boolean) => void;
}

function inferLangFromUrl(url: string): { lang: string; isAuto: boolean } {
  try {
    const parsed = new URL(url, window.location.href);
    const lang = parsed.searchParams.get('tlang') || parsed.searchParams.get('lang') || 'auto';
    const kind = parsed.searchParams.get('kind') || '';
    return {
      lang: normalizeLanguageCode(lang),
      isAuto: kind === 'asr' || lang.toLowerCase().startsWith('ai-'),
    };
  } catch {
    return { lang: 'auto', isAuto: false };
  }
}

function extractRawCuesFromTextTrack(track: TextTrack): RawCue[] {
  const list = track.cues;
  if (!list || list.length === 0) return [];
  const cues: RawCue[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i] as VTTCue;
    const rawText = typeof item.text === 'string' ? item.text : '';
    const text = rawText.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const startMs = Math.max(0, Math.round((item.startTime || 0) * 1000));
    const endMs = Math.max(startMs + 100, Math.round((item.endTime || 0) * 1000));
    cues.push({
      id: `tt-${track.language || 'unk'}-${i}-${startMs}`,
      startMs,
      endMs,
      text,
    });
  }
  return cues;
}

function collectHtml5TrackInfos(video: HTMLVideoElement): NativeCaptionTrackInfo[] {
  const infos: NativeCaptionTrackInfo[] = [];
  const seen = new Set<string>();
  const trackEls = video.querySelectorAll('track');
  trackEls.forEach((el, idx) => {
    const kind = (el.kind || 'subtitles').toLowerCase();
    if (kind !== 'subtitles' && kind !== 'captions') return;
    if (el.label?.startsWith(NATIVE_TRACK_LABEL_PREFIX)) return;
    const lang = normalizeLanguageCode(el.srclang || 'en');
    const label = el.label?.trim() || lang;
    const dedupKey = `${lang}|${label.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    const src = el.src?.trim();
    const lowerSrc = src?.toLowerCase() ?? '';
    const format: NativeCaptionTrackInfo['format'] = lowerSrc.endsWith('.srt')
      ? 'srt'
      : lowerSrc.endsWith('.ttml') || lowerSrc.endsWith('.dfxp') || lowerSrc.endsWith('.xml')
        ? 'ttml'
        : 'webvtt';
    infos.push({
      id: `html5-el-${lang}-${idx}`,
      languageCode: lang,
      languageName: label,
      isAutoGenerated: /auto|自动|asr/i.test(label),
      ...(src ? { url: src, format } : {}),
    });
  });

  if (video.textTracks) {
    for (let i = 0; i < video.textTracks.length; i++) {
      const tt = video.textTracks[i];
      if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
      if (tt.label?.startsWith(NATIVE_TRACK_LABEL_PREFIX)) continue;
      const lang = normalizeLanguageCode(tt.language || 'en');
      const label = tt.label?.trim() || lang;
      const dedupKey = `${lang}|${label.toLowerCase()}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      infos.push({
        id: `html5-tt-${lang}-${i}`,
        languageCode: lang,
        languageName: label,
        isAutoGenerated: /auto|自动|asr/i.test(label),
      });
    }
  }
  return infos;
}

export function usePlayerBridge(options: PlayerBridgeOptions): PlayerBridgeState {
  const { video, initialContext, isBareVideoFullscreen } = options;

  const [videoContext, setVideoContext] = useState<VideoContext>(() => {
    if (
      (initialContext.platform === 'web' ||
        initialContext.platform === 'x' ||
        initialContext.platform === 'mooc' ||
        initialContext.platform === 'vimeo') &&
      initialContext.nativeTracks.length === 0
    ) {
      const html5Tracks = collectHtml5TrackInfos(video);
      if (html5Tracks.length > 0) {
        return {
          ...initialContext,
          nativeTracks: html5Tracks,
          hasNativeSubtitles: true,
        };
      }
    }
    return initialContext;
  });

  const [jobState, setJobState] = useState<SubtitleJobState>(() =>
    createIdleJobState(-1, initialContext.videoKey),
  );
  const [settings, setSettings] = useState<ExtensionSettings>(() => createDefaultSettings());
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [trackCuesByKey, setTrackCuesByKey] = useState<Record<string, SubtitleCue[]>>({});
  const [coveredRanges, setCoveredRanges] = useState<TimeRangeMs[]>([]);
  const [isPictureInPicture, setIsPictureInPicture] = useState<boolean>(
    () => typeof document !== 'undefined' && document.pictureInPictureElement === video,
  );

  const contextRef = useRef<VideoContext>(videoContext);
  contextRef.current = videoContext;
  const jobStateRef = useRef<SubtitleJobState>(jobState);
  jobStateRef.current = jobState;
  const settingsRef = useRef<ExtensionSettings>(settings);
  settingsRef.current = settings;
  const callbacksRef = useRef(options);
  callbacksRef.current = options;
  const epochRef = useRef(1);
  const reportedCacheToastRef = useRef<string>('');
  const sentCaptionsRef = useRef<Set<string>>(new Set());
  const handshakeSentRef = useRef(false);
  const initialReportDoneRef = useRef(false);
  const lastReportedSigRef = useRef('');
  const trackCuesRef = useRef<Record<string, SubtitleCue[]>>({});
  trackCuesRef.current = trackCuesByKey;
  const nativeFallbackTrackRef = useRef<TextTrack | null>(null);
  const autoHealCountRef = useRef(0);
  const selfHealInFlightRef = useRef(false);
  const selfHealPrepRef = useRef(false);
  const activeSinceRef = useRef(0);
  const prevUiPhaseRef = useRef<SubtitleJobState['uiPhase']>(jobState.uiPhase);
  const lastMainTimedtextReqRef = useRef<{ sig: string; at: number }>({ sig: '', at: 0 });
  const cuesCountRef = useRef(0);
  cuesCountRef.current = cues.length;
  const translatedCuesCountRef = useRef(0);
  translatedCuesCountRef.current = cues.reduce(
    (acc, item) => acc + (item.translationStatus === 'done' ? 1 : 0),
    0,
  );

  const getEpochId = useCallback(() => epochRef.current, []);

  // 监听画中画（Picture-in-Picture）进入与退出，驱动原生 VTTCue 字幕轨道同步
  useEffect(() => {
    const syncPip = () => {
      setIsPictureInPicture(document.pictureInPictureElement === video);
    };
    const onEnterPip = () => setIsPictureInPicture(true);
    const onLeavePip = () => setIsPictureInPicture(false);

    syncPip();
    video.addEventListener('enterpictureinpicture', onEnterPip);
    video.addEventListener('leavepictureinpicture', onLeavePip);
    return () => {
      video.removeEventListener('enterpictureinpicture', onEnterPip);
      video.removeEventListener('leavepictureinpicture', onLeavePip);
    };
  }, [video]);

  const applyEditedCue = useCallback((baseKey: string, updatedCue: SubtitleCue) => {
    const existing = trackCuesRef.current[baseKey];
    if (existing) {
      const nextList = mergeCues(existing, [updatedCue], 'upsert');
      trackCuesRef.current = { ...trackCuesRef.current, [baseKey]: nextList };
      setTrackCuesByKey(trackCuesRef.current);
    }
    const activeKey = jobStateRef.current.activeTrackBaseKey;
    if (!activeKey || activeKey === baseKey) {
      setCues((prev) => mergeCues(prev, [updatedCue], 'upsert'));
    }
  }, []);

  const reportVideoContext = useCallback(async (ctx: VideoContext, force = false) => {
    const sig = `${ctx.videoKey}|${ctx.title}|${ctx.hasNativeSubtitles}|${ctx.nativeTracks.map((t) => `${t.id}:${t.url ?? ''}`).join(',')}|${Boolean(ctx.needLoginForSubtitles)}`;
    contextRef.current = ctx;
    setVideoContext(ctx);
    if (!force && sig === lastReportedSigRef.current) {
      return;
    }
    lastReportedSigRef.current = sig;
    const res = await sendBgMessage({ type: 'VIDEO_DETECTED', context: ctx });
    if (res.ok && res.data?.state) {
      const next = res.data.state;
      setJobState(next);
      setCoveredRanges(next.coveredRanges ?? []);
      if (
        next.cached &&
        next.uiPhase === 'ready' &&
        reportedCacheToastRef.current !== ctx.videoKey
      ) {
        reportedCacheToastRef.current = ctx.videoKey;
        callbacksRef.current.onCacheHitToast?.();
      }
      if (next.activeTrackBaseKey) {
        const cuesRes = await sendBgMessage({
          type: 'GET_TRACK_CUES',
          baseKey: next.activeTrackBaseKey,
          translationKey: next.activeTranslationKey,
        });
        if (cuesRes.ok && cuesRes.data) {
          setCues(cuesRes.data.cues);
          setCoveredRanges(cuesRes.data.coveredRanges ?? next.coveredRanges ?? []);
          setTrackCuesByKey((prev) => ({
            ...prev,
            [next.activeTrackBaseKey as string]: cuesRes.data.cues,
          }));
        }
      }
    }
  }, []);

  const syncTimelineNow = useCallback(
    (incrementEpoch = false) => {
      if (incrementEpoch) {
        epochRef.current += 1;
      }
      const key = contextRef.current.videoKey;
      if (!key) return;
      void sendBgMessage({
        type: 'TIMELINE_SYNC',
        videoKey: key,
        event: {
          epochId: epochRef.current,
          videoTimeMs: Math.max(0, Math.round((video.currentTime || 0) * 1000)),
          playbackRate: video.playbackRate || 1,
          paused: video.paused,
        },
      });
    },
    [video],
  );

  const loadTrackCues = useCallback(async (baseKey: string): Promise<SubtitleCue[]> => {
    const cached = trackCuesRef.current[baseKey];
    if (cached && cached.length > 0) {
      return cached;
    }
    const res = await sendBgMessage({
      type: 'GET_TRACK_CUES',
      baseKey,
    });
    if (res.ok && res.data) {
      setTrackCuesByKey((prev) => ({ ...prev, [baseKey]: res.data.cues }));
      return res.data.cues;
    }
    return [];
  }, []);

  // 初始上下文变更时重置状态并向后台汇报
  useEffect(() => {
    sentCaptionsRef.current.clear();
    reportedCacheToastRef.current = '';
    lastReportedSigRef.current = '';
    handshakeSentRef.current = false;
    initialReportDoneRef.current = false;
    autoHealCountRef.current = 0;
    selfHealInFlightRef.current = false;
    selfHealPrepRef.current = false;
    activeSinceRef.current = 0;
    epochRef.current += 1;
    setCues([]);
    setTrackCuesByKey({});
    setCoveredRanges([]);
    setJobState(createIdleJobState(-1, initialContext.videoKey));

    let nextCtx = initialContext;
    if (
      (initialContext.platform === 'web' ||
        initialContext.platform === 'x' ||
        initialContext.platform === 'mooc' ||
        initialContext.platform === 'vimeo') &&
      initialContext.nativeTracks.length === 0
    ) {
      const html5Tracks = collectHtml5TrackInfos(video);
      if (html5Tracks.length > 0) {
        nextCtx = {
          ...initialContext,
          nativeTracks: html5Tracks,
          hasNativeSubtitles: true,
        };
      }
    }
    contextRef.current = nextCtx;
    setVideoContext(nextCtx);

    let cancelled = false;
    const snapshotTimers: number[] = [];
    const postSnapshotRequest = () => {
      if (cancelled || contextRef.current.hasNativeSubtitles) return;
      try {
        window.postMessage(createIsolatedMessage({ type: 'REQUEST_SNAPSHOT' }), '*');
      } catch {
        // 忽略 postMessage 异常
      }
    };
    const onLoadedMetadata = () => {
      postSnapshotRequest();
    };
    video.addEventListener('loadedmetadata', onLoadedMetadata);

    void (async () => {
      const stateRes = await sendBgMessage({ type: 'GET_TAB_STATE' });
      if (!cancelled && stateRes.ok && stateRes.data) {
        setSettings(stateRes.data.settings);
      } else {
        const setRes = await sendBgMessage({ type: 'GET_SETTINGS' });
        if (!cancelled && setRes.ok && setRes.data) {
          setSettings(setRes.data);
        }
      }
      if (cancelled) return;

      // 若等待 GET_TAB_STATE 期间已收到 MAIN world 实时消息（如 B 站 cid / 原生字幕轨），合并最新上下文绝不倒退覆盖
      const latest = contextRef.current;
      const hasNewerMainData =
        latest.videoKey !== nextCtx.videoKey ||
        latest.hasNativeSubtitles ||
        latest.nativeTracks.length > nextCtx.nativeTracks.length ||
        Boolean(latest.needLoginForSubtitles);
      const ctxToReport: VideoContext = hasNewerMainData
        ? {
            ...nextCtx,
            ...latest,
            nativeTracks:
              latest.nativeTracks.length > 0 ? latest.nativeTracks : nextCtx.nativeTracks,
            hasNativeSubtitles: latest.hasNativeSubtitles || nextCtx.hasNativeSubtitles,
          }
        : nextCtx;

      await reportVideoContext(ctxToReport, true);
      if (cancelled) return;
      initialReportDoneRef.current = true;

      // 在初始 VIDEO_DETECTED 完成汇报后再向 MAIN world 握手回放快照，防止旧 videoKey 反向覆盖清空已捕获字幕
      if (!handshakeSentRef.current) {
        handshakeSentRef.current = true;
        try {
          window.postMessage(createIsolatedMessage({ type: 'PING' }), '*');
        } catch {
          // 忽略 postMessage 异常
        }
      }

      // YouTube / Bilibili 播放器数据往往异步水合，分阶段补拉快照直到发现原生字幕轨
      if (nextCtx.platform === 'youtube' || nextCtx.platform === 'bilibili') {
        for (const delay of [450, 1300, 2600]) {
          snapshotTimers.push(window.setTimeout(postSnapshotRequest, delay));
        }
      }
    })();

    return () => {
      cancelled = true;
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      for (const timer of snapshotTimers) {
        window.clearTimeout(timer);
      }
    };
  }, [initialContext, reportVideoContext, video]);

  // 监听 MAIN <-> ISOLATED postMessage
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      if (!isMainToIsolatedMessage(event.data)) return;
      const msg = event.data;
      const cur = contextRef.current;

      switch (msg.type) {
        case 'BRIDGE_READY': {
          if (initialReportDoneRef.current && !handshakeSentRef.current) {
            handshakeSentRef.current = true;
            try {
              window.postMessage(createIsolatedMessage({ type: 'PING' }), '*');
            } catch {
              // 忽略
            }
          }
          break;
        }
        case 'URL_CHANGED': {
          callbacksRef.current.onUrlChanged?.(msg.href);
          break;
        }
        case 'YT_PLAYER_RESPONSE': {
          if (cur.platform !== 'youtube') break;
          const info = parseYoutubePlayerResponse(msg.payload);
          if (info.videoId && cur.videoId && info.videoId !== cur.videoId) {
            break;
          }
          const nextTracks =
            info.captionTracks.length > 0 ? info.captionTracks : cur.nativeTracks;
          const updated: VideoContext = {
            ...cur,
            title: info.title || cur.title,
            description: info.description ?? cur.description,
            channelName: info.channelName ?? cur.channelName,
            durationMs: info.durationMs ?? cur.durationMs,
            isLive: info.isLive,
            nativeTracks: nextTracks,
            hasNativeSubtitles: nextTracks.length > 0 || cur.hasNativeSubtitles,
          };
          void reportVideoContext(updated);
          break;
        }
        case 'YT_TIMEDTEXT_CAPTURED': {
          if (cur.platform !== 'youtube') break;
          let parsedUrl: URL | null = null;
          try {
            parsedUrl = new URL(msg.url, window.location.href);
          } catch {
            parsedUrl = null;
          }
          const urlVid = parsedUrl?.searchParams.get('v');
          if (urlVid && cur.videoId && urlVid !== cur.videoId) {
            break;
          }
          const dedupKey = `yt:${cur.videoKey}:${msg.url}:${msg.body.length}`;
          if (sentCaptionsRef.current.has(dedupKey)) break;
          sentCaptionsRef.current.add(dedupKey);
          const inferred = inferLangFromUrl(msg.url);
          const matchedTrack =
            cur.nativeTracks.find(
              (t) => t.url && (msg.url.includes(t.url) || t.url.includes(msg.url)),
            ) ?? cur.nativeTracks[0];
          const lang =
            inferred.lang !== 'auto'
              ? inferred.lang
              : matchedTrack?.languageCode || 'auto';
          const isAuto =
            parsedUrl?.searchParams.has('kind')
              ? inferred.isAuto
              : matchedTrack?.isAutoGenerated ?? inferred.isAuto;
          const format: NativeCaptionPayloadFormat =
            msg.fmt === 'srv3' ? 'youtube-srv3' : 'youtube-json3';
          if (!cur.hasNativeSubtitles) {
            const trackInfo: NativeCaptionTrackInfo = {
              id: `captured-${lang}`,
              languageCode: lang,
              languageName: lang,
              isAutoGenerated: isAuto,
              url: msg.url,
              format,
            };
            void reportVideoContext({
              ...cur,
              hasNativeSubtitles: true,
              nativeTracks: [trackInfo],
            });
          }
          void sendBgMessage({
            type: 'NATIVE_CAPTION_DATA',
            videoKey: cur.videoKey,
            platform: 'youtube',
            format,
            language: lang,
            isAutoGenerated: isAuto,
            payload: msg.body,
            sourceUrl: msg.url,
          });
          break;
        }
        case 'BILI_PLAYER_INFO': {
          if (cur.platform !== 'bilibili') break;
          const info = parseBilibiliPlayerInfo(msg.payload, window.location.href);
          const bothBv =
            /^bv[0-9a-z]+$/i.test(info.bvid || '') && /^bv[0-9a-z]+$/i.test(cur.videoId || '');
          if (bothBv && info.bvid!.toLowerCase() !== cur.videoId.toLowerCase()) break;
          const rawObj =
            msg.payload && typeof msg.payload === 'object'
              ? (msg.payload as Record<string, unknown>)
              : undefined;
          const videoData =
            rawObj?.videoData && typeof rawObj.videoData === 'object'
              ? (rawObj.videoData as Record<string, unknown>)
              : undefined;
          const extractedTitle =
            typeof videoData?.title === 'string' ? videoData.title.trim() : '';
          const effectiveVideoId = /^bv[0-9a-z]+$/i.test(cur.videoId)
            ? (info.bvid || cur.videoId)
            : cur.videoId;
          const nextPartId = info.cid || cur.partId;
          const nextVideoKey = buildVideoKey('bilibili', effectiveVideoId, nextPartId);
          const mergedTracks =
            info.captionTracks.length > 0 ? info.captionTracks : cur.nativeTracks;
          const updated: VideoContext = {
            ...cur,
            title: extractedTitle || cur.title,
            videoId: effectiveVideoId,
            partId: nextPartId,
            videoKey: nextVideoKey,
            nativeTracks: mergedTracks,
            hasNativeSubtitles: mergedTracks.length > 0 || cur.hasNativeSubtitles,
            needLoginForSubtitles: info.needLoginSubtitle || cur.needLoginForSubtitles,
          };
          void reportVideoContext(updated);
          break;
        }
        case 'BILI_SUBTITLE_CAPTURED': {
          if (cur.platform !== 'bilibili') break;
          const dedupKey = `bili:${cur.videoKey}:${msg.url}`;
          if (sentCaptionsRef.current.has(dedupKey)) break;
          sentCaptionsRef.current.add(dedupKey);
          const matched = cur.nativeTracks.find(
            (t) => t.url && msg.url.includes(t.url.replace(/^https?:/, '')),
          );
          const lang = matched?.languageCode || 'auto';
          const isAuto =
            matched?.isAutoGenerated ??
            (/ai_subtitle|aisubtitle/i.test(msg.url) || lang.startsWith('ai-'));
          if (!cur.hasNativeSubtitles) {
            void reportVideoContext({
              ...cur,
              hasNativeSubtitles: true,
              nativeTracks:
                cur.nativeTracks.length > 0
                  ? cur.nativeTracks
                  : [
                      {
                        id: 'bili-captured',
                        languageCode: lang,
                        languageName: 'Bilibili 字幕',
                        isAutoGenerated: isAuto,
                        url: msg.url,
                        format: 'bilibili-json',
                      },
                    ],
            });
          }
          void sendBgMessage({
            type: 'NATIVE_CAPTION_DATA',
            videoKey: cur.videoKey,
            platform: 'bilibili',
            format: 'bilibili-json',
            language: lang,
            isAutoGenerated: isAuto,
            payload: msg.payload,
            sourceUrl: msg.url,
          });
          break;
        }
        case 'HLS_SUBTITLE_CAPTURED': {
          if (msg.kind !== 'vtt' && msg.kind !== 'srt' && msg.kind !== 'ttml') break;
          const dedupKey = `hls:${cur.videoKey}:${msg.url}:${msg.body.length}`;
          if (sentCaptionsRef.current.has(dedupKey)) break;
          sentCaptionsRef.current.add(dedupKey);
          const format: NativeCaptionPayloadFormat =
            msg.kind === 'srt' ? 'srt' : msg.kind === 'ttml' ? 'ttml' : 'webvtt';
          if (!cur.hasNativeSubtitles) {
            const trackInfo: NativeCaptionTrackInfo = {
              id: `hls-${msg.kind}-${cur.nativeTracks.length}`,
              languageCode: 'auto',
              languageName: 'HLS Subtitles',
              isAutoGenerated: false,
              url: msg.url,
              format,
            };
            void reportVideoContext({
              ...cur,
              hasNativeSubtitles: true,
              nativeTracks: [trackInfo],
            });
          }
          void sendBgMessage({
            type: 'NATIVE_CAPTION_DATA',
            videoKey: cur.videoKey,
            platform: cur.platform,
            format,
            language: 'auto',
            isAutoGenerated: false,
            payload: msg.body,
            sourceUrl: msg.url,
          });
          break;
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [reportVideoContext]);

  // 通用 HTML5 / X / MOOC / Vimeo <track> / TextTrack 采集
  useEffect(() => {
    if (videoContext.platform === 'youtube' || videoContext.platform === 'bilibili') return;
    const cleanups: Array<() => void> = [];
    const boundTrackEls = new WeakSet<HTMLTrackElement>();
    const boundTextTracks = new WeakSet<TextTrack>();

    const harvestTrack = (tt: TextTrack) => {
      if (tt.kind !== 'subtitles' && tt.kind !== 'captions') return;
      if (tt.label?.startsWith(NATIVE_TRACK_LABEL_PREFIX)) return;
      if (tt.mode === 'disabled') {
        try {
          tt.mode = 'hidden';
        } catch {
          return;
        }
      }
      const flush = () => {
        const rawCues = extractRawCuesFromTextTrack(tt);
        if (rawCues.length === 0) return;
        const lang = normalizeLanguageCode(tt.language || 'en');
        const key = `tt:${contextRef.current.videoKey}:${lang}:${rawCues.length}`;
        if (sentCaptionsRef.current.has(key)) return;
        sentCaptionsRef.current.add(key);
        void sendBgMessage({
          type: 'TEXT_TRACK_CUES',
          videoKey: contextRef.current.videoKey,
          language: lang,
          isAutoGenerated: /auto|自动|asr/i.test(tt.label || ''),
          cues: rawCues,
          isStreaming: false,
        });
      };
      flush();
      if (!boundTextTracks.has(tt)) {
        boundTextTracks.add(tt);
        const onCueChange = () => flush();
        tt.addEventListener('cuechange', onCueChange);
        cleanups.push(() => tt.removeEventListener('cuechange', onCueChange));
      }
    };

    const scan = () => {
      const tracks = video.textTracks;
      if (tracks) {
        for (let i = 0; i < tracks.length; i++) {
          harvestTrack(tracks[i]);
        }
      }
      const infos = collectHtml5TrackInfos(video);
      if (
        infos.length > 0 &&
        (!contextRef.current.hasNativeSubtitles ||
          infos.length > contextRef.current.nativeTracks.length ||
          infos.some((info) => info.url && !contextRef.current.nativeTracks.some((t) => t.url === info.url)))
      ) {
        void reportVideoContext({
          ...contextRef.current,
          nativeTracks: infos,
          hasNativeSubtitles: true,
        });
      }
    };

    const bindTrackElements = () => {
      const trackEls = video.querySelectorAll('track');
      trackEls.forEach((el) => {
        if (boundTrackEls.has(el)) return;
        boundTrackEls.add(el);
        const onLoad = () => scan();
        el.addEventListener('load', onLoad);
        cleanups.push(() => el.removeEventListener('load', onLoad));
      });
    };

    bindTrackElements();
    scan();
    const onAddTrack = () => scan();
    video.textTracks?.addEventListener('addtrack', onAddTrack);
    cleanups.push(() => video.textTracks?.removeEventListener('addtrack', onAddTrack));

    if (typeof MutationObserver !== 'undefined') {
      const trackObserver = new MutationObserver(() => {
        bindTrackElements();
        scan();
      });
      trackObserver.observe(video, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'srclang', 'label', 'kind'],
      });
      cleanups.push(() => trackObserver.disconnect());
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }, [reportVideoContext, video, videoContext.platform, videoContext.videoKey]);

  // 转发后台 REQUEST_MAIN_TIMEDTEXT 回退请求至 MAIN world（加固真实 YouTube 未开 CC 时空包拉取）
  const handleRequestMainTimedtext = useCallback((rawMsg: unknown): boolean => {
    if (!rawMsg || typeof rawMsg !== 'object') return false;
    const rec = rawMsg as Record<string, unknown>;
    if (rec.type !== 'REQUEST_MAIN_TIMEDTEXT') return false;
    const curKey = contextRef.current.videoKey;
    const msgVideoKey = typeof rec.videoKey === 'string' ? rec.videoKey : '';
    if (msgVideoKey && curKey && msgVideoKey !== curKey) {
      return true;
    }
    const targetUrl = typeof rec.url === 'string' ? rec.url : '';
    const sig = `${curKey}|${targetUrl}`;
    const now = Date.now();
    if (
      lastMainTimedtextReqRef.current.sig === sig &&
      now - lastMainTimedtextReqRef.current.at < 800
    ) {
      return true;
    }
    lastMainTimedtextReqRef.current = { sig, at: now };

    if (curKey) {
      for (const key of Array.from(sentCaptionsRef.current)) {
        if (key.startsWith(`yt:${curKey}:`)) {
          sentCaptionsRef.current.delete(key);
        }
      }
    }
    try {
      window.postMessage(
        createIsolatedMessage({ type: 'REQUEST_YT_TIMEDTEXT', url: targetUrl }),
        '*',
      );
    } catch {
      // 忽略 postMessage 异常
    }
    return true;
  }, []);

  // 追踪活跃态生命周期，重置或维护自动自愈预算
  useEffect(() => {
    const prev = prevUiPhaseRef.current;
    const next = jobState.uiPhase;
    prevUiPhaseRef.current = next;
    if (next === 'idle' || next === 'ready') {
      autoHealCountRef.current = 0;
      activeSinceRef.current = 0;
    } else if (
      (prev === 'idle' || prev === 'error' || prev === 'ready' || prev === 'paused_or_hidden') &&
      isJobActivelyProcessing(jobState)
    ) {
      autoHealCountRef.current = 0;
      activeSinceRef.current = Date.now();
    } else if (activeSinceRef.current === 0 && isJobActivelyProcessing(jobState)) {
      activeSinceRef.current = Date.now();
    }
  }, [jobState]);

  // MV3 Service Worker 意外回收后的无缝续跑自愈（最多自动续跑 2 次，超限转为可点击重试错误）
  const triggerSelfHeal = useCallback(
    async (localSnapshot: SubtitleJobState) => {
      if (selfHealInFlightRef.current || !isExtensionContextValid()) return;
      const curKey = contextRef.current.videoKey;
      if (!curKey) return;

      if (autoHealCountRef.current >= MAX_AUTO_HEAL_ATTEMPTS) {
        const failState: SubtitleJobState = {
          ...localSnapshot,
          videoKey: curKey,
          jobPhase: 'error',
          uiPhase: 'error',
          error: {
            code: 'LLM_ERROR',
            message:
              '后台字幕生成连接多次中断，已保留已完成段落，请点击重试或切换响应更快的模型。',
            retryable: true,
          },
          updatedAt: Date.now(),
        };
        jobStateRef.current = failState;
        setJobState(failState);
        return;
      }

      autoHealCountRef.current += 1;
      selfHealInFlightRef.current = true;
      try {
        // 先恢复新 SW 实例中的视频上下文、播放点与 MAIN world 缓存的原始字幕载荷
        sentCaptionsRef.current.clear();
        try {
          window.postMessage(createIsolatedMessage({ type: 'PING' }), '*');
        } catch {
          // 忽略 postMessage 异常
        }

        selfHealPrepRef.current = true;
        try {
          await sendBgMessage({ type: 'VIDEO_DETECTED', context: contextRef.current });
        } finally {
          selfHealPrepRef.current = false;
        }
        syncTimelineNow(false);

        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, 60);
        });

        if (
          contextRef.current.videoKey !== curKey ||
          jobStateRef.current.jobPhase === 'cancelled' ||
          jobStateRef.current.uiPhase === 'idle'
        ) {
          return;
        }

        const forceMode =
          localSnapshot.mode === 'batch'
            ? 'batch'
            : localSnapshot.mode === 'stream'
              ? 'stream'
              : 'auto';
        const healRes = await sendBgMessage({
          type: 'REQUEST_AI_SUBTITLE',
          videoKey: curKey,
          forceMode,
          regenerate: false,
          context: contextRef.current,
        });

        if (contextRef.current.videoKey !== curKey) return;

        if (healRes.ok && healRes.data?.state) {
          const next = healRes.data.state;
          jobStateRef.current = next;
          setJobState(next);
          if (next.coveredRanges) {
            setCoveredRanges(next.coveredRanges);
          }
          if (next.activeTrackBaseKey) {
            const cuesRes = await sendBgMessage({
              type: 'GET_TRACK_CUES',
              baseKey: next.activeTrackBaseKey,
              translationKey: next.activeTranslationKey,
            });
            if (cuesRes.ok && cuesRes.data && contextRef.current.videoKey === curKey) {
              setCues(cuesRes.data.cues);
              setCoveredRanges(cuesRes.data.coveredRanges ?? next.coveredRanges ?? []);
              trackCuesRef.current = {
                ...trackCuesRef.current,
                [next.activeTrackBaseKey]: cuesRes.data.cues,
              };
              setTrackCuesByKey(trackCuesRef.current);
            }
          }
        } else if (!healRes.ok) {
          const errState: SubtitleJobState = {
            ...jobStateRef.current,
            videoKey: curKey,
            jobPhase: 'error',
            uiPhase: 'error',
            error: healRes.error,
            updatedAt: Date.now(),
          };
          jobStateRef.current = errState;
          setJobState(errState);
        }
      } finally {
        selfHealPrepRef.current = false;
        selfHealInFlightRef.current = false;
      }
    },
    [syncTimelineNow],
  );

  // 对账后台真实状态：自愈僵尸态 + 同步丢失的单向进度/完成态推送
  const reconcileRemoteState = useCallback(
    (remoteState: SubtitleJobState | undefined, remoteCues?: SubtitleCue[]) => {
      if (!remoteState || selfHealInFlightRef.current) return;
      const curKey = contextRef.current.videoKey;
      if (remoteState.videoKey && curKey && remoteState.videoKey !== curKey) {
        return;
      }

      const local = jobStateRef.current;
      if (isJobActivelyProcessing(local) && remoteState.jobPhase === 'idle') {
        const startedRefMs = Math.max(activeSinceRef.current, local.startedAt || 0);
        if (startedRefMs > 0 && Date.now() - startedRefMs < ACTIVE_START_GRACE_MS) {
          return;
        }
        void triggerSelfHeal(local);
        return;
      }

      if (remoteState.jobPhase === 'idle') {
        return;
      }

      if (
        remoteState.jobId &&
        local.jobId &&
        remoteState.jobId === local.jobId &&
        remoteState.updatedAt < local.updatedAt
      ) {
        return;
      }

      const stateChanged =
        remoteState.updatedAt > local.updatedAt ||
        remoteState.uiPhase !== local.uiPhase ||
        remoteState.jobPhase !== local.jobPhase ||
        remoteState.progress !== local.progress ||
        remoteState.etaSeconds !== local.etaSeconds ||
        remoteState.message !== local.message ||
        remoteState.completedCues !== local.completedCues ||
        remoteState.translatedCues !== local.translatedCues ||
        remoteState.failedTranslations !== local.failedTranslations ||
        remoteState.activeTrackBaseKey !== local.activeTrackBaseKey ||
        remoteState.error?.code !== local.error?.code ||
        remoteState.error?.message !== local.error?.message;

      if (stateChanged) {
        const prevActive = local.activeTrackBaseKey;
        jobStateRef.current = remoteState;
        setJobState(remoteState);
        if (remoteState.activeTrackBaseKey && remoteState.activeTrackBaseKey !== prevActive) {
          const cachedForActive = trackCuesRef.current[remoteState.activeTrackBaseKey];
          if (cachedForActive) {
            setCues(cachedForActive);
          }
        }
        if (remoteState.coveredRanges) {
          setCoveredRanges(remoteState.coveredRanges);
        }
        if (
          remoteState.cached &&
          remoteState.uiPhase === 'ready' &&
          curKey &&
          reportedCacheToastRef.current !== curKey
        ) {
          reportedCacheToastRef.current = curKey;
          callbacksRef.current.onCacheHitToast?.();
        }
      }

      if (remoteCues && remoteCues.length > 0) {
        const remoteDone = remoteCues.reduce(
          (acc, item) => acc + (item.translationStatus === 'done' ? 1 : 0),
          0,
        );
        if (
          remoteCues.length !== cuesCountRef.current ||
          remoteDone > translatedCuesCountRef.current
        ) {
          setCues(remoteCues);
          if (remoteState.activeTrackBaseKey) {
            trackCuesRef.current = {
              ...trackCuesRef.current,
              [remoteState.activeTrackBaseKey]: remoteCues,
            };
            setTrackCuesByKey(trackCuesRef.current);
          }
        }
      } else if (
        remoteState.activeTrackBaseKey &&
        ((remoteState.uiPhase === 'ready' && local.uiPhase !== 'ready') ||
          remoteState.translatedCues > translatedCuesCountRef.current ||
          remoteState.completedCues > cuesCountRef.current)
      ) {
        const targetBaseKey = remoteState.activeTrackBaseKey;
        const targetTransKey = remoteState.activeTranslationKey;
        void sendBgMessage({
          type: 'GET_TRACK_CUES',
          baseKey: targetBaseKey,
          translationKey: targetTransKey,
        }).then((cuesRes) => {
          if (!cuesRes.ok || !cuesRes.data) return;
          if (contextRef.current.videoKey !== curKey) return;
          setCues(cuesRes.data.cues);
          if (cuesRes.data.coveredRanges) {
            setCoveredRanges(cuesRes.data.coveredRanges);
          }
          trackCuesRef.current = {
            ...trackCuesRef.current,
            [targetBaseKey]: cuesRes.data.cues,
          };
          setTrackCuesByKey(trackCuesRef.current);
        });
      }
    },
    [triggerSelfHeal],
  );

  // 活跃处理态长连接心跳保活（subflow-keepalive-port，14s PING）+ 8s GET_TAB_STATE 对账看门狗
  const isActiveProcessing = isJobActivelyProcessing(jobState);

  useEffect(() => {
    if (!isActiveProcessing || !isExtensionContextValid()) return;

    let disposed = false;
    let currentPort: chrome.runtime.Port | null = null;
    let reconnectTimer = 0;

    const sendPing = () => {
      if (disposed || !isExtensionContextValid()) return;
      if (!isJobActivelyProcessing(jobStateRef.current)) return;
      if (!currentPort) {
        connectKeepalivePort();
        return;
      }
      try {
        currentPort.postMessage({
          type: 'KEEPALIVE_PING',
          videoKey: contextRef.current.videoKey,
        });
      } catch {
        currentPort = null;
        connectKeepalivePort();
      }
    };

    const connectKeepalivePort = () => {
      if (disposed || currentPort || !isExtensionContextValid()) return;
      if (!isJobActivelyProcessing(jobStateRef.current)) return;
      window.clearTimeout(reconnectTimer);
      try {
        const port = chrome.runtime.connect({ name: KEEPALIVE_PORT_NAME });
        currentPort = port;

        port.onMessage.addListener((msg: unknown) => {
          if (disposed) return;
          if (handleRequestMainTimedtext(msg)) return;
          if (msg && typeof msg === 'object') {
            const rec = msg as { type?: unknown; state?: SubtitleJobState };
            if (rec.type === 'KEEPALIVE_PONG' && rec.state) {
              reconcileRemoteState(rec.state);
            }
          }
        });

        port.onDisconnect.addListener(() => {
          void chrome.runtime?.lastError;
          if (currentPort === port) {
            currentPort = null;
          }
          if (
            !disposed &&
            isExtensionContextValid() &&
            isJobActivelyProcessing(jobStateRef.current)
          ) {
            window.clearTimeout(reconnectTimer);
            reconnectTimer = window.setTimeout(connectKeepalivePort, 1000);
          }
        });

        port.postMessage({
          type: 'KEEPALIVE_PING',
          videoKey: contextRef.current.videoKey,
        });
      } catch {
        currentPort = null;
        if (!disposed) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = window.setTimeout(connectKeepalivePort, 1500);
        }
      }
    };

    connectKeepalivePort();

    const pingInterval = window.setInterval(sendPing, KEEPALIVE_PING_INTERVAL_MS);
    const reconcileOnce = () => {
      if (disposed || document.hidden || !isExtensionContextValid()) return;
      if (!isJobActivelyProcessing(jobStateRef.current) || selfHealInFlightRef.current) return;
      void sendBgMessage({ type: 'GET_TAB_STATE' }).then((res) => {
        if (disposed || !res.ok || !res.data) return;
        reconcileRemoteState(res.data.state, res.data.cues);
      });
    };
    const stopReconcile = startVisibilityAwareInterval(reconcileOnce, TAB_STATE_RECONCILE_INTERVAL_MS, { runOnResume: true });
    return () => {
      disposed = true;
      window.clearInterval(pingInterval);
      stopReconcile();
      window.clearTimeout(reconnectTimer);
      if (currentPort) {
        const portToClose = currentPort;
        currentPort = null;
        try {
          portToClose.disconnect();
        } catch {
          // 忽略端口断开异常
        }
      }
    };
  }, [
    handleRequestMainTimedtext,
    isActiveProcessing,
    reconcileRemoteState,
    videoContext.videoKey,
  ]);

  // 监听 Background -> Content 消息
  useEffect(() => {
    if (!isExtensionContextValid()) return;
    const listener = (
      message: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | void => {
      if (handleRequestMainTimedtext(message)) return;
      if (!isBackgroundToClientMessage(message)) return;
      const curKey = contextRef.current.videoKey;

      switch (message.type) {
        case 'JOB_STATE_UPDATED': {
          if (message.state.videoKey && curKey && message.state.videoKey !== curKey) {
            return;
          }
          if (
            selfHealPrepRef.current &&
            message.state.cached &&
            message.state.uiPhase === 'ready'
          ) {
            return;
          }
          const prevActive = jobStateRef.current.activeTrackBaseKey;
          jobStateRef.current = message.state;
          setJobState(message.state);
          if (
            message.state.activeTrackBaseKey &&
            message.state.activeTrackBaseKey !== prevActive
          ) {
            const cachedForActive = trackCuesRef.current[message.state.activeTrackBaseKey];
            if (cachedForActive) {
              setCues(cachedForActive);
            }
          }
          if (message.state.coveredRanges) {
            setCoveredRanges(message.state.coveredRanges);
          }
          if (
            message.state.cached &&
            message.state.uiPhase === 'ready' &&
            curKey &&
            reportedCacheToastRef.current !== curKey
          ) {
            reportedCacheToastRef.current = curKey;
            callbacksRef.current.onCacheHitToast?.();
          }
          break;
        }
        case 'CUES_UPDATED': {
          if (message.videoKey !== curKey) return;
          const nextList = mergeCues(
            trackCuesRef.current[message.baseKey] ?? [],
            message.cues,
            message.mode,
          );
          trackCuesRef.current = { ...trackCuesRef.current, [message.baseKey]: nextList };
          setTrackCuesByKey(trackCuesRef.current);
          const activeKey = jobStateRef.current.activeTrackBaseKey;
          if (!activeKey || activeKey === message.baseKey) {
            setCues(nextList);
          }
          setCoveredRanges(message.coveredRanges ?? []);
          break;
        }
        case 'TRACKS_UPDATED': {
          if (message.videoKey !== curKey) return;
          setJobState((prev) => ({
            ...prev,
            availableTracks: message.availableTracks,
            activeTrackBaseKey: message.activeTrackBaseKey ?? prev.activeTrackBaseKey,
          }));
          break;
        }
        case 'SETTINGS_UPDATED': {
          setSettings(message.settings);
          break;
        }
        case 'COMMAND_TRIGGERED': {
          callbacksRef.current.onCommand?.(message.command);
          break;
        }
        case 'REQUEST_DISPLAY_MEDIA_FALLBACK': {
          if (message.videoKey === curKey || !message.videoKey) {
            callbacksRef.current.onRequestDisplayMediaFallback?.(message.reason);
          }
          break;
        }
        case 'REQUEST_VIDEO_CONTEXT': {
          void sendBgMessage({ type: 'VIDEO_DETECTED', context: contextRef.current });
          break;
        }
        case 'PROBE_NATIVE_SUBTITLES': {
          if (message.videoKey && curKey && message.videoKey !== curKey) {
            return false;
          }
          void (async () => {
            const scanHtml5Once = async () => {
              if (
                contextRef.current.platform === 'youtube' ||
                contextRef.current.platform === 'bilibili'
              ) {
                return;
              }
              const tracks = video.textTracks;
              if (tracks) {
                for (let i = 0; i < tracks.length; i++) {
                  const tt = tracks[i];
                  if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
                  if (tt.label?.startsWith(NATIVE_TRACK_LABEL_PREFIX)) continue;
                  if (tt.mode === 'disabled') {
                    try {
                      tt.mode = 'hidden';
                    } catch {
                      // 忽略只读轨道异常
                    }
                  }
                  const rawCues = extractRawCuesFromTextTrack(tt);
                  if (rawCues.length > 0) {
                    const lang = normalizeLanguageCode(tt.language || 'en');
                    const key = `tt:${contextRef.current.videoKey}:${lang}:${rawCues.length}`;
                    if (!sentCaptionsRef.current.has(key)) {
                      sentCaptionsRef.current.add(key);
                      await sendBgMessage({
                        type: 'TEXT_TRACK_CUES',
                        videoKey: contextRef.current.videoKey,
                        language: lang,
                        isAutoGenerated: /auto|自动|asr/i.test(tt.label || ''),
                        cues: rawCues,
                        isStreaming: false,
                      });
                    }
                  }
                }
              }
              const infos = collectHtml5TrackInfos(video);
              if (infos.length > 0) {
                const updated: VideoContext = {
                  ...contextRef.current,
                  nativeTracks:
                    contextRef.current.nativeTracks.length >= infos.length &&
                    contextRef.current.nativeTracks.some((t) => Boolean(t.url))
                      ? contextRef.current.nativeTracks
                      : infos,
                  hasNativeSubtitles: true,
                };
                contextRef.current = updated;
                setVideoContext(updated);
              }
            };

            try {
              await scanHtml5Once();
              try {
                window.postMessage(
                  createIsolatedMessage({
                    type: 'REQUEST_NATIVE_PROBE',
                    videoId: contextRef.current.videoId,
                    platform: contextRef.current.platform,
                  }),
                  '*',
                );
              } catch {
                // 忽略 postMessage 异常
              }

              const deadline = Date.now() + 900;
              while (Date.now() < deadline) {
                const latest = contextRef.current;
                if (
                  latest.hasNativeSubtitles &&
                  (latest.nativeTracks.some((t) => Boolean(t.url)) ||
                    sentCaptionsRef.current.size > 0)
                ) {
                  break;
                }
                await new Promise<void>((resolve) => {
                  window.setTimeout(resolve, 60);
                });
                await scanHtml5Once();
              }

              if (contextRef.current.hasNativeSubtitles) {
                await reportVideoContext(contextRef.current);
              }
              sendResponse({ context: contextRef.current });
            } catch {
              sendResponse({ context: contextRef.current });
            }
          })();
          return true;
        }
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => {
      if (isExtensionContextValid()) {
        chrome.runtime.onMessage.removeListener(listener);
      }
    };
  }, [handleRequestMainTimedtext, reportVideoContext, video]);

  // 播放器时间轴事件同步（Seek / Play / Pause / RateChange + 流式心跳）
  useEffect(() => {
    const onSeeked = () => syncTimelineNow(true);
    const onPlay = () => syncTimelineNow(false);
    const onPause = () => syncTimelineNow(false);
    const onRateChange = () => syncTimelineNow(false);

    video.addEventListener('seeked', onSeeked);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('ratechange', onRateChange);

    let tickCounter = 0;
    const timer = window.setInterval(() => {
      const st = jobStateRef.current;
      if (video.paused) return;
      tickCounter += 1;
      if (
        st.mode === 'stream' &&
        (st.uiPhase === 'queued_transcribing' || st.uiPhase === 'partial_ready')
      ) {
        syncTimelineNow(false);
      } else if (isJobActivelyProcessing(st) && tickCounter % 2 === 0) {
        // 分片生成进行中（native / batch partial_ready）每 2s 同步一次前进播放点，确保后台并发队列始终紧跟当前观看位置
        syncTimelineNow(false);
      }
    }, 1000);

    return () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('ratechange', onRateChange);
      window.clearInterval(timer);
    };
  }, [syncTimelineNow, video]);

  // 裸 <video> 全屏或画中画（PiP）时通过原生 TextTrack + VTTCue 降级同步双语字幕
  const useNativeVttFallback = isBareVideoFullscreen || isPictureInPicture;

  useEffect(() => {
    const shouldShow =
      useNativeVttFallback &&
      settings.display.visible &&
      (jobState.uiPhase === 'ready' || jobState.uiPhase === 'partial_ready') &&
      cues.length > 0 &&
      typeof VTTCue !== 'undefined';

    if (!shouldShow) {
      if (nativeFallbackTrackRef.current) {
        try {
          nativeFallbackTrackRef.current.mode = 'disabled';
        } catch {
          // 忽略
        }
      }
      return;
    }

    let track = nativeFallbackTrackRef.current;
    if (!track) {
      try {
        track = video.addTextTrack(
          'subtitles',
          `${NATIVE_TRACK_LABEL_PREFIX} AI 字幕`,
          settings.translation.targetLang || 'zh-CN',
        );
        nativeFallbackTrackRef.current = track;
      } catch {
        return;
      }
    }

    try {
      track.mode = 'hidden';
      const existing = track.cues;
      if (existing) {
        for (let i = existing.length - 1; i >= 0; i--) {
          track.removeCue(existing[i]);
        }
      }
      const mode = settings.display.mode;
      const shouldStripPeriod = settings.display.stripTrailingPeriod ?? true;
      const offsetSec = (settings.display.offsetMs || 0) / 1000;
      for (const cue of cues) {
        const start = Math.max(0, cue.startMs / 1000 + offsetSec);
        const end = Math.max(start + 0.1, cue.endMs / 1000 + offsetSec);
        const orig = shouldStripPeriod ? stripTrailingSentencePeriod(cue.text) : cue.text;
        const rawTrans = cue.translation || '';
        const trans =
          shouldStripPeriod && rawTrans ? stripTrailingSentencePeriod(rawTrans) : rawTrans;
        let line = orig;
        if (mode === 'translation-only') {
          line = trans || orig;
        } else if (mode === 'bilingual-trans-top' && trans) {
          line = `${trans}\n${orig}`;
        } else if (mode === 'bilingual-orig-top' && trans) {
          line = `${orig}\n${trans}`;
        }
        track.addCue(new VTTCue(start, end, line));
      }
      track.mode = 'showing';
    } catch {
      // 忽略浏览器 VTTCue 限制
    }
  }, [
    cues,
    useNativeVttFallback,
    jobState.uiPhase,
    settings.display.mode,
    settings.display.offsetMs,
    settings.display.stripTrailingPeriod,
    settings.display.visible,
    settings.translation.targetLang,
    video,
  ]);

  return {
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
  };
}
