import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { buildOriginalDisplaySegments } from '@/components/player/karaoke-dom';
import { parseYoutubeJson3, type YoutubeJson3Payload } from '@/core/parsers/youtube-json3';
import { routeAiExpertHeuristic } from '@/core/refine/router';
import {
  alignSegmentedTextToWords,
  applyReadabilityPostProcess,
  buildPauseHintedText,
  buildSegmentationMessages,
  detectSustainedVocalStream,
} from '@/core/segmentation';
import { SEGMENT_VERSION } from '@/shared/constants';
import type { WordToken } from '@/shared/types';

/**
 * Tier 1 (Worst): 真实 YouTube LIVE 抒情现场视频 pCTQkFpznKU
 * （鈴木愛理 LIVE "別の人の彼女になったよ" 「JAPAN ONLINE FESTIVAL 2021 Spring」）
 * 原始 json3 关键脱轨片段一字不改复现：
 * - protobuf 省略 dDurationMs 的硬清屏换幕事件（aAppend: 1, segs: [{ utf8: "\n" }]）
 * - 缺失 tOffsetMs 的同毫秒零间隔连词（「だ」+「から」、「ね」+「だ」）与跨事件零间隔碰撞（「て」/「くれる」同为 38760ms）
 * - 句内长拖音（「別」+1000ms「の」、「し」+1000ms「て」）与复合词跨事件（「一生」+「懸命」）
 * - 1.2s–2.38s 真实乐句换气休止（介于旧 2.4s 硬切线之下）与跨句延后残尾助词（「ごめん」+1.74s「ね」）
 */
const REAL_BALLAD_LIVE_JSON3: YoutubeJson3Payload = {
  events: [
    { tStartMs: 0, dDurationMs: 303670, wWinId: 1 },
    { tStartMs: 3180, dDurationMs: 18740, wWinId: 1, segs: [{ utf8: '[音楽]' }] },
    { tStartMs: 16210, dDurationMs: 5710, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 16220,
      dDurationMs: 5700,
      wWinId: 1,
      segs: [
        { utf8: '別' },
        { utf8: 'の', tOffsetMs: 1000 },
        { utf8: '人', tOffsetMs: 1300 },
        { utf8: 'の', tOffsetMs: 1600 },
        { utf8: '彼女', tOffsetMs: 1840 },
        { utf8: 'に', tOffsetMs: 2260 },
        { utf8: 'なっ', tOffsetMs: 2620 },
        { utf8: 'た', tOffsetMs: 3220 },
        { utf8: 'よ', tOffsetMs: 3460 },
      ],
    },
    { tStartMs: 22310, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 32089, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 32099,
      dDurationMs: 9921,
      wWinId: 1,
      segs: [
        { utf8: '余裕が' },
        { utf8: 'あっ', tOffsetMs: 960 },
        { utf8: 'て', tOffsetMs: 1561 },
        { utf8: '大人', tOffsetMs: 1620 },
        { utf8: 'で', tOffsetMs: 2581 },
        { utf8: '本当', tOffsetMs: 3201 },
        { utf8: 'に', tOffsetMs: 4201 },
        { utf8: '優しく', tOffsetMs: 4441 },
        { utf8: 'し', tOffsetMs: 5661 },
        { utf8: 'て', tOffsetMs: 6661 },
      ],
    },
    { tStartMs: 38750, dDurationMs: 3270, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 38760,
      dDurationMs: 3260,
      wWinId: 1,
      segs: [{ utf8: 'くれる' }, { utf8: 'の', tOffsetMs: 840 }],
    },
    { tStartMs: 43190, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    // 跨句延后残尾「ね」+ 同毫秒双词（「だ」「から」、「ね」「だ」）
    { tStartMs: 97429, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 97439,
      dDurationMs: 4941,
      wWinId: 1,
      segs: [
        { utf8: 'だ' },
        { utf8: 'から' },
        { utf8: '会え', tOffsetMs: 180 },
        { utf8: 'ない', tOffsetMs: 1021 },
        { utf8: 'よ', tOffsetMs: 1081 },
        { utf8: 'ごめん', tOffsetMs: 2040 },
      ],
    },
    { tStartMs: 102410, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 102420,
      dDurationMs: 6659,
      wWinId: 1,
      segs: [
        { utf8: 'ね' },
        { utf8: 'だ' },
        { utf8: 'から', tOffsetMs: 600 },
        { utf8: 'もう', tOffsetMs: 659 },
      ],
    },
    { tStartMs: 104410, dDurationMs: 4669, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 104420,
      dDurationMs: 7140,
      wWinId: 1,
      segs: [
        { utf8: '会え' },
        { utf8: 'ない', tOffsetMs: 1000 },
        { utf8: 'や', tOffsetMs: 1180 },
        { utf8: 'ごめん', tOffsetMs: 2140 },
        { utf8: 'ね', tOffsetMs: 2559 },
      ],
    },
    // 跨多小节易被 LLM 合并提前剧透段落 1：109.08s..120.53s
    { tStartMs: 109069, dDurationMs: 2491, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 109079,
      dDurationMs: 7101,
      wWinId: 1,
      segs: [{ utf8: 'あなた' }, { utf8: 'も', tOffsetMs: 720 }],
    },
    { tStartMs: 111550, dDurationMs: 4630, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 111560,
      dDurationMs: 4620,
      wWinId: 1,
      segs: [
        { utf8: '早く' },
        { utf8: 'なっ', tOffsetMs: 1320 },
        { utf8: 'て', tOffsetMs: 2320 },
        { utf8: 'ね', tOffsetMs: 2379 },
      ],
    },
    { tStartMs: 116289, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 116299,
      dDurationMs: 6941,
      wWinId: 1,
      segs: [
        { utf8: '別' },
        { utf8: 'の', tOffsetMs: 1000 },
        { utf8: '人', tOffsetMs: 1421 },
        { utf8: 'の', tOffsetMs: 2021 },
        { utf8: '彼氏', tOffsetMs: 2761 },
        { utf8: 'に', tOffsetMs: 3761 },
      ],
    },
    { tStartMs: 121370, dDurationMs: 1870, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 121380, dDurationMs: 7160, wWinId: 1, segs: [{ utf8: '[音楽]' }] },
    // 跨事件四字熟语：「一生」+「懸命」
    { tStartMs: 138790, dDurationMs: 1610, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 138800, dDurationMs: 4439, wWinId: 1, segs: [{ utf8: '一生' }] },
    { tStartMs: 140390, dDurationMs: 2849, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 140400,
      dDurationMs: 7280,
      wWinId: 1,
      segs: [
        { utf8: '懸命' },
        { utf8: 'おしゃれ', tOffsetMs: 140 },
        { utf8: 'し', tOffsetMs: 1140 },
        { utf8: 'て', tOffsetMs: 1320 },
      ],
    },
    // 跨多小节易被 LLM 合并提前剧透段落 2：164.76s..173.12s（2.38s 乐句休止）
    { tStartMs: 164750, dDurationMs: 5610, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 164760,
      dDurationMs: 5600,
      wWinId: 1,
      segs: [
        { utf8: 'それ' },
        { utf8: 'を', tOffsetMs: 540 },
        { utf8: 'する', tOffsetMs: 1199 },
        { utf8: 'と', tOffsetMs: 1680 },
        { utf8: '少し', tOffsetMs: 2100 },
        { utf8: 'だけ', tOffsetMs: 3059 },
      ],
    },
    { tStartMs: 170630, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 170640,
      dDurationMs: 5819,
      wWinId: 1,
      segs: [
        { utf8: '叱ら' },
        { utf8: 'れ', tOffsetMs: 179 },
        { utf8: 'て', tOffsetMs: 300 },
        { utf8: 'しまう', tOffsetMs: 1140 },
        { utf8: 'から', tOffsetMs: 2040 },
      ],
    },
    { tStartMs: 174520, dDurationMs: 1939, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 174530, dDurationMs: 7030, wWinId: 1, segs: [{ utf8: '[音楽]' }] },
    // 跨三小节易被 LLM 合并提前剧透段落 3：249.92s..262.19s（含同音误听「さる→する」）
    { tStartMs: 249910, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 249920,
      dDurationMs: 5760,
      wWinId: 1,
      segs: [
        { utf8: '別' },
        { utf8: 'の', tOffsetMs: 1000 },
        { utf8: '人', tOffsetMs: 1120 },
        { utf8: 'の', tOffsetMs: 1660 },
      ],
    },
    { tStartMs: 252490, dDurationMs: 3190, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 252500,
      dDurationMs: 3180,
      wWinId: 1,
      segs: [{ utf8: '彼氏' }, { utf8: 'に', tOffsetMs: 1000 }],
    },
    { tStartMs: 255729, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 255739,
      dDurationMs: 7041,
      wWinId: 1,
      segs: [
        { utf8: '私' },
        { utf8: 'が', tOffsetMs: 1000 },
        { utf8: '電話', tOffsetMs: 1960 },
        { utf8: 'を', tOffsetMs: 2441 },
      ],
    },
    { tStartMs: 260229, dDurationMs: 2551, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    {
      tStartMs: 260239,
      dDurationMs: 5721,
      wWinId: 1,
      segs: [
        { utf8: 'さる' },
        { utf8: '前', tOffsetMs: 1000 },
        { utf8: 'に', tOffsetMs: 1481 },
      ],
    },
    { tStartMs: 262770, dDurationMs: 3190, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 262780, dDurationMs: 3180, wWinId: 1, segs: [{ utf8: '[音楽]' }] },
  ],
};

describe('Tier 1 (Worst): Real ballad live vocal sync (pCTQkFpznKU)', () => {
  it('parses protobuf undefined-d hard resets, eliminates negative gaps, and preserves intra-phrase melisma', () => {
    const parsed = parseYoutubeJson3(REAL_BALLAD_LIVE_JSON3);
    expect(parsed.hasWordTimestamps).toBe(true);
    expect(parsed.words.some((w) => /音楽|拍手/.test(w.text))).toBe(false);

    // 全词流严格单调递增、零负间隔重叠
    for (let i = 1; i < parsed.words.length; i++) {
      const prev = parsed.words[i - 1];
      const curr = parsed.words[i];
      expect(curr.startMs).toBeGreaterThan(prev.startMs);
      expect(curr.startMs).toBeGreaterThanOrEqual(prev.endMs);
      expect(prev.endMs).toBeGreaterThan(prev.startMs);
    }

    // 句内长拖音：「別」(16.22s) 与「し」(37.76s) 均维持 >= 800ms 驻留
    const betsuFirst = parsed.words[0];
    expect(betsuFirst.text).toBe('別');
    expect(betsuFirst.endMs - betsuFirst.startMs).toBeGreaterThanOrEqual(800);

    const shiWord = parsed.words.find((w) => w.text === 'し' && w.startMs === 37760);
    expect(shiWord).toBeDefined();
    expect(shiWord!.endMs - shiWord!.startMs).toBeGreaterThanOrEqual(800);

    // 跨事件零间隔碰撞（「て」与「くれる」均落在 38760ms）与同毫秒双词（「だ」+「から」）均已消除负间隔
    const teCollisionIdx = parsed.words.findIndex(
      (w, idx) => w.text === 'て' && parsed.words[idx + 1]?.text === 'くれる',
    );
    expect(teCollisionIdx).toBeGreaterThan(0);
    expect(parsed.words[teCollisionIdx + 1].startMs).toBeGreaterThanOrEqual(
      parsed.words[teCollisionIdx].endMs,
    );
  });

  it('activates sustained vocal pause hints & lyric prompt mode without injecting false slashes inside phrases', () => {
    const parsed = parseYoutubeJson3(REAL_BALLAD_LIVE_JSON3);
    expect(detectSustainedVocalStream(parsed.words)).toBe(true);

    const hinted = buildPauseHintedText(parsed.words, true);
    expect(hinted).not.toContain('別 / の');
    expect(hinted).not.toContain('し / て');
    expect(hinted).not.toContain('一生 / 懸命');
    // 跨硬清屏的真实乐句休止仍保留 ` / ` 标记
    expect(hinted).toMatch(/だけ\s*\/\s*叱ら/);

    const msgs = buildSegmentationMessages({
      inputText: hinted,
      cjkMode: true,
      maxChars: 34,
      enablePauseHints: true,
      title: '鈴木愛理 LIVE "別の人の彼女になったよ" 「JAPAN ONLINE FESTIVAL 2021 Spring」',
    });
    expect(msgs[0].content).toContain('ONE sung musical phrase');
    expect(msgs[0].content).toContain('<= 22');
  });

  it('locks vocal phrase onsets under LLM multi-bar merges and carryover particles without premature spoilers', () => {
    const parsed = parseYoutubeJson3(REAL_BALLAD_LIVE_JSON3);
    // 构造最恶劣的 LLM 合并输出：合并多小节并携带跨句延后残尾「ね」
    const mergedLlmOutput = [
      '別の人の彼女になったよ。',
      '余裕があって大人で本当に優しくしてくれるの。',
      'だから会えないよ、ごめんね。',
      'だからもう会えないや、ごめんね。',
      'あなたも早くなってね、別の人の彼氏に。',
      '一生懸命おしゃれして。',
      'それをすると少しだけ叱られてしまうから。',
      '別の人の彼氏に、私が電話をする前に。',
    ].join('<br>');

    const aligned = alignSegmentedTextToWords(parsed.words, mergedLlmOutput, {
      baseTimingPrecision: 'word',
    });
    expect(aligned.exceededEditLimit).toBe(false);
    expect(aligned.cues.length).toBeGreaterThan(0);

    const cues = applyReadabilityPostProcess(aligned.cues, {
      language: 'ja',
      maxCharsCjk: 34,
      minDurationMs: 800,
      maxDurationMs: 7000,
      minGapMs: 40,
    });

    // 1. 跨句残尾「ね」(102.42s) 被截留在主发声侧，不把下句「だからもう会えないや」起唱推迟
    const gomen1 = cues.find((c) => c.text.includes('だから会えないよ'));
    const gomen2 = cues.find((c) => c.text.includes('だからもう会えないや'));
    expect(gomen1).toBeDefined();
    expect(gomen2).toBeDefined();
    expect(gomen1!.endMs).toBeLessThanOrEqual(101500);
    const daSecond = parsed.words.find((w) => w.text === 'だ' && w.startMs >= 102000);
    expect(daSecond).toBeDefined();
    expect(gomen2!.startMs).toBe(daSecond!.startMs);
    expect(gomen2!.startMs).toBeGreaterThanOrEqual(102420);
    expect(gomen2!.startMs).toBeLessThanOrEqual(102700);

    // 2. 合并的「あなたも早くなってね、別の人の彼氏に」必须在 116.30s 真实起唱处拆开，禁止提前 7 秒剧透
    const kareshi1 = cues.find(
      (c) => c.text.includes('別の人の彼氏に') && c.startMs < 200000,
    );
    expect(kareshi1).toBeDefined();
    expect(kareshi1!.startMs).toBeGreaterThanOrEqual(116000);
    expect(kareshi1!.startMs).toBeLessThanOrEqual(116600);

    // 3. 四字熟语「一生懸命おしゃれして」保持完整，严禁「一生」单独成行闪烁
    const isshou = cues.find((c) => c.text.includes('一生懸命'));
    expect(isshou).toBeDefined();
    expect(cues.some((c) => c.text.trim() === '一生')).toBe(false);

    // 4. 合并的「それをすると少しだけ叱られてしまうから」在 2.38s 乐句休止处切开，「叱られて」贴合 170.64s 起唱
    const shikararete = cues.find((c) => c.text.includes('叱られて'));
    expect(shikararete).toBeDefined();
    expect(shikararete!.startMs).toBeGreaterThanOrEqual(170400);
    expect(shikararete!.startMs).toBeLessThanOrEqual(170900);

    // 5. 合并的三小节「別の人の彼氏に、私が電話をする前に」在 255.74s 起唱处切开，避免提前 5.8s 剧透
    const denwa = cues.find((c) => c.text.includes('電話'));
    expect(denwa).toBeDefined();
    expect(denwa!.startMs).toBeGreaterThanOrEqual(255500);
    expect(denwa!.startMs).toBeLessThanOrEqual(256100);

    // 6. 全局严格单调不重叠、无 NaN
    for (let i = 0; i < cues.length; i++) {
      expect(Number.isFinite(cues[i].startMs)).toBe(true);
      expect(Number.isFinite(cues[i].endMs)).toBe(true);
      expect(cues[i].endMs).toBeGreaterThan(cues[i].startMs);
      if (i > 0) {
        expect(cues[i].startMs).toBeGreaterThanOrEqual(cues[i - 1].endMs);
      }
    }
  });
});

describe('Tier 2 (Medium): Expert router & Myers homophone-safe karaoke sweep', () => {
  it('routes LIVE concert & festival videos to music-lyrics without false positives on tech live streams', () => {
    expect(
      routeAiExpertHeuristic({
        title: '鈴木愛理 LIVE "別の人の彼女になったよ" 「JAPAN ONLINE FESTIVAL 2021 Spring」',
        surface: 'subtitle',
      }).expertId,
    ).toBe('music-lyrics');

    expect(
      routeAiExpertHeuristic({
        title: '【ネタバレ注意】最強の推し！LIVE映像-AIRI SUZUKI LIVE PARTY',
        surface: 'subtitle',
      }).expertId,
    ).toBe('music-lyrics');

    expect(
      routeAiExpertHeuristic({
        title: 'Live coding a Rust compiler in 20 minutes',
        surface: 'subtitle',
      }).expertId,
    ).not.toBe('music-lyrics');
  });

  it('keeps karaoke word sweep monotonic and anchored when LLM repairs ASR homophones', () => {
    const asrWords: WordToken[] = [
      { text: '夢や', startMs: 176459, endMs: 177020 },
      { text: '希望', startMs: 177060, endMs: 177130 },
      { text: 'と', startMs: 177140, endMs: 178100 },
      { text: 'か', startMs: 178140, endMs: 178400 },
      { text: 'を', startMs: 178440, endMs: 178960 },
      { text: '勝てる', startMs: 179000, endMs: 179960 },
      { text: 'こと', startMs: 180000, endMs: 180160 },
      { text: 'を', startMs: 180180, endMs: 180700 },
    ];

    // LLM 将 ASR 误听「勝てる」纠错为「語る」
    const segs = buildOriginalDisplaySegments('夢や希望とかを語ることを', asrWords, 176459, 180700);
    const wordSegs = segs.filter((s) => s.kind === 'word');
    expect(wordSegs.length).toBeGreaterThanOrEqual(6);

    for (let i = 0; i < wordSegs.length; i++) {
      expect(wordSegs[i].startMs).toBeDefined();
      expect(wordSegs[i].endMs).toBeDefined();
      expect(wordSegs[i].endMs!).toBeGreaterThanOrEqual(wordSegs[i].startMs!);
      if (i > 0) {
        expect(wordSegs[i].startMs!).toBeGreaterThanOrEqual(wordSegs[i - 1].startMs!);
      }
    }

    // 纠错词「語」「る」必须插值落在「を」(178960) 与「こと」(180000) 之间，尾词「こと」紧锁 180000ms
    const kotoSeg = wordSegs.find((s) => s.raw === 'こと' || s.raw === 'こ');
    expect(kotoSeg).toBeDefined();
    expect(kotoSeg!.startMs!).toBeGreaterThanOrEqual(179800);
    expect(kotoSeg!.startMs!).toBeLessThanOrEqual(180200);

    // 同音纠错「さる前に -> する前に」同样保持首尾精确锁死
    const denwaWords: WordToken[] = [
      { text: '私', startMs: 255739, endMs: 256699 },
      { text: 'が', startMs: 256739, endMs: 257659 },
      { text: '電話', startMs: 257699, endMs: 258140 },
      { text: 'を', startMs: 258180, endMs: 258600 },
      { text: 'さる', startMs: 260239, endMs: 261199 },
      { text: '前', startMs: 261239, endMs: 261680 },
      { text: 'に', startMs: 261720, endMs: 262190 },
    ];
    const denwaSegs = buildOriginalDisplaySegments(
      '私が電話をする前に',
      denwaWords,
      255739,
      262190,
    ).filter((s) => s.kind === 'word');
    const maeSeg = denwaSegs.find((s) => s.raw === '前');
    expect(maeSeg).toBeDefined();
    expect(Math.abs(maeSeg!.startMs! - 261239)).toBeLessThanOrEqual(80);
  });
});

describe('Tier 3 (Best) & 10x Scale Performance Benchmark', () => {
  it('preserves spoken English lecture compactness, 450ms pause hints, and SEGMENT_VERSION=4', () => {
    expect(SEGMENT_VERSION).toBe(4);
    const lectureWords: WordToken[] = [
      { text: 'Today', startMs: 1000, endMs: 1220 },
      { text: 'we', startMs: 1240, endMs: 1360 },
      { text: 'explore', startMs: 1380, endMs: 1620 },
      { text: 'Claude', startMs: 1640, endMs: 1880 },
      { text: 'Code', startMs: 1900, endMs: 2120 },
      // 真实口语换气停顿 560ms（介于 450ms 与 920ms 之间）
      { text: 'and', startMs: 2680, endMs: 2800 },
      { text: 'why', startMs: 2820, endMs: 2960 },
      { text: 'local', startMs: 2980, endMs: 3180 },
      { text: 'caching', startMs: 3200, endMs: 3440 },
      { text: 'matters', startMs: 3460, endMs: 3720 },
      { text: 'for', startMs: 3740, endMs: 3860 },
      { text: 'speed', startMs: 3880, endMs: 4120 },
      { text: 'every', startMs: 4140, endMs: 4320 },
      { text: 'day', startMs: 4340, endMs: 4520 },
    ];
    expect(detectSustainedVocalStream(lectureWords, 'Claude Code Deep Dive')).toBe(false);
    const hinted = buildPauseHintedText(lectureWords, true);
    expect(hinted).toContain('Code / and');
  });

  it('processes 10x concert transcript (~2,800 words) end-to-end well under real-time budget', () => {
    const repeats = 40;
    const baseSpan = 270000;
    const events: NonNullable<YoutubeJson3Payload['events']> = [];
    const mergedUnitLines = [
      '別の人の彼女になったよ。',
      '余裕があって大人で本当に優しくしてくれるの。',
      'だから会えないよ、ごめんね。',
      'だからもう会えないや、ごめんね。',
      'あなたも早くなってね、別の人の彼氏に。',
      '一生懸命おしゃれして。',
      'それをすると少しだけ叱られてしまうから。',
      '別の人の彼氏に、私が電話をする前に。',
    ];
    const allLines: string[] = [];

    for (let r = 0; r < repeats; r++) {
      const shift = r * baseSpan;
      for (const ev of REAL_BALLAD_LIVE_JSON3.events ?? []) {
        if (ev.tStartMs === 0 && r > 0) continue;
        events.push({
          ...ev,
          tStartMs: (ev.tStartMs ?? 0) + shift,
          segs: ev.segs?.map((s) => ({ ...s })),
        });
      }
      allLines.push(...mergedUnitLines);
    }

    const bigPayload: YoutubeJson3Payload = { events };
    const segmentedText = allLines.join('<br>');

    const runOnce = () => {
      const parsed = parseYoutubeJson3(bigPayload);
      const aligned = alignSegmentedTextToWords(parsed.words, segmentedText, {
        baseTimingPrecision: 'word',
      });
      const cues = applyReadabilityPostProcess(aligned.cues, {
        language: 'ja',
        maxCharsCjk: 34,
        minDurationMs: 800,
        maxDurationMs: 7000,
        minGapMs: 40,
      });
      let segCount = 0;
      for (const c of cues) {
        segCount += buildOriginalDisplaySegments(c.text, c.words, c.startMs, c.endMs).length;
      }
      return { wordCount: parsed.words.length, cueCount: cues.length, segCount };
    };

    // 2 次预热 + 5 次正式计时
    const warmup = runOnce();
    runOnce();
    expect(warmup.wordCount).toBeGreaterThanOrEqual(2500);

    const heapBefore = process.memoryUsage().heapUsed;
    const samples: number[] = [];
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      runOnce();
      samples.push(performance.now() - t0);
    }
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)];
    const p99 = samples[samples.length - 1];
    console.log(
      `[ballad-sync-10x ${warmup.wordCount}w/${warmup.cueCount}cues] P50=${p50.toFixed(2)}ms P99=${p99.toFixed(2)}ms heapDeltaMb=${heapDeltaMb.toFixed(2)}`,
    );

    expect(p50).toBeLessThan(350);
    expect(p99).toBeLessThan(800);
  });
});
