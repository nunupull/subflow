import { describe, expect, it } from 'vitest';
import {
  buildOriginalDisplaySegments,
  computeKaraokeTransitionKey,
} from '@/components/player/karaoke-dom';
import { inferLangFromUrl } from '@/components/player/html5-tracks';
import { parseYoutubeTranscriptXml } from '@/core/parsers/youtube-xml';
import { partitionTokensPlayheadAware } from '@/core/pipeline/chunk-partition';
import {
  computeAtomSimilarity,
  expandTokensToAtoms,
  myersMatchIndices,
} from '@/core/segmentation/diff-atoms';
import { selectBestTrackCandidate, sortTracksByPriority } from '@/storage/track-selector';
import { SEGMENT_VERSION } from '@/shared/constants';
import type { SubtitleTrack, WordToken } from '@/shared/types';

describe('extracted pure helper modules', () => {
  it('diff-atoms expands tokens and runs exact Myers alignment', () => {
    const tokens: WordToken[] = [
      { text: 'hello', startMs: 0, endMs: 400 },
      { text: 'world', startMs: 450, endMs: 900 },
    ];
    const atoms = expandTokensToAtoms(tokens);
    expect(atoms.map((a) => a.norm)).toEqual(['hello', 'world']);
    expect(computeAtomSimilarity('colour', 'color')).toBeGreaterThanOrEqual(0.72);
    const match = myersMatchIndices(['hello', 'world'], ['hello', 'world']);
    expect(match.exceeded).toBe(false);
    expect(match.matches).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('chunk-partition slices playhead-aware sprint and regular chunks', () => {
    const tokens: WordToken[] = Array.from({ length: 120 }, (_, i) => ({
      text: `word${i}`,
      startMs: i * 500,
      endMs: i * 500 + 350,
    }));
    const { specs, sprintChunkIndex } = partitionTokensPlayheadAware(tokens, false, 5000);
    expect(specs.length).toBeGreaterThanOrEqual(2);
    expect(specs[sprintChunkIndex].isSprint).toBe(true);
    expect(specs[0].startIdx).toBe(0);
    expect(specs[specs.length - 1].endIdx).toBe(tokens.length);
  });

  it('track-selector sorts by origin/segment priority and honors preferences', () => {
    const mk = (
      baseKey: string,
      origin: SubtitleTrack['origin'],
      segmentMode: SubtitleTrack['segmentMode'],
    ): SubtitleTrack => ({
      baseKey,
      videoKey: 'youtube:abc:main',
      platform: 'youtube',
      title: 'Test',
      sourceLang: 'en',
      origin,
      timingPrecision: 'word',
      segmentMode,
      segmentVersion: SEGMENT_VERSION,
      coveredRanges: [[0, 1000]],
      isComplete: true,
      cues: [],
      createdAt: 1,
      updatedAt: 1,
      lastAccessedAt: 1,
    });
    const sorted = sortTracksByPriority([
      mk('a', 'native-asr', 'native'),
      mk('b', 'native-asr', 'llm'),
    ]);
    expect(sorted[0].baseKey).toBe('b');
    expect(selectBestTrackCandidate(sorted, { excludeNativeBaseline: true })?.baseKey).toBe('b');
  });

  it('karaoke-dom aligns segments and computes low-frequency transition keys', () => {
    const segs = buildOriginalDisplaySegments(
      'Hello world.',
      [
        { text: 'Hello', startMs: 100, endMs: 500 },
        { text: 'world', startMs: 600, endMs: 1100 },
      ],
      100,
      1100,
      true,
    );
    expect(segs.map((s) => s.raw).join('')).toBe('Hello world');
    expect(computeKaraokeTransitionKey(segs, 50)).toBe('pre');
    expect(computeKaraokeTransitionKey(segs, 300)).toBe('w:0:active:0');
    expect(computeKaraokeTransitionKey(segs, 800)).toBe('w:1:active:1');
  });

  it('html5-tracks infers language and youtube-xml parses classic transcript XML', () => {
    expect(inferLangFromUrl('https://www.youtube.com/api/timedtext?lang=ja&kind=asr')).toEqual({
      lang: 'ja',
      isAuto: true,
    });
    const parsed = parseYoutubeTranscriptXml(
      '<transcript><text start="1.5" dur="2.0">Hello &amp; world</text></transcript>',
    );
    expect(parsed.cues).toHaveLength(1);
    expect(parsed.cues[0].text).toBe('Hello & world');
    expect(parsed.cues[0].startMs).toBe(1500);
  });
});
