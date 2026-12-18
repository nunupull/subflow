import type React from 'react';
import { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Check,
  Compass,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import type { GlossaryEntry, VideoSummary } from '@/shared/types';
import { SIDEBAR_COPY, TOAST_COPY, formatTimestamp } from './copy';
import { sendBgMessage } from './runtime';

export interface SummaryGlossaryPanelProps {
  videoKey: string;
  videoTitle?: string;
  activeBaseKey?: string;
  targetLang: string;
  hasCues: boolean;
  glossaryRefreshToken: number;
  onSeek: (timeMs: number) => void;
  onRetranslateVideo: () => void;
  onRequestSubtitle: () => void;
  onNotify: (message: string, severity?: 'info' | 'warning' | 'error' | 'success') => void;
}

export function SummaryGlossaryPanel(props: SummaryGlossaryPanelProps): React.ReactElement {
  const {
    videoKey,
    videoTitle,
    activeBaseKey,
    targetLang,
    hasCues,
    glossaryRefreshToken,
    onSeek,
    onRetranslateVideo,
    onRequestSubtitle,
    onNotify,
  } = props;

  const [summary, setSummary] = useState<VideoSummary | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [entries, setEntries] = useState<GlossaryEntry[]>([]);
  const [extractingGlossary, setExtractingGlossary] = useState(false);
  const [savingGlossary, setSavingGlossary] = useState(false);
  const [glossarySavedFlash, setGlossarySavedFlash] = useState(false);
  const [newSource, setNewSource] = useState('');
  const [newTarget, setNewTarget] = useState('');

  const copy = SIDEBAR_COPY.insights;

  // 加载已缓存的 AI 导读
  useEffect(() => {
    if (!videoKey) {
      setSummary(null);
      return;
    }
    let cancelled = false;
    setLoadingSummary(true);
    setSummaryError(null);
    void (async () => {
      const res = await sendBgMessage({ type: 'GET_VIDEO_SUMMARY', videoKey });
      if (cancelled) return;
      setLoadingSummary(false);
      if (res.ok) {
        setSummary(res.data ?? null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [videoKey]);

  // 加载已缓存的视频专属术语表（并响应 WordPopover 新增词条刷新）
  useEffect(() => {
    if (!videoKey) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await sendBgMessage({ type: 'GET_VIDEO_GLOSSARY', videoKey });
      if (cancelled) return;
      if (res.ok && res.data?.entries) {
        setEntries(res.data.entries);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [videoKey, glossaryRefreshToken]);

  const handleGenerateSummary = async () => {
    if (!videoKey || generatingSummary) return;
    setGeneratingSummary(true);
    setSummaryError(null);
    const res = await sendBgMessage({
      type: 'GENERATE_VIDEO_SUMMARY',
      videoKey,
      baseKey: activeBaseKey,
      title: videoTitle,
      targetLang,
      force: Boolean(summary),
    });
    setGeneratingSummary(false);
    if (res.ok && res.data) {
      setSummary(res.data);
    } else if (!res.ok) {
      setSummaryError(res.error.message);
      onNotify(res.error.message, 'warning');
    }
  };

  const handleExtractGlossary = async () => {
    if (!videoKey || extractingGlossary) return;
    setExtractingGlossary(true);
    const res = await sendBgMessage({
      type: 'EXTRACT_VIDEO_GLOSSARY',
      videoKey,
      baseKey: activeBaseKey,
      title: videoTitle,
      targetLang,
      useLlm: true,
    });
    setExtractingGlossary(false);
    if (res.ok && res.data?.entries) {
      // 保留用户已手动编辑/置顶的词条，合并新提取词条
      setEntries((prev) => {
        const merged = new Map<string, GlossaryEntry>();
        for (const item of res.data.entries) {
          const key = item.source.trim().toLowerCase();
          if (key) merged.set(key, item);
        }
        for (const item of prev) {
          const key = item.source.trim().toLowerCase();
          if (key && item.pinned) {
            merged.set(key, item);
          } else if (key && !merged.has(key)) {
            merged.set(key, item);
          }
        }
        return Array.from(merged.values());
      });
      onNotify(copy.glossaryExtractedToast, 'success');
    } else if (!res.ok) {
      onNotify(res.error.message, 'warning');
    }
  };

  const collectCleanedEntries = useCallback((): GlossaryEntry[] => {
    const list = [...entries];
    const pendingSrc = newSource.trim();
    const pendingTgt = newTarget.trim();
    if (pendingSrc) {
      list.push({
        source: pendingSrc,
        target: pendingTgt || pendingSrc,
        pinned: true,
      });
    }
    const dedup = new Map<string, GlossaryEntry>();
    for (const item of list) {
      const src = item.source.trim();
      if (!src) continue;
      dedup.set(src.toLowerCase(), {
        ...item,
        source: src,
        target: item.target.trim(),
      });
    }
    return Array.from(dedup.values());
  }, [entries, newSource, newTarget]);

  const handleAddTerm = () => {
    const src = newSource.trim();
    if (!src) return;
    const tgt = newTarget.trim();
    setEntries((prev) => {
      const lower = src.toLowerCase();
      const filtered = prev.filter((item) => item.source.trim().toLowerCase() !== lower);
      return [...filtered, { source: src, target: tgt, pinned: true }];
    });
    setNewSource('');
    setNewTarget('');
  };

  const handleUpdateEntry = (index: number, patch: Partial<GlossaryEntry>) => {
    setEntries((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch, pinned: true } : item)),
    );
  };

  const handleRemoveEntry = (index: number) => {
    setEntries((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSaveGlossary = async (): Promise<boolean> => {
    if (!videoKey || savingGlossary) return false;
    setSavingGlossary(true);
    const cleaned = collectCleanedEntries();
    if (newSource.trim()) {
      setNewSource('');
      setNewTarget('');
    }
    const res = await sendBgMessage({
      type: 'SAVE_VIDEO_GLOSSARY',
      videoKey,
      entries: cleaned,
    });
    setSavingGlossary(false);
    if (res.ok) {
      setEntries(res.data?.entries ?? cleaned);
      setGlossarySavedFlash(true);
      window.setTimeout(() => setGlossarySavedFlash(false), 1600);
      onNotify(copy.glossarySavedToast, 'success');
      return true;
    }
    onNotify(res.error.message, 'error');
    return false;
  };

  const handleSaveAndRetranslate = async () => {
    const ok = await handleSaveGlossary();
    if (ok) {
      onNotify(TOAST_COPY.retranslating, 'info');
      onRetranslateVideo();
    }
  };

  const canRunAiFeatures = Boolean(hasCues || activeBaseKey);

  return (
    <div
      data-testid="sf-insights-panel"
      className="sf-scroll"
      style={{
        flex: 1,
        overflowY: 'auto',
        overflowX: 'hidden',
        padding: '14px',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
      }}
    >
      {/* 尚无字幕轨道时的温和提示 */}
      {!canRunAiFeatures && !summary && (
        <div
          style={{
            padding: '12px',
            borderRadius: '10px',
            backgroundColor: 'rgba(129, 140, 248, 0.08)',
            border: '1px solid rgba(129, 140, 248, 0.2)',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <div style={{ fontSize: '12px', lineHeight: '18px', color: 'rgba(245, 246, 250, 0.82)' }}>
            {copy.needSubtitlesFirst}
          </div>
          <button
            type="button"
            onClick={onRequestSubtitle}
            style={{
              alignSelf: 'flex-start',
              height: '28px',
              padding: '0 12px',
              borderRadius: '7px',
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
        </div>
      )}

      {/* ==================== 上半区：AI 核心要点 & 章节大纲 ==================== */}
      <section
        style={{
          padding: '12px',
          borderRadius: '12px',
          backgroundColor: 'rgba(22, 24, 32, 0.86)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Compass size={14} style={{ color: '#818CF8', flexShrink: 0 }} />
            <span style={{ fontSize: '13px', fontWeight: 600, color: '#F5F6FA' }}>
              {copy.summarySectionTitle}
            </span>
          </div>
          {summary && (
            <span
              style={{
                padding: '1px 7px',
                borderRadius: '9999px',
                backgroundColor:
                  summary.generatedBy === 'llm'
                    ? 'rgba(129, 140, 248, 0.16)'
                    : 'rgba(255, 255, 255, 0.08)',
                color: summary.generatedBy === 'llm' ? '#C7D2FE' : 'rgba(245, 246, 250, 0.68)',
                fontSize: '11px',
              }}
            >
              {summary.generatedBy === 'llm' ? copy.llmBadge : copy.ruleBadge}
            </span>
          )}
        </div>

        <button
          type="button"
          data-testid="sf-btn-generate-summary"
          disabled={generatingSummary}
          onClick={() => void handleGenerateSummary()}
          style={{
            width: '100%',
            height: '32px',
            padding: '0 12px',
            borderRadius: '8px',
            border: summary
              ? '1px solid rgba(255, 255, 255, 0.12)'
              : 'none',
            backgroundColor: summary ? 'rgba(255, 255, 255, 0.06)' : '#6366F1',
            color: '#FFFFFF',
            fontSize: '12px',
            fontWeight: 500,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            cursor: generatingSummary ? 'not-allowed' : 'pointer',
            opacity: generatingSummary ? 0.72 : 1,
          }}
        >
          {generatingSummary ? (
            <Loader2 size={13} className="sf-spin" />
          ) : summary ? (
            <RefreshCw size={12} />
          ) : (
            <Sparkles size={13} />
          )}
          <span>
            {generatingSummary
              ? copy.generatingBtn
              : summary
                ? copy.regenerateBtn
                : copy.generateBtn}
          </span>
        </button>

        {summaryError && (
          <div style={{ fontSize: '11px', color: '#FCA5A5', lineHeight: '16px' }}>
            {summaryError}
          </div>
        )}

        {loadingSummary && !summary ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12px',
              color: 'rgba(245, 246, 250, 0.56)',
              padding: '6px 0',
            }}
          >
            <Loader2 size={13} className="sf-spin" style={{ color: '#818CF8' }} />
            <span>正在读取导读缓存…</span>
          </div>
        ) : summary ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '2px' }}>
            {/* TL;DR 要点列表 */}
            {summary.tldr.length > 0 && (
              <div data-testid="sf-summary-tldr">
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 500,
                    color: 'rgba(245, 246, 250, 0.54)',
                    marginBottom: '6px',
                  }}
                >
                  {copy.tldrTitle}
                </div>
                <ul
                  style={{
                    margin: '0px',
                    padding: '0px',
                    listStyle: 'none',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                >
                  {summary.tldr.map((point, idx) => (
                    <li
                      key={`tldr-${idx}`}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: '7px',
                        fontSize: '12px',
                        lineHeight: '18px',
                        color: 'rgba(245, 246, 250, 0.9)',
                      }}
                    >
                      <span
                        style={{
                          width: '5px',
                          height: '5px',
                          borderRadius: '9999px',
                          backgroundColor: '#818CF8',
                          marginTop: '7px',
                          flexShrink: 0,
                        }}
                      />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* 关键词标签 */}
            {summary.keywords.length > 0 && (
              <div data-testid="sf-summary-keywords">
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 500,
                    color: 'rgba(245, 246, 250, 0.54)',
                    marginBottom: '6px',
                  }}
                >
                  {copy.keywordsTitle}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                  {summary.keywords.map((kw, idx) => (
                    <span
                      key={`kw-${idx}`}
                      style={{
                        padding: '2px 8px',
                        borderRadius: '9999px',
                        backgroundColor: 'rgba(129, 140, 248, 0.12)',
                        border: '1px solid rgba(129, 140, 248, 0.22)',
                        color: '#C7D2FE',
                        fontSize: '11px',
                        lineHeight: '16px',
                      }}
                    >
                      {kw}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* 章节时间轴卡片（点击即 seek） */}
            {summary.chapters.length > 0 && (
              <div data-testid="sf-summary-chapters">
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 500,
                    color: 'rgba(245, 246, 250, 0.54)',
                    marginBottom: '6px',
                  }}
                >
                  {copy.chaptersTitle}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {summary.chapters.map((chapter, idx) => (
                    <button
                      key={chapter.id || `ch-${idx}`}
                      type="button"
                      data-testid={`sf-chapter-item-${idx}`}
                      data-start-ms={chapter.startMs}
                      data-cue-id={chapter.cueId}
                      onClick={() => onSeek(chapter.startMs)}
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        borderRadius: '9px',
                        border: '1px solid rgba(255, 255, 255, 0.08)',
                        backgroundColor: 'rgba(255, 255, 255, 0.04)',
                        color: '#F5F6FA',
                        textAlign: 'left',
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                        transition: 'background-color 140ms ease-out, border-color 140ms ease-out',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                        <span
                          data-testid={`sf-chapter-time-${idx}`}
                          style={{
                            padding: '1px 6px',
                            borderRadius: '5px',
                            backgroundColor: 'rgba(129, 140, 248, 0.18)',
                            color: '#A5B4FC',
                            fontFamily:
                              '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                            fontVariantNumeric: 'tabular-nums',
                            fontSize: '11px',
                            lineHeight: '16px',
                            flexShrink: 0,
                          }}
                        >
                          {formatTimestamp(chapter.startMs)}
                        </span>
                        <span
                          style={{
                            fontSize: '12px',
                            fontWeight: 600,
                            color: '#F5F6FA',
                            lineHeight: '17px',
                          }}
                        >
                          {chapter.title}
                        </span>
                      </div>
                      {chapter.summary && (
                        <div
                          style={{
                            fontSize: '11px',
                            lineHeight: '16px',
                            color: 'rgba(245, 246, 250, 0.66)',
                          }}
                        >
                          {chapter.summary}
                        </div>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div style={{ fontSize: '12px', lineHeight: '17px', color: 'rgba(245, 246, 250, 0.52)' }}>
            {copy.emptySummaryHint}
          </div>
        )}
      </section>

      {/* ==================== 下半区：本视频专属术语表 ==================== */}
      <section
        style={{
          padding: '12px',
          borderRadius: '12px',
          backgroundColor: 'rgba(22, 24, 32, 0.86)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <BookOpen size={14} style={{ color: '#818CF8', flexShrink: 0 }} />
            <span style={{ fontSize: '13px', fontWeight: 600, color: '#F5F6FA' }}>
              {copy.glossarySectionTitle}
            </span>
            {entries.length > 0 && (
              <span
                style={{
                  fontSize: '11px',
                  color: 'rgba(245, 246, 250, 0.48)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                ({entries.length})
              </span>
            )}
          </div>
        </div>

        {/* 一键自动提取 + 保存术语表 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <button
            type="button"
            data-testid="sf-btn-extract-glossary"
            disabled={extractingGlossary}
            onClick={() => void handleExtractGlossary()}
            style={{
              flex: 1,
              height: '30px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              backgroundColor: 'rgba(255, 255, 255, 0.06)',
              color: '#F5F6FA',
              fontSize: '12px',
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '5px',
              cursor: extractingGlossary ? 'not-allowed' : 'pointer',
            }}
          >
            {extractingGlossary ? (
              <Loader2 size={12} className="sf-spin" style={{ color: '#818CF8' }} />
            ) : (
              <Wand2 size={12} style={{ color: '#A5B4FC' }} />
            )}
            <span>{extractingGlossary ? copy.extractingBtn : copy.extractBtn}</span>
          </button>

          <button
            type="button"
            data-testid="sf-btn-save-glossary"
            disabled={savingGlossary}
            onClick={() => void handleSaveGlossary()}
            style={{
              flex: 1,
              height: '30px',
              padding: '0 10px',
              borderRadius: '8px',
              border: glossarySavedFlash
                ? '1px solid rgba(52, 211, 153, 0.4)'
                : 'none',
              backgroundColor: glossarySavedFlash ? 'rgba(52, 211, 153, 0.16)' : '#6366F1',
              color: glossarySavedFlash ? '#34D399' : '#FFFFFF',
              fontSize: '12px',
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '5px',
              cursor: savingGlossary ? 'not-allowed' : 'pointer',
            }}
          >
            {glossarySavedFlash ? <Check size={12} /> : <Save size={12} />}
            <span>{savingGlossary ? copy.savingBtn : copy.saveBtn}</span>
          </button>
        </div>

        {/* 手动新增源词 / 译文 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
          <input
            type="text"
            data-testid="sf-glossary-input-source"
            value={newSource}
            placeholder={copy.sourcePlaceholder}
            onChange={(e) => setNewSource(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddTerm();
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              height: '30px',
              padding: '0 8px',
              borderRadius: '7px',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              backgroundColor: '#1B1D26',
              color: '#F5F6FA',
              fontSize: '12px',
              outline: 'none',
            }}
          />
          <input
            type="text"
            data-testid="sf-glossary-input-target"
            value={newTarget}
            placeholder={copy.targetPlaceholder}
            onChange={(e) => setNewTarget(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddTerm();
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              height: '30px',
              padding: '0 8px',
              borderRadius: '7px',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              backgroundColor: '#1B1D26',
              color: '#F5F6FA',
              fontSize: '12px',
              outline: 'none',
            }}
          />
          <button
            type="button"
            data-testid="sf-btn-add-glossary"
            aria-label={copy.addTermBtn}
            title={copy.addTermBtn}
            onClick={handleAddTerm}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '30px',
              height: '30px',
              borderRadius: '7px',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              backgroundColor: 'rgba(255, 255, 255, 0.07)',
              color: '#F5F6FA',
              cursor: 'pointer',
              padding: '0px',
              flexShrink: 0,
            }}
          >
            <Plus size={14} />
          </button>
        </div>

        {/* 术语条目列表 */}
        {entries.length > 0 ? (
          <div
            data-testid="sf-glossary-list"
            style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}
          >
            {entries.map((entry, idx) => (
              <div
                key={`${entry.source}-${idx}`}
                data-testid={`sf-glossary-row-${idx}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <input
                  type="text"
                  data-testid={`sf-glossary-source-${idx}`}
                  value={entry.source}
                  onChange={(e) => handleUpdateEntry(idx, { source: e.target.value })}
                  onKeyDown={(e) => e.stopPropagation()}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: '28px',
                    padding: '0 7px',
                    borderRadius: '6px',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    backgroundColor: 'rgba(255, 255, 255, 0.04)',
                    color: '#F5F6FA',
                    fontSize: '12px',
                    outline: 'none',
                  }}
                />
                <span style={{ color: 'rgba(245, 246, 250, 0.36)', fontSize: '11px' }}>→</span>
                <input
                  type="text"
                  data-testid={`sf-glossary-target-${idx}`}
                  value={entry.target}
                  placeholder="填写固定译名"
                  onChange={(e) => handleUpdateEntry(idx, { target: e.target.value })}
                  onKeyDown={(e) => e.stopPropagation()}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: '28px',
                    padding: '0 7px',
                    borderRadius: '6px',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    backgroundColor: 'rgba(255, 255, 255, 0.04)',
                    color: '#E2E8F0',
                    fontSize: '12px',
                    outline: 'none',
                  }}
                />
                <button
                  type="button"
                  data-testid={`sf-glossary-delete-${idx}`}
                  aria-label="删除术语"
                  onClick={() => handleRemoveEntry(idx)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '26px',
                    height: '26px',
                    borderRadius: '6px',
                    border: 'none',
                    backgroundColor: 'transparent',
                    color: 'rgba(245, 246, 250, 0.45)',
                    cursor: 'pointer',
                    padding: '0px',
                    flexShrink: 0,
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ fontSize: '12px', lineHeight: '17px', color: 'rgba(245, 246, 250, 0.52)' }}>
            {copy.emptyGlossaryHint}
          </div>
        )}

        {/* 一键按新术语表重新翻译当前视频 */}
        {entries.length > 0 && (
          <button
            type="button"
            data-testid="sf-btn-retranslate-glossary"
            onClick={() => void handleSaveAndRetranslate()}
            style={{
              width: '100%',
              height: '30px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid rgba(129, 140, 248, 0.3)',
              backgroundColor: 'rgba(129, 140, 248, 0.12)',
              color: '#C7D2FE',
              fontSize: '12px',
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '5px',
              cursor: 'pointer',
            }}
          >
            <RefreshCw size={12} />
            <span>{copy.retranslateBtn}</span>
          </button>
        )}
      </section>
    </div>
  );
}
