// YouTube timedtext json3 / srv3 解析器（零 DOM 依赖）
// 处理 tStartMs / dDurationMs / segs / tOffsetMs / aAppend 滚动行与 acAsrConf 置信度

import type { RawCue, TimingPrecision, WordToken } from '../../shared/types';
import { isTightSyntaxWordPair } from '../segmentation/syntax-guard';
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
const CJK_TEST_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]/;
const ALPHA_NUM_COUNT_RE = /[A-Za-z0-9]/g;
const STAGE_TAG_KEYWORDS =
  '拍手喝采|拍手|音楽|BGM|笑い|笑|歓声|歌声|無音|ため息|咳|applause|music|laughter|cheering|singing|silence|instrumental|intro|outro|sigh|cough|sfx';
const INLINE_STAGE_TAG_RE = new RegExp(
  `(?:\\[\\s*(?:${STAGE_TAG_KEYWORDS})(?:[^\\]\\r\\n]{0,16})?\\]|\\(\\s*(?:${STAGE_TAG_KEYWORDS})(?:[^)\\r\\n]{0,16})?\\)|【\\s*(?:${STAGE_TAG_KEYWORDS})(?:[^】\\r\\n]{0,16})?】|[♪♫♬♩]+)`,
  'giu',
);
const CJK_SUSTAINED_CADENCE_MS = 420;
const LATIN_SUSTAINED_CADENCE_MS = 620;
const MAX_LOCAL_CADENCE_STEP_MS = 2600;
const MAX_SUSTAINED_TOKEN_MS = 1650;
const MAX_TAIL_SUSTAIN_MS = 1500;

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

function countCadenceUnits(text: string): number {
  const cjkMatches = text.match(CJK_COUNT_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  if (cjkCount > 0) return cjkCount;
  const alphaMatches = text.match(ALPHA_NUM_COUNT_RE);
  const alphaCount = alphaMatches ? alphaMatches.length : 0;
  return Math.max(1, Math.round(alphaCount / 5));
}

function stripStageNoiseTags(text: string): string {
  return text.replace(INLINE_STAGE_TAG_RE, ' ');
}

interface InternalWord extends WordToken {
  eventId: number;
  seqOrder: number;
  eventTokenCount: number;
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

function findNextHardReset(hardResets: ReadonlyArray<number>, afterMs: number): number {
  let lo = 0;
  let hi = hardResets.length - 1;
  let ans = Number.POSITIVE_INFINITY;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (hardResets[mid] > afterMs) {
      ans = hardResets[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function finalizeEvents(events: ReadonlyArray<YoutubeJson3Event>): ParsedSubtitleResult {
  const internalWords: InternalWord[] = [];
  const rawCues: RawCue[] = [];
  let explicitOffsetCount = 0;
  let totalSegCount = 0;

  // 收集 YouTube rolling ASR 的硬清屏事件（aAppend: 1 + 空换行，真实 protobuf 常省略 dDurationMs=0）
  // 以及纯舞台噪音事件（[音楽]/[拍手]/♪）作为真实乐句停顿边界
  const hardResetTimesMs: number[] = [];
  for (let ei = 0; ei < events.length; ei++) {
    const ev = events[ei];
    if (!ev || typeof ev.tStartMs !== 'number' || !Number.isFinite(ev.tStartMs)) continue;
    const joinedRaw = Array.isArray(ev.segs)
      ? ev.segs.map((s) => (typeof s?.utf8 === 'string' ? s.utf8 : '')).join('')
      : '';
    const isOmittedOrZeroDur =
      ev.dDurationMs === undefined ||
      (typeof ev.dDurationMs === 'number' && Number.isFinite(ev.dDurationMs) && ev.dDurationMs <= 20);
    const isAppendReset = ev.aAppend === 1 && isPureNoiseOrEmpty(joinedRaw) && isOmittedOrZeroDur;
    const isPureStageBreak =
      !isPureNoiseOrEmpty(joinedRaw) &&
      isPureNoiseOrEmpty(stripStageNoiseTags(decodeHtmlEntities(joinedRaw)));
    if (isAppendReset || isPureStageBreak) {
      hardResetTimesMs.push(Math.max(0, Math.round(ev.tStartMs)));
    }
  }
  hardResetTimesMs.sort((a, b) => a - b);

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
    const nextResetMs = findNextHardReset(hardResetTimesMs, startMs);
    const eventEndMs = Math.max(startMs + MIN_WORD_MS, Math.min(startMs + durationMs, nextResetMs));

    const eventWords: InternalWord[] = [];
    let lastOffset = 0;
    let eventHasOffset = false;

    for (let si = 0; si < ev.segs.length; si++) {
      const seg = ev.segs[si];
      if (!seg || typeof seg.utf8 !== 'string') continue;

      const rawUtf8 = decodeHtmlEntities(seg.utf8).replace(/\r?\n/g, ' ');
      if (isPureNoiseOrEmpty(rawUtf8)) continue;

      const strippedStage = stripStageNoiseTags(rawUtf8);
      if (isPureNoiseOrEmpty(strippedStage)) continue;

      const hasLeadingSpace = /^\s/.test(rawUtf8);
      const cleaned = strippedStage.replace(/\s+/g, ' ').trim();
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
        eventId: ei,
        seqOrder: internalWords.length + eventWords.length,
        eventTokenCount: 0,
        eventEndMs,
        hasExplicitOffset: hasExplicitOffset && (si === 0 || offsetMs > 0),
        ...(confidence !== undefined ? { confidence } : {}),
      };
      eventWords.push(item);
    }

    if (eventWords.length === 0) continue;
    for (const item of eventWords) {
      item.eventTokenCount = eventWords.length;
      internalWords.push(item);
    }

    const cueText = stripStageNoiseTags(sanitizeSubtitleText(joinedRaw)).replace(/\s+/g, ' ').trim();
    if (!cueText) continue;

    rawCues.push({
      id: `yt-${rawCues.length}-${startMs}`,
      startMs,
      endMs: eventEndMs,
      text: cueText,
      ...(eventHasOffset ? { words: eventWords } : {}),
    });
  }

  // 判定是否具备真实的词级时间戳（ASR json3 的核心特征）
  const hasWordTimestamps =
    explicitOffsetCount >= 2 || (totalSegCount > 0 && explicitOffsetCount / totalSegCount >= 0.2);

  // 对词级时间戳做局部语速/拖音自适应收敛（常规演讲保持紧凑停顿，歌唱长音不断裂不早灭，零负间隙重叠）
  const words: WordToken[] = [];
  if (hasWordTimestamps && internalWords.length > 0) {
    internalWords.sort((a, b) => a.startMs - b.startMs || a.seqOrder - b.seqOrder);
    const n = internalWords.length;

    // 拆分同一起始时刻的并发词（如 YouTube ASR 省略连续 seg 的 tOffsetMs 或跨事件边界碰撞），确保 startMs 严格递增
    let runStart = 0;
    while (runStart < n) {
      const t0 = internalWords[runStart].startMs;
      let runEnd = runStart;
      while (runEnd + 1 < n && internalWords[runEnd + 1].startMs === t0) {
        runEnd++;
      }
      if (runEnd > runStart) {
        const count = runEnd - runStart + 1;
        const nextDistinctStart =
          runEnd + 1 < n ? internalWords[runEnd + 1].startMs : internalWords[runEnd].eventEndMs;
        let totalEstDur = 0;
        let totalUnits = 0;
        const unitWeights = new Array<number>(count);
        for (let k = 0; k < count; k++) {
          const w = internalWords[runStart + k];
          totalEstDur += estimateSpokenTokenDurationMs(w.text);
          const u = Math.max(1, countCadenceUnits(w.text));
          unitWeights[k] = u;
          totalUnits += u;
        }
        const availSpan = Math.max(0, Math.min(nextDistinctStart - t0, totalEstDur));
        if (availSpan >= count * 15) {
          let accUnits = 0;
          let prevStart = t0;
          for (let k = 0; k < count; k++) {
            const targetStart =
              k === 0
                ? t0
                : Math.min(
                    nextDistinctStart - (count - k) * 10,
                    Math.max(prevStart + 15, Math.round(t0 + (availSpan * accUnits) / totalUnits)),
                  );
            internalWords[runStart + k].startMs = targetStart;
            prevStart = targetStart;
            accUnits += unitWeights[k];
          }
        } else if (nextDistinctStart > t0) {
          const step = Math.max(1, Math.floor((nextDistinctStart - t0) / count));
          for (let k = 1; k < count; k++) {
            internalWords[runStart + k].startMs = Math.min(
              nextDistinctStart - 1,
              t0 + step * k,
            );
          }
        }
      }
      runStart = runEnd + 1;
    }

    const unitStepMs = new Float64Array(n);
    const crossesHardReset = new Uint8Array(n);

    for (let i = 0; i < n; i++) {
      const curr = internalWords[i];
      const next = internalWords[i + 1];
      if (!next) {
        unitStepMs[i] = -1;
        crossesHardReset[i] = 1;
        continue;
      }
      const nextReset = findNextHardReset(hardResetTimesMs, curr.startMs);
      const hitReset = nextReset <= next.startMs;
      crossesHardReset[i] = hitReset ? 1 : 0;
      const rawStep = next.startMs - curr.startMs;
      if (!hitReset && rawStep > 0 && rawStep < MAX_LOCAL_CADENCE_STEP_MS) {
        unitStepMs[i] = rawStep / countCadenceUnits(curr.text);
      } else {
        unitStepMs[i] = -1;
      }
    }

    for (let i = 0; i < n; i++) {
      const curr = internalWords[i];
      const next = internalWords[i + 1];
      const spokenDurMs = estimateSpokenTokenDurationMs(curr.text);
      // 局部节奏滑窗严禁跨越 d=0 硬清屏边界，且按有效正步长数采集（前 5 / 后 4）并区分 CJK 与拉丁语速基线
      const localSteps: number[] = [];
      let backCount = 0;
      for (let k = i; k >= 0 && backCount < 5; k--) {
        if (k < i && crossesHardReset[k] === 1) break;
        if (unitStepMs[k] > 0) {
          localSteps.push(unitStepMs[k]);
          backCount++;
        }
      }
      let fwdCount = 0;
      for (let k = i + 1; k < n && fwdCount < 4; k++) {
        if (crossesHardReset[k - 1] === 1) break;
        if (unitStepMs[k] > 0) {
          localSteps.push(unitStepMs[k]);
          fwdCount++;
        }
      }
      const localMedianUnitStep = medianOf(localSteps);
      const cadenceThreshold = CJK_TEST_RE.test(curr.text)
        ? CJK_SUSTAINED_CADENCE_MS
        : LATIN_SUSTAINED_CADENCE_MS;
      const isSustainedCadence = localMedianUnitStep >= cadenceThreshold;

      let targetDurMs = spokenDurMs;
      if (isSustainedCadence) {
        const units = countCadenceUnits(curr.text);
        const rawStep = next ? next.startMs - curr.startMs : Number.POSITIVE_INFINITY;
        const sameEvent = next !== undefined && next.eventId === curr.eventId;
        const hitReset = crossesHardReset[i] === 1;

        if (!hitReset && next && (sameEvent || rawStep < 1700) && rawStep <= Math.max(2200, localMedianUnitStep * units * 2.4)) {
          const sustained = Math.min(
            MAX_SUSTAINED_TOKEN_MS,
            Math.max(spokenDurMs, Math.round(units * localMedianUnitStep * 0.92)),
          );
          targetDurMs = Math.min(sustained, Math.max(MIN_WORD_MS, rawStep - 40));
        } else if (curr.eventTokenCount === 1 && !hitReset && next && rawStep >= 1700) {
          // 孤立短呼喊（如前奏单字口号）后接 >= 1.7s 停顿时不向右拖尾，保留真实乐句间隙
          targetDurMs = Math.min(560, spokenDurMs + 300);
        } else if (hitReset || rawStep >= 2200) {
          // 乐句尾音长拖音（前接连贯唱段、后接清屏或长间奏）按局部歌唱节奏自然延展至窗口结束
          const tailCap = curr.eventTokenCount === 1 ? 750 : MAX_TAIL_SUSTAIN_MS;
          targetDurMs = Math.min(
            tailCap,
            Math.max(spokenDurMs, Math.round(units * localMedianUnitStep * 0.95)),
          );
        } else {
          targetDurMs = Math.min(950, Math.max(spokenDurMs, Math.round(units * localMedianUnitStep * 0.8)));
        }
      } else if (
        CJK_TEST_RE.test(curr.text) &&
        crossesHardReset[i] === 0 &&
        next &&
        next.eventId === curr.eventId &&
        isTightSyntaxWordPair(curr.text, next.text, undefined, true, 0)
      ) {
        // 同一 json3 乐句事件内的语法紧耦合拖音（如「別～～の」「優しくし～～て」），避免被 220ms 口语上限截断制造虚假句中空隙；
        // 同时绝不跨独立实词（如「足 | 一緒」「なの | キス」）向右拉伸，完整保留真实换气停顿
        const rawStep = next.startMs - curr.startMs;
        if (rawStep >= 650 && rawStep <= 1650) {
          targetDurMs = Math.min(
            MAX_SUSTAINED_TOKEN_MS,
            Math.max(spokenDurMs, Math.round(rawStep * 0.88)),
          );
        }
      }

      let endMs = Math.min(curr.eventEndMs, curr.startMs + targetDurMs);
      if (next && next.startMs >= curr.startMs) {
        const step = next.startMs - curr.startMs;
        const margin = (isSustainedCadence || targetDurMs > spokenDurMs) && step > 200 ? 40 : 0;
        endMs = Math.min(endMs, Math.max(curr.startMs, next.startMs - margin));
      }
      const minFloor =
        next && next.startMs >= curr.startMs
          ? Math.min(MIN_WORD_MS, Math.max(0, next.startMs - curr.startMs))
          : MIN_WORD_MS;
      if (endMs < curr.startMs + minFloor) {
        endMs = curr.startMs + minFloor;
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
