import { describe, expect, it } from 'vitest';
import { parseWebVtt, toTranscriptInput } from '@/core/parsers';
import { applyReadabilityPostProcess, segmentTranscript } from '@/core/segmentation';
import { exportToSrt } from '@/core/exporters/srt';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import type { SegmentedCue, SubtitleCue, WordToken } from '@/shared/types';

function assertMonotonicNonOverlapping(cues: ReadonlyArray<SegmentedCue>): void {
  expect(cues.length).toBeGreaterThan(0);
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    expect(c.endMs).toBeGreaterThan(c.startMs);
    expect(c.text.trim().length).toBeGreaterThan(0);
    if (i > 0) {
      expect(c.startMs).toBeGreaterThanOrEqual(cues[i - 1].endMs);
    }
  }
}

describe('Dirty-transcript offline evaluation harness', () => {
  it('Fixture 1 (Fragmented rolling auto-caption WebVTT): 0% dropped text and 100% monotonic non-overlapping timeline', async () => {
    const rollingVtt = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:03.200 align:start position:0%
Welcome<00:00:01.350><c> to</c><00:00:01.550><c> the</c><00:00:01.800><c> systems</c><00:00:02.300><c> benchmark</c>

00:00:02.600 --> 00:00:05.100
Welcome to the systems benchmark
where<00:00:03.100><c> latency</c><00:00:03.700><c> spikes</c><00:00:04.200><c> matter</c><00:00:04.700><c> most.</c>

00:00:05.050 --> 00:00:07.800
We&amp;#39;ll<00:00:05.400><c> measure</c><00:00:05.900><c> real</c><00:00:06.300><c> memory</c><00:00:06.900><c> pressure.</c>
`;

    const parsed = parseWebVtt(rollingVtt);
    const input = toTranscriptInput({
      videoKey: 'eval:rolling-vtt',
      language: 'en',
      origin: 'native-asr',
      parsed,
    });

    const result = await segmentTranscript(input, { mode: 'rule' });
    assertMonotonicNonOverlapping(result.cues);

    const joined = result.cues.map((c) => c.text).join(' ').toLowerCase();
    for (const token of ['welcome', 'systems', 'benchmark', 'latency', 'spikes', 'measure', 'memory', 'pressure']) {
      expect(joined).toContain(token);
    }
  });

  it('Fixture 2 (Mixed word-timed + plain sentence WebVTT): preserves 100% of plain cues alongside word-timed cues', async () => {
    const mixedVtt = `WEBVTT

00:00:00.500 --> 00:00:02.800
First<00:00:00.900><c> cue</c><00:00:01.200><c> carries</c><00:00:01.800><c> inline</c><00:00:02.300><c> timestamps.</c>

00:00:03.100 --> 00:00:05.600
Second cue has only sentence-level timestamps and must never be dropped.

00:00:05.900 --> 00:00:08.400
Third<00:00:06.300><c> cue</c><00:00:06.700><c> resumes</c><00:00:07.300><c> inline</c><00:00:07.900><c> timings.</c>
`;

    const parsed = parseWebVtt(mixedVtt);
    expect(parsed.cues).toHaveLength(3);
    // Mixed input must fall back to cue-level overall precision instead of dropping plain cues
    expect(parsed.hasWordTimestamps).toBe(false);

    const input = toTranscriptInput({
      videoKey: 'eval:mixed-vtt',
      language: 'en',
      origin: 'native-asr',
      parsed,
    });
    const result = await segmentTranscript(input, { mode: 'rule' });
    assertMonotonicNonOverlapping(result.cues);

    const joined = result.cues.map((c) => c.text).join(' ');
    expect(joined).toContain('First cue carries inline timestamps');
    expect(joined).toContain('Second cue has only sentence-level timestamps and must never be dropped');
    expect(joined).toContain('Third cue resumes inline timings');
  });

  it('Fixture 3 (Bilingual CJK/English cues with breath gap and 6s music gap): bridges breath gap, preserves 6s silence, strips trailing periods on export', () => {
    const mkWordCue = (
      id: string,
      index: number,
      text: string,
      startMs: number,
      endMs: number,
    ): SegmentedCue => {
      const words: WordToken[] = text.split(/\s+/).map((w, idx, arr) => {
        const step = Math.floor((endMs - startMs) / arr.length);
        return {
          text: w,
          startMs: startMs + idx * step,
          endMs: idx === arr.length - 1 ? endMs : startMs + (idx + 1) * step - 10,
          hasLeadingSpace: idx > 0,
        };
      });
      return {
        id,
        index,
        startMs,
        endMs,
        rawText: text,
        text,
        words,
        timingPrecision: 'word',
        stability: 'finalized',
        segmentedBy: 'llm',
      };
    };

    const translationsById: Record<string, string> = {
      'bi-1': '今天我们复盘 SQLite WAL 基准测试。',
      'bi-2': '注意尾延迟始终保持平稳。',
      'bi-3': '间奏之后我们来检查内存占用。',
    };

    // Cue 1 -> Cue 2: 380ms conversational breath gap (<= 620ms, should bridge to minGapMs=80)
    // Cue 2 -> Cue 3: 6000ms music interlude (must NOT bridge across long pause)
    const inputCues: SegmentedCue[] = [
      mkWordCue('bi-1', 0, 'Today we review the SQLite WAL benchmark.', 1000, 3600),
      mkWordCue('bi-2', 1, 'Notice how tail latency stays flat.', 3980, 6400),
      mkWordCue('bi-3', 2, 'After the break we inspect memory usage.', 12400, 15200),
    ];

    const processed = applyReadabilityPostProcess(inputCues, {
      language: 'en',
      minGapMs: 80,
    });
    assertMonotonicNonOverlapping(processed);
    expect(processed).toHaveLength(3);

    // Conversational 380ms breath gap is bridged tightly to minGapMs (80ms)
    expect(processed[1].startMs - processed[0].endMs).toBe(80);
    // 6000ms music gap stays genuinely silent (>= 4500ms gap remaining)
    expect(processed[2].startMs - processed[1].endMs).toBeGreaterThanOrEqual(4500);

    // Trailing sentence period cleanup works for both English and Chinese
    expect(stripTrailingSentencePeriod('Notice how tail latency stays flat.')).toBe(
      'Notice how tail latency stays flat',
    );
    expect(stripTrailingSentencePeriod('注意尾延迟始终保持平稳。')).toBe('注意尾延迟始终保持平稳');

    // SRT bilingual export cleans trailing periods by default and keeps all 3 cues
    const bilingualCues: SubtitleCue[] = processed.map((c) => ({
      ...c,
      status: 'finalized',
      translation: translationsById[c.id],
      translationStatus: 'done',
    }));
    const srt = exportToSrt(bilingualCues, 'bilingual-orig-top', { stripTrailingPeriod: true });
    expect(srt).toContain('Today we review the SQLite WAL benchmark\n今天我们复盘 SQLite WAL 基准测试');
    expect(srt).toContain('Notice how tail latency stays flat\n注意尾延迟始终保持平稳');
    expect(srt).toContain('After the break we inspect memory usage\n间奏之后我们来检查内存占用');
  });
});
