// ============================================================
// SubFlow AI 字幕 v1.0 — AI 视频导读与防幻觉章节生成器
// 铁律：所有章节时间戳强制由返回 cueId 反查真实 cue.startMs，绝不信任 LLM 自造时间戳！
// 无 LLM Key 或请求异常时自动降级至基于停顿/话题转折词/信息密度的规则式提炼。
// ============================================================

import { TARGET_LANGUAGES } from '../../shared/constants';
import type {
  LlmProvider,
  LlmUsage,
  RawCue,
  SegmentedCue,
  SubtitleCue,
  VideoChapter,
  VideoSummary,
} from '../../shared/types';
import { stripReasoningBlocks } from '../utils/text';
import { extractGlossaryCandidates } from './auto-glossary';

export type SummarizerCueInput = Pick<RawCue | SegmentedCue, 'id' | 'startMs' | 'endMs' | 'text'> & {
  translation?: string;
};

export interface GenerateVideoSummaryOptions {
  videoKey: string;
  title?: string;
  targetLang?: string;
  llmProvider?: LlmProvider;
  model?: string;
  supportsJsonMode?: boolean;
  maxOutlineLines?: number;
  onUsage?: (usage: LlmUsage) => void;
  signal?: AbortSignal;
}

const TRANSITION_RE =
  /^(?:first|second|third|next|now|then|finally|lastly|in conclusion|to summarize|moving on|on the other hand|let's look at|let us|another key|step \d+|part \d+|首先|其次|第一|第二|第三|接下来|下面|然后|另外|此外|最后|总结|总的来说|换句话说)\b/i;

export function formatMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ABORTED') {
    return true;
  }
  return false;
}

function describeTargetLang(code: string): string {
  const found = TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === code.toLowerCase());
  return found ? `${found.nativeLabel} (${found.code})` : code;
}

/**
 * 将长视频字幕压缩为带 `[#cueId mm:ss]` 锚点的紧凑大纲输入
 */
export function buildAnchoredTranscriptOutline(
  cues: ReadonlyArray<SummarizerCueInput>,
  maxLines = 160,
): string {
  const nonEmpty = cues.filter((c) => c.text.trim().length > 0);
  if (nonEmpty.length === 0) return '';

  let selected: SummarizerCueInput[];
  if (nonEmpty.length <= maxLines) {
    selected = nonEmpty;
  } else {
    // 保留首尾、长停顿/转折句 + 均匀抽样，确保所有时间段都有真实 cueId 锚点
    const pickedIndices = new Set<number>([0, nonEmpty.length - 1]);
    for (let i = 1; i < nonEmpty.length; i++) {
      const gap = nonEmpty[i].startMs - nonEmpty[i - 1].endMs;
      if (gap >= 1500 || TRANSITION_RE.test(nonEmpty[i].text.trim())) {
        pickedIndices.add(i);
        if (pickedIndices.size >= Math.floor(maxLines * 0.65)) break;
      }
    }
    const step = nonEmpty.length / maxLines;
    for (let k = 0; k < maxLines && pickedIndices.size < maxLines; k++) {
      pickedIndices.add(Math.min(nonEmpty.length - 1, Math.floor(k * step)));
    }
    selected = [...pickedIndices]
      .sort((a, b) => a - b)
      .slice(0, maxLines)
      .map((idx) => nonEmpty[idx]);
  }

  return selected
    .map((cue) => `[#${cue.id} ${formatMmSs(cue.startMs)}] ${cue.text.replace(/\s+/g, ' ').trim()}`)
    .join('\n');
}

function summarizeLineTitle(cue: SummarizerCueInput, preferTranslation: boolean): string {
  const source =
    preferTranslation && cue.translation?.trim() ? cue.translation.trim() : cue.text.trim();
  const cleaned = source
    .replace(/^[#*\-\s]+/, '')
    .replace(/[.!?。！？；;,，]+$/g, '')
    .trim();
  if (cleaned.length <= 28) return cleaned || '章节要点';
  // 按标点或词边界优雅截断
  const clause = cleaned.split(/[,，;；:：—–]/)[0]?.trim() ?? '';
  if (clause.length >= 6 && clause.length <= 28) return clause;
  return `${cleaned.slice(0, 26).trim()}…`;
}

/**
 * 零 LLM 规则式导读与章节提炼（基于声学停顿、话题转折词与高信息密度句）
 */
export function buildRuleBasedVideoSummary(
  cues: ReadonlyArray<SummarizerCueInput>,
  options: { videoKey: string; title?: string; targetLang?: string },
): VideoSummary {
  const valid = cues.filter((c) => c.text.trim().length > 0);
  const now = Date.now();
  if (valid.length === 0) {
    return {
      videoKey: options.videoKey,
      tldr: options.title ? [options.title] : [],
      chapters: [],
      keywords: [],
      model: 'rule-outline-v1',
      generatedBy: 'rule',
      createdAt: now,
    };
  }

  const preferZh = (options.targetLang ?? 'zh-CN').toLowerCase().startsWith('zh');
  const totalDurationMs = Math.max(1, valid[valid.length - 1].endMs - valid[0].startMs);
  const targetChapterCount = Math.min(8, Math.max(1, Math.ceil(valid.length / 3)));
  const minIndexStep = Math.max(1, Math.floor(valid.length / (targetChapterCount + 1)));
  const minTimeStepMs = valid.length <= 8 ? 2500 : Math.max(8000, Math.floor(totalDurationMs / 10));

  // 为每条字幕打章节起点候选分
  const candidateScores: Array<{ idx: number; score: number }> = [];
  for (let i = 1; i < valid.length; i++) {
    const prev = valid[i - 1];
    const curr = valid[i];
    const gap = Math.max(0, curr.startMs - prev.endMs);
    let score = 0;
    if (gap >= 2000) score += 4.0;
    else if (gap >= 1000) score += 2.4;
    else if (gap >= 500) score += 1.0;

    if (TRANSITION_RE.test(curr.text.trim())) {
      score += 3.2;
    }
    if (/[.!?。！？]$/.test(prev.text.trim())) {
      score += 1.1;
    }
    score += Math.min(1.5, curr.text.trim().length / 40);
    candidateScores.push({ idx: i, score });
  }

  candidateScores.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const chosenIndices: number[] = [0];
  for (const cand of candidateScores) {
    if (chosenIndices.length >= targetChapterCount) break;
    const candCue = valid[cand.idx];
    const tooClose = chosenIndices.some((pickedIdx) => {
      const pickedCue = valid[pickedIdx];
      return (
        Math.abs(cand.idx - pickedIdx) < minIndexStep ||
        Math.abs(candCue.startMs - pickedCue.startMs) < minTimeStepMs
      );
    });
    if (!tooClose) {
      chosenIndices.push(cand.idx);
    }
  }
  chosenIndices.sort((a, b) => a - b);

  const chapters: VideoChapter[] = chosenIndices.map((cueIdx, chapIdx) => {
    const anchor = valid[cueIdx];
    const nextAnchorIdx = chosenIndices[chapIdx + 1] ?? valid.length;
    const sectionSlice = valid.slice(cueIdx, Math.min(cueIdx + 3, nextAnchorIdx));
    const summaryText = sectionSlice
      .map((c) => (preferZh && c.translation?.trim() ? c.translation.trim() : c.text.trim()))
      .join(' ')
      .slice(0, 120);

    return {
      id: `ch-${chapIdx + 1}`,
      title: summarizeLineTitle(anchor, preferZh),
      startMs: anchor.startMs,
      cueId: anchor.id,
      summary: summaryText,
    };
  });

  // 提取关键词（复用确定性术语挖掘 + 词频兜底）
  const glossaryCandidates = extractGlossaryCandidates(valid, {
    title: options.title,
    maxEntries: 8,
  });
  const keywords = glossaryCandidates.map((g) => g.source);
  if (keywords.length < 4) {
    const freq = new Map<string, number>();
    for (const c of valid) {
      const words = c.text.toLowerCase().match(/[a-z]{4,}|[\u4e00-\u9fff]{2,4}/g) ?? [];
      for (const w of words) {
        freq.set(w, (freq.get(w) ?? 0) + 1);
      }
    }
    const extra = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([w]) => w)
      .filter((w) => !keywords.some((k) => k.toLowerCase() === w.toLowerCase()));
    keywords.push(...extra.slice(0, 6 - keywords.length));
  }

  // 选取信息密度最高的 3-4 句作为 TL;DR
  const keywordSet = new Set(keywords.map((k) => k.toLowerCase()));
  const sentenceRanked = valid.map((cue, idx) => {
    const textLower = cue.text.toLowerCase();
    let hit = 0;
    for (const kw of keywordSet) {
      if (textLower.includes(kw)) hit += 1.5;
    }
    const lenScore = Math.min(2.0, cue.text.trim().length / 35);
    const posBonus = idx === 0 || idx === valid.length - 1 ? 0.8 : 0;
    return { idx, cue, score: hit + lenScore + posBonus };
  });
  sentenceRanked.sort((a, b) => b.score - a.score);

  const tldrIndices = sentenceRanked
    .slice(0, Math.min(4, valid.length))
    .map((s) => s.idx)
    .sort((a, b) => a - b);

  const tldr = tldrIndices.map((idx) => {
    const c = valid[idx];
    return preferZh && c.translation?.trim() ? c.translation.trim() : c.text.trim();
  });

  return {
    videoKey: options.videoKey,
    tldr,
    chapters,
    keywords: keywords.slice(0, 8),
    model: 'rule-outline-v1',
    generatedBy: 'rule',
    createdAt: now,
  };
}

function extractJsonObjectText(raw: string): string {
  const trimmed = stripReasoningBlocks(raw);
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence) return fence[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1);
  }
  return trimmed;
}

function normalizeAnchorCueId(rawId: unknown): string {
  if (typeof rawId !== 'string') return '';
  return rawId
    .trim()
    .replace(/^\[#?/, '')
    .replace(/\]$/, '')
    .replace(/^#/, '')
    .trim();
}

/**
 * 生成 AI 视频导读与时间轴锚定章节
 * 铁律：返回的所有 VideoChapter.startMs 均严格通过 cueId 反查输入 cues 得出！
 */
export async function generateVideoSummary(
  cues: ReadonlyArray<SummarizerCueInput | SubtitleCue>,
  options: GenerateVideoSummaryOptions,
): Promise<VideoSummary> {
  const valid = cues.filter((c) => c && c.text.trim().length > 0);
  if (valid.length === 0 || !options.llmProvider) {
    return buildRuleBasedVideoSummary(valid, options);
  }

  const cueById = new Map<string, SummarizerCueInput>();
  for (const cue of valid) {
    cueById.set(cue.id, cue);
  }

  const targetLang = options.targetLang ?? 'zh-CN';
  const outline = buildAnchoredTranscriptOutline(valid, options.maxOutlineLines ?? 160);

  const systemPrompt = [
    '[TASK: VIDEO_SUMMARY_AND_CHAPTERS]',
    `You are an expert video lecture analyst writing structured study insights in ${describeTargetLang(targetLang)}.`,
    'Input lines have anchor IDs in the format `[#cueId mm:ss] transcript`.',
    'STRICT ANCHORING RULE: Every chapter MUST reference an exact `cueId` from the input anchors (without the leading `#`). Do NOT invent cueIds or timestamps.',
    'Output ONLY a valid JSON object with shape:',
    '{"tldr": ["key takeaway 1", "key takeaway 2"], "chapters": [{"cueId": "exact-cue-id", "title": "Chapter Title", "summary": "1-sentence summary"}], "keywords": ["kw1", "kw2"]}',
  ].join('\n');

  const userPrompt = [
    ...(options.title ? [`VIDEO_TITLE: ${options.title}`] : []),
    `ANCHORED_TRANSCRIPT:\n${outline}`,
  ].join('\n\n');

  try {
    const response = await options.llmProvider.complete({
      model: options.model,
      messages: [
        { role: 'system', content: systemPrompt, cacheable: true },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.2,
      jsonMode: options.supportsJsonMode ?? true,
      signal: options.signal,
    });

    if (response.usage) {
      options.onUsage?.(response.usage);
    }

    const parsed = JSON.parse(extractJsonObjectText(response.text)) as {
      tldr?: unknown;
      chapters?: unknown;
      keywords?: unknown;
    };

    const rawChapters = Array.isArray(parsed.chapters) ? parsed.chapters : [];
    const verifiedChapters: VideoChapter[] = [];
    const usedCueIds = new Set<string>();

    for (const item of rawChapters) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const cueId = normalizeAnchorCueId(rec.cueId ?? rec.anchorId ?? rec.id);
      if (!cueId || usedCueIds.has(cueId)) continue;

      const realCue = cueById.get(cueId);
      if (!realCue) {
        // 丢弃 LLM 幻觉出的不存在 cueId，绝不使用 LLM 自造的 startMs
        continue;
      }

      const title =
        typeof rec.title === 'string' && rec.title.trim()
          ? rec.title.trim()
          : summarizeLineTitle(realCue, targetLang.toLowerCase().startsWith('zh'));
      const summary =
        typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim() : undefined;

      usedCueIds.add(cueId);
      verifiedChapters.push({
        id: `ch-${verifiedChapters.length + 1}`,
        title,
        // 强制锚定真实 cue.startMs！
        startMs: realCue.startMs,
        cueId: realCue.id,
        ...(summary ? { summary } : {}),
      });
    }

    // 按真实时间轴单调排序并重新编号
    verifiedChapters.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < verifiedChapters.length; i++) {
      verifiedChapters[i].id = `ch-${i + 1}`;
    }

    // 若 LLM 返回的全部 cueId 皆无效，降级到规则式章节确保 100% 真实锚定
    if (verifiedChapters.length === 0) {
      return buildRuleBasedVideoSummary(valid, options);
    }

    const tldr = Array.isArray(parsed.tldr)
      ? parsed.tldr
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : [];
    const keywords = Array.isArray(parsed.keywords)
      ? parsed.keywords
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : [];

    const fallbackRule =
      tldr.length === 0 || keywords.length === 0
        ? buildRuleBasedVideoSummary(valid, options)
        : null;

    return {
      videoKey: options.videoKey,
      tldr: tldr.length > 0 ? tldr : (fallbackRule?.tldr ?? []),
      chapters: verifiedChapters,
      keywords: keywords.length > 0 ? keywords : (fallbackRule?.keywords ?? []),
      model: (options.model ?? options.llmProvider.name).trim() || 'llm',
      generatedBy: 'llm',
      createdAt: Date.now(),
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    return buildRuleBasedVideoSummary(valid, options);
  }
}
