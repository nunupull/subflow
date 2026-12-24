// YouTube 经典 XML timedtext (<transcript><text start dur>...</text></transcript>) 解析器

import type { RawCue } from '@/shared/types';
import type { ParsedSubtitleResult } from './youtube-json3';

function readXmlAttribute(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(attrs);
  return match ? (match[1] ?? match[2]) : undefined;
}

function decodeXmlEntitiesPass(input: string): string {
  return input
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _m;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _m;
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

/**
 * 兼容解析 YouTube 经典 XML timedtext 格式（<transcript><text start="1.23" dur="2.34">...</text></transcript>）
 */
export function parseYoutubeTranscriptXml(xml: string): ParsedSubtitleResult {
  if (!xml || typeof xml !== 'string') {
    return { words: [], cues: [], hasWordTimestamps: false, timingPrecision: 'cue' };
  }
  const cues: RawCue[] = [];
  const textRe = /<text\b([^>]*)(?:\/>|>([\s\S]*?)<\/text>)/gi;
  let match: RegExpExecArray | null;

  while ((match = textRe.exec(xml)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2];
    if (!inner) continue;
    const startAttr = readXmlAttribute(attrs, 'start');
    if (startAttr === undefined) continue;
    const startSec = Number.parseFloat(startAttr);
    if (!Number.isFinite(startSec) || startSec < 0) continue;

    const durAttr = readXmlAttribute(attrs, 'dur') ?? readXmlAttribute(attrs, 'd');
    const durSec = durAttr !== undefined ? Number.parseFloat(durAttr) : Number.NaN;
    const startMs = Math.max(0, Math.round(startSec * 1000));
    const durationMs =
      Number.isFinite(durSec) && durSec > 0 ? Math.max(200, Math.round(durSec * 1000)) : 2500;

    const stripped = inner.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '');
    const decoded = decodeXmlEntitiesPass(decodeXmlEntitiesPass(stripped))
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/?(?:b|i|u|s|c|font|span|em|strong|ruby|rt|rp)\b[^>]*>/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!decoded) continue;

    cues.push({
      id: `yt-xml-${cues.length}-${startMs}`,
      startMs,
      endMs: startMs + durationMs,
      text: decoded,
    });
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < cues.length; i++) {
    const curr = cues[i];
    const next = cues[i + 1];
    if (next && next.startMs > curr.startMs && curr.endMs > next.startMs) {
      curr.endMs = next.startMs;
    }
    if (curr.endMs <= curr.startMs) {
      curr.endMs = curr.startMs + 200;
    }
  }

  return {
    words: [],
    cues,
    hasWordTimestamps: false,
    timingPrecision: 'cue',
  };
}
