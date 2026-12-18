// YouTube timedtext json3 / srv3 解析器（零 DOM 依赖）
// 处理 tStartMs / dDurationMs / segs / tOffsetMs / aAppend 滚动行与 acAsrConf 置信度

import type { RawCue, TimingPrecision, WordToken } from '../../shared/types';
import { decodeHtmlEntities, sanitizeSubtitleText } from '../utils/text';

export interface YoutubeJson3Seg {
  utf8?: string;
  tOffsetMs?: number;
  acAsrConf?: number;
}

export interface YoutubeJson3Event {
  tStartMs?: number;
  dDurationMs?: number;
  wWinId?: number;
  aAppend?: number;
  segs?: YoutubeJson3Seg[];
}

export interface YoutubeJson3Payload {
  events?: YoutubeJson3Event[];
}

export interface ParsedSubtitleResult {
  words: WordToken[];
  cues: RawCue[];
  hasWordTimestamps: boolean;
  timingPrecision: TimingPrecision;
}

const MIN_WORD_MS = 40;
const DEFAULT_EVENT_DURATION_MS = 2500;
const CJK_COUNT_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]/g;
const ALPHA_NUM_COUNT_RE = /[A-Za-z0-9]/g;

/**
 * 基于发音字符长度估算单个词的自然发声时长（ms），
 * 避免盲目拉长至 1500ms 吞没说话人换气的真实声学停顿（350ms–1400ms）。
 */
export function estimateSpokenTokenDurationMs(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 130;
  const cjkMatches = trimmed.match(CJK_COUNT_RE);
  const alphaMatches = trimmed.match(ALPHA_NUM_COUNT_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const alphaCount = alphaMatches ? alphaMatches.length : 0;

  if (cjkCount > 0 && alphaCount === 0) {
    return Math.min(720, Math.max(170, cjkCount * 220));
  }
  if (cjkCount > 0 && alphaCount > 0) {
    return Math.min(760, Math.max(170, cjkCount * 220 + 60 + alphaCount * 46));
  }
  return Math.min(560, Math.max(130, 90 + alphaCount * 46));
}

interface InternalWord extends WordToken {
  eventEndMs: number;
  hasExplicitOffset: boolean;
}

/** 归一化 acAsrConf（YouTube 内部通常为 0..255） */
function normalizeAsrConf(raw?: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw <= 1 && raw >= 0) return raw;
  return Math.max(0, Math.min(1, raw / 255));
}

function isPureNoiseOrEmpty(text: string): boolean {
  return text.replace(/[\r\n\s\u200B-\u200D\uFEFF]+/g, '').length === 0;
}

function finalizeEvents(events: ReadonlyArray<YoutubeJson3Event>): ParsedSubtitleResult {
  const internalWords: InternalWord[] = [];
  const rawCues: RawCue[] = [];
  let explicitOffsetCount = 0;
  let totalSegCount = 0;

  for (let ei = 0; ei < events.length; ei++) {
    const ev = events[ei];
    if (!ev || !Array.isArray(ev.segs) || ev.segs.length === 0) continue;
    if (typeof ev.tStartMs !== 'number' || !Number.isFinite(ev.tStartMs)) continue;

    const joinedRaw = ev.segs.map((s) => (typeof s?.utf8 === 'string' ? s.utf8 : '')).join('');
    // 跳过 rolling caption 推屏的纯换行 aAppend: 1 事件或空白事件
    if (isPureNoiseOrEmpty(joinedRaw)) continue;

    const startMs = Math.max(0, Math.round(ev.tStartMs));
    const durationMs =
      typeof ev.dDurationMs === 'number' && Number.isFinite(ev.dDurationMs) && ev.dDurationMs > 0
        ? Math.round(ev.dDurationMs)
        : DEFAULT_EVENT_DURATION_MS;
    const eventEndMs = startMs + durationMs;

    const cueWords: WordToken[] = [];
    let lastOffset = 0;
    let eventHasOffset = false;

    for (let si = 0; si < ev.segs.length; si++) {
      const seg = ev.segs[si];
      if (!seg || typeof seg.utf8 !== 'string') continue;

      const rawUtf8 = decodeHtmlEntities(seg.utf8).replace(/\r?\n/g, ' ');
      if (isPureNoiseOrEmpty(rawUtf8)) continue;

      const hasLeadingSpace = /^\s/.test(rawUtf8);
      const cleaned = rawUtf8.replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;

      totalSegCount++;
      const hasExplicitOffset =
        typeof seg.tOffsetMs === 'number' && Number.isFinite(seg.tOffsetMs) && seg.tOffsetMs >= 0;
      const offsetMs = hasExplicitOffset ? Math.round(seg.tOffsetMs as number) : lastOffset;
      if (hasExplicitOffset && offsetMs > 0) {
        explicitOffsetCount++;
        eventHasOffset = true;
      }
      lastOffset = offsetMs;

      const wordStartMs = startMs + offsetMs;
      const estimatedDurMs = estimateSpokenTokenDurationMs(cleaned);
      const confidence = normalizeAsrConf(seg.acAsrConf);
      const item: InternalWord = {
        text: cleaned,
        startMs: wordStartMs,
        endMs: Math.min(eventEndMs, wordStartMs + estimatedDurMs),
        hasLeadingSpace,
        eventEndMs,
        hasExplicitOffset: hasExplicitOffset && (si === 0 || offsetMs > 0),
        ...(confidence !== undefined ? { confidence } : {}),
      };
      internalWords.push(item);
      cueWords.push(item);
    }

    const cueText = sanitizeSubtitleText(joinedRaw);
    if (!cueText) continue;

    rawCues.push({
      id: `yt-${rawCues.length}-${startMs}`,
      startMs,
      endMs: eventEndMs,
      text: cueText,
      ...(eventHasOffset ? { words: cueWords } : {}),
    });
  }

  // 判定是否具备真实的词级时间戳（ASR json3 的核心特征）
  const hasWordTimestamps =
    explicitOffsetCount >= 2 || (totalSegCount > 0 && explicitOffsetCount / totalSegCount >= 0.2);

  // 对词级时间戳做单调性与非重叠收敛（解决 rolling event dDurationMs 跨行重叠）
  const words: WordToken[] = [];
  if (hasWordTimestamps && internalWords.length > 0) {
    internalWords.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < internalWords.length; i++) {
      const curr = internalWords[i];
      const next = internalWords[i + 1];
      let endMs = Math.min(
        curr.eventEndMs,
        curr.startMs + estimateSpokenTokenDurationMs(curr.text),
      );
      if (next && next.startMs > curr.startMs) {
        endMs = Math.min(endMs, next.startMs);
      }
      if (endMs < curr.startMs + MIN_WORD_MS) {
        endMs = curr.startMs + MIN_WORD_MS;
      }
      // 同步回写（若 rawCue 引用了同一对象）
      curr.endMs = endMs;
      const token: WordToken = {
        text: curr.text,
        startMs: curr.startMs,
        endMs,
        ...(curr.confidence !== undefined ? { confidence: curr.confidence } : {}),
        ...(curr.hasLeadingSpace !== undefined ? { hasLeadingSpace: curr.hasLeadingSpace } : {}),
      };
      words.push(token);
    }
  }

  // 清理 rawCues 的滚动行重叠并同步精简 words 引用
  rawCues.sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < rawCues.length; i++) {
    const curr = rawCues[i];
    const next = rawCues[i + 1];
    if (next && next.startMs > curr.startMs && curr.endMs > next.startMs) {
      curr.endMs = next.startMs;
    }
    if (curr.endMs <= curr.startMs) {
      curr.endMs = curr.startMs + 200;
    }
    if (curr.words) {
      curr.words = curr.words.map((w) => ({
        text: w.text,
        startMs: w.startMs,
        endMs: w.endMs,
        ...(w.confidence !== undefined ? { confidence: w.confidence } : {}),
        ...(w.hasLeadingSpace !== undefined ? { hasLeadingSpace: w.hasLeadingSpace } : {}),
      }));
    }
  }

  const timingPrecision: TimingPrecision = hasWordTimestamps ? 'word' : 'cue';
  return {
    words,
    cues: rawCues,
    hasWordTimestamps,
    timingPrecision,
  };
}

/** 解析 YouTube timedtext `fmt=json3`（支持已解析对象或 JSON 字符串） */
export function parseYoutubeJson3(input: string | YoutubeJson3Payload | unknown): ParsedSubtitleResult {
  let payload: YoutubeJson3Payload | null = null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return { words: [], cues: [], hasWordTimestamps: false, timingPrecision: 'cue' };
    }
    try {
      payload = JSON.parse(trimmed) as YoutubeJson3Payload;
    } catch {
      return { words: [], cues: [], hasWordTimestamps: false, timingPrecision: 'cue' };
    }
  } else if (typeof input === 'object' && input !== null) {
    payload = input as YoutubeJson3Payload;
  }

  if (!payload || !Array.isArray(payload.events)) {
    return { words: [], cues: [], hasWordTimestamps: false, timingPrecision: 'cue' };
  }
  return finalizeEvents(payload.events);
}

function readXmlAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(attrs);
  return match ? (match[1] ?? match[2]) : undefined;
}

/** 解析 YouTube timedtext `fmt=srv3` XML（零 DOM 实现，兼容 <p>/<s t ac>） */
export function parseYoutubeSrv3(xml: string): ParsedSubtitleResult {
  if (!xml || typeof xml !== 'string') {
    return { words: [], cues: [], hasWordTimestamps: false, timingPrecision: 'cue' };
  }
  const events: YoutubeJson3Event[] = [];
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let pMatch: RegExpExecArray | null;

  while ((pMatch = pRe.exec(xml)) !== null) {
    const attrs = pMatch[1] ?? '';
    const inner = pMatch[2] ?? '';
    const tAttr = readXmlAttr(attrs, 't');
    if (!tAttr) continue;
    const tStartMs = Number.parseFloat(tAttr);
    if (!Number.isFinite(tStartMs)) continue;

    const dAttr = readXmlAttr(attrs, 'd');
    const wAttr = readXmlAttr(attrs, 'w');
    const appendAttr = readXmlAttr(attrs, 'a') ?? readXmlAttr(attrs, 'append');

    const segs: YoutubeJson3Seg[] = [];
    const sRe = /<s\b([^>]*)>([\s\S]*?)<\/s>/gi;
    let sMatch: RegExpExecArray | null;
    while ((sMatch = sRe.exec(inner)) !== null) {
      const sAttrs = sMatch[1] ?? '';
      const sText = (sMatch[2] ?? '').replace(/<[^>]+>/g, '');
      const stAttr = readXmlAttr(sAttrs, 't');
      const acAttr = readXmlAttr(sAttrs, 'ac');
      segs.push({
        utf8: sText,
        ...(stAttr !== undefined ? { tOffsetMs: Number.parseFloat(stAttr) } : {}),
        ...(acAttr !== undefined ? { acAsrConf: Number.parseFloat(acAttr) } : {}),
      });
    }

    if (segs.length === 0) {
      const plain = inner.replace(/<[^>]+>/g, '');
      if (!isPureNoiseOrEmpty(plain)) {
        segs.push({ utf8: plain });
      }
    }

    events.push({
      tStartMs,
      ...(dAttr !== undefined ? { dDurationMs: Number.parseFloat(dAttr) } : {}),
      ...(wAttr !== undefined ? { wWinId: Number.parseInt(wAttr, 10) } : {}),
      ...(appendAttr === '1' ? { aAppend: 1 } : {}),
      segs,
    });
  }

  return finalizeEvents(events);
}
