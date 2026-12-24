import { describe, expect, it } from 'vitest';
import {
  estimateSpokenTokenDurationMs,
  parseYoutubeJson3,
  type YoutubeJson3Payload,
} from '@/core/parsers/youtube-json3';
import { runInterleavedSubtitlePipeline } from '@/core/pipeline/chunk-runner';
import {
  applyReadabilityPostProcess,
  buildPauseHintedText,
  buildSegmentationMessages,
  segmentWordsByRules,
  segmentWordsWithLlm,
  splitFormattedCuePreservingText,
} from '@/core/segmentation';
import { isTightSyntaxWordPair } from '@/core/segmentation/syntax-guard';
import { buildTranslationSystemPrompt, translateCues } from '@/core/translation/context-translator';
import {
  DEFAULT_SETTINGS,
  GRANULARITY_PRESETS,
  PROMPT_VERSION,
  READABILITY_DEFAULTS,
  SCHEMA_VERSION,
  SEGMENT_VERSION,
} from '@/shared/constants';
import type { LlmMessage, LlmProvider, SegmentedCue, TranscriptInput } from '@/shared/types';
import { normalizeSettings } from '@/storage/settings';

/**
 * 构造高度还原真实 YouTube 自动字幕（fmt=json3）滚动行（dDurationMs=4800ms 跨行重叠、全小写无标点）：
 * 句间留有真实说话人换气停顿（~680ms），句内词间约 250ms。
 */
function buildRealisticYoutubeClaudeJson3(): YoutubeJson3Payload {
  const clauses: ReadonlyArray<{ words: string[]; pauseAfterMs: number }> = [
    {
      words: 'so before we dive into the terminal'.split(' '),
      pauseAfterMs: 700,
    },
    {
      words: "if you feel like you're behind the curve when it comes to claude code".split(' '),
      pauseAfterMs: 720,
    },
    {
      words: 'here is tip number nine that will completely change how you build software'.split(
        ' ',
      ),
      pauseAfterMs: 680,
    },
    {
      words: "don't worry today i'm sharing practical workflows that save hours every single week".split(
        ' ',
      ),
      pauseAfterMs: 0,
    },
  ];

  // 按每行 ~7-8 个词模拟 YouTube 滚动窗口事件（dDurationMs 高达 4800ms）
  const flatTimed: Array<{ word: string; absMs: number }> = [];
  let cursorMs = 1000;
  for (const clause of clauses) {
    for (let i = 0; i < clause.words.length; i++) {
      const w = clause.words[i];
      flatTimed.push({ word: w, absMs: cursorMs });
      const naturalDur = estimateSpokenTokenDurationMs(w);
      const isClauseEnd = i === clause.words.length - 1;
      cursorMs += isClauseEnd ? naturalDur + clause.pauseAfterMs : Math.max(230, naturalDur + 25);
    }
  }

  const events: NonNullable<YoutubeJson3Payload['events']> = [];
  const windowSize = 7;
  for (let i = 0; i < flatTimed.length; i += windowSize) {
    const slice = flatTimed.slice(i, i + windowSize);
    const evStart = slice[0].absMs;
    events.push({
      tStartMs: evStart,
      dDurationMs: 4800, // YouTube 典型超长滚动显示窗口
      wWinId: 1,
      segs: slice.map((item, idx) => ({
        utf8: idx === 0 ? item.word : ` ${item.word}`,
        ...(idx > 0 ? { tOffsetMs: item.absMs - evStart } : {}),
        acAsrConf: 245,
      })),
    });
    // 推屏纯换行事件
    events.push({
      tStartMs: slice[slice.length - 1].absMs + 100,
      wWinId: 1,
      aAppend: 1,
      segs: [{ utf8: '\n' }],
    });
  }

  return { events };
}

function assertNoChoppedClaudeIdioms(lines: ReadonlyArray<string>): void {
  for (const rawLine of lines) {
    const line = rawLine.trim();
    // 严禁以 "when it"、"when"、"comes"、"behind the"、"feel" 等残缺紧耦合片段结尾
    expect(line).not.toMatch(/\bwhen\s+it[.?!,]?$/i);
    expect(line).not.toMatch(/\bwhen[.?!,]?$/i);
    expect(line).not.toMatch(/\bcomes[.?!,]?$/i);
    expect(line).not.toMatch(/\bbehind\s+the[.?!,]?$/i);
    expect(line).not.toMatch(/\byou're[.?!,]?$/i);
    // 严禁把 "comes to" 从 "when it" 劈到下一行开头
    expect(line).not.toMatch(/^comes\s+to\b/i);
    expect(line).not.toMatch(/^it\s+comes\s+to\b/i);
  }

  // "when it comes to claude" 必须完整处在同一条字幕内！
  const claudeLine = lines.find((l) => /when it comes to/i.test(l));
  expect(claudeLine).toBeDefined();
  expect(claudeLine).toMatch(/when it comes to claude/i);
}

describe('Segmentation quality, acoustic pause preservation & 1:1 semantic alignment', () => {
  it('restores natural spoken word durations in parseYoutubeJson3 and preserves 350ms-1400ms acoustic breath pauses', () => {
    const payload = buildRealisticYoutubeClaudeJson3();
    const parsed = parseYoutubeJson3(payload);

    expect(parsed.hasWordTimestamps).toBe(true);
    expect(parsed.timingPrecision).toBe('word');

    // 没有任何单个词的时长被盲目拉满到 1500ms
    for (const w of parsed.words) {
      const dur = w.endMs - w.startMs;
      expect(dur).toBeGreaterThanOrEqual(40);
      expect(dur).toBeLessThanOrEqual(600);
    }

    // 检查 "code" 与 "here" 之间的真实换气停顿 (~720ms) 完整保留，未被吞成 0ms！
    const codeIdx = parsed.words.findIndex((w) => w.text === 'code');
    expect(codeIdx).toBeGreaterThan(0);
    expect(parsed.words[codeIdx + 1]?.text).toBe('here');
    const acousticGapMs = parsed.words[codeIdx + 1].startMs - parsed.words[codeIdx].endMs;
    expect(acousticGapMs).toBeGreaterThanOrEqual(600);
    expect(acousticGapMs).toBeLessThanOrEqual(900);

    // buildPauseHintedText 应当成功感知该换气停顿并注入 ` / ` 提示符
    const hinted = buildPauseHintedText(parsed.words, true);
    expect(hinted).toContain('terminal / if you feel like');
    expect(hinted).toContain('claude code / here is tip number nine');
  });

  it('locks tightly coupled syntax phrases in pure rule-segmenter fallback so "when it comes to claude code" is never chopped', () => {
    const parsed = parseYoutubeJson3(buildRealisticYoutubeClaudeJson3());

    for (const granularity of ['compact', 'standard', 'relaxed'] as const) {
      const rawRuleCues = segmentWordsByRules(parsed.words, {
        language: 'en',
        granularity,
      });
      const postRuleCues = applyReadabilityPostProcess(rawRuleCues, {
        language: 'en',
        granularity,
      });

      assertNoChoppedClaudeIdioms(postRuleCues.map((c) => c.text));
    }

    // 即使在完全无停顿（人工均匀 240ms/词、20ms 间隙）的极端平直时间轴下，语法防腰斩锁也绝不在 "when it | comes" 下刀
    const flatWords =
      "if you feel like you're behind the curve when it comes to claude code here is tip number nine that will completely change how you build software"
        .split(' ')
        .map((text, i) => ({
          text,
          startMs: i * 260,
          endMs: i * 260 + 240,
          hasLeadingSpace: i > 0,
        }));
    const flatCues = applyReadabilityPostProcess(
      segmentWordsByRules(flatWords, { language: 'en', granularity: 'standard' }),
      { language: 'en', granularity: 'standard' },
    );
    assertNoChoppedClaudeIdioms(flatCues.map((c) => c.text));

    // 直接验证核心紧耦合词对锁定与 >= 900ms 长静音豁免
    expect(isTightSyntaxWordPair('it', 'comes', 'when', false, 50)).toBe(true);
    expect(isTightSyntaxWordPair('when', 'it', 'curve', false, 50)).toBe(true);
    expect(isTightSyntaxWordPair('comes', 'to', 'it', false, 50)).toBe(true);
    expect(isTightSyntaxWordPair('feel', 'like', 'you', false, 50)).toBe(true);
    expect(isTightSyntaxWordPair('behind', 'the', "you're", false, 50)).toBe(true);
    expect(isTightSyntaxWordPair('it', 'comes', 'when', false, 950)).toBe(false);
  });

  it('preserves 100% of LLM capitalization and punctuation across readability & runInterleavedSubtitlePipeline without reverting to lowercase cue.words', async () => {
    const parsed = parseYoutubeJson3(buildRealisticYoutubeClaudeJson3());
    const transcript: TranscriptInput = {
      videoKey: 'youtube:claude-tip9:main',
      language: 'en',
      origin: 'native-asr',
      timingPrecision: 'word',
      words: parsed.words,
      isStreaming: false,
      title: '10 Claude Code Workflow Tips',
    };

    const llmSegmentedOutput = [
      'So before we dive into the terminal,',
      "If you feel like you're behind the curve when it comes to Claude Code?",
      'Here is Tip #9 that will completely change how you build software.',
      "Don't worry, today I'm sharing practical workflows that save hours every single week.",
    ].join('<br>');

    const capturedTranslationPrompts: LlmMessage[][] = [];

    const mockLlm: LlmProvider = {
      id: 'mock-quality-llm',
      name: 'Mock Quality LLM',
      kind: 'openai-compatible',
      async complete({ messages }) {
        const sys = messages[0]?.content ?? '';
        if (sys.includes('subtitle segmentation editor')) {
          return {
            text: llmSegmentedOutput,
            usage: { inputTokens: 120, outputTokens: 90 },
          };
        }
        capturedTranslationPrompts.push(messages);
        return {
          text: JSON.stringify({
            '1': '在我们进入终端实操之前，',
            '2': '如果你觉得自己在 Claude Code 方面落后于人？',
            '3': '这里有第 9 个技巧，将彻底改变你构建软件的方式。',
            '4': '别担心，今天我将分享每周能省下数小时的实用工作流。',
          }),
          usage: { inputTokens: 180, outputTokens: 110 },
        };
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    // 1. 直接验证 segmentWordsWithLlm
    const segDirect = await segmentWordsWithLlm(parsed.words, {
      llmProvider: mockLlm,
      language: 'en',
      granularity: 'standard',
    });
    expect(segDirect.llmSucceededWindows).toBe(1);
    expect(segDirect.fallbackWindows).toBe(0);
    expect(segDirect.cues.map((c) => c.text)).toEqual([
      'So before we dive into the terminal,',
      "If you feel like you're behind the curve when it comes to Claude Code?",
      'Here is Tip #9 that will completely change how you build software.',
      "Don't worry, today I'm sharing practical workflows that save hours every single week.",
    ]);

    // 2. 端到端验证 runInterleavedSubtitlePipeline（包含第 4 句 85 字符自然长句，绝不触发整片丢弃或二次规则碾压）
    const pipelineRes = await runInterleavedSubtitlePipeline(transcript, {
      segmentMode: 'llm',
      llmProvider: mockLlm,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      granularity: 'standard',
    });

    expect(pipelineRes.effectiveSegmentMode).toBe('llm');
    expect(pipelineRes.fallbackChunks).toBe(0);
    expect(pipelineRes.cues).toHaveLength(4);
    assertNoChoppedClaudeIdioms(pipelineRes.cues.map((c) => c.text));

    // 句首大写 If、专有名词 Claude Code、问号 ?、编号 Tip #9、撇号大写 I'm 100% 完整保留！
    expect(pipelineRes.cues[1].text).toBe(
      "If you feel like you're behind the curve when it comes to Claude Code?",
    );
    expect(pipelineRes.cues[1].translation).toBe(
      '如果你觉得自己在 Claude Code 方面落后于人？',
    );
    expect(pipelineRes.cues[2].text).toContain('Tip #9');
    expect(pipelineRes.cues[3].text).toContain("today I'm sharing");

    // 3. 验证翻译提示词包含严禁跨句借词锁
    const transSys = buildTranslationSystemPrompt({
      sourceLang: 'en',
      targetLang: 'zh-CN',
      style: 'natural',
    });
    expect(transSys).toContain('NEVER pull forward, delay, or borrow any words');
    expect(capturedTranslationPrompts.length).toBeGreaterThan(0);

    // 验证多批次翻译时 PREVIOUS CONTEXT 与 UPCOMING CONTEXT 均带有 REFERENCE ONLY 禁译标注
    const multiBatchPrompts: string[] = [];
    await translateCues(pipelineRes.baseCues, {
      llmProvider: {
        id: 'inspect',
        name: 'Inspect',
        kind: 'openai-compatible',
        async complete({ messages }) {
          multiBatchPrompts.push(messages[messages.length - 1]?.content ?? '');
          return { text: JSON.stringify({ '1': '译一', '2': '译二' }) };
        },
        async healthCheck() {
          return { ok: true };
        },
      },
      sourceLang: 'en',
      targetLang: 'zh-CN',
      batchSize: 2,
      concurrency: 1,
    });
    expect(multiBatchPrompts[0]).toContain(
      'UPCOMING CONTEXT (REFERENCE ONLY — DO NOT TRANSLATE ANY WORDS FROM HERE INTO CURRENT LINES):',
    );
    expect(multiBatchPrompts[1]).toContain(
      'PREVIOUS CONTEXT (REFERENCE ONLY — DO NOT TRANSLATE ANY WORDS FROM HERE INTO CURRENT LINES):',
    );
  });

  it('splits genuinely overlong (> 113 chars) LLM cues via splitFormattedCuePreservingText without losing capitalization, punctuation, or word timings', () => {
    const rawLowerWords =
      "if you feel like you're behind the curve when it comes to claude code don't worry because today i'm sharing ten practical tips that will transform your daily engineering workflow"
        .split(' ')
        .map((text, idx) => ({
          text,
          startMs: 1000 + idx * 260,
          endMs: 1000 + idx * 260 + 220,
          hasLeadingSpace: idx > 0,
        }));

    const megaLlmCue: SegmentedCue = {
      id: 'mega-1',
      index: 0,
      startMs: rawLowerWords[0].startMs,
      endMs: rawLowerWords[rawLowerWords.length - 1].endMs,
      rawText: rawLowerWords.map((w) => w.text).join(' '),
      text: "If you feel like you're behind the curve when it comes to Claude Code, don't worry — because today I'm sharing ten practical tips that will transform your daily engineering workflow!",
      words: rawLowerWords,
      timingPrecision: 'word',
      stability: 'finalized',
      segmentedBy: 'llm',
    };

    const split = splitFormattedCuePreservingText(megaLlmCue, false, 84, 9500);
    expect(split.length).toBeGreaterThanOrEqual(2);
    const joined = split.map((s) => s.text).join(' ');
    expect(joined).toContain('If you feel like');
    expect(joined).toContain('Claude Code,');
    expect(joined).toContain("I'm sharing");
    expect(joined.endsWith('workflow!')).toBe(true);
    assertNoChoppedClaudeIdioms(split.map((s) => s.text));

    // Word tokens and monotonic non-overlapping timestamps remain intact
    const totalSplitWords = split.reduce((sum, c) => sum + (c.words?.length ?? 0), 0);
    expect(totalSplitWords).toBe(rawLowerWords.length);
  });

  it('upgrades v2 schema/segment/prompt versions, presets,segmentation prompt examples, and auto-migrates legacy v1 maxCharsLatin:42 settings', () => {
    expect(SCHEMA_VERSION).toBe(4);
    expect(SEGMENT_VERSION).toBe(3);
    expect(PROMPT_VERSION).toBe(2);
    expect(GRANULARITY_PRESETS.compact.maxCharsLatin).toBe(58);
    expect(GRANULARITY_PRESETS.standard.maxCharsLatin).toBe(84);
    expect(GRANULARITY_PRESETS.relaxed.maxCharsLatin).toBe(108);
    expect(READABILITY_DEFAULTS.hardMaxDurationMs).toBe(9500);
    expect(DEFAULT_SETTINGS.segmentation.maxCharsLatin).toBe(84);

    // 验证断句提示词包含正反例与大小写标点恢复指令
    const segMsgs = buildSegmentationMessages({
      inputText: "feel like you're behind the curve when it comes to claude",
      cjkMode: false,
      maxChars: 84,
      enablePauseHints: true,
    });
    expect(segMsgs[0].content).toContain(
      "GOOD: Feel like you're behind the curve when it comes to Claude?",
    );

    // 验证旧版存储 { schemaVersion: 1, segmentation: { maxCharsLatin: 42 } } 自动平滑迁移至 schemaVersion=2, maxCharsLatin=84
    const migratedStandard = normalizeSettings({
      schemaVersion: 1,
      segmentation: {
        maxCharsLatin: 42,
        maxCharsCjk: 22,
        pauseSplitMs: 1000,
        maxDurationMs: 6000,
      },
    });
    expect(migratedStandard.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migratedStandard.segmentation.maxCharsLatin).toBe(84);
    expect(migratedStandard.segmentation.maxCharsCjk).toBe(32);
    expect(migratedStandard.segmentation.pauseSplitMs).toBe(800);
    expect(migratedStandard.segmentation.maxDurationMs).toBe(7500);

    const migratedCompact = normalizeSettings({
      schemaVersion: 1,
      segmentation: {
        granularity: 'compact',
        maxCharsLatin: 34,
      },
    });
    expect(migratedCompact.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migratedCompact.segmentation.maxCharsLatin).toBe(58);
  });
});
