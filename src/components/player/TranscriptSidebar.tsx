import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Pencil,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { findActiveCueIndex, findNearestCueIndex } from '@/core/utils/cue-search';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import { isBackgroundToClientMessage } from '@/shared/messages';
import type {
  BilingualDisplayMode,
  SubtitleCue,
  SubtitleExportFormat,
  SubtitleJobState,
  TrackSummary,
} from '@/shared/types';
import { SummaryGlossaryPanel } from './SummaryGlossaryPanel';
import {
  POPOVER_COPY,
  SIDEBAR_COPY,
  formatCompareSummary,
  formatTimestamp,
} from './copy';
import { copyTextSafe, isExtensionContextValid, sendBgMessage } from './runtime';

export type SidebarTab = 'ai' | 'raw' | 'insights';

export interface SaveCueEditPayload {
  baseKey: string;
  cue: SubtitleCue;
  text: string;
  translation?: string;
}

export interface TranscriptSidebarProps {
  open: boolean;
  isFullscreen: boolean;
  video: HTMLVideoElement;
  videoKey: string;
  videoTitle?: string;
  targetLang: string;
  jobState: SubtitleJobState;
  activeCues: ReadonlyArray<SubtitleCue>;
  trackCuesByKey: Record<string, ReadonlyArray<SubtitleCue>>;
  displayMode: BilingualDisplayMode;
  stripTrailingPeriod?: boolean;
  offsetMs: number;
  autoScrollEnabled: boolean;
  glossaryRefreshToken: number;
  onClose: () => void;
  onSeek: (timeMs: number) => void;
  onLoadTrackCues: (baseKey: string) => Promise<SubtitleCue[]>;
  onRequestSubtitle: () => void;
  onRetranslateVideo: () => void;
  onSaveCueEdit: (payload: SaveCueEditPayload) => Promise<boolean>;
  onExport: (format: SubtitleExportFormat, baseKey?: string) => void;
  onCopied: () => void;
  onNotify: (message: string, severity?: 'info' | 'warning' | 'error' | 'success') => void;
}

const OVERSCAN = 6;
const ESTIMATED_BILINGUAL_HEIGHT = 78;
const ESTIMATED_SINGLE_HEIGHT = 54;
const ESTIMATED_EDITING_HEIGHT = 182;

const SIDEBAR_EXPORT_FORMATS: readonly SubtitleExportFormat[] = [
  'srt',
  'vtt',
  'ass',
  'md',
  'txt',
  'aisub-json',
];

/** 安全 React 文本高亮（仅创建 <mark> 节点，绝不拼接 HTML 字符串） */
function renderHighlightedText(text: string, query: string): React.ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerQuery, cursor);
  let keyCounter = 0;

  while (matchIndex !== -1) {
    if (matchIndex > cursor) {
      parts.push(text.slice(cursor, matchIndex));
    }
    parts.push(
      <mark
        key={`m-${keyCounter++}`}
        style={{
          backgroundColor: 'rgba(129, 140, 248, 0.34)',
          color: '#FFFFFF',
          borderRadius: '3px',
          padding: '0 1px',
        }}
      >
        {text.slice(matchIndex, matchIndex + trimmed.length)}
      </mark>,
    );
    cursor = matchIndex + trimmed.length;
    matchIndex = lowerText.indexOf(lowerQuery, cursor);
  }

  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.length > 0 ? parts : text;
}

function findStartIndex(offsets: ReadonlyArray<number>, scrollTop: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] <= scrollTop) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

export function TranscriptSidebar(
  props: TranscriptSidebarProps,
): React.ReactElement | null {
  const {
    open,
    isFullscreen,
    video,
    videoKey,
    videoTitle,
    targetLang,
    jobState,
    activeCues,
    trackCuesByKey,
    displayMode,
    offsetMs,
    autoScrollEnabled,
    glossaryRefreshToken,
    onClose,
    onSeek,
    onLoadTrackCues,
    onRequestSubtitle,
    onRetranslateVideo,
    onSaveCueEdit,
    onExport,
    onCopied,
    onNotify,
  } = props;

  const [tab, setTab] = useState<SidebarTab>('ai');
  const [query, setQuery] = useState('');
  const [matchCursor, setMatchCursor] = useState(0);
  const [loadingRaw, setLoadingRaw] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [remoteStripPeriod, setRemoteStripPeriod] = useState<boolean>(true);

  // 行内编辑状态
  const [editingCueId, setEditingCueId] = useState<string | null>(null);
  const [draftTrans, setDraftTrans] = useState('');
  const [draftOrig, setDraftOrig] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [autoScrollPaused, setAutoScrollPaused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(520);
  const [measureTick, setMeasureTick] = useState(0);
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < 960);

  const listRef = useRef<HTMLDivElement | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const programmaticRef = useRef(false);
  const programmaticTimerRef = useRef<number>(0);

  const { availableTracks, activeTrackBaseKey, uiPhase, mode } = jobState;

  const aiTrack: TrackSummary | undefined = useMemo(
    () =>
      availableTracks.find((t) => !t.isNativeBaseline && t.segmentMode === 'llm') ??
      availableTracks.find((t) => !t.isNativeBaseline && t.segmentMode === 'rule') ??
      availableTracks.find((t) => !t.isNativeBaseline),
    [availableTracks],
  );

  const rawTrack: TrackSummary | undefined = useMemo(
    () => availableTracks.find((t) => t.isNativeBaseline || t.segmentMode === 'native'),
    [availableTracks],
  );

  // 切视频或关闭侧边栏时清理瞬态菜单与编辑框
  useEffect(() => {
    setEditingCueId(null);
    setExportMenuOpen(false);
  }, [videoKey, open]);

  // 同步蓝光去句尾句号开关设置（支持未显式传参时实时联动设置页）
  useEffect(() => {
    if (props.stripTrailingPeriod !== undefined || !isExtensionContextValid()) return;
    let active = true;
    void sendBgMessage({ type: 'GET_SETTINGS' }).then((res) => {
      if (active && res.ok && res.data) {
        setRemoteStripPeriod(res.data.display.stripTrailingPeriod ?? true);
      }
    });
    const listener = (msg: unknown) => {
      if (!isBackgroundToClientMessage(msg)) return;
      if (msg.type === 'SETTINGS_UPDATED') {
        setRemoteStripPeriod(msg.settings.display.stripTrailingPeriod ?? true);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      active = false;
      if (isExtensionContextValid()) {
        chrome.runtime.onMessage.removeListener(listener);
      }
    };
  }, [props.stripTrailingPeriod, open]);

  const shouldStripPeriod = props.stripTrailingPeriod ?? remoteStripPeriod;

  // 如果只有原始轨没有 AI 轨，且当前不在导读 Tab，自动显示原始轨
  useEffect(() => {
    if (open && tab === 'ai' && !aiTrack && rawTrack && activeCues.length > 0) {
      setTab('raw');
    }
  }, [open, tab, aiTrack, rawTrack, activeCues.length]);

  // 预拉取原始基线轨，让「AI 字幕 / 原始字幕」对比 Tab 瞬切
  useEffect(() => {
    if (!open || !rawTrack) return;
    if (trackCuesByKey[rawTrack.baseKey]) return;
    let cancelled = false;
    setLoadingRaw(true);
    void onLoadTrackCues(rawTrack.baseKey).finally(() => {
      if (!cancelled) setLoadingRaw(false);
    });
    return () => {
      cancelled = true;
    };
  }, [onLoadTrackCues, open, rawTrack, trackCuesByKey]);

  // 若用户在 AI Tab 且主轨道不是 AI 轨，也按需拉取 AI 轨
  useEffect(() => {
    if (!open || tab !== 'ai' || !aiTrack) return;
    if (trackCuesByKey[aiTrack.baseKey]) return;
    void onLoadTrackCues(aiTrack.baseKey);
  }, [aiTrack, onLoadTrackCues, open, tab, trackCuesByKey]);

  // 监听窗口窄屏变化
  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth < 960);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 监听列表可视高度
  useEffect(() => {
    const el = listRef.current;
    if (!open || tab === 'insights' || !el) return;
    const update = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, tab]);

  // 当前 Tab 展示的字幕列表
  const displayedCues: ReadonlyArray<SubtitleCue> = useMemo(() => {
    if (tab === 'raw') {
      if (rawTrack && trackCuesByKey[rawTrack.baseKey]) {
        return trackCuesByKey[rawTrack.baseKey];
      }
      if (activeTrackBaseKey && rawTrack && activeTrackBaseKey === rawTrack.baseKey) {
        return activeCues;
      }
      return [];
    }
    if (aiTrack && trackCuesByKey[aiTrack.baseKey]) {
      return trackCuesByKey[aiTrack.baseKey];
    }
    if (activeTrackBaseKey && (!rawTrack || activeTrackBaseKey !== rawTrack.baseKey)) {
      return activeCues;
    }
    if (!aiTrack && !rawTrack && activeCues.length > 0) {
      return activeCues;
    }
    return [];
  }, [tab, rawTrack, aiTrack, trackCuesByKey, activeTrackBaseKey, activeCues]);

  // 同步当前播放高亮句索引
  useEffect(() => {
    if (!open || tab === 'insights' || displayedCues.length === 0) {
      setActiveIndex(-1);
      return;
    }
    const update = () => {
      const currentMs = Math.max(0, (video.currentTime || 0) * 1000);
      const exact = findActiveCueIndex(displayedCues, currentMs, offsetMs);
      const nextIdx =
        exact >= 0 ? exact : findNearestCueIndex(displayedCues, currentMs, offsetMs);
      setActiveIndex((prev) => (prev === nextIdx ? prev : nextIdx));
    };
    update();
    video.addEventListener('timeupdate', update);
    video.addEventListener('seeked', update);
    return () => {
      video.removeEventListener('timeupdate', update);
      video.removeEventListener('seeked', update);
    };
  }, [displayedCues, offsetMs, open, tab, video]);

  // 虚拟滚动高度前缀和（区分普通态与内联编辑展开态高度键）
  const isSingleLineMode = tab === 'raw' || displayMode === 'original-only';
  const defaultRowHeight = isSingleLineMode
    ? ESTIMATED_SINGLE_HEIGHT
    : ESTIMATED_BILINGUAL_HEIGHT;

  const { offsets, totalHeight } = useMemo(() => {
    const arr = new Array<number>(displayedCues.length + 1);
    arr[0] = 0;
    const map = heightsRef.current;
    for (let i = 0; i < displayedCues.length; i++) {
      const cueItem = displayedCues[i];
      const isEditingRow = editingCueId === cueItem.id;
      const key = `${tab}:${cueItem.id}:${isEditingRow ? 'edit' : 'view'}`;
      const fallbackHeight = isEditingRow ? ESTIMATED_EDITING_HEIGHT : defaultRowHeight;
      arr[i + 1] = arr[i] + (map.get(key) ?? fallbackHeight);
    }
    return { offsets: arr, totalHeight: arr[displayedCues.length] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayedCues, defaultRowHeight, tab, editingCueId, measureTick]);

  const scrollToIndex = useCallback(
    (index: number, behavior: ScrollBehavior = 'smooth') => {
      const el = listRef.current;
      if (!el || index < 0 || index >= displayedCues.length) return;
      const targetTop = Math.max(0, (offsets[index] ?? 0) - viewportHeight * 0.28);
      programmaticRef.current = true;
      window.clearTimeout(programmaticTimerRef.current);
      el.scrollTo({ top: targetTop, behavior });
      programmaticTimerRef.current = window.setTimeout(() => {
        programmaticRef.current = false;
      }, behavior === 'smooth' ? 420 : 80);
    },
    [displayedCues.length, offsets, viewportHeight],
  );

  // 智能自动滚动（未暂停、未在编辑且无搜索词时跟随当前句）
  useEffect(() => {
    if (
      !open ||
      tab === 'insights' ||
      !autoScrollEnabled ||
      autoScrollPaused ||
      editingCueId !== null ||
      query.trim() ||
      activeIndex < 0
    ) {
      return;
    }
    scrollToIndex(activeIndex, 'smooth');
  }, [
    activeIndex,
    autoScrollEnabled,
    autoScrollPaused,
    editingCueId,
    open,
    query,
    scrollToIndex,
    tab,
  ]);

  // 搜索匹配索引列表
  const matchIndices = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return [];
    const hits: number[] = [];
    for (let i = 0; i < displayedCues.length; i++) {
      const c = displayedCues[i];
      if (
        c.text.toLowerCase().includes(trimmed) ||
        (c.translation && c.translation.toLowerCase().includes(trimmed))
      ) {
        hits.push(i);
      }
    }
    return hits;
  }, [displayedCues, query]);

  const isScrollable = totalHeight > viewportHeight + 8;

  useEffect(() => {
    if (!isScrollable && autoScrollPaused && editingCueId === null) {
      setAutoScrollPaused(false);
    }
  }, [autoScrollPaused, editingCueId, isScrollable]);

  useEffect(() => {
    setMatchCursor(0);
    if (matchIndices.length > 0 && isScrollable) {
      setAutoScrollPaused(true);
      scrollToIndex(matchIndices[0], 'auto');
    }
  }, [isScrollable, matchIndices, scrollToIndex]);

  const jumpMatch = (delta: number) => {
    if (matchIndices.length === 0) return;
    const next = (matchCursor + delta + matchIndices.length) % matchIndices.length;
    setMatchCursor(next);
    if (isScrollable) {
      setAutoScrollPaused(true);
      scrollToIndex(matchIndices[next], 'smooth');
    }
  };

  const measureRow = useCallback((cacheKey: string, node: HTMLDivElement | null) => {
    if (!node) return;
    const h = Math.ceil(node.getBoundingClientRect().height);
    if (h > 0 && heightsRef.current.get(cacheKey) !== h) {
      heightsRef.current.set(cacheKey, h);
      setMeasureTick((t) => t + 1);
    }
  }, []);

  const handleCopy = async (cue: SubtitleCue, event: React.MouseEvent) => {
    event.stopPropagation();
    const origText = shouldStripPeriod ? stripTrailingSentencePeriod(cue.text) : cue.text;
    const transText =
      cue.translation && shouldStripPeriod
        ? stripTrailingSentencePeriod(cue.translation)
        : cue.translation;
    const text =
      tab === 'ai' && transText
        ? `${transText}\n${origText}`
        : origText;
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedId(cue.id);
      onCopied();
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === cue.id ? null : prev));
      }, 1500);
    }
  };

  const startEditingCue = (cue: SubtitleCue, event: React.MouseEvent) => {
    event.stopPropagation();
    setEditingCueId(cue.id);
    setDraftTrans(cue.translation ?? '');
    setDraftOrig(cue.text);
    setAutoScrollPaused(true);
  };

  const cancelEditingCue = (event?: React.MouseEvent) => {
    event?.stopPropagation();
    setEditingCueId(null);
  };

  const commitEditingCue = async (cue: SubtitleCue, event?: React.MouseEvent) => {
    event?.stopPropagation();
    if (savingEdit) return;
    const targetBaseKey =
      tab === 'raw'
        ? rawTrack?.baseKey ?? activeTrackBaseKey
        : aiTrack?.baseKey ?? activeTrackBaseKey;
    if (!targetBaseKey) return;

    setSavingEdit(true);
    const nextOrig = draftOrig.trim() || cue.text;
    const nextTrans = tab === 'ai' ? draftTrans.trim() : undefined;
    const ok = await onSaveCueEdit({
      baseKey: targetBaseKey,
      cue,
      text: nextOrig,
      translation: nextTrans,
    });
    setSavingEdit(false);
    if (ok) {
      // 文本长度变化后失效旧高度缓存以便重新测量
      heightsRef.current.delete(`${tab}:${cue.id}:view`);
      setEditingCueId(null);
    }
  };

  if (!open) return null;

  const isDrawer = isFullscreen || isNarrow;
  const startIdx = Math.max(0, findStartIndex(offsets, scrollTop) - OVERSCAN);
  let endIdx = startIdx;
  const bottomLimit = scrollTop + viewportHeight;
  while (endIdx < displayedCues.length && offsets[endIdx] < bottomLimit) {
    endIdx++;
  }
  endIdx = Math.min(displayedCues.length - 1, endIdx + OVERSCAN);

  const visibleItems: React.ReactElement[] = [];
  const activeMatchRow = matchIndices.length > 0 ? matchIndices[matchCursor] : -1;
  const showTransFirst = displayMode !== 'bilingual-orig-top';
  const showCompareBanner = tab !== 'insights' && Boolean(aiTrack && rawTrack);

  if (tab !== 'insights') {
    for (let i = startIdx; i <= endIdx; i++) {
      const cue = displayedCues[i];
      if (!cue) continue;
      const isEditing = editingCueId === cue.id;
      const cacheKey = `${tab}:${cue.id}:${isEditing ? 'edit' : 'view'}`;
      const isCurrent = i === activeIndex;
      const isHovered = hoveredId === cue.id;
      const isFocusedMatch = i === activeMatchRow;
      const hasTrans = tab === 'ai' && Boolean(cue.translation?.trim());

      visibleItems.push(
        <div
          key={cacheKey}
          ref={(node) => measureRow(cacheKey, node)}
          data-testid={`sf-sidebar-item-${i}`}
          data-active={isCurrent ? 'true' : 'false'}
          role={isEditing ? 'group' : 'button'}
          tabIndex={isEditing ? -1 : 0}
          aria-label={`${SIDEBAR_COPY.seekAriaPrefix} ${formatTimestamp(cue.startMs)}`}
          onClick={() => {
            if (!isEditing) onSeek(cue.startMs);
          }}
          onKeyDown={(e) => {
            if (isEditing) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSeek(cue.startMs);
            }
          }}
          onMouseEnter={() => setHoveredId(cue.id)}
          onMouseLeave={() => setHoveredId((prev) => (prev === cue.id ? null : prev))}
          style={{
            position: 'absolute',
            top: `${offsets[i]}px`,
            left: '0px',
            right: '0px',
            padding: '10px 14px',
            borderBottom: '1px solid rgba(255, 255, 255, 0.05)',
            borderLeft: isCurrent
              ? '2px solid #818CF8'
              : isFocusedMatch
                ? '2px solid rgba(251, 191, 36, 0.7)'
                : '2px solid transparent',
            backgroundColor: isEditing
              ? 'rgba(26, 28, 38, 0.96)'
              : isCurrent
                ? 'rgba(129, 140, 248, 0.14)'
                : isFocusedMatch
                  ? 'rgba(251, 191, 36, 0.08)'
                  : isHovered
                    ? 'rgba(255, 255, 255, 0.04)'
                    : 'transparent',
            cursor: isEditing ? 'default' : 'pointer',
            transition: 'background-color 140ms ease-out',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: '4px',
            }}
          >
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span
                style={{
                  fontFamily:
                    '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontVariantNumeric: 'tabular-nums',
                  fontSize: '11px',
                  color: isCurrent ? '#A5B4FC' : 'rgba(245, 246, 250, 0.46)',
                }}
              >
                {formatTimestamp(cue.startMs)}
                {cue.status === 'tentative' ? ' ·' : ''}
              </span>
              {cue.speaker && (
                <span
                  style={{
                    padding: '0 5px',
                    borderRadius: '9999px',
                    backgroundColor: 'rgba(255, 255, 255, 0.07)',
                    color: 'rgba(245, 246, 250, 0.68)',
                    fontSize: '10px',
                    lineHeight: '15px',
                  }}
                >
                  {cue.speaker}
                </span>
              )}
            </div>

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <button
                type="button"
                data-testid={`sf-cue-edit-${i}`}
                title={SIDEBAR_COPY.editCue}
                aria-label={SIDEBAR_COPY.editCue}
                onClick={(e) => startEditingCue(cue, e)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: '22px',
                  height: '22px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: isEditing
                    ? 'rgba(129, 140, 248, 0.24)'
                    : 'rgba(255, 255, 255, 0.07)',
                  color: isEditing ? '#C7D2FE' : 'rgba(245, 246, 250, 0.72)',
                  cursor: 'pointer',
                  opacity: isHovered || isEditing ? 1 : 0.42,
                  padding: '0px',
                  transition: 'opacity 140ms ease-out',
                }}
              >
                <Pencil size={11} />
              </button>

              <button
                type="button"
                title={copiedId === cue.id ? SIDEBAR_COPY.copiedCue : SIDEBAR_COPY.copyCue}
                aria-label={SIDEBAR_COPY.copyCue}
                onClick={(e) => void handleCopy(cue, e)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: '22px',
                  height: '22px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: 'rgba(255, 255, 255, 0.07)',
                  color: copiedId === cue.id ? '#34D399' : 'rgba(245, 246, 250, 0.72)',
                  cursor: 'pointer',
                  opacity: isHovered || copiedId === cue.id ? 1 : 0.42,
                  padding: '0px',
                  transition: 'opacity 140ms ease-out',
                }}
              >
                {copiedId === cue.id ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          </div>

          {isEditing ? (
            <div
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelEditingCue();
                } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void commitEditingCue(cue);
                }
              }}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                marginTop: '4px',
              }}
            >
              {tab === 'ai' && (
                <textarea
                  data-testid={`sf-cue-edit-translation-${i}`}
                  aria-label="编辑译文"
                  rows={2}
                  value={draftTrans}
                  placeholder={SIDEBAR_COPY.editTransPlaceholder}
                  onChange={(e) => setDraftTrans(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '6px 8px',
                    borderRadius: '7px',
                    border: '1px solid rgba(129, 140, 248, 0.36)',
                    backgroundColor: '#13151D',
                    color: '#F5F6FA',
                    fontSize: '12px',
                    lineHeight: '18px',
                    resize: 'vertical',
                    outline: 'none',
                  }}
                />
              )}
              <textarea
                data-testid={`sf-cue-edit-original-${i}`}
                aria-label="编辑原文"
                rows={2}
                value={draftOrig}
                placeholder={SIDEBAR_COPY.editOrigPlaceholder}
                onChange={(e) => setDraftOrig(e.target.value)}
                style={{
                  width: '100%',
                  padding: '6px 8px',
                  borderRadius: '7px',
                  border: '1px solid rgba(255, 255, 255, 0.14)',
                  backgroundColor: '#13151D',
                  color: 'rgba(245, 246, 250, 0.88)',
                  fontSize: '12px',
                  lineHeight: '18px',
                  resize: 'vertical',
                  outline: 'none',
                }}
              />
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: '6px',
                }}
              >
                <button
                  type="button"
                  data-testid={`sf-cue-cancel-${i}`}
                  onClick={cancelEditingCue}
                  style={{
                    height: '26px',
                    padding: '0 10px',
                    borderRadius: '6px',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    backgroundColor: 'rgba(255, 255, 255, 0.06)',
                    color: 'rgba(245, 246, 250, 0.78)',
                    fontSize: '11px',
                    cursor: 'pointer',
                  }}
                >
                  {SIDEBAR_COPY.cancelEdit}
                </button>
                <button
                  type="button"
                  data-testid={`sf-cue-save-${i}`}
                  disabled={savingEdit}
                  onClick={(e) => void commitEditingCue(cue, e)}
                  style={{
                    height: '26px',
                    padding: '0 11px',
                    borderRadius: '6px',
                    border: 'none',
                    backgroundColor: '#6366F1',
                    color: '#FFFFFF',
                    fontSize: '11px',
                    fontWeight: 500,
                    cursor: savingEdit ? 'not-allowed' : 'pointer',
                  }}
                >
                  {savingEdit ? SIDEBAR_COPY.savingCue : SIDEBAR_COPY.saveCue}
                </button>
              </div>
            </div>
          ) : (
            <>
              {hasTrans && showTransFirst && (
                <div
                  style={{
                    fontSize: '13px',
                    lineHeight: '20px',
                    fontWeight: 500,
                    color: '#F5F6FA',
                    marginBottom: '3px',
                    wordBreak: 'break-word',
                  }}
                >
                  {renderHighlightedText(
                    shouldStripPeriod
                      ? stripTrailingSentencePeriod(cue.translation as string)
                      : (cue.translation as string),
                    query,
                  )}
                </div>
              )}

              <div
                style={{
                  fontSize: hasTrans ? '12px' : '13px',
                  lineHeight: hasTrans ? '18px' : '20px',
                  color: hasTrans ? 'rgba(245, 246, 250, 0.72)' : '#F5F6FA',
                  wordBreak: 'break-word',
                  fontStyle: cue.status === 'tentative' ? 'italic' : 'normal',
                  opacity: cue.status === 'tentative' ? 0.78 : 1,
                }}
              >
                {renderHighlightedText(
                  shouldStripPeriod ? stripTrailingSentencePeriod(cue.text) : cue.text,
                  query,
                )}
              </div>

              {hasTrans && !showTransFirst && (
                <div
                  style={{
                    fontSize: '13px',
                    lineHeight: '20px',
                    color: 'rgba(245, 246, 250, 0.86)',
                    marginTop: '3px',
                    wordBreak: 'break-word',
                  }}
                >
                  {renderHighlightedText(
                    shouldStripPeriod
                      ? stripTrailingSentencePeriod(cue.translation as string)
                      : (cue.translation as string),
                    query,
                  )}
                </div>
              )}
            </>
          )}
        </div>,
      );
    }
  }

  const isLoading =
    uiPhase === 'fetching_source' ||
    uiPhase === 'queued_transcribing' ||
    uiPhase === 'segmenting_translating' ||
    (tab === 'raw' && loadingRaw);

  const exportBaseKey =
    tab === 'raw'
      ? rawTrack?.baseKey
      : aiTrack?.baseKey ?? activeTrackBaseKey ?? rawTrack?.baseKey;

  return (
    <aside
      data-testid="sf-sidebar"
      aria-label={SIDEBAR_COPY.title}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        position: isFullscreen ? 'absolute' : 'fixed',
        top: '0px',
        right: '0px',
        bottom: '0px',
        width: isDrawer ? 'min(368px, 88vw)' : '384px',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: isDrawer
          ? 'rgba(14, 15, 20, 0.92)'
          : 'rgba(14, 15, 20, 0.96)',
        backdropFilter: 'blur(18px)',
        WebkitBackdropFilter: 'blur(18px)',
        borderLeft: '1px solid rgba(255, 255, 255, 0.1)',
        boxShadow: '-12px 0 36px rgba(0, 0, 0, 0.48)',
        color: '#F5F6FA',
        pointerEvents: 'auto',
        zIndex: 2147483640,
      }}
    >
      {/* 顶栏：3 栏 Tab（AI 字幕 / 原始字幕 / AI 导读）+ 6 格式导出菜单 + 关闭 */}
      <div
        style={{
          position: 'relative',
          padding: '12px 14px 10px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '6px',
          }}
        >
          <div
            role="tablist"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, 1fr)',
              gap: '2px',
              padding: '2px',
              borderRadius: '8px',
              backgroundColor: 'rgba(255, 255, 255, 0.06)',
              flex: 1,
              minWidth: 0,
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'ai'}
              data-testid="sf-sidebar-tab-ai"
              onClick={() => {
                setTab('ai');
                setExportMenuOpen(false);
                setScrollTop(0);
                listRef.current?.scrollTo({ top: 0 });
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
                height: '28px',
                borderRadius: '6px',
                border: 'none',
                backgroundColor: tab === 'ai' ? 'rgba(129, 140, 248, 0.22)' : 'transparent',
                color: tab === 'ai' ? '#F5F6FA' : 'rgba(245, 246, 250, 0.6)',
                fontSize: '12px',
                fontWeight: tab === 'ai' ? 600 : 400,
                cursor: 'pointer',
                padding: '0 4px',
              }}
            >
              <Sparkles size={11} style={{ color: tab === 'ai' ? '#A5B4FC' : 'currentColor', flexShrink: 0 }} />
              <span>{SIDEBAR_COPY.tabs.ai}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'raw'}
              data-testid="sf-sidebar-tab-raw"
              onClick={() => {
                setTab('raw');
                setExportMenuOpen(false);
                setScrollTop(0);
                listRef.current?.scrollTo({ top: 0 });
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: '28px',
                borderRadius: '6px',
                border: 'none',
                backgroundColor: tab === 'raw' ? 'rgba(255, 255, 255, 0.14)' : 'transparent',
                color: tab === 'raw' ? '#F5F6FA' : 'rgba(245, 246, 250, 0.6)',
                fontSize: '12px',
                fontWeight: tab === 'raw' ? 600 : 400,
                cursor: 'pointer',
                padding: '0 4px',
              }}
            >
              {SIDEBAR_COPY.tabs.raw}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'insights'}
              data-testid="sf-sidebar-tab-insights"
              onClick={() => {
                setTab('insights');
                setExportMenuOpen(false);
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
                height: '28px',
                borderRadius: '6px',
                border: 'none',
                backgroundColor: tab === 'insights' ? 'rgba(129, 140, 248, 0.22)' : 'transparent',
                color: tab === 'insights' ? '#F5F6FA' : 'rgba(245, 246, 250, 0.6)',
                fontSize: '12px',
                fontWeight: tab === 'insights' ? 600 : 400,
                cursor: 'pointer',
                padding: '0 4px',
              }}
            >
              <BookOpen
                size={11}
                style={{ color: tab === 'insights' ? '#A5B4FC' : 'currentColor', flexShrink: 0 }}
              />
              <span>{SIDEBAR_COPY.tabs.insights}</span>
            </button>
          </div>

          <button
            type="button"
            data-testid="sf-sidebar-export"
            title={SIDEBAR_COPY.exportTitle}
            aria-label={SIDEBAR_COPY.exportTitle}
            disabled={!exportBaseKey}
            onClick={() => setExportMenuOpen((prev) => !prev)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '30px',
              height: '30px',
              borderRadius: '8px',
              border: exportMenuOpen
                ? '1px solid rgba(129, 140, 248, 0.45)'
                : '1px solid rgba(255, 255, 255, 0.1)',
              backgroundColor: exportMenuOpen
                ? 'rgba(129, 140, 248, 0.18)'
                : 'rgba(255, 255, 255, 0.05)',
              color: exportBaseKey ? 'rgba(245, 246, 250, 0.86)' : 'rgba(245, 246, 250, 0.3)',
              cursor: exportBaseKey ? 'pointer' : 'not-allowed',
              padding: '0px',
              flexShrink: 0,
            }}
          >
            <Download size={14} />
          </button>

          <button
            type="button"
            aria-label={SIDEBAR_COPY.closeAriaLabel}
            onClick={onClose}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '30px',
              height: '30px',
              borderRadius: '8px',
              border: 'none',
              backgroundColor: 'transparent',
              color: 'rgba(245, 246, 250, 0.64)',
              cursor: 'pointer',
              padding: '0px',
              flexShrink: 0,
            }}
          >
            <X size={15} />
          </button>
        </div>

        {/* 6 格式导出下拉面板 */}
        {exportMenuOpen && exportBaseKey && (
          <div
            data-testid="sf-sidebar-export-menu"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, 1fr)',
              gap: '5px',
              padding: '7px',
              borderRadius: '9px',
              backgroundColor: 'rgba(22, 24, 34, 0.98)',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              boxShadow: '0 10px 24px rgba(0, 0, 0, 0.45)',
            }}
          >
            {SIDEBAR_EXPORT_FORMATS.map((fmt) => (
              <button
                key={fmt}
                type="button"
                data-testid={`sf-export-${fmt}`}
                onClick={() => {
                  onExport(fmt, exportBaseKey);
                  setExportMenuOpen(false);
                }}
                style={{
                  height: '28px',
                  borderRadius: '6px',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  backgroundColor: 'rgba(255, 255, 255, 0.05)',
                  color: '#F5F6FA',
                  fontSize: '11px',
                  fontWeight: fmt === 'ass' || fmt === 'md' ? 500 : 400,
                  cursor: 'pointer',
                }}
              >
                {POPOVER_COPY.exportFormats[fmt]}
              </button>
            ))}
          </div>
        )}

        {/* 断句对比条数摘要 */}
        {showCompareBanner && aiTrack && rawTrack && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '5px 9px',
              borderRadius: '7px',
              backgroundColor: 'rgba(129, 140, 248, 0.09)',
              border: '1px solid rgba(129, 140, 248, 0.18)',
              fontSize: '11px',
              color: 'rgba(245, 246, 250, 0.78)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span>{formatCompareSummary(rawTrack.cueCount, aiTrack.cueCount)}</span>
            <span style={{ color: '#A5B4FC' }}>
              {aiTrack.segmentMode === 'llm' ? 'LLM 断句' : '规则断句'}
            </span>
          </div>
        )}

        {/* 搜索框（仅在字幕列表 Tab 显示） */}
        {tab !== 'insights' && (
          <div
            style={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              height: '34px',
              padding: '0 8px 0 10px',
              borderRadius: '8px',
              backgroundColor: '#1B1D26',
              border: '1px solid rgba(255, 255, 255, 0.1)',
            }}
          >
            <Search size={13} style={{ color: 'rgba(245, 246, 250, 0.45)', flexShrink: 0 }} />
            <input
              type="text"
              data-testid="sf-sidebar-search"
              value={query}
              placeholder={SIDEBAR_COPY.searchPlaceholder}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  jumpMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === 'Escape') {
                  setQuery('');
                }
              }}
              style={{
                flex: 1,
                minWidth: 0,
                height: '100%',
                border: 'none',
                backgroundColor: 'transparent',
                color: '#F5F6FA',
                fontSize: '12px',
                outline: 'none',
              }}
            />
            {query.trim() && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', flexShrink: 0 }}>
                <span
                  style={{
                    fontSize: '11px',
                    color:
                      matchIndices.length > 0
                        ? 'rgba(245, 246, 250, 0.62)'
                        : 'rgba(248, 113, 113, 0.8)',
                    fontVariantNumeric: 'tabular-nums',
                    marginRight: '2px',
                  }}
                >
                  {matchIndices.length > 0
                    ? `${matchCursor + 1} / ${matchIndices.length}`
                    : SIDEBAR_COPY.searchNoMatch}
                </span>
                <button
                  type="button"
                  aria-label={SIDEBAR_COPY.searchPrev}
                  disabled={matchIndices.length === 0}
                  onClick={() => jumpMatch(-1)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '20px',
                    height: '20px',
                    border: 'none',
                    backgroundColor: 'transparent',
                    color: 'rgba(245, 246, 250, 0.72)',
                    cursor: 'pointer',
                    padding: '0px',
                  }}
                >
                  <ChevronUp size={13} />
                </button>
                <button
                  type="button"
                  aria-label={SIDEBAR_COPY.searchNext}
                  disabled={matchIndices.length === 0}
                  onClick={() => jumpMatch(1)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '20px',
                    height: '20px',
                    border: 'none',
                    backgroundColor: 'transparent',
                    color: 'rgba(245, 246, 250, 0.72)',
                    cursor: 'pointer',
                    padding: '0px',
                  }}
                >
                  <ChevronDown size={13} />
                </button>
                <button
                  type="button"
                  aria-label={SIDEBAR_COPY.searchClear}
                  onClick={() => setQuery('')}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '20px',
                    height: '20px',
                    border: 'none',
                    backgroundColor: 'transparent',
                    color: 'rgba(245, 246, 250, 0.56)',
                    cursor: 'pointer',
                    padding: '0px',
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 主体区：AI 导读 & 术语表 Tab vs 虚拟滚动字幕列表 */}
      {tab === 'insights' ? (
        <SummaryGlossaryPanel
          videoKey={videoKey}
          videoTitle={videoTitle}
          activeBaseKey={aiTrack?.baseKey ?? activeTrackBaseKey ?? rawTrack?.baseKey}
          targetLang={targetLang}
          hasCues={activeCues.length > 0 || availableTracks.length > 0}
          glossaryRefreshToken={glossaryRefreshToken}
          onSeek={onSeek}
          onRetranslateVideo={onRetranslateVideo}
          onRequestSubtitle={onRequestSubtitle}
          onNotify={onNotify}
        />
      ) : (
        <>
          <div
            ref={listRef}
            data-testid="sf-sidebar-list"
            className="sf-scroll"
            onScroll={(e) => {
              const nextTop = e.currentTarget.scrollTop;
              setScrollTop(nextTop);
              if (!programmaticRef.current && autoScrollEnabled && !autoScrollPaused) {
                setAutoScrollPaused(true);
              }
            }}
            style={{
              position: 'relative',
              flex: 1,
              overflowY: 'auto',
              overflowX: 'hidden',
            }}
          >
            {displayedCues.length > 0 ? (
              <div style={{ position: 'relative', height: `${totalHeight}px`, width: '100%' }}>
                {visibleItems}
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  height: '100%',
                  padding: '32px 24px',
                  gap: '10px',
                  color: 'rgba(245, 246, 250, 0.62)',
                }}
              >
                {isLoading ? (
                  <>
                    <Loader2 size={22} className="sf-spin" style={{ color: '#818CF8' }} />
                    <div style={{ fontSize: '13px', fontWeight: 500, color: '#F5F6FA' }}>
                      {tab === 'raw' && loadingRaw
                        ? SIDEBAR_COPY.loadingTrack
                        : SIDEBAR_COPY.loadingTitle}
                    </div>
                    {mode === 'stream' && (
                      <div style={{ fontSize: '12px', lineHeight: '18px' }}>
                        {SIDEBAR_COPY.loadingStreamingHint}
                      </div>
                    )}
                  </>
                ) : tab === 'raw' && !rawTrack ? (
                  <div style={{ fontSize: '12px', lineHeight: '18px' }}>
                    {SIDEBAR_COPY.emptyRawUnavailable}
                  </div>
                ) : tab === 'ai' && rawTrack ? (
                  <>
                    <div style={{ fontSize: '12px', lineHeight: '18px' }}>
                      {SIDEBAR_COPY.emptyAiUnavailable}
                    </div>
                    <button
                      type="button"
                      onClick={onRequestSubtitle}
                      style={{
                        height: '32px',
                        padding: '0 14px',
                        borderRadius: '8px',
                        border: 'none',
                        backgroundColor: '#6366F1',
                        color: '#FFFFFF',
                        fontSize: '12px',
                        fontWeight: 500,
                        cursor: 'pointer',
                      }}
                    >
                      {SIDEBAR_COPY.emptyAction}
                    </button>
                  </>
                ) : (
                  <>
                    <Sparkles size={20} style={{ color: 'rgba(129, 140, 248, 0.7)' }} />
                    <div style={{ fontSize: '13px', fontWeight: 500, color: '#F5F6FA' }}>
                      {SIDEBAR_COPY.emptyTitle}
                    </div>
                    <div style={{ fontSize: '12px', lineHeight: '18px' }}>
                      {SIDEBAR_COPY.emptyDescription}
                    </div>
                    <button
                      type="button"
                      onClick={onRequestSubtitle}
                      style={{
                        marginTop: '4px',
                        height: '32px',
                        padding: '0 14px',
                        borderRadius: '8px',
                        border: 'none',
                        backgroundColor: '#6366F1',
                        color: '#FFFFFF',
                        fontSize: '12px',
                        fontWeight: 500,
                        cursor: 'pointer',
                      }}
                    >
                      {SIDEBAR_COPY.emptyAction}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* 手动滚离后浮现「回到当前句」按钮 */}
          {isScrollable &&
            autoScrollPaused &&
            editingCueId === null &&
            activeIndex >= 0 &&
            displayedCues.length > 0 && (
              <button
                type="button"
                data-testid="sf-btn-back-current"
                onClick={() => {
                  setAutoScrollPaused(false);
                  scrollToIndex(activeIndex, 'smooth');
                }}
                style={{
                  position: 'absolute',
                  left: '50%',
                  bottom: '16px',
                  transform: 'translateX(-50%)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  height: '30px',
                  padding: '0 12px',
                  borderRadius: '9999px',
                  border: '1px solid rgba(129, 140, 248, 0.42)',
                  backgroundColor: 'rgba(20, 22, 32, 0.94)',
                  backdropFilter: 'blur(12px)',
                  boxShadow: '0 6px 20px rgba(0, 0, 0, 0.48)',
                  color: '#E0E7FF',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                <ArrowDownToLine size={13} />
                <span>{SIDEBAR_COPY.backToCurrent}</span>
              </button>
            )}
        </>
      )}
    </aside>
  );
}
