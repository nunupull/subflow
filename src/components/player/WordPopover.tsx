import type React from 'react';
import { useEffect, useState } from 'react';
import { BookPlus, Check, Copy, Loader2, Sparkles, X } from 'lucide-react';
import type { GlossaryEntry, WordLookupResult } from '@/shared/types';
import { WORD_POPOVER_COPY } from './copy';
import { clamp, copyTextSafe, sendBgMessage } from './runtime';

export interface WordLookupAnchor {
  word: string;
  contextText: string;
  contextTranslation?: string;
  cueId: string;
  /** 锚点词中心相对于播放器容器左上角的 X（px） */
  anchorX: number;
  /** 整块双语字幕盒/底栏上边缘相对于播放器容器左上角的 Y（px），避免遮挡上排译文 */
  anchorTop: number;
  /** 整块双语字幕盒/底栏下边缘相对于播放器容器左上角的 Y（px） */
  anchorBottom: number;
}

export interface WordPopoverProps {
  anchor: WordLookupAnchor | null;
  videoKey: string;
  sourceLang?: string;
  targetLang?: string;
  containerWidth: number;
  containerHeight: number;
  onClose: () => void;
  onAddedToGlossary?: (entry: GlossaryEntry) => void;
  onCopied?: () => void;
}

/**
 * 从长句语境释义中提炼精炼的术语表目标译名（优先提取「...」引号推荐词或分号前短词），
 * 避免把 30+ 字整句解释直接塞入侧边栏术语表输入框。
 */
function extractConciseGlossaryTarget(
  result: WordLookupResult | null,
  fallbackWord: string,
): string {
  if (!result) return fallbackWord;

  if (result.note) {
    const noteRec = /译为[「“"]([^」”"]+)[」”"]/.exec(result.note);
    if (noteRec?.[1]?.trim()) {
      return noteRec[1].trim();
    }
  }

  const ctx = result.meaningInContext?.trim() ?? '';
  if (ctx) {
    const quoted = /[「“"]([^」”"]+)[」”"]/.exec(ctx);
    if (quoted?.[1]) {
      const primary = quoted[1]
        .split(/\s*\/\s*/)[0]
        .replace(/（[^）]*）|\([^)]*\)/g, '')
        .trim();
      if (primary.length >= 1 && primary.length <= 20) {
        return primary;
      }
    }
    if (ctx.length <= 16) {
      return ctx.replace(/[。；;]+$/, '').trim();
    }
  }

  const gen = result.generalMeaning?.trim() ?? '';
  if (gen) {
    const stripped = gen
      .replace(/^[a-zA-Z]+(?:\.\s*\/\s*[a-zA-Z]+)*\.\s*(?:\([a-z.]+\)\s*)?/g, '')
      .replace(/（[^）]*）|\([^)]*\)/g, '')
      .split(/[；;，,。]/)[0]
      ?.trim();
    if (stripped && stripped.length >= 1 && stripped.length <= 20) {
      return stripped;
    }
  }

  if (ctx) {
    const firstClause = ctx
      .replace(/（[^）]*）|\([^)]*\)/g, '')
      .split(/[，,；;。]/)[0]
      ?.trim();
    if (firstClause) {
      return firstClause.length > 18 ? `${firstClause.slice(0, 18)}…` : firstClause;
    }
  }

  return fallbackWord;
}

export function WordPopover(props: WordPopoverProps): React.ReactElement | null {
  const {
    anchor,
    videoKey,
    sourceLang,
    targetLang,
    containerWidth,
    containerHeight,
    onClose,
    onAddedToGlossary,
    onCopied,
  } = props;

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<WordLookupResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [addingGlossary, setAddingGlossary] = useState(false);
  const [addedGlossary, setAddedGlossary] = useState(false);
  const [copied, setCopied] = useState(false);

  // 发起后台 LOOKUP_WORD 查词请求
  useEffect(() => {
    if (!anchor) {
      setResult(null);
      setErrorMsg(null);
      setLoading(false);
      setAddingGlossary(false);
      setAddedGlossary(false);
      setCopied(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setResult(null);
    setErrorMsg(null);
    setAddingGlossary(false);
    setAddedGlossary(false);
    setCopied(false);

    void (async () => {
      const res = await sendBgMessage({
        type: 'LOOKUP_WORD',
        word: anchor.word,
        contextText: anchor.contextText,
        contextTranslation: anchor.contextTranslation,
        sourceLang,
        targetLang,
        videoKey,
        cueId: anchor.cueId,
      });

      if (cancelled) return;
      setLoading(false);
      if (res.ok && res.data) {
        setResult(res.data);
      } else {
        setErrorMsg(!res.ok ? res.error.message : WORD_POPOVER_COPY.fallbackError);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [anchor, sourceLang, targetLang, videoKey]);

  // 按 Esc 或点击外部关闭（跨 Shadow DOM 使用 composedPath）
  useEffect(() => {
    if (!anchor) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      for (const node of path) {
        if (node instanceof Element) {
          const tid = node.getAttribute('data-testid');
          if (tid === 'sf-word-popover' || node.getAttribute('data-word-token') === 'true') {
            return;
          }
        }
      }
      onClose();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor, onClose]);

  if (!anchor) return null;

  const safeWidth = Math.max(240, containerWidth || 960);
  const safeHeight = Math.max(180, containerHeight || 540);
  const cardWidth = Math.min(312, Math.max(220, safeWidth - 24));
  const leftPx = Math.round(
    clamp(anchor.anchorX - cardWidth / 2, 12, Math.max(12, safeWidth - cardWidth - 12)),
  );

  // 默认悬浮于整块双语字幕盒/外置底栏上方 10px（零遮挡中文译文）；若字幕被拖至画面顶部空间不足则翻转到下方
  const placeBelow = anchor.anchorTop < 216 && safeHeight - anchor.anchorBottom > anchor.anchorTop;
  const bottomPx = !placeBelow
    ? Math.round(clamp(safeHeight - anchor.anchorTop + 10, 12, Math.max(12, safeHeight - 172)))
    : undefined;
  const topPx = placeBelow
    ? Math.round(clamp(anchor.anchorBottom + 10, 12, Math.max(12, safeHeight - 172)))
    : undefined;

  const availableVerticalSpace = !placeBelow
    ? safeHeight - (bottomPx ?? 12) - 12
    : safeHeight - (topPx ?? 12) - 12;
  const maxCardHeight = Math.max(156, Math.min(368, availableVerticalSpace));

  const handleAddToGlossary = async () => {
    if (!videoKey || addingGlossary || addedGlossary) return;
    setAddingGlossary(true);
    const sourceTerm = (result?.lemma || result?.word || anchor.word).trim();
    const targetTerm = extractConciseGlossaryTarget(result, sourceTerm);
    const noteText = [result?.pos, result?.meaningInContext || result?.generalMeaning]
      .filter(Boolean)
      .join(' · ');

    const newEntry: GlossaryEntry = {
      source: sourceTerm,
      target: targetTerm,
      ...(noteText ? { note: noteText } : {}),
      pinned: true,
    };

    try {
      const currentRes = await sendBgMessage({ type: 'GET_VIDEO_GLOSSARY', videoKey });
      const existingEntries = currentRes.ok && currentRes.data?.entries ? currentRes.data.entries : [];
      const lowerSource = sourceTerm.toLowerCase();
      const filtered = existingEntries.filter(
        (item) => item.source.trim().toLowerCase() !== lowerSource,
      );
      const nextEntries = [...filtered, newEntry];
      const saveRes = await sendBgMessage({
        type: 'SAVE_VIDEO_GLOSSARY',
        videoKey,
        entries: nextEntries,
      });
      setAddingGlossary(false);
      if (saveRes.ok) {
        setAddedGlossary(true);
        onAddedToGlossary?.(newEntry);
      }
    } catch {
      setAddingGlossary(false);
    }
  };

  const handleCopy = async () => {
    const head = [
      result?.word || anchor.word,
      result?.phonetic ? `/${result.phonetic.replace(/^\/|\/$/g, '')}/` : '',
      result?.pos ? `(${result.pos})` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const body = result
      ? `${head}\n${WORD_POPOVER_COPY.contextMeaningLabel}: ${result.meaningInContext}${
          result.generalMeaning ? `\n${WORD_POPOVER_COPY.generalMeaningLabel}: ${result.generalMeaning}` : ''
        }`
      : anchor.word;
    const ok = await copyTextSafe(body);
    if (ok) {
      setCopied(true);
      onCopied?.();
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  const displayWord = result?.word || anchor.word;
  const displayPhonetic = result?.phonetic?.trim();
  const displayPos = result?.pos?.trim();

  return (
    <div
      data-testid="sf-word-popover"
      role="dialog"
      aria-label={`单词释义：${displayWord}`}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        left: `${leftPx}px`,
        ...(bottomPx !== undefined ? { bottom: `${bottomPx}px` } : {}),
        ...(topPx !== undefined ? { top: `${topPx}px` } : {}),
        width: `${cardWidth}px`,
        maxHeight: `${maxCardHeight}px`,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        padding: '12px 13px',
        borderRadius: '12px',
        backgroundColor: 'rgba(15, 16, 22, 0.96)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        border: '1px solid rgba(129, 140, 248, 0.28)',
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.56)',
        color: '#F5F6FA',
        fontSize: '12px',
        lineHeight: '18px',
        textAlign: 'left',
        pointerEvents: 'auto',
        zIndex: 45,
      }}
    >
      {/* 头部：词头 + 音标 + 词性胶囊 + 关闭（固定不滚动） */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '8px',
          paddingBottom: '8px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '6px', minWidth: 0 }}>
          <span
            style={{
              fontSize: '15px',
              fontWeight: 600,
              color: '#F5F6FA',
              letterSpacing: '0.01em',
            }}
          >
            {displayWord}
          </span>
          {displayPhonetic && (
            <span
              style={{
                fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: '11px',
                color: '#A5B4FC',
              }}
            >
              {displayPhonetic.startsWith('/') ? displayPhonetic : `/${displayPhonetic}/`}
            </span>
          )}
          {displayPos && (
            <span
              style={{
                padding: '1px 6px',
                borderRadius: '9999px',
                backgroundColor: 'rgba(129, 140, 248, 0.16)',
                color: '#C7D2FE',
                fontSize: '11px',
                lineHeight: '15px',
              }}
            >
              {displayPos}
            </span>
          )}
        </div>
        <button
          type="button"
          data-testid="sf-word-close"
          aria-label={WORD_POPOVER_COPY.closeAriaLabel}
          onClick={onClose}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '22px',
            height: '22px',
            borderRadius: '6px',
            border: 'none',
            backgroundColor: 'transparent',
            color: 'rgba(245, 246, 250, 0.56)',
            cursor: 'pointer',
            padding: '0px',
            flexShrink: 0,
          }}
        >
          <X size={13} />
        </button>
      </div>

      {/* 内容区：仅中间内容区在超矮画布下可滚，绝不裁切底部操作栏 */}
      <div
        className="sf-scroll"
        style={{
          marginTop: '9px',
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
        }}
      >
        {loading ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '7px',
              padding: '8px 0',
              color: 'rgba(245, 246, 250, 0.72)',
              fontSize: '12px',
            }}
          >
            <Loader2 size={14} className="sf-spin" style={{ color: '#818CF8', flexShrink: 0 }} />
            <span>{WORD_POPOVER_COPY.loading}</span>
          </div>
        ) : result ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div
              style={{
                padding: '7px 9px',
                borderRadius: '8px',
                backgroundColor: 'rgba(129, 140, 248, 0.11)',
                borderLeft: '2px solid #818CF8',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                  fontSize: '11px',
                  color: '#A5B4FC',
                  marginBottom: '2px',
                }}
              >
                <Sparkles size={11} />
                <span>{WORD_POPOVER_COPY.contextMeaningLabel}</span>
              </div>
              <div style={{ fontSize: '13px', fontWeight: 500, color: '#F5F6FA', lineHeight: '19px' }}>
                {result.meaningInContext}
              </div>
            </div>

            {result.generalMeaning && (
              <div>
                <div style={{ fontSize: '11px', color: 'rgba(245, 246, 250, 0.48)', marginBottom: '2px' }}>
                  {WORD_POPOVER_COPY.generalMeaningLabel}
                </div>
                <div style={{ fontSize: '12px', color: 'rgba(245, 246, 250, 0.78)', lineHeight: '17px' }}>
                  {result.generalMeaning}
                </div>
              </div>
            )}

            {result.note && (
              <div style={{ fontSize: '11px', color: 'rgba(245, 246, 250, 0.56)', lineHeight: '16px' }}>
                {result.note}
              </div>
            )}
          </div>
        ) : (
          <div style={{ fontSize: '12px', color: '#FCA5A5', padding: '4px 0' }}>
            {errorMsg || WORD_POPOVER_COPY.fallbackError}
          </div>
        )}
      </div>

      {/* 底部操作栏：固定常驻（flexShrink: 0），一键加入术语表 + 复制绝不裁切 */}
      <div
        style={{
          marginTop: '10px',
          paddingTop: '9px',
          borderTop: '1px solid rgba(255, 255, 255, 0.07)',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          data-testid="sf-word-add-glossary"
          disabled={loading || addingGlossary}
          onClick={() => void handleAddToGlossary()}
          style={{
            flex: 1,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '5px',
            height: '28px',
            padding: '0 10px',
            borderRadius: '7px',
            border: addedGlossary
              ? '1px solid rgba(52, 211, 153, 0.36)'
              : '1px solid rgba(129, 140, 248, 0.36)',
            backgroundColor: addedGlossary
              ? 'rgba(52, 211, 153, 0.14)'
              : 'rgba(99, 102, 241, 0.88)',
            color: addedGlossary ? '#34D399' : '#FFFFFF',
            fontSize: '12px',
            fontWeight: 500,
            cursor: loading || addingGlossary ? 'not-allowed' : 'pointer',
            opacity: loading ? 0.55 : 1,
          }}
        >
          {addedGlossary ? <Check size={12} /> : <BookPlus size={12} />}
          <span>
            {addedGlossary
              ? WORD_POPOVER_COPY.addedToGlossary
              : addingGlossary
                ? WORD_POPOVER_COPY.addingToGlossary
                : WORD_POPOVER_COPY.addToGlossary}
          </span>
        </button>

        <button
          type="button"
          data-testid="sf-word-copy"
          onClick={() => void handleCopy()}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '4px',
            height: '28px',
            padding: '0 10px',
            borderRadius: '7px',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            backgroundColor: 'rgba(255, 255, 255, 0.06)',
            color: copied ? '#34D399' : 'rgba(245, 246, 250, 0.86)',
            fontSize: '12px',
            cursor: 'pointer',
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? WORD_POPOVER_COPY.copied : WORD_POPOVER_COPY.copy}</span>
        </button>
      </div>
    </div>
  );
}
