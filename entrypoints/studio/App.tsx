import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileAudio,
  FileText,
  Film,
  FolderOpen,
  Info,
  KeyRound,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Settings,
  SkipBack,
  SkipForward,
  Sparkles,
  Subtitles,
  UploadCloud,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { isBackgroundToClientMessage } from '@/shared/messages';
import type {
  BilingualDisplayMode,
  DeepPartial,
  ExportedSubtitlePayload,
  ExtensionSettings,
  GlossaryEntry,
  RawCue,
  SubtitleCue,
  SubtitleDisplayPreset,
  SubtitleExportFormat,
  SubtitleTrack,
  TranscriptInput,
  TranslationLayer,
  VideoGlossary,
  VideoSummary,
  WordLookupResult,
} from '@/shared/types';
import {
  APP_NAME,
  createDefaultSettings,
  normalizeLanguageCode,
  toUiCueStatus,
} from '@/shared/constants';
import { exportSubtitles, sanitizeExportFilename } from '@/core/exporters';
import { computeTranscriptFingerprint } from '@/core/parsers';
import { findActiveCueIndex } from '@/core/utils/cue-search';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import {
  downloadTextFile,
  getActiveAsrProfile,
  getActiveLlmProfile,
  isAsrProfileConfigured,
  isLlmProfileConfigured,
  openOptionsTab,
  sendRuntimeMessage,
} from '@/components/settings/runtime';
import { SegmentedControl, StatusBadge } from '@/components/settings/ui';
import {
  buildLocalFileVideoKey,
  decodeLocalFileToMono16kPcm,
  detectLocalFileKind,
  parseLocalSubtitleFile,
  slicePcmWithDualThresholdVad,
  transcribeVadChunksInParallel,
  type LocalMediaKind,
  type ParallelTranscribeProgress,
} from '@/components/studio/audio-extractor';
import {
  createSandboxDemoBundle,
  lookupSandboxWord,
  SANDBOX_DEMO_VIDEO_KEY,
} from '@/components/studio/sandbox-demo';
import { CinemaStageCanvas } from '@/components/studio/CinemaStageCanvas';
import { StudioSubtitleView } from '@/components/studio/StudioSubtitleView';
import { StudioWorkPanel, type StudioPanelTab } from '@/components/studio/StudioWorkPanel';

type StudioPipelinePhase =
  | 'empty'
  | 'hashing'
  | 'decoding'
  | 'vad'
  | 'transcribing'
  | 'segmenting'
  | 'ready'
  | 'error';

interface StudioToast {
  id: number;
  message: string;
  tone: 'success' | 'error' | 'info';
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00';
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatAssClock(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const cs = Math.floor((clamped % 1000) / 10);
  const totalSec = Math.floor(clamped / 1000);
  const s = totalSec % 60;
  const m = Math.floor((totalSec % 3600) / 60);
  const h = Math.floor(totalSec / 3600);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function hexToAssColor(hex: string, opacity = 1): string {
  const clean = hex.trim().replace(/^#/, '');
  const r = clean.length === 6 ? clean.slice(0, 2) : 'F8';
  const g = clean.length === 6 ? clean.slice(2, 4) : 'FA';
  const b = clean.length === 6 ? clean.slice(4, 6) : 'FC';
  const alphaByte = Math.max(0, Math.min(255, Math.round((1 - opacity) * 255)))
    .toString(16)
    .toUpperCase()
    .padStart(2, '0');
  return `&H${alphaByte}${b.toUpperCase()}${g.toUpperCase()}${r.toUpperCase()}`;
}

function buildFallbackExportPayload(params: {
  format: SubtitleExportFormat;
  cues: readonly SubtitleCue[];
  title: string;
  display: ExtensionSettings['display'];
  summary: VideoSummary | null;
  glossary: VideoGlossary | null;
}): ExportedSubtitlePayload {
  const { format, cues, title, display, summary, glossary } = params;
  if (format === 'ass') {
    const isBlurayAss = display.preset === 'bluray';
    const shouldStrip = display.stripTrailingPeriod ?? true;
    const primaryAss = hexToAssColor(display.primaryColor, 1);
    const secondaryAss = hexToAssColor(
      isBlurayAss ? '#F5C45E' : display.secondaryColor,
      1,
    );
    const backAss = hexToAssColor(
      display.backgroundColor,
      isBlurayAss ? 0 : display.backgroundOpacity,
    );
    const borderStyle =
      isBlurayAss || display.preset === 'outline' || display.backgroundOpacity <= 0.05 ? 1 : 3;
    const lines: string[] = [
      '[Script Info]',
      `Title: ${title}`,
      'ScriptType: v4.00+',
      'PlayResX: 1920',
      'PlayResY: 1080',
      `WrapStyle: ${isBlurayAss ? 2 : 0}`,
      'ScaledBorderAndShadow: yes',
      'YCbCr Matrix: TV.709',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      `Style: Primary,Microsoft YaHei UI,${Math.round(display.primaryFontSizePx * 2.2)},${primaryAss},&H000000FF,&H0F0C0705,${backAss},0,0,0,0,100,100,1.2,0,${borderStyle},2.8,1.4,2,48,48,46,1`,
      `Style: Secondary,Microsoft YaHei UI,${Math.round(display.secondaryFontSizePx * 2.1)},${secondaryAss},&H000000FF,&H0F0C0705,${backAss},0,0,0,0,100,100,0.4,0,${borderStyle},2.2,1.2,2,48,48,46,1`,
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ];
    const blurTag = isBlurayAss ? '{\\fad(130,90)\\blur1.2}' : '';
    for (const c of cues) {
      const start = formatAssClock(c.startMs);
      const end = formatAssClock(c.endMs);
      const rawOrig = c.text.replace(/\r?\n/g, ' ');
      const rawTrans = (c.translation ?? '').replace(/\r?\n/g, ' ');
      const orig = shouldStrip ? stripTrailingSentencePeriod(rawOrig) : rawOrig;
      const trans = shouldStrip ? stripTrailingSentencePeriod(rawTrans) : rawTrans;
      const body =
        display.mode === 'original-only' || !trans
          ? `${blurTag}${orig}`
          : display.mode === 'translation-only'
            ? `${blurTag}${trans}`
            : display.mode === 'bilingual-orig-top'
              ? `${blurTag}${orig}\\N{\\rSecondary\\blur1.2}${trans}`
              : `${blurTag}${trans}\\N{\\rSecondary\\blur1.2}${orig}`;
      lines.push(`Dialogue: 0,${start},${end},Primary,${c.speaker ?? ''},0,0,0,,${body}`);
    }
    return {
      format: 'ass',
      filename: sanitizeExportFilename(title, 'ass'),
      mimeType: 'text/x-ssa;charset=utf-8',
      content: lines.join('\n'),
    };
  }

  // Markdown 结构化学习笔记兜底
  const md: string[] = [`# ${title}`, ''];
  if (summary && summary.tldr.length > 0) {
    md.push('## 核心要点 (TL;DR)', '');
    for (const item of summary.tldr) md.push(`- ${item}`);
    md.push('');
  }
  if (summary && summary.chapters.length > 0) {
    md.push('## 章节大纲', '');
    for (const ch of summary.chapters) {
      md.push(`- **[${formatTime(ch.startMs)}] ${ch.title}**${ch.summary ? ` — ${ch.summary}` : ''}`);
    }
    md.push('');
  }
  if (glossary && glossary.entries.length > 0) {
    md.push('## 术语对照表', '', '| 原文术语 | 译法 | 备注 |', '| :--- | :--- | :--- |');
    for (const e of glossary.entries) {
      md.push(`| ${e.source} | ${e.target} | ${e.note ?? '—'} |`);
    }
    md.push('');
  }
  md.push('## 双语时间轴全文', '');
  for (const c of cues) {
    md.push(`### [${formatTime(c.startMs)}]${c.speaker ? ` ${c.speaker}` : ''}`);
    if (c.translation) md.push(`- **译文**：${c.translation}`);
    md.push(`- **原文**：${c.text}`, '');
  }
  return {
    format: 'md',
    filename: sanitizeExportFilename(title, 'md'),
    mimeType: 'text/markdown;charset=utf-8',
    content: md.join('\n'),
  };
}

export function StudioApp() {
  const [settings, setSettings] = useState<ExtensionSettings>(() => createDefaultSettings());
  const [panelTab, setPanelTab] = useState<StudioPanelTab>('ai');
  const [phase, setPhase] = useState<StudioPipelinePhase>('empty');
  const [statusMessage, setStatusMessage] = useState<string>('拖入本地音视频或字幕文件即可开始');
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [isSandboxDemo, setIsSandboxDemo] = useState(false);
  const [cachedHit, setCachedHit] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaKind, setMediaKind] = useState<LocalMediaKind>('video');
  const [hasVideoFrames, setHasVideoFrames] = useState(false);
  const [mediaTitle, setMediaTitle] = useState<string>('未加载媒体文件');
  const [currentLocalFile, setCurrentLocalFile] = useState<File | null>(null);
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);

  const [videoKey, setVideoKey] = useState<string>('');
  const [baseKey, setBaseKey] = useState<string>('');
  const [translationKey, setTranslationKey] = useState<string | undefined>(undefined);
  const [track, setTrack] = useState<SubtitleTrack | undefined>(undefined);
  const [translationLayer, setTranslationLayer] = useState<TranslationLayer | undefined>(undefined);
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [rawCues, setRawCues] = useState<RawCue[]>([]);
  const [summary, setSummary] = useState<VideoSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [glossary, setGlossary] = useState<VideoGlossary | null>(null);
  const [glossaryLoading, setGlossaryLoading] = useState(false);

  const [asrProgress, setAsrProgress] = useState<ParallelTranscribeProgress | null>(null);
  const [skippedSilenceMs, setSkippedSilenceMs] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const [loopCueId, setLoopCueId] = useState<string | null>(null);
  const [hoverPausedBySub, setHoverPausedBySub] = useState(false);

  const [toast, setToast] = useState<StudioToast | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const autoDemoLoadedRef = useRef(false);

  const notify = useCallback((message: string, tone: 'success' | 'error' | 'info' = 'success') => {
    const id = Date.now();
    setToast({ id, message, tone });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, 3000);
  }, []);

  // 初始化设置与广播监听
  useEffect(() => {
    void sendRuntimeMessage({ type: 'GET_SETTINGS' }).then((res) => {
      if (res.ok) setSettings(res.data);
    });

    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;
    const listener = (msg: unknown) => {
      if (!isBackgroundToClientMessage(msg)) return;
      if (msg.type === 'SETTINGS_UPDATED') {
        setSettings(msg.settings);
      } else if (msg.type === 'CUES_UPDATED' && msg.videoKey === videoKey) {
        if (msg.mode === 'replace') {
          setCues(msg.cues);
        } else {
          setCues((prev) => {
            const map = new Map(prev.map((c) => [c.id, c]));
            for (const incoming of msg.cues) {
              map.set(incoming.id, incoming);
            }
            return [...map.values()].sort((a, b) => a.startMs - b.startMs);
          });
        }
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [videoKey]);

  const replaceObjectUrl = useCallback((nextUrl: string | null) => {
    if (objectUrlRef.current && objectUrlRef.current !== nextUrl) {
      URL.revokeObjectURL(objectUrlRef.current);
    }
    objectUrlRef.current = nextUrl;
    setMediaUrl(nextUrl);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const patchSettings = useCallback(async (patch: DeepPartial<ExtensionSettings>) => {
    setSettings((prev) => ({
      ...prev,
      display: patch.display ? { ...prev.display, ...patch.display } : prev.display,
      segmentation: patch.segmentation
        ? { ...prev.segmentation, ...patch.segmentation }
        : prev.segmentation,
      translation: patch.translation
        ? {
            ...prev.translation,
            ...patch.translation,
            customGlossary: patch.translation.customGlossary ?? prev.translation.customGlossary,
          }
        : prev.translation,
    }));
    const res = await sendRuntimeMessage({ type: 'UPDATE_SETTINGS', patch });
    if (res.ok) setSettings(res.data);
  }, []);

  // 加载免 Key 交互沙盒演示
  const handleLoadSandboxDemo = useCallback(
    (autoPlay = true) => {
      abortRef.current?.abort();
      const demo = createSandboxDemoBundle();
      const blobUrl = URL.createObjectURL(demo.mediaBlob);
      replaceObjectUrl(blobUrl);

      setIsSandboxDemo(true);
      setCachedHit(false);
      setCurrentLocalFile(null);
      setMediaKind('audio');
      setHasVideoFrames(false);
      setMediaTitle(demo.title);
      setWaveformPeaks(demo.waveformPeaks);
      setVideoKey(demo.videoKey);
      setBaseKey(demo.baseKey);
      setTranslationKey(demo.translationKey);
      setTrack(demo.track);
      setTranslationLayer(demo.translationLayer);
      setCues(demo.cues);
      setRawCues(demo.rawCues);
      setSummary(demo.summary);
      setGlossary(demo.glossary);
      setDurationMs(demo.durationMs);
      setCurrentTimeMs(650);
      setLoopCueId(null);
      setAsrProgress(null);
      setSkippedSilenceMs(2400);
      setErrorDetail(null);
      setPhase('ready');
      setStatusMessage('免 Key 交互沙盒已就绪 · 支持播放同步、卡拉 OK、查词、单句循环与 6 格式导出');

      window.requestAnimationFrame(() => {
        const v = videoRef.current;
        if (!v) return;
        v.currentTime = 0.65;
        if (autoPlay) {
          void v.play().catch(() => {
            // 若受浏览器自动播放策略限制，保持暂停在 0.65s 首句显示态
          });
        }
      });
    },
    [replaceObjectUrl],
  );

  // 支持 studio.html?demo=1 自动进入免 Key 沙盒
  useEffect(() => {
    if (autoDemoLoadedRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const demoParam = (params.get('demo') ?? '').trim().toLowerCase();
    if (demoParam === '1' || demoParam === 'true') {
      autoDemoLoadedRef.current = true;
      handleLoadSandboxDemo(true);
    }
  }, [handleLoadSandboxDemo]);

  // 处理本地文件（音视频 或 外挂字幕）
  const runLocalFilePipeline = useCallback(
    async (file: File, forceRegenerate = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const kind = detectLocalFileKind(file);
      setErrorDetail(null);
      setAsrProgress(null);
      setSkippedSilenceMs(0);
      setCachedHit(false);
      setLoopCueId(null);

      // 路径 B：用户拖入外挂字幕文件（.srt / .vtt / .aisub.json）
      if (kind === 'subtitle' || kind === 'aisub') {
        try {
          setPhase('segmenting');
          setStatusMessage(`正在解析字幕文件 ${file.name}…`);
          const parsed = await parseLocalSubtitleFile(file);

          // 若当前未加载本地音视频，切换为纯字幕工作台视图；若已加载真实音视频则直接挂载到当前视频！
          const attachToLoadedMedia = Boolean(currentLocalFile && !isSandboxDemo && videoKey);
          const targetVideoKey = attachToLoadedMedia ? videoKey : parsed.videoKey;
          if (!attachToLoadedMedia) {
            replaceObjectUrl(null);
            setIsSandboxDemo(false);
            setMediaKind('subtitle');
            setHasVideoFrames(false);
            setMediaTitle(parsed.title);
            const lastEnd = parsed.cues[parsed.cues.length - 1]?.endMs ?? 0;
            setDurationMs(lastEnd);
            setCurrentTimeMs(parsed.cues[0]?.startMs ?? 0);
          } else {
            setIsSandboxDemo(false);
          }

          setVideoKey(targetVideoKey);
          setRawCues(parsed.cues);

          if (parsed.kind === 'aisub' && parsed.aisubDoc) {
            const rawText = await file.text();
            await sendRuntimeMessage({
              type: 'IMPORT_SUBTITLE',
              videoKey: targetVideoKey,
              filename: file.name,
              rawText,
              runAiPipeline: false,
            });
            const doc = parsed.aisubDoc;
            const activeLayer = doc.translations[0];
            const mergedCues: SubtitleCue[] = doc.track.cues.map((c) => {
              const tr = activeLayer?.entries[c.id];
              return {
                ...c,
                status: toUiCueStatus(c.stability),
                translation: tr?.text,
                translationStatus: tr ? tr.status : 'none',
              };
            });
            setTrack(doc.track);
            setTranslationLayer(activeLayer);
            setBaseKey(doc.track.baseKey);
            setTranslationKey(activeLayer?.translationKey);
            setCues(mergedCues);
            setSummary(doc.summary ?? null);
            setGlossary(doc.videoGlossary ?? null);
            setPhase('ready');
            setStatusMessage(`已还原备份字幕 ${file.name}（${mergedCues.length} 条）`);
            notify(`已导入 ${file.name}`, 'success');
            return;
          }

          setStatusMessage('正在执行 AI 智能重断句与上下文双语翻译…');
          const sourceLang =
            settings.translation.sourceLang === 'auto' ? 'en' : settings.translation.sourceLang;
          const words = parsed.words.length > 0 ? parsed.words : undefined;
          const sourceHash = computeTranscriptFingerprint({
            origin: 'imported',
            language: sourceLang,
            timingPrecision: parsed.timingPrecision,
            cues: parsed.cues,
            words,
          });

          const input: TranscriptInput = {
            videoKey: targetVideoKey,
            language: sourceLang,
            origin: 'imported',
            timingPrecision: parsed.timingPrecision,
            durationMs:
              durationMs > 0
                ? durationMs
                : (parsed.cues[parsed.cues.length - 1]?.endMs ?? undefined),
            sourceHash,
            words,
            cues: parsed.cues,
            isStreaming: false,
            title: attachToLoadedMedia ? mediaTitle : parsed.title,
          };

          const pipeRes = await sendRuntimeMessage({
            type: 'RUN_TEXT_PIPELINE',
            input,
            targetLang: settings.translation.targetLang,
            regenerate: forceRegenerate,
          });
          if (controller.signal.aborted) return;
          if (!pipeRes.ok) {
            setPhase('error');
            setErrorDetail(pipeRes.error.message);
            setStatusMessage('字幕 AI 处理失败（原始字幕仍可在右侧查看）');
            return;
          }

          setTrack(pipeRes.data.track);
          setTranslationLayer(undefined);
          setBaseKey(pipeRes.data.baseKey);
          setTranslationKey(pipeRes.data.translationKey);
          setCues(pipeRes.data.cues);
          setPhase('ready');
          setStatusMessage(`已完成 AI 断句与双语翻译（共 ${pipeRes.data.cues.length} 条）`);
          notify(`已完成 ${file.name} 双语生成`, 'success');
        } catch (err) {
          if (controller.signal.aborted) return;
          setPhase('error');
          setErrorDetail(err instanceof Error ? err.message : '解析字幕文件失败');
        }
        return;
      }

      // 路径 A：本地音视频文件（.mp4 / .webm / .mkv / .mp3 / .wav / .m4a 等）
      const cleanTitle = file.name.replace(/\.[^.]+$/, '') || file.name;
      setIsSandboxDemo(false);
      setCurrentLocalFile(file);
      setMediaKind(kind);
      setHasVideoFrames(kind === 'video');
      setMediaTitle(cleanTitle);
      setTrack(undefined);
      setTranslationLayer(undefined);
      setCues([]);
      setRawCues([]);
      setSummary(null);
      setGlossary(null);

      const blobUrl = URL.createObjectURL(file);
      replaceObjectUrl(blobUrl);

      try {
        // 1. 计算内容寻址哈希键 `local:{hash}:main`
        setPhase('hashing');
        setStatusMessage('正在计算本地文件指纹并检索缓存…');
        const { videoKey: localVideoKey } = await buildLocalFileVideoKey(file);
        if (controller.signal.aborted) return;
        setVideoKey(localVideoKey);

        // 2. 尝试 <50ms 秒开命中 IndexedDB 本地缓存（0 ASR / 0 LLM 请求）
        if (settings.cache.enabled && !forceRegenerate) {
          const cacheListRes = await sendRuntimeMessage({
            type: 'LIST_CACHE',
            query: localVideoKey,
            limit: 20,
          });
          if (controller.signal.aborted) return;
          if (cacheListRes.ok) {
            const normTarget = normalizeLanguageCode(settings.translation.targetLang);
            const exactMatches = cacheListRes.data.filter(
              (item) =>
                item.videoKey === localVideoKey && item.isComplete && item.cueCount > 0,
            );
            const aiCached = exactMatches.find(
              (item) =>
                item.segmentMode !== 'native' &&
                (!settings.translation.enabled ||
                  item.targetLangs.some((l) => normalizeLanguageCode(l) === normTarget)),
            );
            const rawCached = exactMatches.find((item) => item.segmentMode === 'native');

            if (aiCached) {
              const [cuesRes, rawRes, sumRes, glosRes] = await Promise.all([
                sendRuntimeMessage({ type: 'GET_TRACK_CUES', baseKey: aiCached.baseKey }),
                rawCached
                  ? sendRuntimeMessage({ type: 'GET_TRACK_CUES', baseKey: rawCached.baseKey })
                  : Promise.resolve(null),
                sendRuntimeMessage({ type: 'GET_VIDEO_SUMMARY', videoKey: localVideoKey }),
                sendRuntimeMessage({ type: 'GET_VIDEO_GLOSSARY', videoKey: localVideoKey }),
              ]);
              if (controller.signal.aborted) return;
              if (cuesRes.ok && cuesRes.data.cues.length > 0) {
                setBaseKey(aiCached.baseKey);
                setTranslationLayer(undefined);
                setTranslationKey(undefined);
                setCues(cuesRes.data.cues);
                if (rawRes && rawRes.ok) {
                  setRawCues(
                    rawRes.data.cues.map((rc) => ({
                      id: rc.id,
                      startMs: rc.startMs,
                      endMs: rc.endMs,
                      text: rc.rawText || rc.text,
                      words: rc.words,
                      speaker: rc.speaker,
                    })),
                  );
                } else {
                  setRawCues(
                    cuesRes.data.cues.map((rc) => ({
                      id: rc.id,
                      startMs: rc.startMs,
                      endMs: rc.endMs,
                      text: rc.rawText || rc.text,
                      words: rc.words,
                      speaker: rc.speaker,
                    })),
                  );
                }
                if (sumRes.ok && sumRes.data) setSummary(sumRes.data);
                if (glosRes.ok) setGlossary(glosRes.data);
                setCachedHit(true);
                setPhase('ready');
                setStatusMessage(`已命中本地缓存秒开（${cuesRes.data.cues.length} 条双语字幕）`);
                notify('命中本地 IndexedDB 缓存，零 API 消耗秒开', 'success');

                // 若是纯音频文件，后台静默计算一次波形峰值供画布展示，不阻塞字幕就绪
                if (kind === 'audio') {
                  void decodeLocalFileToMono16kPcm(file)
                    .then((dec) => {
                      if (!controller.signal.aborted) {
                        setWaveformPeaks(dec.waveformPeaks);
                        setDurationMs((prev) => (prev > 0 ? prev : dec.durationMs));
                      }
                    })
                    .catch(() => {});
                }
                return;
              }
            }
          }
        }

        // 3. Web Audio API 超实时解码并重采样至 16kHz 单声道 Int16Array
        setPhase('decoding');
        setStatusMessage('正在通过 Web Audio API 超实时解码并重采样为 16kHz 单声道…');
        const decoded = await decodeLocalFileToMono16kPcm(file);
        if (controller.signal.aborted) return;
        setWaveformPeaks(decoded.waveformPeaks);
        setDurationMs(decoded.durationMs);

        // 4. 双阈值 RMS VAD 智能切片（8–20s + 300ms 保护垫 + 跳过长静音）
        setPhase('vad');
        setStatusMessage('正在运行双阈值 RMS VAD 智能语音切片…');
        const vadSummary = slicePcmWithDualThresholdVad(decoded.pcm16);
        if (controller.signal.aborted) return;
        setSkippedSilenceMs(vadSummary.skippedSilenceMs);

        if (vadSummary.chunks.length === 0) {
          setPhase('error');
          setErrorDetail('该音轨全程近似静音，未检测到有效人声片段。');
          setStatusMessage('未检测到有效语音');
          return;
        }

        // 5. 并行批处理 ASR（并发度 2，实时更新分片进度条）
        setPhase('transcribing');
        setStatusMessage(`正在并行语音识别（0 / ${vadSummary.chunks.length} 片）…`);
        const sourceLangParam =
          settings.translation.sourceLang === 'auto' ||
          settings.translation.sourceLang === 'multi'
            ? undefined
            : settings.translation.sourceLang;

        const asrTranscript = await transcribeVadChunksInParallel({
          chunks: vadSummary.chunks,
          totalDurationMs: decoded.durationMs,
          concurrency: 2,
          signal: controller.signal,
          onProgress: (prog) => {
            if (controller.signal.aborted) return;
            setAsrProgress(prog);
            setStatusMessage(
              `正在并行语音识别（${prog.completedChunks} / ${prog.totalChunks} 片 · 已提取 ${
                prog.accumulatedWords || prog.accumulatedCues
              } 词）…`,
            );
          },
          transcribeChunk: async (chunk) => {
            const res = await sendRuntimeMessage({
              type: 'TRANSCRIBE_AUDIO_BLOB',
              audioBase64: chunk.wavBase64,
              mimeType: 'audio/wav',
              chunkStartMs: chunk.startMs,
              chunkEndMs: chunk.endMs,
              language: sourceLangParam,
            });
            if (!res.ok) {
              throw new Error(res.error.message);
            }
            return res.data;
          },
        });
        if (controller.signal.aborted) return;

        setRawCues(asrTranscript.cues);
        if (asrTranscript.words.length === 0 && asrTranscript.cues.length === 0) {
          setPhase('error');
          setErrorDetail('ASR 服务商未返回任何识别文本，请检查音频内容或 ASR 模型配置。');
          setStatusMessage('语音识别结果为空');
          return;
        }

        // 6. 发送后台 RUN_TEXT_PIPELINE 执行 AI 语义重断句 + 上下文双语翻译 + IndexedDB 自动缓存
        setPhase('segmenting');
        setStatusMessage('正在执行 AI 语义断句、词级时间轴对齐与上下文双语翻译…');

        const resolvedLang =
          asrTranscript.language ||
          (settings.translation.sourceLang === 'auto' ? 'en' : settings.translation.sourceLang);
        const asrWords = asrTranscript.words.length > 0 ? asrTranscript.words : undefined;
        const sourceHash = computeTranscriptFingerprint({
          origin: 'asr-batch',
          language: resolvedLang,
          timingPrecision: asrTranscript.timingPrecision,
          cues: asrTranscript.cues,
          words: asrWords,
        });

        const transcriptInput: TranscriptInput = {
          videoKey: localVideoKey,
          language: resolvedLang,
          origin: 'asr-batch',
          timingPrecision: asrTranscript.timingPrecision,
          durationMs: decoded.durationMs,
          sourceHash,
          words: asrWords,
          cues: asrTranscript.cues,
          isStreaming: false,
          title: cleanTitle,
        };

        const pipeRes = await sendRuntimeMessage({
          type: 'RUN_TEXT_PIPELINE',
          input: transcriptInput,
          targetLang: settings.translation.targetLang,
          regenerate: forceRegenerate,
        });
        if (controller.signal.aborted) return;

        if (!pipeRes.ok) {
          setPhase('error');
          setErrorDetail(pipeRes.error.message);
          setStatusMessage('AI 断句或翻译阶段出错（原始识别结果已保留在右侧「原始字幕」Tab）');
          return;
        }

        setTrack(pipeRes.data.track);
        setTranslationLayer(undefined);
        setBaseKey(pipeRes.data.baseKey);
        setTranslationKey(pipeRes.data.translationKey);
        setCues(pipeRes.data.cues);
        setPhase('ready');
        setStatusMessage(
          `全片双语字幕已就绪（共 ${pipeRes.data.cues.length} 条 · 已自动缓存至本地 IndexedDB）`,
        );
        notify(`已完成 ${cleanTitle} 全片双语字幕生成`, 'success');
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setPhase('error');
        setErrorDetail(err instanceof Error ? err.message : '本地音视频处理失败');
        setStatusMessage('处理中断');
      }
    },
    [
      currentLocalFile,
      durationMs,
      isSandboxDemo,
      mediaTitle,
      notify,
      replaceObjectUrl,
      settings.cache.enabled,
      settings.translation.enabled,
      settings.translation.sourceLang,
      settings.translation.targetLang,
      videoKey,
    ],
  );

  // 高频时间轴同步与单句 A-B 循环精听守卫
  const loopCue = useMemo(
    () => (loopCueId ? cues.find((c) => c.id === loopCueId) : undefined),
    [cues, loopCueId],
  );

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !playing) return;
    let rafId = 0;
    let lastCommittedMs = -1;
    let lastActiveIdx = -2;
    let lastWallUpdate = 0;

    const tick = (wallNow: number) => {
      const nowMs = Math.round(v.currentTime * 1000);
      if (loopCue && nowMs >= loopCue.endMs) {
        v.currentTime = loopCue.startMs / 1000;
        lastCommittedMs = loopCue.startMs;
        lastActiveIdx = findActiveCueIndex(cues, loopCue.startMs, settings.display.offsetMs);
        lastWallUpdate = wallNow;
        setCurrentTimeMs(loopCue.startMs);
      } else {
        const curIdx = findActiveCueIndex(cues, nowMs, settings.display.offsetMs);
        if (curIdx !== lastActiveIdx || (wallNow - lastWallUpdate >= 45 && nowMs !== lastCommittedMs)) {
          lastActiveIdx = curIdx;
          lastCommittedMs = nowMs;
          lastWallUpdate = wallNow;
          setCurrentTimeMs(nowMs);
        }
      }
      if (!v.paused && !v.ended) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [playing, loopCue, cues, settings.display.offsetMs]);

  const activeCueIndex = useMemo(
    () => findActiveCueIndex(cues, currentTimeMs, settings.display.offsetMs),
    [cues, currentTimeMs, settings.display.offsetMs],
  );
  const activeCue = activeCueIndex >= 0 ? cues[activeCueIndex] : undefined;

  const seekToMs = useCallback(
    (targetMs: number) => {
      const clamped = Math.max(0, durationMs > 0 ? Math.min(durationMs, targetMs) : targetMs);
      setCurrentTimeMs(clamped);
      const v = videoRef.current;
      if (v && mediaUrl) {
        v.currentTime = clamped / 1000;
      }
    },
    [durationMs, mediaUrl],
  );

  const togglePlayPause = useCallback(() => {
    const v = videoRef.current;
    if (!v || !mediaUrl) return;
    if (v.paused) {
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, [mediaUrl]);

  const handleToggleLoopCurrent = useCallback(() => {
    if (loopCueId) {
      setLoopCueId(null);
      return;
    }
    const target = activeCue ?? cues[0];
    if (!target) return;
    setLoopCueId(target.id);
    seekToMs(target.startMs);
  }, [activeCue, cues, loopCueId, seekToMs]);

  const jumpAdjacentCue = useCallback(
    (delta: -1 | 1) => {
      if (cues.length === 0) return;
      const baseIdx = activeCueIndex >= 0 ? activeCueIndex : 0;
      const nextIdx = Math.max(0, Math.min(cues.length - 1, baseIdx + delta));
      const target = cues[nextIdx];
      if (target) {
        if (loopCueId) setLoopCueId(target.id);
        seekToMs(target.startMs);
      }
    },
    [activeCueIndex, cues, loopCueId, seekToMs],
  );

  // 工作台键盘快捷键（Alt+L 单句循环、Alt+,/. 上下句、Alt+S 显隐、Alt+B 双语切换、Space 播放暂停）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.code === 'Space' && !e.altKey && !e.ctrlKey && !e.metaKey && target?.tagName !== 'BUTTON') {
        e.preventDefault();
        togglePlayPause();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 'l') {
          e.preventDefault();
          handleToggleLoopCurrent();
        } else if (e.key === ',') {
          e.preventDefault();
          jumpAdjacentCue(-1);
        } else if (e.key === '.') {
          e.preventDefault();
          jumpAdjacentCue(1);
        } else if (key === 's') {
          e.preventDefault();
          void patchSettings({ display: { visible: !settings.display.visible } });
        } else if (key === 'b') {
          e.preventDefault();
          const nextMode: BilingualDisplayMode =
            settings.display.mode === 'bilingual-trans-top' ||
            settings.display.mode === 'bilingual-orig-top'
              ? 'translation-only'
              : settings.display.mode === 'translation-only'
                ? 'original-only'
                : 'bilingual-trans-top';
          void patchSettings({ display: { mode: nextMode } });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleToggleLoopCurrent,
    jumpAdjacentCue,
    patchSettings,
    settings.display.mode,
    settings.display.visible,
    togglePlayPause,
  ]);

  // 字幕查词、内联编辑、AI 导读、术语表与 6 格式导出
  const handleLookupWord = useCallback(
    async (word: string, cue: SubtitleCue): Promise<WordLookupResult> => {
      const v = videoRef.current;
      if (v && !v.paused) {
        v.pause();
      }
      if (isSandboxDemo || videoKey === SANDBOX_DEMO_VIDEO_KEY) {
        return lookupSandboxWord(word, cue.text, cue.translation);
      }
      const res = await sendRuntimeMessage({
        type: 'LOOKUP_WORD',
        word,
        contextText: cue.text,
        contextTranslation: cue.translation,
        sourceLang: track?.sourceLang ?? settings.translation.sourceLang,
        targetLang: settings.translation.targetLang,
        videoKey,
        cueId: cue.id,
      });
      if (res.ok) return res.data;
      return lookupSandboxWord(word, cue.text, cue.translation);
    },
    [
      isSandboxDemo,
      settings.translation.sourceLang,
      settings.translation.targetLang,
      track?.sourceLang,
      videoKey,
    ],
  );

  const handleAddWordToGlossary = useCallback(
    async (word: string, targetMeaning: string) => {
      const nextEntries: GlossaryEntry[] = [
        ...(glossary?.entries ?? []).filter((e) => e.source.toLowerCase() !== word.toLowerCase()),
        { source: word, target: targetMeaning, pinned: true },
      ];
      const nextGlossary: VideoGlossary = {
        videoKey: videoKey || SANDBOX_DEMO_VIDEO_KEY,
        entries: nextEntries,
        updatedAt: Date.now(),
      };
      setGlossary(nextGlossary);
      if (!isSandboxDemo && videoKey) {
        await sendRuntimeMessage({
          type: 'SAVE_VIDEO_GLOSSARY',
          videoKey,
          entries: nextEntries,
        });
      }
      notify(`已将「${word}」加入专属术语表`, 'success');
    },
    [glossary?.entries, isSandboxDemo, notify, videoKey],
  );

  const handleSaveCueEdit = useCallback(
    async (cue: SubtitleCue, nextText: string, nextTranslation: string) => {
      setCues((prev) =>
        prev.map((item) =>
          item.id === cue.id
            ? {
                ...item,
                text: nextText,
                translation: nextTranslation,
                translationStatus: nextTranslation ? 'done' : item.translationStatus,
              }
            : item,
        ),
      );
      setTrack((prev) =>
        prev
          ? {
              ...prev,
              cues: prev.cues.map((c) => (c.id === cue.id ? { ...c, text: nextText } : c)),
              updatedAt: Date.now(),
            }
          : prev,
      );
      setTranslationLayer((prev) =>
        prev
          ? {
              ...prev,
              entries: {
                ...prev.entries,
                [cue.id]: { cueId: cue.id, text: nextTranslation, status: 'done' },
              },
              updatedAt: Date.now(),
            }
          : prev,
      );

      if (!isSandboxDemo && videoKey && baseKey) {
        const res = await sendRuntimeMessage({
          type: 'UPDATE_CUE_TEXT',
          videoKey,
          baseKey,
          cueId: cue.id,
          text: nextText,
          translation: nextTranslation,
          targetLang: settings.translation.targetLang,
          translationKey,
        });
        if (!res.ok) {
          notify(`缓存同步失败：${res.error.message}`, 'error');
          return;
        }
      }
      notify('字幕修改已保存并立即生效', 'success');
    },
    [baseKey, isSandboxDemo, notify, settings.translation.targetLang, translationKey, videoKey],
  );

  const handleGenerateSummary = useCallback(async () => {
    if (isSandboxDemo) {
      setSummary(createSandboxDemoBundle().summary);
      notify('已刷新沙盒导读与章节', 'success');
      return;
    }
    if (!videoKey) return;
    setSummaryLoading(true);
    try {
      const res = await sendRuntimeMessage({
        type: 'GENERATE_VIDEO_SUMMARY',
        videoKey,
        baseKey: baseKey || undefined,
        title: mediaTitle,
        targetLang: settings.translation.targetLang,
        force: Boolean(summary),
      });
      if (!res.ok) {
        notify(`导读生成失败：${res.error.message}`, 'error');
        return;
      }
      setSummary(res.data);
      notify('已生成 AI 核心要点与章节大纲', 'success');
    } finally {
      setSummaryLoading(false);
    }
  }, [baseKey, isSandboxDemo, mediaTitle, notify, settings.translation.targetLang, summary, videoKey]);

  const handleExtractGlossary = useCallback(async () => {
    if (isSandboxDemo) {
      setGlossary(createSandboxDemoBundle().glossary);
      notify('已提取沙盒示例术语', 'success');
      return;
    }
    if (!videoKey) return;
    setGlossaryLoading(true);
    try {
      const res = await sendRuntimeMessage({
        type: 'EXTRACT_VIDEO_GLOSSARY',
        videoKey,
        baseKey: baseKey || undefined,
        title: mediaTitle,
        targetLang: settings.translation.targetLang,
        useLlm: isLlmProfileConfigured(getActiveLlmProfile(settings)),
      });
      if (!res.ok) {
        notify(`术语提取失败：${res.error.message}`, 'error');
        return;
      }
      setGlossary(res.data);
      notify(`已自动提取 ${res.data.entries.length} 个候选专名术语`, 'success');
    } finally {
      setGlossaryLoading(false);
    }
  }, [baseKey, isSandboxDemo, mediaTitle, notify, settings, videoKey]);

  const handleSaveGlossary = useCallback(
    async (entries: GlossaryEntry[]) => {
      const updated: VideoGlossary = {
        videoKey: videoKey || SANDBOX_DEMO_VIDEO_KEY,
        entries,
        updatedAt: Date.now(),
      };
      setGlossary(updated);
      if (!isSandboxDemo && videoKey) {
        const res = await sendRuntimeMessage({
          type: 'SAVE_VIDEO_GLOSSARY',
          videoKey,
          entries,
        });
        if (!res.ok) {
          notify(`术语表保存失败：${res.error.message}`, 'error');
          return;
        }
      }
      notify('专属术语表已保存', 'success');
    },
    [isSandboxDemo, notify, videoKey],
  );

  const handleExportFormat = useCallback(
    async (format: SubtitleExportFormat) => {
      if (cues.length === 0) return;

      if (!isSandboxDemo && baseKey) {
        const res = await sendRuntimeMessage({
          type: 'EXPORT_TRACK',
          baseKey,
          translationKey,
          format,
          content: settings.display.mode,
        });
        if (res.ok) {
          downloadTextFile(res.data.filename, res.data.content, res.data.mimeType);
          notify(`已导出 ${res.data.filename}`, 'success');
          return;
        }
      }

      // 本地内存态 / 免 Key 沙盒直接走纯函数导出器
      let payload: ExportedSubtitlePayload | undefined;
      try {
        payload = exportSubtitles({
          format,
          content: settings.display.mode,
          track,
          cues,
          activeTranslation: translationLayer,
          display: settings.display,
          summary,
          videoGlossary: glossary,
          title: mediaTitle,
        });
      } catch {
        payload = undefined;
      }
      if (!payload) {
        payload = buildFallbackExportPayload({
          format,
          cues,
          title: mediaTitle,
          display: settings.display,
          summary,
          glossary,
        });
      }
      downloadTextFile(payload.filename, payload.content, payload.mimeType);
      notify(`已导出 ${payload.filename}`, 'success');
    },
    [
      baseKey,
      cues,
      glossary,
      isSandboxDemo,
      mediaTitle,
      notify,
      settings.display,
      summary,
      track,
      translationKey,
      translationLayer,
    ],
  );

  const activeLlm = getActiveLlmProfile(settings);
  const activeAsr = getActiveAsrProfile(settings);
  const llmReady = isLlmProfileConfigured(activeLlm);
  const asrReady = isAsrProfileConfigured(activeAsr);

  const isBusy =
    phase === 'hashing' ||
    phase === 'decoding' ||
    phase === 'vad' ||
    phase === 'transcribing' ||
    phase === 'segmenting';

  const pipelineProgressPct = (() => {
    switch (phase) {
      case 'hashing':
        return 6;
      case 'decoding':
        return 16;
      case 'vad':
        return 25;
      case 'transcribing':
        if (!asrProgress || asrProgress.totalChunks === 0) return 32;
        return Math.round(28 + (asrProgress.completedChunks / asrProgress.totalChunks) * 46);
      case 'segmenting':
        return 86;
      case 'ready':
        return 100;
      default:
        return 0;
    }
  })();

  const activePreset: 'bluray' | 'capsule' | 'outline' | 'external-bar' =
    settings.display.preset === 'external-bar'
      ? 'external-bar'
      : settings.display.preset === 'bluray'
        ? 'bluray'
        : settings.display.preset === 'outline'
          ? 'outline'
          : 'capsule';

  const shouldStripPeriod = settings.display.stripTrailingPeriod ?? true;
  const panelDisplayCues = useMemo(
    () =>
      shouldStripPeriod
        ? cues.map((item) => ({
            ...item,
            text: stripTrailingSentencePeriod(item.text),
            translation: item.translation
              ? stripTrailingSentencePeriod(item.translation)
              : item.translation,
          }))
        : cues,
    [cues, shouldStripPeriod],
  );

  return (
    <div
      data-testid="sf-studio-root"
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void runLocalFilePipeline(file, false);
      }}
      className="min-h-screen w-full flex flex-col"
      style={{ backgroundColor: 'var(--sf-surface-0)', color: 'var(--sf-text-1)' }}
    >
      {/* 始终挂载在 DOM 中的文件选择器（供点击上传与 Playwright setInputFiles 稳定调用） */}
      <input
        ref={fileInputRef}
        type="file"
        data-testid="sf-studio-file-input"
        accept=".mp4,.webm,.mkv,.mov,.avi,.mp3,.wav,.m4a,.aac,.flac,.ogg,.srt,.vtt,.webvtt,.json,.aisub.json,video/*,audio/*"
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void runLocalFilePipeline(file, false);
        }}
      />

      {/* 顶部工作台导航栏 */}
      <header
        className="w-full px-[20px] py-[12px] flex items-center justify-between gap-[14px] flex-wrap"
        style={{
          backgroundColor: 'var(--sf-surface-1)',
          borderBottom: '1px solid var(--sf-border-subtle)',
        }}
      >
        <div className="flex items-center gap-[10px] min-w-0">
          <img
            src="/icon/32.png"
            alt={APP_NAME}
            width={28}
            height={28}
            className="w-[28px] h-[28px] rounded-[7px] shrink-0"
          />
          <div className="flex items-center gap-[8px] flex-wrap min-w-0">
            <span className="text-[15px] font-semibold whitespace-nowrap">
              SubFlow 本地视频工作台
            </span>
            <StatusBadge
              testId="sf-studio-status-badge"
              tone={
                phase === 'error'
                  ? 'error'
                  : phase === 'ready'
                    ? isSandboxDemo
                      ? 'accent'
                      : 'live'
                    : isBusy
                      ? 'accent'
                      : 'neutral'
              }
              dot={isBusy || phase === 'ready'}
              pulse={isBusy}
            >
              {phase === 'empty'
                ? '待载入媒体'
                : phase === 'error'
                  ? '需处理异常'
                  : phase === 'ready'
                    ? isSandboxDemo
                      ? '免 Key 交互沙盒'
                      : cachedHit
                        ? '已缓存秒开'
                        : '全片已就绪'
                    : `处理中 ${pipelineProgressPct}%`}
            </StatusBadge>
          </div>
        </div>

        <div className="flex items-center gap-[8px] flex-wrap">
          <button
            type="button"
            data-testid="sf-studio-open-file-btn"
            onClick={() => fileInputRef.current?.click()}
            className="sf-btn-primary sf-btn-sm"
          >
            <FolderOpen className="w-[13px] h-[13px]" />
            打开本地音视频 / 字幕
          </button>

          <button
            type="button"
            data-testid="sf-studio-demo-btn"
            onClick={() => handleLoadSandboxDemo(true)}
            className="sf-btn-secondary sf-btn-sm"
            style={
              isSandboxDemo
                ? {
                    borderColor: 'rgba(129, 140, 248, 0.45)',
                    backgroundColor: 'var(--sf-accent-soft)',
                    color: '#e0e7ff',
                  }
                : undefined
            }
          >
            <Sparkles className="w-[13px] h-[13px]" style={{ color: 'var(--sf-accent)' }} />
            免 Key 交互演示
          </button>

          <SegmentedControl<'bluray' | 'capsule' | 'outline' | 'external-bar'>
            size="sm"
            value={activePreset}
            onChange={(preset: SubtitleDisplayPreset) => {
              if (preset === 'bluray') {
                void patchSettings({
                  display: { preset: 'bluray', textShadow: true },
                });
              } else if (preset === 'outline') {
                void patchSettings({
                  display: { preset: 'outline', backgroundOpacity: 0, textShadow: true },
                });
              } else if (preset === 'external-bar') {
                void patchSettings({ display: { preset: 'external-bar' } });
              } else {
                void patchSettings({
                  display: {
                    preset: 'capsule',
                    backgroundOpacity: 0.72,
                    borderRadiusPx: 10,
                    textShadow: true,
                  },
                });
              }
            }}
            options={[
              { value: 'bluray', label: '蓝光特效', testId: 'sf-studio-preset-bluray' },
              { value: 'capsule', label: '沉浸胶囊', testId: 'sf-studio-preset-capsule' },
              { value: 'outline', label: '影院描边', testId: 'sf-studio-preset-outline' },
              { value: 'external-bar', label: '外置底栏', testId: 'sf-studio-preset-external-bar' },
            ]}
          />

          <button
            type="button"
            onClick={() => void openOptionsTab('providers')}
            className="sf-btn-ghost sf-btn-sm"
            title="打开完整扩展设置"
          >
            <Settings className="w-[14px] h-[14px]" />
            设置
          </button>
        </div>
      </header>

      {/* 主体双栏工作台（左侧 16:9 影院播放器 + 右侧三栏工作面板） */}
      <main className="w-full max-w-[1480px] mx-auto flex-1 px-[20px] py-[18px] grid grid-cols-1 lg:grid-cols-12 gap-[18px] items-start">
        {/* 左侧影院播放器列（7/12 宽） */}
        <section className="lg:col-span-7 xl:col-span-8 flex flex-col gap-[12px] min-w-0">
          {/* 16:9 影院舞台容器（同时作为拖拽热区 sf-studio-dropzone） */}
          <div
            data-testid="sf-studio-dropzone"
            className="sf-card overflow-hidden flex flex-col"
            style={{
              border: dragActive
                ? '1px solid var(--sf-accent)'
                : '1px solid var(--sf-border)',
              boxShadow: dragActive
                ? '0 0 0 3px rgba(129, 140, 248, 0.22)'
                : 'var(--sf-shadow-card)',
            }}
          >
            <div
              data-testid="sf-studio-player"
              onClick={() => {
                if (phase !== 'empty' && mediaUrl) togglePlayPause();
              }}
              className="sf-cinema-stage relative w-full overflow-hidden select-none"
              style={{ aspectRatio: '16 / 9' }}
            >
              {/* 真实 HTML5 Video / Audio 播放内核 */}
              <video
                ref={videoRef}
                data-testid="sf-studio-video"
                src={mediaUrl ?? undefined}
                playsInline
                className={`w-full h-full object-contain bg-black ${
                  mediaUrl && hasVideoFrames ? 'block' : 'opacity-0 pointer-events-none absolute inset-0'
                }`}
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget;
                  if (Number.isFinite(el.duration) && el.duration > 0) {
                    setDurationMs(Math.round(el.duration * 1000));
                  }
                  setHasVideoFrames(el.videoWidth > 0 && el.videoHeight > 0);
                  el.playbackRate = playbackRate;
                  el.muted = muted;
                }}
                onTimeUpdate={(e) => {
                  const nowMs = Math.round(e.currentTarget.currentTime * 1000);
                  if (loopCue && nowMs >= loopCue.endMs) {
                    e.currentTarget.currentTime = loopCue.startMs / 1000;
                    setCurrentTimeMs(loopCue.startMs);
                  } else {
                    setCurrentTimeMs(nowMs);
                  }
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
              />

              {/* 空态欢迎拖拽舱 */}
              {phase === 'empty' ? (
                <div className="absolute inset-0 p-[24px] flex flex-col items-center justify-center text-center gap-[14px]">
                  <div
                    className="w-[52px] h-[52px] rounded-[14px] flex items-center justify-center"
                    style={{
                      backgroundColor: 'var(--sf-accent-soft)',
                      border: '1px solid rgba(129, 140, 248, 0.32)',
                      color: 'var(--sf-accent)',
                    }}
                  >
                    <UploadCloud className="w-[24px] h-[24px]" />
                  </div>

                  <div className="flex flex-col gap-[5px] max-w-[490px]">
                    <h1 className="m-0 text-[18px] font-semibold" style={{ color: 'var(--sf-text-1)' }}>
                      拖入本地视频、播客音频或外挂字幕
                    </h1>
                    <p className="m-0 text-[13px] leading-[20px]" style={{ color: 'var(--sf-text-2)' }}>
                      浏览器内直接通过 Web Audio API 超实时重采样 + 双阈值 VAD 跳过静音 + 并行 ASR + AI 语义重断句与双语翻译，无需安装任何本地软件，任意拖拽进度条秒级响应。
                    </p>
                  </div>

                  <div className="flex items-center gap-[10px] flex-wrap justify-center pt-[2px]">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                      className="sf-btn-primary"
                    >
                      <FolderOpen className="w-[14px] h-[14px]" />
                      选择本地文件
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleLoadSandboxDemo(true);
                      }}
                      className="sf-btn-secondary"
                    >
                      <Sparkles className="w-[14px] h-[14px]" style={{ color: 'var(--sf-accent)' }} />
                      立即体验 28 秒免 Key 交互演示
                    </button>
                  </div>

                  <div
                    className="flex items-center gap-[14px] flex-wrap justify-center text-[11px] pt-[4px]"
                    style={{ color: 'var(--sf-text-3)' }}
                  >
                    <span className="inline-flex items-center gap-[4px]">
                      <Film className="w-[12px] h-[12px]" />
                      MP4 / WebM / MKV
                    </span>
                    <span className="inline-flex items-center gap-[4px]">
                      <FileAudio className="w-[12px] h-[12px]" />
                      MP3 / WAV / M4A
                    </span>
                    <span className="inline-flex items-center gap-[4px]">
                      <FileText className="w-[12px] h-[12px]" />
                      SRT / VTT / .aisub.json
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  {/* 纯音频 / 沙盒 / 纯字幕模式下的克制影院频谱画布 */}
                  {!hasVideoFrames && (
                    <CinemaStageCanvas
                      waveformPeaks={waveformPeaks}
                      currentTimeMs={currentTimeMs}
                      durationMs={durationMs}
                      playing={playing}
                      title={mediaTitle}
                      isDemo={isSandboxDemo}
                      chapters={summary?.chapters}
                    />
                  )}

                  {/* 画面内双语字幕层（非外置底栏预设时） */}
                  {settings.display.preset !== 'external-bar' && (
                    <StudioSubtitleView
                      cue={activeCue}
                      currentTimeMs={currentTimeMs}
                      display={settings.display}
                      placement="overlay"
                      loopActive={Boolean(loopCue)}
                      onExitLoop={() => setLoopCueId(null)}
                      onHoverChange={(hovering) => {
                        if (!settings.display.hoverPause || !videoRef.current) return;
                        if (hovering && !videoRef.current.paused) {
                          videoRef.current.pause();
                          setHoverPausedBySub(true);
                        } else if (!hovering && hoverPausedBySub) {
                          setHoverPausedBySub(false);
                          void videoRef.current.play().catch(() => {});
                        }
                      }}
                      onLookupWord={handleLookupWord}
                      onAddWordToGlossary={handleAddWordToGlossary}
                    />
                  )}
                </>
              )}
            </div>

            {/* 外置影院底栏模式（完全位于 16:9 画布下方，绝不遮挡硬字幕与人脸） */}
            {phase !== 'empty' && settings.display.preset === 'external-bar' && (
              <StudioSubtitleView
                cue={activeCue}
                currentTimeMs={currentTimeMs}
                display={settings.display}
                placement="external-bar"
                loopActive={Boolean(loopCue)}
                onExitLoop={() => setLoopCueId(null)}
                onHoverChange={(hovering) => {
                  if (!settings.display.hoverPause || !videoRef.current) return;
                  if (hovering && !videoRef.current.paused) {
                    videoRef.current.pause();
                    setHoverPausedBySub(true);
                  } else if (!hovering && hoverPausedBySub) {
                    setHoverPausedBySub(false);
                    void videoRef.current.play().catch(() => {});
                  }
                }}
                onLookupWord={handleLookupWord}
                onAddWordToGlossary={handleAddWordToGlossary}
              />
            )}

            {/* 播放器精准传输控制栏 */}
            <div
              className="px-[14px] py-[10px] flex flex-col gap-[8px]"
              style={{
                backgroundColor: 'var(--sf-surface-1)',
                borderTop: '1px solid var(--sf-border-subtle)',
              }}
            >
              {/* 时间轴滑块 */}
              <input
                type="range"
                data-testid="sf-studio-seek-slider"
                aria-label="播放进度"
                className="sf-slider"
                min={0}
                max={Math.max(1000, durationMs)}
                step={50}
                disabled={phase === 'empty' || durationMs <= 0}
                value={Math.min(currentTimeMs, Math.max(1000, durationMs))}
                onChange={(e) => seekToMs(Number(e.target.value))}
                style={{
                  background: (() => {
                    const pct =
                      durationMs > 0
                        ? Math.max(0, Math.min(100, (currentTimeMs / durationMs) * 100))
                        : 0;
                    return `linear-gradient(to right, var(--sf-accent-solid) 0%, var(--sf-accent-solid) ${pct}%, rgba(255,255,255,0.14) ${pct}%, rgba(255,255,255,0.14) 100%)`;
                  })(),
                }}
              />

              <div className="flex items-center justify-between gap-[10px] flex-wrap">
                <div className="flex items-center gap-[6px]">
                  <button
                    type="button"
                    data-testid="sf-studio-play-btn"
                    disabled={phase === 'empty' || !mediaUrl}
                    onClick={togglePlayPause}
                    className="sf-btn-secondary sf-btn-sm px-[10px]"
                  >
                    {playing ? (
                      <Pause className="w-[13px] h-[13px]" />
                    ) : (
                      <Play className="w-[13px] h-[13px] fill-current" />
                    )}
                    {playing ? '暂停' : '播放'}
                  </button>

                  <button
                    type="button"
                    disabled={cues.length === 0}
                    onClick={() => jumpAdjacentCue(-1)}
                    className="sf-btn-ghost sf-btn-sm px-[7px]"
                    title="上一句 (Alt+,)"
                  >
                    <SkipBack className="w-[13px] h-[13px]" />
                  </button>
                  <button
                    type="button"
                    disabled={cues.length === 0}
                    onClick={() => jumpAdjacentCue(1)}
                    className="sf-btn-ghost sf-btn-sm px-[7px]"
                    title="下一句 (Alt+.)"
                  >
                    <SkipForward className="w-[13px] h-[13px]" />
                  </button>

                  <button
                    type="button"
                    data-testid="sf-studio-loop-btn"
                    disabled={cues.length === 0}
                    onClick={handleToggleLoopCurrent}
                    className="sf-btn-secondary sf-btn-sm"
                    style={
                      loopCue
                        ? {
                            borderColor: 'rgba(129, 140, 248, 0.5)',
                            backgroundColor: 'var(--sf-accent-soft)',
                            color: '#e0e7ff',
                          }
                        : undefined
                    }
                    title="单句 A-B 循环精听 (Alt+L)"
                  >
                    <Repeat className="w-[12px] h-[12px]" />
                    单句循环
                  </button>

                  <span className="sf-mono text-[12px] ml-[4px]" style={{ color: 'var(--sf-text-2)' }}>
                    {formatTime(currentTimeMs)} / {formatTime(durationMs)}
                  </span>
                </div>

                <div className="flex items-center gap-[8px]">
                  <button
                    type="button"
                    onClick={() => {
                      const nextMuted = !muted;
                      setMuted(nextMuted);
                      if (videoRef.current) videoRef.current.muted = nextMuted;
                    }}
                    className="sf-btn-ghost sf-btn-sm px-[7px]"
                    title={muted ? '取消静音' : '静音'}
                  >
                    {muted ? <VolumeX className="w-[14px] h-[14px]" /> : <Volume2 className="w-[14px] h-[14px]" />}
                  </button>

                  <select
                    aria-label="播放倍速"
                    className="sf-select h-[28px] text-[12px] w-[74px] sf-mono"
                    value={String(playbackRate)}
                    onChange={(e) => {
                      const rate = Number(e.target.value) || 1;
                      setPlaybackRate(rate);
                      if (videoRef.current) videoRef.current.playbackRate = rate;
                    }}
                  >
                    <option value="0.75">0.75x</option>
                    <option value="1">1.0x</option>
                    <option value="1.25">1.25x</option>
                    <option value="1.5">1.5x</option>
                    <option value="2">2.0x</option>
                  </select>

                  <button
                    type="button"
                    onClick={() =>
                      void patchSettings({ display: { visible: !settings.display.visible } })
                    }
                    className="sf-btn-ghost sf-btn-sm px-[8px]"
                    style={{
                      color: settings.display.visible ? 'var(--sf-accent)' : 'var(--sf-text-3)',
                    }}
                    title="显示 / 隐藏字幕 (Alt+S)"
                  >
                    <Subtitles className="w-[14px] h-[14px]" />
                  </button>

                  {currentLocalFile && !isSandboxDemo && (
                    <button
                      type="button"
                      data-testid="sf-studio-regenerate-btn"
                      disabled={isBusy}
                      onClick={() => void runLocalFilePipeline(currentLocalFile, true)}
                      className="sf-btn-secondary sf-btn-sm"
                      title="忽略本地缓存并重新运行解码、ASR 与双语翻译"
                    >
                      <RefreshCw className={`w-[12px] h-[12px] ${isBusy ? 'animate-spin' : ''}`} />
                      重生成
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 实时管线进度与服务商状态卡 */}
          <div
            data-testid="sf-studio-pipeline-card"
            className="sf-card p-[14px] flex flex-col gap-[10px]"
          >
            <div className="flex items-center justify-between gap-[10px] flex-wrap">
              <div className="flex items-center gap-[8px] min-w-0">
                {isBusy ? (
                  <Loader2
                    className="w-[15px] h-[15px] animate-spin shrink-0"
                    style={{ color: 'var(--sf-accent)' }}
                  />
                ) : phase === 'error' ? (
                  <AlertCircle className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--sf-error)' }} />
                ) : (
                  <CheckCircle2
                    className="w-[15px] h-[15px] shrink-0"
                    style={{
                      color: phase === 'ready' ? 'var(--sf-live)' : 'var(--sf-text-3)',
                    }}
                  />
                )}
                <span className="text-[13px] font-medium truncate" style={{ color: 'var(--sf-text-1)' }}>
                  {statusMessage}
                </span>
              </div>

              <div className="flex items-center gap-[10px] text-[11px]" style={{ color: 'var(--sf-text-3)' }}>
                {skippedSilenceMs >= 1000 && (
                  <span>VAD 已跳过 {(skippedSilenceMs / 1000).toFixed(1)}s 静音</span>
                )}
                <span className="inline-flex items-center gap-[4px]">
                  <span
                    className="w-[6px] h-[6px] rounded-full"
                    style={{ backgroundColor: llmReady ? 'var(--sf-live)' : 'var(--sf-warn)' }}
                  />
                  LLM: {activeLlm?.name ?? '未配置'}
                </span>
                <span className="inline-flex items-center gap-[4px]">
                  <span
                    className="w-[6px] h-[6px] rounded-full"
                    style={{ backgroundColor: asrReady ? 'var(--sf-live)' : 'rgba(255,255,255,0.28)' }}
                  />
                  ASR: {activeAsr ? activeAsr.name.split('（')[0] : '未配置'}
                </span>
              </div>
            </div>

            {(isBusy || phase === 'ready') && (
              <div
                data-testid="sf-studio-progress-bar"
                className="w-full h-[4px] rounded-full bg-white/10 overflow-hidden"
              >
                <div
                  className="h-full rounded-full transition-all duration-200"
                  style={{
                    width: `${pipelineProgressPct}%`,
                    backgroundColor: phase === 'ready' ? 'var(--sf-live)' : 'var(--sf-accent)',
                  }}
                />
              </div>
            )}

            {phase === 'error' && errorDetail && (
              <div
                data-testid="sf-studio-error-banner"
                className="rounded-[10px] px-[12px] py-[10px] flex items-center justify-between gap-[10px] flex-wrap text-[12px]"
                style={{
                  backgroundColor: 'var(--sf-error-soft)',
                  border: '1px solid rgba(248, 113, 113, 0.3)',
                  color: '#fca5a5',
                }}
              >
                <span>{errorDetail}</span>
                <div className="flex items-center gap-[6px]">
                  <button
                    type="button"
                    onClick={() => void openOptionsTab('providers')}
                    className="sf-btn-secondary sf-btn-sm"
                  >
                    <KeyRound className="w-[12px] h-[12px]" />
                    配置服务商密钥
                  </button>
                  {currentLocalFile && (
                    <button
                      type="button"
                      onClick={() => void runLocalFilePipeline(currentLocalFile, true)}
                      className="sf-btn-primary sf-btn-sm"
                    >
                      重试
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* 右侧三栏工作面板（5/12 宽） */}
        <section className="lg:col-span-5 xl:col-span-4 min-w-0">
          <StudioWorkPanel
            activeTab={panelTab}
            onChangeTab={setPanelTab}
            cues={panelDisplayCues}
            rawCues={rawCues}
            activeCueIndex={activeCueIndex}
            loopCueId={loopCueId}
            autoScroll={settings.display.sidebarAutoScroll}
            summary={summary}
            summaryLoading={summaryLoading}
            glossary={glossary}
            glossaryLoading={glossaryLoading}
            hasMediaOrCues={phase !== 'empty' && (Boolean(mediaUrl) || cues.length > 0)}
            onSeekMs={seekToMs}
            onToggleLoopCue={(cue) => {
              if (loopCueId === cue.id) {
                setLoopCueId(null);
              } else {
                setLoopCueId(cue.id);
                seekToMs(cue.startMs);
              }
            }}
            onSaveCueEdit={handleSaveCueEdit}
            onGenerateSummary={handleGenerateSummary}
            onExtractGlossary={handleExtractGlossary}
            onSaveGlossary={handleSaveGlossary}
            onExportFormat={handleExportFormat}
          />
        </section>
      </main>

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[20px] right-[20px] z-50 inline-flex items-center gap-[8px] px-[14px] py-[10px] rounded-[10px] text-[13px] font-medium max-w-[380px]"
          style={{
            backgroundColor: 'var(--sf-glass-strong)',
            backdropFilter: 'blur(14px)',
            border:
              toast.tone === 'error'
                ? '1px solid rgba(248, 113, 113, 0.42)'
                : toast.tone === 'info'
                  ? '1px solid rgba(129, 140, 248, 0.36)'
                  : '1px solid rgba(52, 211, 153, 0.38)',
            color:
              toast.tone === 'error'
                ? '#fca5a5'
                : toast.tone === 'info'
                  ? '#e0e7ff'
                  : '#a7f3d0',
            boxShadow: 'var(--sf-shadow-float)',
          }}
        >
          {toast.tone === 'error' ? (
            <AlertCircle className="w-[15px] h-[15px] shrink-0" />
          ) : toast.tone === 'info' ? (
            <Info className="w-[15px] h-[15px] shrink-0" />
          ) : (
            <CheckCircle2 className="w-[15px] h-[15px] shrink-0" />
          )}
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}

export default StudioApp;
