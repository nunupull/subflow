// ============================================================
// SubFlow AI 字幕 — SubStation Alpha (.ass) 蓝光原盘压制级特效字幕导出器
// 标准 V4+ Styles (1920x1080, TV.709, WrapStyle: 2)，精准映射 #RRGGBB + 透明度 -> &HAABBGGRR、
// 蓝光原盘光学外扩描边 (BorderStyle=1, Outline=2.8, Shadow=1.4, \fad(130,90)\blur1.2, \kf<cs>)、
// 沉浸胶囊/外置底栏 (BorderStyle=3) vs 影院描边 (BorderStyle=1) 及双语 \N{\rSecondary}
// 可直接用于 PotPlayer / MPV / VLC / FFmpeg libass 渲染压制
// ============================================================

import {
  BLURAY_THEME_PALETTES,
  CINEMA_FONT_STACKS,
  DEFAULT_SETTINGS,
} from '../../shared/constants';
import type {
  BlurayTheme,
  CinemaFontStyle,
  ExtensionSettings,
  SubtitleCue,
  SubtitleExportContent,
  WordToken,
} from '../../shared/types';
import { stripTrailingSentencePeriod } from '../utils/text';

export interface AssExportOptions {
  content?: SubtitleExportContent;
  title?: string;
  display?: Partial<ExtensionSettings['display']>;
  playResX?: number;
  playResY?: number;
  fontName?: string;
  includeKaraokeTags?: boolean;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n: number): string {
  return clampByte(n).toString(16).toUpperCase().padStart(2, '0');
}

/**
 * 将 CSS `#RRGGBB` / `#RGB` 与不透明度 `opacity (0..1)` 转换为 ASS `&HAABBGGRR`
 * 注意：ASS 的 AA 为透明度（00 = 完全不透明，FF = 完全透明），颜色字节顺序为蓝绿红 BBGGRR。
 */
export function hexToAssColor(hex: string, opacity = 1): string {
  const cleaned = hex.trim().replace(/^#/, '');
  let r = 255;
  let g = 255;
  let b = 255;

  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    r = Number.parseInt(cleaned[0] + cleaned[0], 16);
    g = Number.parseInt(cleaned[1] + cleaned[1], 16);
    b = Number.parseInt(cleaned[2] + cleaned[2], 16);
  } else if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    r = Number.parseInt(cleaned.slice(0, 2), 16);
    g = Number.parseInt(cleaned.slice(2, 4), 16);
    b = Number.parseInt(cleaned.slice(4, 6), 16);
  }

  const clampedOpacity = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;
  const alphaInvert = clampByte((1 - clampedOpacity) * 255);
  return `&H${toHex2(alphaInvert)}${toHex2(b)}${toHex2(g)}${toHex2(r)}`;
}

/**
 * 将毫秒转换为 ASS 时间戳 `H:MM:SS.CC`（精确到厘秒并正确进位，杜绝 `.100`）
 */
export function formatAssTimestamp(ms: number): string {
  const totalCs = Math.max(0, Math.round(ms / 10));
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  return (
    `${hours}:` +
    `${String(min).padStart(2, '0')}:` +
    `${String(sec).padStart(2, '0')}.` +
    `${String(cs).padStart(2, '0')}`
  );
}

/** 转义 ASS 事件正文中的花括号与换行符（可保留外围空白供分词拼接使用） */
function escapeAssSegment(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .replace(/\r?\n/g, '\\N');
}

/** 转义 ASS 事件正文中的花括号与换行符 */
export function escapeAssText(text: string): string {
  return escapeAssSegment(text).trim();
}

function normalizeTokenForKaraoke(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, '');
}

/**
 * 构建无损格式化的 ASS `\kf<cs>` 逐厘秒扫光行：
 * 将已恢复大小写/标点（且按需去句尾句号）的展示原文无损对齐到 `cue.words` 词级时间轴，
 * 既保证扫光与真实人声停顿同步，又确保剥离标签后的正文与 `formattedText` 100% 一致。
 */
function buildKaraokeAssLine(
  formattedText: string,
  words: ReadonlyArray<WordToken> | undefined,
  cueStartMs: number,
  cueEndMs: number,
): string {
  if (!formattedText) return '';
  if (!words || words.length === 0) {
    return escapeAssText(formattedText);
  }

  const tokenRe = /([A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/g;
  const pieces: Array<{ kind: 'text' | 'word'; raw: string; wordIdx?: number }> = [];
  let lastIndex = 0;
  let wordCounter = 0;
  let match = tokenRe.exec(formattedText);

  while (match !== null) {
    if (match.index > lastIndex) {
      pieces.push({ kind: 'text', raw: formattedText.slice(lastIndex, match.index) });
    }
    pieces.push({ kind: 'word', raw: match[0], wordIdx: wordCounter++ });
    lastIndex = match.index + match[0].length;
    match = tokenRe.exec(formattedText);
  }
  if (lastIndex < formattedText.length) {
    pieces.push({ kind: 'text', raw: formattedText.slice(lastIndex) });
  }

  if (wordCounter === 0) {
    return escapeAssText(formattedText);
  }

  const timings = new Array<{ startMs: number; endMs: number }>(wordCounter);
  let wCursor = 0;
  const wordPieces = pieces.filter((p) => p.kind === 'word');

  for (let i = 0; i < wordPieces.length; i++) {
    const targetNorm = normalizeTokenForKaraoke(wordPieces[i].raw);
    let matchedIdx = -1;
    const maxLookahead = Math.min(words.length - 1, wCursor + 4);
    for (let k = wCursor; k <= maxLookahead; k++) {
      const candidateNorm = normalizeTokenForKaraoke(words[k].text);
      if (
        candidateNorm &&
        targetNorm &&
        (candidateNorm === targetNorm ||
          candidateNorm.startsWith(targetNorm) ||
          targetNorm.startsWith(candidateNorm))
      ) {
        matchedIdx = k;
        break;
      }
    }

    if (matchedIdx !== -1) {
      const tok = words[matchedIdx];
      timings[i] = { startMs: tok.startMs, endMs: Math.max(tok.startMs + 40, tok.endMs) };
      wCursor = matchedIdx + 1;
    } else {
      const prevEnd = i > 0 ? timings[i - 1].endMs : cueStartMs;
      const nextStart = wCursor < words.length ? words[wCursor].startMs : cueEndMs;
      const safeStart = Math.max(cueStartMs, prevEnd);
      const safeEnd = Math.max(safeStart + 50, nextStart);
      timings[i] = { startMs: safeStart, endMs: safeEnd };
    }
  }

  const out: string[] = [];
  let cursorMs = cueStartMs;

  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const piece = pieces[pIdx];
    if (piece.kind === 'text') {
      out.push(escapeAssSegment(piece.raw));
      continue;
    }

    const timing = timings[piece.wordIdx!];
    const gapMs = Math.max(0, timing.startMs - cursorMs);
    if (gapMs >= 50) {
      const gapCs = Math.round(gapMs / 10);
      if (gapCs > 0) {
        out.push(`{\\k${gapCs}}`);
      }
      cursorMs = timing.startMs;
    }
    const durCs = Math.max(4, Math.round(Math.max(40, timing.endMs - cursorMs) / 10));
    cursorMs = Math.max(cursorMs, timing.endMs);
    out.push(`{\\kf${durCs}}${escapeAssSegment(piece.raw)}`);
  }

  return out.join('').trim();
}

function resolveBlurayTheme(theme: unknown): BlurayTheme {
  if (theme === 'classic-gold' || theme === 'imax-ice' || theme === 'uhd-pure') {
    return theme;
  }
  return 'classic-gold';
}

function resolveCinemaFont(style: unknown): CinemaFontStyle {
  return style === 'serif' ? 'serif' : 'sans';
}

export function exportToAss(
  cues: ReadonlyArray<SubtitleCue>,
  options: AssExportOptions = {},
): string {
  const display: ExtensionSettings['display'] = {
    ...DEFAULT_SETTINGS.display,
    ...(options.display ?? {}),
  };
  const content = options.content ?? display.mode ?? 'bilingual-trans-top';
  const playResX = options.playResX ?? 1920;
  const playResY = options.playResY ?? 1080;
  const title = (options.title ?? 'SubFlow AI Subtitles').replace(/\r?\n/g, ' ').trim();

  const isBlurayMode = display.preset === 'bluray';
  const isOutlineMode =
    isBlurayMode ||
    display.preset === 'outline' ||
    (display.preset !== 'external-bar' && display.backgroundOpacity <= 0.05);
  const borderStyle = isOutlineMode ? 1 : 3;
  const wrapStyle = isBlurayMode ? 2 : 0;

  const blurayTheme = resolveBlurayTheme(display.blurayTheme);
  const cinemaFont = resolveCinemaFont(display.cinemaFontStyle);
  const palette = BLURAY_THEME_PALETTES[blurayTheme];
  const fontPack = CINEMA_FONT_STACKS[cinemaFont];

  const explicitFont = options.fontName ? options.fontName.replace(/,/g, ' ').trim() : '';
  const primaryFontName =
    explicitFont || (isBlurayMode ? fontPack.assPrimaryFont : 'Microsoft YaHei UI');
  const secondaryFontName =
    explicitFont || (isBlurayMode ? fontPack.assSecondaryFont : 'Microsoft YaHei UI');

  const effectiveBgOpacity =
    display.preset === 'external-bar'
      ? Math.max(0.88, display.backgroundOpacity || 0.92)
      : display.backgroundOpacity;

  const resolvedPrimaryHex = isBlurayMode
    ? options.display?.primaryColor ?? palette.primaryColor
    : display.primaryColor;
  const resolvedSecondaryHex = isBlurayMode
    ? options.display?.secondaryColor ?? palette.secondaryColor
    : display.secondaryColor;

  const primaryAssColor = hexToAssColor(resolvedPrimaryHex, 1);
  const secondaryAssColor = hexToAssColor(resolvedSecondaryHex, 1);
  const karaokePreSweepPrimary = hexToAssColor(resolvedPrimaryHex, 0.58);
  const karaokePreSweepSecondary = hexToAssColor(resolvedSecondaryHex, 0.58);

  const glowIntensity = Number.isFinite(display.blurayGlowIntensity)
    ? Math.max(0, Math.min(1, display.blurayGlowIntensity))
    : 0.85;

  const outlineAssColor = isBlurayMode
    ? hexToAssColor('#05070C', 0.94)
    : isOutlineMode
      ? hexToAssColor('#000000', 0.92)
      : hexToAssColor(display.backgroundColor, effectiveBgOpacity);
  const backAssColor = isBlurayMode
    ? hexToAssColor('#000000', Number((0.45 + 0.35 * glowIntensity).toFixed(2)))
    : isOutlineMode
      ? hexToAssColor('#000000', display.textShadow ? 0.65 : 0)
      : hexToAssColor(display.backgroundColor, effectiveBgOpacity);

  // 将浏览器视口 px 字号等比放大至 1080p 画布
  const scaleFactor = (playResY / 1080) * 2.15;
  const primaryFontSize = Math.max(
    22,
    Math.min(120, Math.round(display.primaryFontSizePx * scaleFactor)),
  );
  const secondaryFontSize = Math.max(
    18,
    Math.min(100, Math.round(display.secondaryFontSizePx * scaleFactor)),
  );

  const primaryOutlineWidth = isBlurayMode ? 2.8 : isOutlineMode ? 2.4 : 10;
  const secondaryOutlineWidth = isBlurayMode
    ? 2.2
    : Math.max(2, Number((primaryOutlineWidth * 0.85).toFixed(1)));
  const shadowDepth = isBlurayMode ? 1.4 : isOutlineMode ? (display.textShadow ? 1.4 : 0) : 0;
  const primarySpacing = isBlurayMode ? 1.2 : 0;
  const secondarySpacing = isBlurayMode ? 0.4 : 0;

  const marginLR = Math.max(
    40,
    Math.round(((100 - Math.min(96, Math.max(40, display.maxWidthPercent))) / 200) * playResX),
  );
  const marginV =
    display.preset === 'external-bar'
      ? Math.round((28 * playResY) / 1080)
      : Math.max(
          24,
          Math.min(
            Math.round(playResY * 0.45),
            Math.round(((100 - display.positionYPercent) / 100) * playResY * 0.6),
          ),
        );

  const customX =
    Math.abs((display.positionXPercent ?? 50) - 50) >= 2
      ? Math.round(((display.positionXPercent ?? 50) / 100) * playResX)
      : null;
  const customY = customX !== null ? playResY - marginV : null;

  const headerLines = [
    '[Script Info]',
    '; Generated by SubFlow AI Subtitle v1.0',
    `Title: ${title}`,
    'ScriptType: v4.00+',
    `WrapStyle: ${wrapStyle}`,
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Primary,${primaryFontName},${primaryFontSize},${primaryAssColor},${karaokePreSweepPrimary},${outlineAssColor},${backAssColor},0,0,0,0,100,100,${primarySpacing},0,${borderStyle},${primaryOutlineWidth},${shadowDepth},2,${marginLR},${marginLR},${marginV},1`,
    `Style: Secondary,${secondaryFontName},${secondaryFontSize},${secondaryAssColor},${karaokePreSweepSecondary},${outlineAssColor},${backAssColor},0,0,0,0,100,100,${secondarySpacing},0,${borderStyle},${secondaryOutlineWidth},${shadowDepth},2,${marginLR},${marginLR},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const shouldStripPeriod = display.stripTrailingPeriod !== false;
  const enableKaraoke =
    options.includeKaraokeTags ?? (isBlurayMode && Boolean(display.karaokeHighlight));
  const includeSpeaker = Boolean(display.showSpeakerLabel || display.showSpeaker);
  const posPrefix = customX !== null && customY !== null ? `{\\pos(${customX},${customY})}` : '';
  const blurayLeadTag = isBlurayMode ? '{\\fad(130,90)\\blur1.2}' : '';
  const secondaryResetTag = isBlurayMode ? '{\\rSecondary\\blur1.2}' : '{\\rSecondary}';

  const eventLines: string[] = [];
  for (const cue of cues) {
    const rawOrig = cue.text.trim();
    const rawTrans = (cue.translation ?? '').trim();
    const origClean = shouldStripPeriod ? stripTrailingSentencePeriod(rawOrig) : rawOrig;
    const transClean = shouldStripPeriod ? stripTrailingSentencePeriod(rawTrans) : rawTrans;
    if (!origClean && !transClean) continue;

    const endMsSafe = Math.max(cue.startMs + 80, cue.endMs);
    const origFormatted =
      enableKaraoke && cue.words && cue.words.length > 0
        ? buildKaraokeAssLine(origClean, cue.words, cue.startMs, endMsSafe)
        : escapeAssText(origClean);
    const transFormatted = escapeAssText(transClean);
    const speakerTag =
      includeSpeaker && cue.speaker ? `[${escapeAssText(cue.speaker)}] ` : '';

    let bodyText = '';
    let baseStyle = 'Primary';

    switch (content) {
      case 'original-only': {
        if (!origFormatted) continue;
        bodyText = `${speakerTag}${origFormatted}`;
        baseStyle = 'Primary';
        break;
      }
      case 'translation-only': {
        const line = transFormatted || origFormatted;
        if (!line) continue;
        bodyText = `${speakerTag}${line}`;
        baseStyle = 'Primary';
        break;
      }
      case 'bilingual-orig-top': {
        if (origFormatted && transFormatted) {
          bodyText = `${speakerTag}${origFormatted}\\N${secondaryResetTag}${posPrefix}${transFormatted}`;
        } else {
          bodyText = `${speakerTag}${origFormatted || transFormatted}`;
        }
        baseStyle = 'Primary';
        break;
      }
      case 'bilingual-trans-top':
      default: {
        if (transFormatted && origFormatted) {
          bodyText = `${speakerTag}${transFormatted}\\N${secondaryResetTag}${posPrefix}${origFormatted}`;
        } else {
          bodyText = `${speakerTag}${transFormatted || origFormatted}`;
        }
        baseStyle = 'Primary';
        break;
      }
    }

    const start = formatAssTimestamp(cue.startMs);
    const end = formatAssTimestamp(endMsSafe);
    const actorName = (cue.speaker ?? '').replace(/[,;\r\n]+/g, ' ').trim();

    eventLines.push(
      `Dialogue: 0,${start},${end},${baseStyle},${actorName},0,0,0,,${blurayLeadTag}${posPrefix}${bodyText}`,
    );
  }

  return [...headerLines, ...eventLines, ''].join('\n');
}
