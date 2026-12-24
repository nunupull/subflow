// 字幕卡拉 OK 分词对齐、60fps 纯 DOM 扫光直写与蓝光阴影/说话人色点纯函数

import { stripTrailingSentencePeriod } from '@/core/utils/text';
import type { WordToken } from '@/shared/types';
import { clamp } from './runtime';

/** 低饱和高辨识度说话人色点调色板 */
const SPEAKER_DOT_COLORS = [
  '#818CF8', // S0 柔和靛紫
  '#34D399', // S1 柔和翠绿
  '#FBBF24', // S2 柔和琥珀
  '#38BDF8', // S3 柔和天青
  '#F472B6', // S4 柔和玫瑰
] as const;

export function buildBlurayTextShadow(glowIntensity: number, isPrimary: boolean): string {
  const g = clamp(Number.isFinite(glowIntensity) ? glowIntensity : 0.85, 0, 1);
  const midBlur = (6 + g * 3.8).toFixed(1);
  const midAlpha = (0.7 + g * 0.15).toFixed(2);
  const wideBlur = (11 + g * 6.5).toFixed(1);
  const wideAlpha = (0.32 + g * 0.2).toFixed(2);
  const base = `0 1.5px 2px rgba(0, 0, 0, 0.96), 0 3px ${midBlur}px rgba(0, 0, 0, ${midAlpha}), 0 0 ${wideBlur}px rgba(0, 0, 0, ${wideAlpha})`;
  if (isPrimary && g > 0.25) {
    const lusterAlpha = (g * 0.11).toFixed(2);
    return `${base}, 0 0 6px rgba(255, 250, 240, ${lusterAlpha})`;
  }
  return base;
}

export function getSpeakerDotColor(speaker: string): string {
  const match = /(\d+)/.exec(speaker);
  if (match) {
    const idx = Number.parseInt(match[1], 10);
    if (Number.isFinite(idx)) {
      return SPEAKER_DOT_COLORS[Math.abs(idx) % SPEAKER_DOT_COLORS.length];
    }
  }
  let hash = 0;
  for (let i = 0; i < speaker.length; i++) {
    hash = (hash * 31 + speaker.charCodeAt(i)) | 0;
  }
  return SPEAKER_DOT_COLORS[Math.abs(hash) % SPEAKER_DOT_COLORS.length];
}

export interface OriginalDisplaySegment {
  kind: 'text' | 'word';
  raw: string;
  startMs?: number;
  endMs?: number;
  wordIndex?: number;
}

function normalizeTokenForMatch(raw: string): string {
  return raw.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

const UNSPACED_SCRIPT_BASE_RE =
  /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff]/u;

const MULTILANG_WORD_TOKEN_RE =
  /((?![\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff])[\p{L}\p{M}\p{N}]+(?:['’\-](?![\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff])[\p{L}\p{M}\p{N}]+)*|[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1780-\u17ff]\p{M}*)/gu;

function isAllUnspacedScript(raw: string): boolean {
  if (!raw) return false;
  for (const ch of raw) {
    if (/\p{M}/u.test(ch)) continue;
    if (!UNSPACED_SCRIPT_BASE_RE.test(ch)) return false;
  }
  return true;
}

/**
 * 无损原文分词对齐器（支持 34+ 语言 Unicode 全文字系统）：
 * 1. 完整保留法/德/西/越/土等重音变音词、韩语空格分词、俄/阿/希/印/希伯来语词边界；
 * 2. CJK/日语假名/泰语默认按字素簇切分，当 cue.words 含有多字词素时自动无损合并对齐；
 * 3. 100% 保留 cue.text 的大小写、空格与句中标点，供 60fps 卡拉 OK 扫光与点击查词共用。
 */
export function buildOriginalDisplaySegments(
  text: string,
  words: ReadonlyArray<WordToken> | undefined,
  cueStartMs: number,
  cueEndMs: number,
  stripPeriod = false,
): OriginalDisplaySegment[] {
  const sourceText = stripPeriod ? stripTrailingSentencePeriod(text) : text;
  if (!sourceText) return [];
  MULTILANG_WORD_TOKEN_RE.lastIndex = 0;
  const initialPieces: Array<{ kind: 'text' | 'word'; raw: string }> = [];
  let lastIndex = 0;
  let match = MULTILANG_WORD_TOKEN_RE.exec(sourceText);

  while (match !== null) {
    if (match.index > lastIndex) {
      initialPieces.push({ kind: 'text', raw: sourceText.slice(lastIndex, match.index) });
    }
    initialPieces.push({ kind: 'word', raw: match[0] });
    lastIndex = match.index + match[0].length;
    match = MULTILANG_WORD_TOKEN_RE.exec(sourceText);
  }
  if (lastIndex < sourceText.length) {
    initialPieces.push({ kind: 'text', raw: sourceText.slice(lastIndex) });
  }

  // 防御式二次剥离：确保末尾最后一个片段绝不残留孤立句号
  if (stripPeriod && initialPieces.length > 0) {
    const tail = initialPieces[initialPieces.length - 1];
    const strippedTail = stripTrailingSentencePeriod(tail.raw);
    if (strippedTail !== tail.raw) {
      if (strippedTail.length === 0 && tail.kind === 'text') {
        initialPieces.pop();
      } else {
        tail.raw = strippedTail;
      }
    }
  }

  // 若 cue.words 提供多字 CJK/日语/泰语词素（如 ["夜に", "駆ける"]），将相邻无空格单字片段无损合并为词素级 token
  const rawPieces: Array<{ kind: 'text' | 'word'; raw: string; wordIdx?: number }> = [];
  let wordCounter = 0;
  if (words && words.length > 0) {
    const totalWordPieces = initialPieces.filter((p) => p.kind === 'word').length;
    let pIdx = 0;
    let wHint = 0;
    while (pIdx < initialPieces.length) {
      const piece = initialPieces[pIdx];
      if (piece.kind !== 'word') {
        rawPieces.push({ kind: 'text', raw: piece.raw });
        pIdx += 1;
        continue;
      }

      let merged = false;
      if (isAllUnspacedScript(piece.raw) && wHint < words.length) {
        const maxHint = Math.min(words.length - 1, wHint + 4);
        for (let wk = wHint; wk <= maxHint; wk++) {
          const candNorm = normalizeTokenForMatch(words[wk].text);
          const isWholeCueSingleToken =
            words.length === 1 && totalWordPieces >= 5 && candNorm.length >= totalWordPieces;
          if (
            !candNorm ||
            candNorm.length <= piece.raw.length ||
            candNorm.length > 10 ||
            isWholeCueSingleToken
          ) {
            continue;
          }
          let accRaw = piece.raw;
          let accNorm = normalizeTokenForMatch(piece.raw);
          let scan = pIdx + 1;
          while (
            scan < initialPieces.length &&
            initialPieces[scan].kind === 'word' &&
            isAllUnspacedScript(initialPieces[scan].raw) &&
            accNorm.length < candNorm.length
          ) {
            const nextRaw = accRaw + initialPieces[scan].raw;
            const nextNorm = normalizeTokenForMatch(nextRaw);
            if (!candNorm.startsWith(nextNorm)) break;
            accRaw = nextRaw;
            accNorm = nextNorm;
            scan += 1;
          }
          if (accNorm === candNorm && scan > pIdx + 1) {
            rawPieces.push({ kind: 'word', raw: accRaw, wordIdx: wordCounter++ });
            pIdx = scan;
            wHint = wk + 1;
            merged = true;
            break;
          }
        }
      }

      if (!merged) {
        const pNorm = normalizeTokenForMatch(piece.raw);
        if (wHint < words.length && pNorm && normalizeTokenForMatch(words[wHint].text) === pNorm) {
          wHint += 1;
        }
        rawPieces.push({ kind: 'word', raw: piece.raw, wordIdx: wordCounter++ });
        pIdx += 1;
      }
    }
  } else {
    for (const piece of initialPieces) {
      if (piece.kind === 'word') {
        rawPieces.push({ kind: 'word', raw: piece.raw, wordIdx: wordCounter++ });
      } else {
        rawPieces.push({ kind: 'text', raw: piece.raw });
      }
    }
  }

  if (!words || words.length === 0 || wordCounter === 0) {
    return rawPieces.map((p) => ({
      kind: p.kind,
      raw: p.raw,
      wordIndex: p.wordIdx,
    }));
  }

  // 将展示词贪心前向对齐至 cue.words 时间轴（支持 1:1 词素与 1:N 多字短语比例插值）
  const timings = new Array<{ startMs: number; endMs: number }>(wordCounter);
  let wCursor = 0;
  const wordPieces = rawPieces.filter((p) => p.kind === 'word');

  let i = 0;
  while (i < wordPieces.length) {
    const targetNorm = normalizeTokenForMatch(wordPieces[i].raw);
    let matchedIdx = -1;
    const maxLookahead = Math.min(words.length - 1, wCursor + 4);
    for (let k = wCursor; k <= maxLookahead; k++) {
      const candidateNorm = normalizeTokenForMatch(words[k].text);
      if (
        candidateNorm &&
        targetNorm &&
        (candidateNorm === targetNorm ||
          candidateNorm.startsWith(targetNorm) ||
          targetNorm.startsWith(candidateNorm))
      ) {
        matchedIdx = k;
        break;
      }
    }

    if (matchedIdx !== -1) {
      const tok = words[matchedIdx];
      const candNorm = normalizeTokenForMatch(tok.text);
      let spanCount = 1;
      if (candNorm.length > targetNorm.length && candNorm.startsWith(targetNorm)) {
        let acc = targetNorm;
        while (i + spanCount < wordPieces.length && acc.length < candNorm.length) {
          const nextNorm = normalizeTokenForMatch(wordPieces[i + spanCount].raw);
          if (!nextNorm || !candNorm.startsWith(acc + nextNorm)) break;
          acc += nextNorm;
          spanCount += 1;
        }
      }

      if (spanCount > 1) {
        const tokStart = tok.startMs;
        const tokEnd = Math.max(tokStart + 40 * spanCount, tok.endMs);
        const totalDur = tokEnd - tokStart;
        const weights = wordPieces
          .slice(i, i + spanCount)
          .map((wp) => Math.max(1, Array.from(wp.raw).length));
        const weightSum = weights.reduce((acc, v) => acc + v, 0);
        let cursorMs = tokStart;
        for (let s = 0; s < spanCount; s++) {
          const sliceDur =
            s === spanCount - 1
              ? Math.max(30, tokEnd - cursorMs)
              : Math.max(30, Math.round((totalDur * weights[s]) / weightSum));
          const endSlice = Math.min(tokEnd, cursorMs + sliceDur);
          timings[i + s] = { startMs: cursorMs, endMs: Math.max(cursorMs + 30, endSlice) };
          cursorMs = timings[i + s].endMs;
        }
        wCursor = matchedIdx + 1;
        i += spanCount;
        continue;
      }

      timings[i] = { startMs: tok.startMs, endMs: Math.max(tok.startMs + 40, tok.endMs) };
      wCursor = matchedIdx + 1;
    } else {
      const prevEnd = i > 0 ? timings[i - 1].endMs : cueStartMs;
      const nextStart = wCursor < words.length ? words[wCursor].startMs : cueEndMs;
      const safeStart = Math.max(cueStartMs, prevEnd);
      const safeEnd = Math.max(safeStart + 60, nextStart);
      timings[i] = { startMs: safeStart, endMs: safeEnd };
    }
    i += 1;
  }

  return rawPieces.map((p) => {
    if (p.kind !== 'word' || p.wordIdx === undefined) {
      return { kind: 'text', raw: p.raw };
    }
    const t = timings[p.wordIdx];
    return {
      kind: 'word',
      raw: p.raw,
      wordIndex: p.wordIdx,
      startMs: t?.startMs,
      endMs: t?.endMs,
    };
  });
}

/**
 * 仅在「活跃词索引或词状态（pre / active / done）」跃迁时返回不同 key（~2–3 Hz），
 * 绝不把 60fps 帧内扫光百分比 pct5 混入 React state。
 */
export function computeKaraokeTransitionKey(
  segments: ReadonlyArray<OriginalDisplaySegment>,
  adjustedTimeMs: number,
): string {
  let lastStartedIdx = -1;
  let activeIdx = -1;
  let doneCount = 0;
  let hasTimedWord = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind !== 'word' || seg.startMs === undefined || seg.endMs === undefined) continue;
    hasTimedWord = true;
    const wIdx = seg.wordIndex ?? i;
    if (adjustedTimeMs >= seg.endMs) {
      lastStartedIdx = wIdx;
      doneCount += 1;
    } else if (adjustedTimeMs >= seg.startMs) {
      lastStartedIdx = wIdx;
      activeIdx = wIdx;
    }
  }
  if (!hasTimedWord) return 'off';
  if (lastStartedIdx < 0) return 'pre';
  if (activeIdx >= 0) return `w:${activeIdx}:active:${doneCount}`;
  return `w:${lastStartedIdx}:done:${doneCount}`;
}

/**
 * 60fps 纯 DOM 光学扫光直写：直接更新当前活跃词的 linear-gradient 与 data-karaoke-pct，零 React 开销。
 */
export function updateActiveKaraokeSweepDom(root: HTMLElement | null, adjustedTimeMs: number): void {
  if (!root) return;
  const sweepNodes = root.querySelectorAll<HTMLElement>('[data-karaoke-sweep="1"]');
  for (let i = 0; i < sweepNodes.length; i++) {
    const el = sweepNodes[i];
    const startMs = Number(el.dataset.segStart);
    const endMs = Number(el.dataset.segEnd);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const span = Math.max(40, endMs - startMs);
    const ratio = Math.min(1, Math.max(0, (adjustedTimeMs - startMs) / span));
    const pctExact = ratio * 100;
    const pct5 = Math.min(100, Math.max(0, Math.round(ratio * 20) * 5));
    const sweepColor = el.dataset.sweepColor || '#FFE08A';
    const baseColor = el.dataset.baseColor || '#F5C45E';
    const leadStop = Math.min(100, pctExact + 10);
    el.style.backgroundImage = `linear-gradient(90deg, #FFFFFF 0%, ${sweepColor} ${pctExact.toFixed(1)}%, ${baseColor} ${leadStop.toFixed(1)}%, ${baseColor} 100%)`;
    const parent = el.parentElement;
    if (parent) {
      parent.dataset.karaokePct = String(pct5);
    }
  }
}
