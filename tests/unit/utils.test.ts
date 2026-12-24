import { describe, expect, it } from 'vitest';
import {
  buildBaseKey,
  buildTranslationKey,
  buildVideoKey,
  createDefaultSettings,
  deriveUiPhase,
  normalizeLanguageCode,
} from '@/shared/constants';
import {
  MAIN_WORLD_SOURCE,
  createMainMessage,
  decodeInt16Base64,
  encodeInt16Base64,
  isClientToBackgroundMessage,
  isMainToIsolatedMessage,
} from '@/shared/messages';
import {
  addRange,
  concatInt16Arrays,
  decodeHtmlEntities,
  encodePcm16ToWavBytes,
  findActiveCueIndex,
  findNearestCueIndex,
  findUncoveredRanges,
  hashFnv1aSync,
  isCjkDominant,
  isTimeCovered,
  joinTokensText,
  measureDisplayWidth,
  mergeRanges,
  readWavHeader,
  sha256Hex,
  totalCoveredMs,
} from '@/core/utils';

describe('shared constants & messages helpers', () => {
  it('builds deterministic normalized cache keys', () => {
    expect(buildVideoKey('bilibili', 'BV1xx411c7mD', '12345')).toBe(
      'bilibili:BV1xx411c7mD:12345',
    );
    expect(normalizeLanguageCode('zh_Hans')).toBe('zh-CN');
    expect(normalizeLanguageCode('ai-zh')).toBe('zh-CN');
    expect(normalizeLanguageCode('ai-en')).toBe('en');

    const base = buildBaseKey({
      videoKey: 'youtube:abc123:main',
      sourceLang: 'en-us',
      origin: 'native-asr',
      segmentMode: 'llm',
    });
    expect(base).toBe('v2|youtube:abc123:main|en-US|native-asr|llm|3');

    const trans = buildTranslationKey({
      baseKey: base,
      targetLang: 'zh_CN',
      providerId: 'deepseek',
      model: 'deepseek-flash',
    });
    expect(trans).toBe(`${base}|zh-CN|deepseek:deepseek-flash|2`);
  });

  it('keeps all preset API keys empty and disables auto-ASR on no subtitle', () => {
    const s = createDefaultSettings();
    expect(s.rules.autoEnableOnNoSubtitle).toBe(false);
    expect(s.llm.profiles.every((p) => p.apiKey === '')).toBe(true);
    expect(s.asr.profiles.every((p) => p.apiKey === '')).toBe(true);
  });

  it('maps internal JobPhase to 9-state UiPhase accurately', () => {
    expect(deriveUiPhase('idle', false)).toBe('idle');
    expect(deriveUiPhase('cancelled', true)).toBe('idle');
    expect(deriveUiPhase('awaiting-auth', false)).toBe('awaiting_permission');
    expect(deriveUiPhase('probing', false)).toBe('fetching_source');
    expect(deriveUiPhase('capturing', false)).toBe('queued_transcribing');
    expect(deriveUiPhase('capturing', true)).toBe('partial_ready');
    expect(deriveUiPhase('translating', false)).toBe('segmenting_translating');
    expect(deriveUiPhase('translating', true)).toBe('partial_ready');
    expect(deriveUiPhase('ready', true)).toBe('ready');
    expect(deriveUiPhase('paused', true)).toBe('paused_or_hidden');
    expect(deriveUiPhase('error', false)).toBe('error');
  });

  it('validates message envelopes and round-trips Int16 PCM base64', () => {
    const msg = createMainMessage({ type: 'BRIDGE_READY', href: 'https://www.youtube.com/watch?v=1' });
    expect(msg.source).toBe(MAIN_WORLD_SOURCE);
    expect(isMainToIsolatedMessage(msg)).toBe(true);
    expect(isMainToIsolatedMessage({ source: 'evil', type: 'BRIDGE_READY' })).toBe(false);
    expect(isClientToBackgroundMessage({ type: 'SWITCH_TRACK', videoKey: 'a', baseKey: 'b' })).toBe(true);
    expect(isClientToBackgroundMessage({ type: 'UNKNOWN_OP' })).toBe(false);

    const pcm = new Int16Array([-32768, -1234, 0, 1, 1024, 32767]);
    const encoded = encodeInt16Base64(pcm);
    const decoded = decodeInt16Base64(encoded);
    expect(Array.from(decoded)).toEqual(Array.from(pcm));
  });
});

describe('core/utils', () => {
  it('detects CJK dominance, measures display width, and joins tokens cleanly', () => {
    expect(isCjkDominant('今天我们来测试 AI 字幕')).toBe(true);
    expect(isCjkDominant('Hello world from SubFlow AI')).toBe(false);
    expect(measureDisplayWidth('你好世界', true)).toBe(4);
    expect(measureDisplayWidth('你好AI', true)).toBe(3); // 2 + 2*0.5
    expect(decodeHtmlEntities('A &amp; B &#39;ok&#39; &quot;1&quot;')).toBe('A & B \'ok\' "1"');
    expect(joinTokensText([{ text: 'Hello' }, { text: 'world' }, { text: '!' }])).toBe('Hello world!');
    expect(joinTokensText([{ text: '你好' }, { text: '世界' }])).toBe('你好世界');
  });

  it('computes deterministic FNV-1a and SHA-256 hashes', async () => {
    const h1 = hashFnv1aSync('subflow-test');
    const h2 = hashFnv1aSync('subflow-test');
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(16);
    expect(h1).not.toBe(hashFnv1aSync('subflow-other'));

    const sha = await sha256Hex('abc');
    expect(sha).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('merges, queries, and diffs time ranges', () => {
    const merged = mergeRanges([
      [5000, 8000],
      [1000, 3000],
      [2500, 5000],
      [10000, 12000],
    ]);
    expect(merged).toEqual([
      [1000, 8000],
      [10000, 12000],
    ]);
    expect(totalCoveredMs(merged)).toBe(9000);
    expect(isTimeCovered(merged, 4500)).toBe(true);
    expect(isTimeCovered(merged, 9000)).toBe(false);

    const added = addRange(merged, [8100, 9900], 200);
    expect(added).toEqual([[1000, 12000]]);
    expect(findUncoveredRanges(merged, 15000)).toEqual([
      [0, 1000],
      [8000, 10000],
      [12000, 15000],
    ]);
  });

  it('performs O(log N) binary search for active cue with offsetMs', () => {
    const cues = [
      { startMs: 1000, endMs: 2500 },
      { startMs: 3000, endMs: 4500 },
      { startMs: 5000, endMs: 7000 },
    ];
    expect(findActiveCueIndex(cues, 500)).toBe(-1);
    expect(findActiveCueIndex(cues, 1000)).toBe(0);
    expect(findActiveCueIndex(cues, 2800)).toBe(-1);
    expect(findActiveCueIndex(cues, 3500)).toBe(1);
    expect(findActiveCueIndex(cues, 8000)).toBe(-1);
    // offsetMs = +500 means subtitles display 500ms later
    expect(findActiveCueIndex(cues, 1200, 500)).toBe(-1);
    expect(findActiveCueIndex(cues, 1500, 500)).toBe(0);
    expect(findNearestCueIndex(cues, 2800)).toBe(1);
  });

  it('encodes standard 44-byte RIFF WAV header for 16kHz mono PCM16', () => {
    const samples = concatInt16Arrays([new Int16Array([0, 100, -100]), new Int16Array([32767])]);
    const wav = encodePcm16ToWavBytes(samples, 16000, 1);
    expect(wav.byteLength).toBe(44 + 8);
    const header = readWavHeader(wav);
    expect(header).toEqual({
      riff: 'RIFF',
      wave: 'WAVE',
      audioFormat: 1,
      numChannels: 1,
      sampleRate: 16000,
      byteRate: 32000,
      blockAlign: 2,
      bitsPerSample: 16,
      dataByteLength: 8,
    });
  });
});
