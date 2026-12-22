export * from './bilibili';
export * from './webvtt';
export * from './youtube-json3';
export * from './youtube-player';

import { normalizeLanguageCode } from '../../shared/constants';
import type { NativeCaptionPayloadFormat } from '../../shared/messages';
import type {
  RawCue,
  SourceOrigin,
  TimingPrecision,
  TranscriptInput,
  WordToken,
} from '../../shared/types';
import { hashFnv1aSync } from '../utils/hash';
import { parseBilibiliSubtitleJson } from './bilibili';
import { parseSrt, parseTtml, parseWebVtt } from './webvtt';
import { parseYoutubeJson3, parseYoutubeSrv3, type ParsedSubtitleResult } from './youtube-json3';

/** 计算字幕输入源类型、完整文本内容与时间轴的确定性指纹 */
export function computeTranscriptFingerprint(input: {
  origin: SourceOrigin;
  language?: string;
  timingPrecision: TimingPrecision;
  cues?: ReadonlyArray<RawCue>;
  words?: ReadonlyArray<WordToken>;
}): string {
  const lang = normalizeLanguageCode(input.language || 'auto');
  const cuePart = (input.cues ?? [])
    .map((c) => {
      const wPart =
        c.words && c.words.length > 0
          ? `[${c.words.map((w) => `${Math.round(w.startMs)}-${Math.round(w.endMs)}:${w.text}`).join(',')}]`
          : '';
      return `${Math.round(c.startMs)}-${Math.round(c.endMs)}:${c.speaker ?? ''}:${c.text}${wPart}`;
    })
    .join('\n');
  const wordPart = (input.words ?? [])
    .map((w) => `${Math.round(w.startMs)}-${Math.round(w.endMs)}:${w.speaker ?? ''}:${w.text}`)
    .join('|');
  return hashFnv1aSync(
    `tfp:v2|origin=${input.origin}|lang=${lang}|prec=${input.timingPrecision}|cues=${cuePart}|words=${wordPart}`,
  );
}

/** 解析并合并调用方传入的 sourceHash 与实时内容时间轴指纹，确保任何词或时间轴改动必定使哈希变化 */
export function resolveTranscriptSourceHash(input: TranscriptInput): string {
  const contentHash = computeTranscriptFingerprint(input);
  if (input.sourceHash && input.sourceHash !== contentHash) {
    return hashFnv1aSync(`${contentHash}|caller=${input.sourceHash}`);
  }
  return contentHash;
}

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
    case 'ttml':
      return parseTtml(typeof payload === 'string' ? payload : '');
    case 'raw-cues': {
      const cues = Array.isArray(payload) ? (payload as RawCue[]) : [];
      const nonEmptyCues = cues.filter((c) => c && c.text.trim().length > 0);
      const allHaveWords =
        nonEmptyCues.length > 0 && nonEmptyCues.every((c) => c.words && c.words.length > 0);
      const words = allHaveWords ? nonEmptyCues.flatMap((c) => c.words ?? []) : [];
      return {
        words,
        cues,
        hasWordTimestamps: allHaveWords,
        timingPrecision: allHaveWords ? 'word' : 'cue',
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
  const words = parsed.hasWordTimestamps ? parsed.words : undefined;
  const sourceHash = computeTranscriptFingerprint({
    origin: params.origin,
    language: params.language,
    timingPrecision: parsed.timingPrecision,
    cues: parsed.cues,
    words,
  });

  return {
    videoKey: params.videoKey,
    language: params.language,
    origin: params.origin,
    timingPrecision: parsed.timingPrecision,
    durationMs: params.durationMs,
    sourceHash,
    words,
    cues: parsed.cues,
    isStreaming: params.isStreaming ?? false,
    title: params.title,
    description: params.description,
  };
}
