// 通用 WebVTT 与 SRT 解析器（零 DOM 依赖）
// 支持 HTML 标签清洗、<v Speaker> 说话人提取、WebVTT 内联词级时间戳 <00:01.200>

import type { RawCue, WordToken } from '../../shared/types';
import { decodeHtmlEntities, sanitizeSubtitleText, stripMarkupTags } from '../utils/text';
import type { ParsedSubtitleResult } from './youtube-json3';

const TIMESTAMP_LINE_RE =
  /^(\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3}/;
const INLINE_VTT_TIME_RE = /<((?:\d{1,2}:)?\d{2}:\d{2}\.\d{1,3})>/g;
const VOICE_TAG_RE = /<v(?:\.[^>\s]+)*\s+([^>]+)>/i;

/** 将 HH:MM:SS.mmm / MM:SS.mmm / HH:MM:SS,mmm 转为毫秒 */
export function parseTimestampToMs(raw: string): number {
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length < 2 || parts.length > 3) return Number.NaN;

  let hours = 0;
  let minutes = 0;
  let secPart = '';
  if (parts.length === 3) {
    hours = Number.parseInt(parts[0], 10);
    minutes = Number.parseInt(parts[1], 10);
    secPart = parts[2];
  } else {
    minutes = Number.parseInt(parts[0], 10);
    secPart = parts[1];
  }
  const [secStr, msStr = '0'] = secPart.split('.');
  const seconds = Number.parseInt(secStr, 10);
  const millis = Number.parseInt(msStr.padEnd(3, '0').slice(0, 3), 10);
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(millis)
  ) {
    return Number.NaN;
  }
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

function extractInlineVttWords(
  rawText: string,
  cueStartMs: number,
  cueEndMs: number,
  speaker?: string,
): WordToken[] | undefined {
  INLINE_VTT_TIME_RE.lastIndex = 0;
  const matches: Array<{ index: number; endIndex: number; timeMs: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = INLINE_VTT_TIME_RE.exec(rawText)) !== null) {
    const ms = parseTimestampToMs(m[1]);
    if (Number.isFinite(ms)) {
      matches.push({ index: m.index, endIndex: m.index + m[0].length, timeMs: ms });
    }
  }
  if (matches.length === 0) return undefined;

  const segments: Array<{ startMs: number; raw: string }> = [];
  let cursor = 0;
  let currentStart = cueStartMs;
  for (const match of matches) {
    const piece = rawText.slice(cursor, match.index);
    if (piece) segments.push({ startMs: currentStart, raw: piece });
    currentStart = Math.max(cueStartMs, match.timeMs);
    cursor = match.endIndex;
  }
  const tail = rawText.slice(cursor);
  if (tail) segments.push({ startMs: currentStart, raw: tail });

  const words: WordToken[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const nextStart = segments[i + 1]?.startMs ?? cueEndMs;
    const stripped = decodeHtmlEntities(stripMarkupTags(seg.raw)).replace(/\r?\n/g, ' ');
    const cleaned = stripped.trim();
    if (!cleaned) continue;

    // 若单个时间段含多个空格分词，保留或均分
    const subParts = cleaned.split(/\s+/).filter(Boolean);
    const span = Math.max(40, Math.max(nextStart, seg.startMs + 40) - seg.startMs);
    const step = span / subParts.length;
    for (let j = 0; j < subParts.length; j++) {
      const ws = Math.round(seg.startMs + j * step);
      const we = Math.max(ws + 40, Math.round(seg.startMs + (j + 1) * step));
      words.push({
        text: subParts[j],
        startMs: ws,
        endMs: Math.min(cueEndMs, we),
        hasLeadingSpace: j > 0 || /^\s/.test(stripped),
        ...(speaker ? { speaker } : {}),
      });
    }
  }
  return words.length > 0 ? words : undefined;
}

function cleanCuePayload(rawText: string): { text: string; speaker?: string } {
  const voiceMatch = VOICE_TAG_RE.exec(rawText);
  const speaker = voiceMatch ? sanitizeSubtitleText(voiceMatch[1]) : undefined;
  // 先移除内联时间戳标签，再移除其他 HTML/VTT 标签
  const withoutTime = rawText.replace(INLINE_VTT_TIME_RE, '');
  const withoutTags = stripMarkupTags(withoutTime);
  const text = sanitizeSubtitleText(withoutTags);
  return { text, ...(speaker ? { speaker } : {}) };
}

function parseTimedBlocks(input: string, prefix: 'vtt' | 'srt'): ParsedSubtitleResult {
  if (!input || typeof input !== 'string') {
    return { words: [], cues: [], hasWordTimestamps: false, timingPrecision: 'cue' };
  }
  const normalized = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);

  const cues: RawCue[] = [];
  const allWords: WordToken[] = [];
  let cuesWithCompleteWords = 0;

  for (const rawBlock of blocks) {
    const lines = rawBlock
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;

    const firstTrim = lines[0].trim();
    if (
      firstTrim.startsWith('WEBVTT') ||
      firstTrim.startsWith('NOTE') ||
      firstTrim === 'STYLE' ||
      firstTrim === 'REGION' ||
      firstTrim.startsWith('X-TIMESTAMP-MAP')
    ) {
      continue;
    }

    let timeLineIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      if (TIMESTAMP_LINE_RE.test(lines[i].trim())) {
        timeLineIdx = i;
        break;
      }
    }
    if (timeLineIdx === -1) continue;

    const timeLine = lines[timeLineIdx].trim();
    const arrowIdx = timeLine.indexOf('-->');
    if (arrowIdx === -1) continue;

    const startRaw = timeLine.slice(0, arrowIdx).trim();
    const afterArrow = timeLine.slice(arrowIdx + 3).trim();
    const endRaw = afterArrow.split(/\s+/)[0] ?? '';

    const startMs = parseTimestampToMs(startRaw);
    const endMsRaw = parseTimestampToMs(endRaw);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMsRaw)) continue;
    const endMs = Math.max(startMs + 80, endMsRaw);

    const bodyRaw = lines.slice(timeLineIdx + 1).join('\n');
    if (!bodyRaw.trim()) continue;

    const { text, speaker } = cleanCuePayload(bodyRaw);
    if (!text) continue;

    const inlineWords =
      prefix === 'vtt' ? extractInlineVttWords(bodyRaw, startMs, endMs, speaker) : undefined;
    const inlineText = inlineWords ? sanitizeSubtitleText(inlineWords.map((w) => w.text).join(' ')) : '';
    const hasCompleteCueWords = Boolean(
      inlineWords && inlineWords.length > 0 && inlineText === text,
    );
    if (hasCompleteCueWords && inlineWords) {
      cuesWithCompleteWords++;
      allWords.push(...inlineWords);
    }

    cues.push({
      id: `${prefix}-${cues.length}-${Math.round(startMs)}`,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
      text,
      ...(speaker ? { speaker } : {}),
      ...(inlineWords && inlineWords.length > 0 ? { words: inlineWords } : {}),
    });
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  allWords.sort((a, b) => a.startMs - b.startMs);

  // 仅当所有非空字幕条目的词级时间戳均完整时，才将整轨标为词级，避免混合 VTT 在分片阶段漏掉普通句
  const hasFullWordTimestamps = cues.length > 0 && cuesWithCompleteWords === cues.length;

  return {
    words: hasFullWordTimestamps ? allWords : [],
    cues,
    hasWordTimestamps: hasFullWordTimestamps,
    timingPrecision: hasFullWordTimestamps ? 'word' : 'cue',
  };
}

export function parseWebVtt(input: string): ParsedSubtitleResult {
  return parseTimedBlocks(input, 'vtt');
}

export function parseSrt(input: string): ParsedSubtitleResult {
  return parseTimedBlocks(input, 'srt');
}

/** 自动识别并解析 VTT 或 SRT 文本 */
export function parseSubtitleText(input: string, filename?: string): ParsedSubtitleResult {
  const lower = (filename ?? '').toLowerCase();
  if (lower.endsWith('.srt')) return parseSrt(input);
  if (lower.endsWith('.vtt') || lower.endsWith('.webvtt')) return parseWebVtt(input);
  const trimmed = input.replace(/^\uFEFF/, '').trimStart();
  if (trimmed.startsWith('WEBVTT')) return parseWebVtt(input);
  // 含逗号毫秒视为 SRT，否则按 VTT 解析
  if (/\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(trimmed)) return parseSrt(input);
  return parseWebVtt(input);
}

/** 解析 HLS 字幕子播放列表（提取相对/绝对 .vtt URL） */
export function parseHlsMediaPlaylistVttUrls(m3u8Text: string, baseUrl: string): string[] {
  const urls: string[] = [];
  const lines = m3u8Text.replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    try {
      const resolved = new URL(line, baseUrl).toString();
      if (!urls.includes(resolved)) urls.push(resolved);
    } catch {
      // ignore invalid URI
    }
  }
  return urls;
}
