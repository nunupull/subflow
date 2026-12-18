import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportToAss,
  exportToSrt,
  exportToVtt,
  hexToAssColor,
} from '@/core/exporters';
import { stripTrailingSentencePeriod } from '@/core/utils/text';
import {
  BLURAY_THEME_PALETTES,
  buildBaseKey,
  DEFAULT_SETTINGS,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  SEGMENT_VERSION,
  SETTINGS_STORAGE_KEY,
} from '@/shared/constants';
import type { SubtitleCue } from '@/shared/types';
import { getSettings, normalizeSettings } from '@/storage/settings';

const BLURAY_CUES: SubtitleCue[] = [
  {
    id: 'br-1',
    index: 0,
    startMs: 400,
    endMs: 3900,
    rawText: "if you feel like youre behind the curve when it comes to claude code dont worry",
    text: "If you feel like you're behind the curve when it comes to Claude Code, don't worry.",
    translation: '如果你觉得自己在 Claude Code 方面落后于人，别担心。',
    words: [
      { text: 'if', startMs: 400, endMs: 560 },
      { text: 'you', startMs: 560, endMs: 740 },
      { text: 'feel', startMs: 740, endMs: 960 },
      { text: 'like', startMs: 960, endMs: 1150 },
      { text: 'youre', startMs: 1150, endMs: 1360 },
      { text: 'behind', startMs: 1360, endMs: 1680 },
      { text: 'the', startMs: 1680, endMs: 1800 },
      { text: 'curve', startMs: 1800, endMs: 2120 },
      { text: 'when', startMs: 2120, endMs: 2280 },
      { text: 'it', startMs: 2280, endMs: 2380 },
      { text: 'comes', startMs: 2380, endMs: 2620 },
      { text: 'to', startMs: 2620, endMs: 2740 },
      { text: 'claude', startMs: 2740, endMs: 3040 },
      { text: 'code', startMs: 3040, endMs: 3320 },
      { text: 'dont', startMs: 3500, endMs: 3680 },
      { text: 'worry.', startMs: 3680, endMs: 3900 },
    ],
    status: 'finalized',
    translationStatus: 'done',
    timingPrecision: 'word',
    stability: 'finalized',
    segmentedBy: 'llm',
  },
  {
    id: 'br-2',
    index: 1,
    startMs: 4200,
    endMs: 7100,
    rawText: 'wait why does v1.0 scale so well...',
    text: 'Wait, why does v1.0 scale so well...',
    translation: '等等，为什么 v1.0 扩展性这么强？',
    status: 'finalized',
    translationStatus: 'done',
    timingPrecision: 'cue',
    stability: 'finalized',
    segmentedBy: 'llm',
  },
];

describe('Blu-ray subtitle punctuation rule: stripTrailingSentencePeriod', () => {
  it('strips trailing Chinese and English single periods cleanly, including inside closing quotes/brackets', () => {
    expect(
      stripTrailingSentencePeriod('如果你觉得自己在 Claude Code 方面落后于人，别担心。'),
    ).toBe('如果你觉得自己在 Claude Code 方面落后于人，别担心');
    expect(
      stripTrailingSentencePeriod(
        "If you feel like you're behind the curve when it comes to Claude Code, don't worry.",
      ),
    ).toBe("If you feel like you're behind the curve when it comes to Claude Code, don't worry");
    expect(stripTrailingSentencePeriod('Deploying AI workflows at scale.')).toBe(
      'Deploying AI workflows at scale',
    );
    expect(stripTrailingSentencePeriod('Transform your workflow today.')).toBe(
      'Transform your workflow today',
    );

    // 穿透闭合引号与括号
    expect(stripTrailingSentencePeriod('别担心。”')).toBe('别担心”');
    expect(stripTrailingSentencePeriod('don\'t worry."')).toBe('don\'t worry"');
    expect(stripTrailingSentencePeriod('你好。」')).toBe('你好」');
    expect(stripTrailingSentencePeriod('（参见第一章。）')).toBe('（参见第一章）');
    expect(stripTrailingSentencePeriod('(see section 2.)')).toBe('(see section 2)');

    // 独立标点词或带前导空格的句尾词 token
    expect(stripTrailingSentencePeriod('.')).toBe('');
    expect(stripTrailingSentencePeriod('。')).toBe('');
    expect(stripTrailingSentencePeriod(' worry.')).toBe(' worry');

    // 多行字幕逐行去句尾句号
    expect(stripTrailingSentencePeriod('第一行对白。\n第二行对白。')).toBe(
      '第一行对白\n第二行对白',
    );
  });

  it('strictly preserves ellipses, question/exclamation marks, mid-sentence decimals (v1.0), and dotted initialisms (U.S.)', () => {
    // 省略号
    expect(stripTrailingSentencePeriod('Wait for it...')).toBe('Wait for it...');
    expect(stripTrailingSentencePeriod('Wait for it..."')).toBe('Wait for it..."');
    expect(stripTrailingSentencePeriod('Wait . . .')).toBe('Wait . . .');
    expect(stripTrailingSentencePeriod('欲言又止…')).toBe('欲言又止…');
    expect(stripTrailingSentencePeriod('欲言又止……')).toBe('欲言又止……');
    expect(stripTrailingSentencePeriod('欲言又止……”')).toBe('欲言又止……”');

    // 问号与感叹号
    expect(stripTrailingSentencePeriod('Are you ready?')).toBe('Are you ready?');
    expect(stripTrailingSentencePeriod('准备好了吗？')).toBe('准备好了吗？');
    expect(stripTrailingSentencePeriod('准备好了吗？”')).toBe('准备好了吗？”');
    expect(stripTrailingSentencePeriod('That is incredible!')).toBe('That is incredible!');
    expect(stripTrailingSentencePeriod('太惊艳了！')).toBe('太惊艳了！');

    // 句中小数点、版本号与首字母带点缩写
    expect(stripTrailingSentencePeriod('SubFlow v1.0')).toBe('SubFlow v1.0');
    expect(stripTrailingSentencePeriod('我们发布了 SubFlow v1.0。')).toBe(
      '我们发布了 SubFlow v1.0',
    );
    expect(stripTrailingSentencePeriod('We shipped SubFlow v1.0 today.')).toBe(
      'We shipped SubFlow v1.0 today',
    );
    expect(stripTrailingSentencePeriod('Available across the U.S.')).toBe(
      'Available across the U.S.',
    );
    expect(stripTrailingSentencePeriod('He moved to the U.K."')).toBe('He moved to the U.K."');
  });
});

describe('Schema v2 -> v3 Blu-ray settings migration & cache key stability', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sets default preset to bluray with SCHEMA_VERSION=4 while preserving v2 track cache keys', () => {
    expect(SCHEMA_VERSION).toBe(4);
    expect(SEGMENT_VERSION).toBe(2);
    expect(PROMPT_VERSION).toBe(2);
    expect(DEFAULT_SETTINGS.display.preset).toBe('bluray');
    expect(DEFAULT_SETTINGS.display.stripTrailingPeriod).toBe(true);
    expect(DEFAULT_SETTINGS.display.blurayTheme).toBe('classic-gold');
    expect(DEFAULT_SETTINGS.display.cinemaFontStyle).toBe('sans');
    expect(DEFAULT_SETTINGS.display.blurayGlowIntensity).toBe(0.85);

    // 升级 SCHEMA_VERSION=3 绝不能破坏既有 v2 IndexedDB 断句缓存键
    const baseKey = buildBaseKey({
      videoKey: 'youtube:claude123:main',
      sourceLang: 'en',
      origin: 'native-asr',
      segmentMode: 'llm',
    });
    expect(baseKey).toBe('v2|youtube:claude123:main|en|native-asr|llm|2');
  });

  it('smoothly migrates schemaVersion < 3 capsule users to bluray while respecting custom outline/external-bar & persisting v3', async () => {
    // 1. 旧版默认 capsule 用户 -> 自动升级为 bluray 并补齐蓝光参数
    const fromV2Capsule = normalizeSettings({
      schemaVersion: 2,
      display: {
        preset: 'capsule',
        primaryFontSizePx: 24,
      },
    });
    expect(fromV2Capsule.schemaVersion).toBe(SCHEMA_VERSION);
    expect(fromV2Capsule.display.preset).toBe('bluray');
    expect(fromV2Capsule.display.stripTrailingPeriod).toBe(true);
    expect(fromV2Capsule.display.blurayTheme).toBe('classic-gold');
    expect(fromV2Capsule.display.cinemaFontStyle).toBe('sans');
    expect(fromV2Capsule.display.blurayGlowIntensity).toBe(0.85);
    expect(fromV2Capsule.display.primaryFontSizePx).toBe(24);

    // 2. 旧版已手动选择 external-bar 或 outline 的用户 -> 保留其预设，同时补齐 v3+ 字段
    const fromV2ExternalBar = normalizeSettings({
      schemaVersion: 2,
      display: { preset: 'external-bar' },
    });
    expect(fromV2ExternalBar.schemaVersion).toBe(SCHEMA_VERSION);
    expect(fromV2ExternalBar.display.preset).toBe('external-bar');
    expect(fromV2ExternalBar.display.stripTrailingPeriod).toBe(true);

    const fromV2Outline = normalizeSettings({
      schemaVersion: 2,
      display: { preset: 'outline' },
    });
    expect(fromV2Outline.display.preset).toBe('outline');

    // 3. 已在 v3 中主动切回 capsule 并关闭去句号的用户 -> 严格尊重用户偏好
    const explicitV3Capsule = normalizeSettings({
      schemaVersion: 3,
      display: {
        preset: 'capsule',
        stripTrailingPeriod: false,
        blurayTheme: 'imax-ice',
        cinemaFontStyle: 'serif',
        blurayGlowIntensity: 0.6,
      },
    });
    expect(explicitV3Capsule.display.preset).toBe('capsule');
    expect(explicitV3Capsule.display.stripTrailingPeriod).toBe(false);
    expect(explicitV3Capsule.display.blurayTheme).toBe('imax-ice');
    expect(explicitV3Capsule.display.cinemaFontStyle).toBe('serif');
    expect(explicitV3Capsule.display.blurayGlowIntensity).toBe(0.6);

    // 4. getSettings() 读取旧 schemaVersion: 2 时自动持久化写回 schemaVersion: 3
    let storedBox: Record<string, unknown> = {
      [SETTINGS_STORAGE_KEY]: {
        schemaVersion: 2,
        display: { preset: 'capsule' },
      },
    };
    const setSpy = vi.fn(async (items: Record<string, unknown>) => {
      storedBox = { ...storedBox, ...items };
    });
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storedBox[key] })),
          set: setSpy,
        },
      },
    });

    const loaded = await getSettings();
    expect(loaded.schemaVersion).toBe(SCHEMA_VERSION);
    expect(loaded.display.preset).toBe('bluray');
    expect(setSpy).toHaveBeenCalledTimes(1);
    const persisted = storedBox[SETTINGS_STORAGE_KEY] as { schemaVersion: number; display: { preset: string } };
    expect(persisted.schemaVersion).toBe(SCHEMA_VERSION);
    expect(persisted.display.preset).toBe('bluray');
  });
});

describe('Blu-ray flagship ASS / SRT / VTT exporters', () => {
  it('exports Blu-ray grade ASS with WrapStyle:2, TV.709, BorderStyle=1, Outline=2.8, Shadow=1.4, \\fad(130,90)\\blur1.2, \\kf sweep, and accurate &HAABBGGRR themes', () => {
    // 默认即为 bluray + classic-gold + karaokeHighlight + stripTrailingPeriod
    const goldAss = exportToAss(BLURAY_CUES, { title: 'Claude Code Blu-ray' });

    expect(goldAss).toContain('PlayResX: 1920');
    expect(goldAss).toContain('PlayResY: 1080');
    expect(goldAss).toContain('ScaledBorderAndShadow: yes');
    expect(goldAss).toContain('WrapStyle: 2');
    expect(goldAss).toContain('YCbCr Matrix: TV.709');

    // classic-gold: 主行 #F8FAFC -> &H00FCFAF8，辅行 #F5C45E -> &H005EC4F5
    expect(hexToAssColor(BLURAY_THEME_PALETTES['classic-gold'].primaryColor, 1)).toBe('&H00FCFAF8');
    expect(hexToAssColor(BLURAY_THEME_PALETTES['classic-gold'].secondaryColor, 1)).toBe('&H005EC4F5');
    expect(goldAss).toMatch(
      /Style: Primary,Microsoft YaHei UI,\d+,&H00FCFAF8,[^,\n]+,&H0F0C0705,[^,\n]+,0,0,0,0,100,100,1\.2,0,1,2\.8,1\.4,2,/,
    );
    expect(goldAss).toMatch(
      /Style: Secondary,Microsoft YaHei UI,\d+,&H005EC4F5,[^,\n]+,&H0F0C0705,[^,\n]+,0,0,0,0,100,100,0\.4,0,1,2\.2,1\.4,2,/,
    );

    // 光学淡入淡出 + 边缘高斯柔化 + 去句尾句号 + \kf 逐厘秒扫光（剥离 ASS 标签后大小写/逗号完整、末尾无句号）
    expect(goldAss).toContain('{\\fad(130,90)\\blur1.2}如果你觉得自己在 Claude Code 方面落后于人，别担心\\N{\\rSecondary\\blur1.2}');
    expect(goldAss).toMatch(/\{\\kf\d+\}If \{\\kf\d+\}you /);

    const extractAssDialogueText = (line: string) =>
      line.split(',').slice(9).join(',').replace(/\{[^}]*\}/g, '');

    const dialogueLines = goldAss.split('\n').filter((line) => line.startsWith('Dialogue:'));
    expect(dialogueLines).toHaveLength(2);
    const plainCue1 = extractAssDialogueText(dialogueLines[0]);
    expect(plainCue1).toBe(
      "如果你觉得自己在 Claude Code 方面落后于人，别担心\\NIf you feel like you're behind the curve when it comes to Claude Code, don't worry",
    );

    // 第二句包含句中 v1.0、句尾问号 `？` 与省略号 `...` 必须完整保留
    const plainCue2 = extractAssDialogueText(dialogueLines[1]);
    expect(plainCue2).toBe('等等，为什么 v1.0 扩展性这么强？\\NWait, why does v1.0 scale so well...');

    // imax-ice + serif 楷宋字型
    const imaxSerifAss = exportToAss(BLURAY_CUES, {
      includeKaraokeTags: false,
      display: {
        preset: 'bluray',
        blurayTheme: 'imax-ice',
        cinemaFontStyle: 'serif',
      },
    });
    // #9AC5F4 -> R=9A, G=C5, B=F4 -> &H00F4C59A
    expect(imaxSerifAss).toContain('Style: Primary,KaiTi,');
    expect(imaxSerifAss).toContain('Style: Secondary,Georgia,');
    expect(imaxSerifAss).toContain('&H00F4C59A');

    // uhd-pure: #F4F5F8 -> &H00F8F5F4, #D6DCE8 -> &H00E8DCD6
    const uhdAss = exportToAss(BLURAY_CUES, {
      includeKaraokeTags: false,
      display: {
        preset: 'bluray',
        blurayTheme: 'uhd-pure',
      },
    });
    expect(uhdAss).toContain('&H00F8F5F4');
    expect(uhdAss).toContain('&H00E8DCD6');
  });

  it('applies stripTrailingSentencePeriod to SRT and VTT exports when stripTrailingPeriod !== false', () => {
    const srt = exportToSrt(BLURAY_CUES, 'bilingual-trans-top');
    expect(srt).toContain(
      "如果你觉得自己在 Claude Code 方面落后于人，别担心\nIf you feel like you're behind the curve when it comes to Claude Code, don't worry",
    );
    expect(srt).toContain('等等，为什么 v1.0 扩展性这么强？\nWait, why does v1.0 scale so well...');

    const vtt = exportToVtt(BLURAY_CUES, 'bilingual-trans-top');
    expect(vtt).toContain(
      "如果你觉得自己在 Claude Code 方面落后于人，别担心\nIf you feel like you're behind the curve when it comes to Claude Code, don't worry",
    );

    const vttKeep = exportToVtt(BLURAY_CUES, 'bilingual-trans-top', {
      display: { stripTrailingPeriod: false },
    });
    expect(vttKeep).toContain('如果你觉得自己在 Claude Code 方面落后于人，别担心。');
    expect(vttKeep).toContain("when it comes to Claude Code, don't worry.");
  });
});
