export * from './bilibili';
export * from './webvtt';
export * from './youtube-json3';
export * from './youtube-player';

import type { NativeCaptionPayloadFormat } from '../../shared/messages';
import type { RawCue, SourceOrigin, TranscriptInput } from '../../shared/types';
import { hashFnv1aSync } from '../utils/hash';
import { parseBilibiliSubtitleJson } from './bilibili';
import { parseSrt, parseWebVtt } from './webvtt';
import { parseYoutubeJson3, parseYoutubeSrv3, type ParsedSubtitleResult } from './youtube-json3';

/** 统一解析任意平台原生字幕载荷 */
export function parseNativeCaptionPayload(
  format: NativeCaptionPayloadFormat,
  payload: unknown,
): ParsedSubtitleResult {
  switch (format) {
    case 'youtube-json3':
      return parseYoutubeJson3(payload);
    case 'youtube-srv3':
      return parseYoutubeSrv3(typeof payload === 'string' ? payload : '');
    case 'bilibili-json':
      return parseBilibiliSubtitleJson(payload);
    case 'webvtt':
      return parseWebVtt(typeof payload === 'string' ? payload : '');
    case 'srt':
      return parseSrt(typeof payload === 'string' ? payload : '');
    case 'raw-cues': {
      const cues = Array.isArray(payload) ? (payload as RawCue[]) : [];
      const words = cues.flatMap((c) => c.words ?? []);
      const hasWordTimestamps = words.length > 0;
      return {
        words,
        cues,
        hasWordTimestamps,
        timingPrecision: hasWordTimestamps ? 'word' : 'cue',
      };
    }
  }
}

/** 将解析结果封装为标准 TranscriptInput（附带确定性 sourceHash） */
export function toTranscriptInput(params: {
  videoKey: string;
  language: string;
  origin: SourceOrigin;
  parsed: ParsedSubtitleResult;
  durationMs?: number;
  title?: string;
  description?: string;
  isStreaming?: boolean;
}): TranscriptInput {
  const { parsed } = params;
  const fingerprint =
    parsed.words.length > 0
      ? parsed.words.map((w) => `${w.startMs}:${w.text}`).join('|')
      : parsed.cues.map((c) => `${c.startMs}-${c.endMs}:${c.text}`).join('|');

  return {
    videoKey: params.videoKey,
    language: params.language,
    origin: params.origin,
    timingPrecision: parsed.timingPrecision,
    durationMs: params.durationMs,
    sourceHash: hashFnv1aSync(fingerprint),
    words: parsed.hasWordTimestamps ? parsed.words : undefined,
    cues: parsed.cues,
    isStreaming: params.isStreaming ?? false,
    title: params.title,
    description: params.description,
  };
}
