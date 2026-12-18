// 纯文本与多语字符处理工具（零 DOM 依赖）

const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]/;
const CJK_CHAR_GLOBAL_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]/g;
const FULLWIDTH_RE = /[\u3000-\u303f\uff00-\uffef]/;
/** 不使用空格分词的连续书写文字（汉字、日语假名、泰文/老挝文、高棉文；注意：韩语谚文 \uac00-\ud7af 使用空格分词，严禁归入！） */
const UNSPACED_SCRIPT_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\u0e00-\u0eff\u1780-\u17ff]/;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
const JAPANESE_KANA_RE = /[\u3040-\u30ff\uff66-\uff9f]/;
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const CYRILLIC_RE = /[\u0400-\u04ff]/;
const UKRAINIAN_CYRILLIC_RE = /[іїєґІЇЄҐ]/;
const ARABIC_RE = /[\u0600-\u06ff\u0750-\u077f]/;
const PERSIAN_SPECIFIC_RE = /[پچژگ]/;
const HEBREW_RE = /[\u0590-\u05ff]/;
const THAI_RE = /[\u0e00-\u0e7f]/;
const DEVANAGARI_RE = /[\u0900-\u097f]/;
const BENGALI_RE = /[\u0980-\u09ff]/;
const GREEK_RE = /[\u0370-\u03ff]/;
const LATIN_WORD_RE = /[\p{L}]/u;

/** 常见强终结标点（中英日通用） */
export const STRONG_PUNCT_END_RE = /[.?!。？！…]+["'”’)\]]*$/;
/** 常见弱停顿标点 */
export const WEAK_PUNCT_END_RE = /[,;:，、；：]+["'”’)\]]*$/;
/** 英文常见缩写（结尾句点不视作断句） */
export const LATIN_ABBREV_RE =
  /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|U\.K|No|Fig|Inc|Ltd|Corp)\.$/i;

export function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch);
}

/** 判断文本是否以 CJK（中日韩，不含韩语空格分词时按字计）为主 */
export function isCjkDominant(text: string): boolean {
  const cleaned = text.replace(/\s+/g, '');
  if (!cleaned) return false;
  const matches = cleaned.match(CJK_CHAR_GLOBAL_RE);
  if (!matches) return false;
  return matches.length / cleaned.length >= 0.35;
}

export function isCjkLanguage(lang?: string): boolean {
  if (!lang) return false;
  const lower = lang.toLowerCase();
  return (
    lower.startsWith('zh') ||
    lower.startsWith('yue') ||
    lower.startsWith('ja') ||
    lower.startsWith('jp') ||
    lower.startsWith('ko')
  );
}

/** 判断字符是否属于无需词间空格的连续书写文字（中/日/泰/老挝/高棉，不含韩语谚文） */
export function isUnspacedScriptChar(ch: string): boolean {
  return UNSPACED_SCRIPT_CHAR_RE.test(ch);
}

/**
 * 基于高置信度文字脚本特征快速推断源语言代码（零网络开销，< 0.1ms）：
 * - 含平假名/片假名 -> `'ja'`
 * - 含谚文（且无主导假名） -> `'ko'`
 * - 含汉字且无假名/谚文 -> `'zh-CN'`
 * - 西里尔字母（含乌克兰特有字母 -> `'uk'`，否则 `'ru'`）
 * - 阿拉伯字母 -> `'ar'`（波斯特有字母高频时 -> `'fa'`）
 * - 希伯来字母 -> `'he'`，泰文 -> `'th'`，希腊字母 -> `'el'`，天城文 -> `'hi'`，孟加拉文 -> `'bn'`
 */
export function detectScriptLanguageHint(text?: string): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  let kana = 0;
  let hangul = 0;
  let han = 0;
  let cyrillic = 0;
  let ukrainian = 0;
  let arabic = 0;
  let persian = 0;
  let hebrew = 0;
  let thai = 0;
  let greek = 0;
  let devanagari = 0;
  let bengali = 0;

  const limit = Math.min(trimmed.length, 1600);
  for (let i = 0; i < limit; i++) {
    const ch = trimmed[i];
    const code = ch.charCodeAt(0);
    if (code < 0x0370) continue;

    if (JAPANESE_KANA_RE.test(ch)) kana++;
    else if (HANGUL_RE.test(ch)) hangul++;
    else if (HAN_RE.test(ch)) han++;
    else if (CYRILLIC_RE.test(ch)) {
      cyrillic++;
      if (UKRAINIAN_CYRILLIC_RE.test(ch)) ukrainian++;
    } else if (ARABIC_RE.test(ch)) {
      arabic++;
      if (PERSIAN_SPECIFIC_RE.test(ch)) persian++;
    } else if (HEBREW_RE.test(ch)) hebrew++;
    else if (THAI_RE.test(ch)) thai++;
    else if (GREEK_RE.test(ch)) greek++;
    else if (DEVANAGARI_RE.test(ch)) devanagari++;
    else if (BENGALI_RE.test(ch)) bengali++;
  }

  // 日语（假名 + 汉字）vs 韩语（谚文）仲裁
  if (kana > 0 && kana + han >= hangul) {
    return 'ja';
  }
  if (hangul > 0) {
    return 'ko';
  }

  // 非东亚高区分度独立字母体系
  const nonCjkCandidates: Array<{ lang: string; count: number }> = [
    { lang: ukrainian > 0 ? 'uk' : 'ru', count: cyrillic },
    { lang: persian >= 2 ? 'fa' : 'ar', count: arabic },
    { lang: 'he', count: hebrew },
    { lang: 'th', count: thai },
    { lang: 'el', count: greek },
    { lang: 'hi', count: devanagari },
    { lang: 'bn', count: bengali },
  ];
  nonCjkCandidates.sort((a, b) => b.count - a.count);
  if (nonCjkCandidates[0].count > 0 && nonCjkCandidates[0].count >= han) {
    return nonCjkCandidates[0].lang;
  }

  if (han > 0) {
    return 'zh-CN';
  }

  return undefined;
}

/**
 * 统计字幕显示宽度：
 * - 若 isCjk=true：全角/CJK 计 1.0，半角计 0.5（便于与 maxCharsCjk ~22 对齐）
 * - 若 isCjk=false：拉丁/ASCII 计 1.0，CJK 计 1.8（便于与 maxCharsLatin ~42 对齐）
 */
export function measureDisplayWidth(text: string, cjkMode?: boolean): number {
  const len = text.length;
  if (len === 0) return 0;

  // 纯拉丁/ASCII 快速路径（码点 < 0x3000 绝不命中 CJK 或全角区间，零正则零迭代器开销）
  let hasHighCode = false;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) >= 0x3000) {
      hasHighCode = true;
      break;
    }
  }
  if (!hasHighCode) {
    const useCjk = cjkMode ?? false;
    return useCjk ? len * 0.5 : len;
  }

  const useCjk = cjkMode ?? isCjkDominant(text);
  let width = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0x3000 && (CJK_CHAR_RE.test(ch) || FULLWIDTH_RE.test(ch))) {
      width += useCjk ? 1 : 1.8;
    } else {
      width += useCjk ? 0.5 : 1;
    }
  }
  return width;
}

/** 统计字符发音权重（用于无词级时间戳的句内比例插值） */
export function measureSpeechWeight(text: string): number {
  let weight = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) {
      weight += 1.0;
    } else if (/\s/.test(ch)) {
      weight += 0.15;
    } else if (/\d/.test(ch)) {
      weight += 0.5;
    } else if (/[.,!?;:，。！？；：、…]/.test(ch)) {
      weight += 0.4;
    } else {
      weight += 0.35;
    }
  }
  return weight;
}

/** 解码常见 HTML 实体（零 DOM 实现，兼容 YouTube / VTT / SRT） */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

/** 移除控制字符、零宽字符与多余空白（保留单空格） */
export function sanitizeSubtitleText(input: string, preserveNewlines = false): string {
  const withoutBom = input.replace(/^\uFEFF/, '');
  const withoutCtrl = withoutBom.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D]/g, '');
  const decoded = decodeHtmlEntities(withoutCtrl);
  if (preserveNewlines) {
    return decoded
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }
  return decoded.replace(/\s+/g, ' ').trim();
}

/**
 * 彻底剥离推理大模型（Qwen3 / DeepSeek-R1 / Claude / o-series 中转）输出的思考过程块：
 * - `<think>...</think>` 与 `<thinking>...</thinking>`
 * - 模板预置 `<think>` 导致的孤立前置思考与 `</think>` / `</thinking>`
 * - 达到 max_tokens 截断未闭合的 `<think>...$` / `<thinking>...$`
 */
export function stripReasoningBlocks(raw: string): string {
  if (!raw) return '';
  let cleaned = raw.replace(/<think(?:ing)?(?:\s[^>]*)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  if (/<\/think(?:ing)?>/i.test(cleaned)) {
    cleaned = cleaned.replace(/^[\s\S]*?<\/think(?:ing)?>/i, '');
  }
  cleaned = cleaned.replace(/<think(?:ing)?(?:\s[^>]*)?>[\s\S]*$/gi, '');
  return cleaned.trim();
}

/** 剥离 HTML/WebVTT 标签（不包含时间戳标签时的纯文本清洗） */
export function stripMarkupTags(input: string): string {
  return input.replace(/<\/?[^>]+>/g, '');
}

/** 用于 Diff 对齐的规范化（小写、NFKC、去除标点与空白） */
export function normalizeForAlignment(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

function isNoSpacePunctRight(ch: string): boolean {
  return (
    ch === ',' ||
    ch === '.' ||
    ch === ';' ||
    ch === ':' ||
    ch === '!' ||
    ch === '?' ||
    ch === '%' ||
    ch === ')' ||
    ch === '}' ||
    ch === ']'
  );
}

function isNoSpaceOpenLeft(ch: string): boolean {
  return (
    ch === '(' ||
    ch === '{' ||
    ch === '[' ||
    ch === '\u201c' ||
    ch === '\u2018'
  );
}

/** 将两个相邻文本片段智能拼接（英文/韩语等分词语言保留空格，中日泰等连续书写文字不额外加空格） */
export function joinTokensText(
  tokens: ReadonlyArray<{ text: string; hasLeadingSpace?: boolean }>,
): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const part = token.text.trim();
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    const prevLast = out[out.length - 1];
    const currFirst = part[0];
    const prevCode = prevLast.charCodeAt(0);
    const currCode = currFirst.charCodeAt(0);
    const unspacedOrFullwidth =
      (prevCode >= 0x0e00 && (UNSPACED_SCRIPT_CHAR_RE.test(prevLast) || FULLWIDTH_RE.test(prevLast))) ||
      (currCode >= 0x0e00 && (UNSPACED_SCRIPT_CHAR_RE.test(currFirst) || FULLWIDTH_RE.test(currFirst)));
    const needNoSpace =
      unspacedOrFullwidth || isNoSpacePunctRight(currFirst) || isNoSpaceOpenLeft(prevLast);
    if (token.hasLeadingSpace === false && !needNoSpace) {
      // 保留英文/韩语/欧洲语言词间至少一个空格，除非是显式连字符/缩写撇号片段
      const isContraction =
        ((currFirst === "'" || currFirst === '’') && part.length > 1 && LATIN_WORD_RE.test(part[1])) ||
        ((prevLast === "'" || prevLast === '’') &&
          out.length >= 2 &&
          LATIN_WORD_RE.test(out[out.length - 2])) ||
        currFirst === '-' ||
        prevLast === '-';
      out += isContraction ? part : ` ${part}`;
    } else if (needNoSpace) {
      out += part;
    } else {
      out += ` ${part}`;
    }
  }
  return out;
}

/** 粗略检查译文是否包含目标语言的典型文字（用于检测“未翻译直接复制原文”） */
export function containsTargetScript(text: string, targetLang: string): boolean {
  const lower = targetLang.toLowerCase();
  if (lower.startsWith('zh') || lower.startsWith('yue')) return HAN_RE.test(text);
  if (lower.startsWith('ja')) return JAPANESE_KANA_RE.test(text) || HAN_RE.test(text);
  if (lower.startsWith('ko')) return HANGUL_RE.test(text);
  if (lower.startsWith('ru') || lower.startsWith('uk')) return CYRILLIC_RE.test(text);
  if (lower.startsWith('ar') || lower.startsWith('fa')) return ARABIC_RE.test(text);
  if (lower.startsWith('he')) return HEBREW_RE.test(text);
  if (lower.startsWith('th')) return THAI_RE.test(text);
  if (lower.startsWith('hi')) return DEVANAGARI_RE.test(text);
  if (lower.startsWith('bn')) return BENGALI_RE.test(text);
  if (lower.startsWith('el')) return GREEK_RE.test(text);
  return LATIN_WORD_RE.test(text);
}

/** 计算两个规范化字符串的字符级 Sørensen–Dice 相似度（0..1） */
export function diceSimilarity(a: string, b: string): number {
  const na = normalizeForAlignment(a);
  const nb = normalizeForAlignment(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length === 1 || nb.length === 1) {
    return na.includes(nb) || nb.includes(na) ? 0.5 : 0;
  }
  const bigrams = new Map<string, number>();
  for (let i = 0; i < na.length - 1; i++) {
    const bg = na.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < nb.length - 1; i++) {
    const bg = nb.slice(i, i + 2);
    const count = bigrams.get(bg) ?? 0;
    if (count > 0) {
      intersection++;
      bigrams.set(bg, count - 1);
    }
  }
  return (2 * intersection) / (na.length - 1 + (nb.length - 1));
}

const TRAILING_CLOSING_WRAPPERS_RE = /[”"’'」』）)】\]》〉｝}]*$/;
const TRAILING_MULTI_INITIALISM_RE = /(?:^|[^A-Za-z0-9.])(?:[A-Za-z]\.){2,}$/;

function stripSingleLineTrailingPeriod(line: string): string {
  if (!line) return line;
  const trimmedEnd = line.replace(/[ \t]+$/, '');
  if (!trimmedEnd) return line;

  const closingMatch = TRAILING_CLOSING_WRAPPERS_RE.exec(trimmedEnd);
  const closing = closingMatch ? closingMatch[0] : '';
  const core = closing ? trimmedEnd.slice(0, trimmedEnd.length - closing.length) : trimmedEnd;
  if (!core) return line;

  const lastChar = core[core.length - 1];

  // 中文全角句号 `。` 或全角英文句点 `．`（保护异常双句点省略 `．．`）
  if (lastChar === '。' || lastChar === '．') {
    if (lastChar === '．' && core.length >= 2 && core[core.length - 2] === '．') {
      return line;
    }
    return `${core.slice(0, -1)}${closing}`;
  }

  // 英文半角单句号 `.`
  if (lastChar === '.') {
    // 1. 严格保护连续多点省略号 `..` / `...` 与带空格省略号 `. . .`
    if (core.length >= 2 && core[core.length - 2] === '.') {
      return line;
    }
    if (/\.\s+\.$/.test(core)) {
      return line;
    }
    // 2. 保护句尾多字母带点缩写（如 `U.S.`、`U.K.`、`e.g.`、`i.e.`）
    if (TRAILING_MULTI_INITIALISM_RE.test(core)) {
      return line;
    }
    return `${core.slice(0, -1)}${closing}`;
  }

  return line;
}

/**
 * 蓝光影视字幕标点规范：精准剥离每句（或每行）末尾的中文句号 `。` 与英文单句号 `.`
 * - 支持穿透句尾闭合引号与括号（如 `别担心。”` -> `别担心”`，`don't worry."` -> `don't worry"`，`你好。」` -> `你好」`）
 * - 100% 保留省略号 `...` / `…` / `……`、问号 `?` / `？`、感叹号 `!` / `！`、句中逗号/小数点（`v1.0`）及缩写（`U.S.`）
 */
export function stripTrailingSentencePeriod(text: string): string {
  if (!text) return text;
  if (!text.includes('\n')) {
    return stripSingleLineTrailingPeriod(text);
  }
  return text
    .split('\n')
    .map((line) => {
      const hasCr = line.endsWith('\r');
      const cleanLine = hasCr ? line.slice(0, -1) : line;
      const stripped = stripSingleLineTrailingPeriod(cleanLine);
      return hasCr ? `${stripped}\r` : stripped;
    })
    .join('\n');
}
