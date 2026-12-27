// ============================================================
// SubFlow v2.0 — 双阶段混合 AI 专家路由器（Stage 1: < 1ms 确定性启发式引擎）
// 综合 URL/Hostname/Path + Title/Headings/Description + 代码密度/数学公式
// + 音乐 MV/Live/歌词/多语种特征，彻底攻克视频平台与泛域名网站的专家盲区！
// 零 DOM / 零 chrome.* 依赖
// ============================================================

import type { BuiltinAiExpertId, CustomAiExpert } from '../../shared/types';
import { resolveAiExpert } from './experts';

export interface AiExpertRouteSignals {
  url?: string;
  title?: string;
  description?: string;
  metaDescription?: string;
  channelName?: string;
  platform?: string;
  headings?: ReadonlyArray<string>;
  sampleText?: string;
  candidateTerms?: ReadonlyArray<string>;
  jsonLdTypes?: ReadonlyArray<string>;
  /** 0..1 代码字符/节点密度 */
  codeDensity?: number;
  /** 是否存在 KaTeX / MathJax / <math> 公式 */
  hasMath?: boolean;
  surface?: 'subtitle';
  customExperts?: ReadonlyArray<CustomAiExpert>;
}

export interface AiExpertRouteResult {
  expertId: string;
  badge: string;
  confidence: number;
  matchedSignals: string[];
}

type ScorableExpertId = Exclude<BuiltinAiExpertId, 'auto' | 'general' | 'literal'>;

const VIDEO_HOSTS = [
  'youtube.com',
  'youtu.be',
  'bilibili.com',
  'b23.tv',
  'vimeo.com',
  'ted.com',
  'netflix.com',
  'coursera.org',
  'udemy.com',
  'edx.org',
];

const HOST_RULES: ReadonlyArray<{
  expertId: ScorableExpertId;
  weight: number;
  hosts: readonly string[];
}> = [
  {
    expertId: 'academic',
    weight: 0.88,
    hosts: [
      'arxiv.org',
      'ar5iv.labs.arxiv.org',
      'ar5iv.org',
      'openreview.net',
      'nature.com',
      'science.org',
      'ieeexplore.ieee.org',
      'ieee.org',
      'dl.acm.org',
      'springer.com',
      'link.springer.com',
      'sciencedirect.com',
      'jstor.org',
      'scholar.google.com',
      'biorxiv.org',
      'medrxiv.org',
      'aclanthology.org',
      'neurips.cc',
      'icml.cc',
      'cvf.com',
    ],
  },
  {
    expertId: 'medical',
    weight: 0.9,
    hosts: [
      'ncbi.nlm.nih.gov',
      'pubmed.ncbi.nlm.nih.gov',
      'mayoclinic.org',
      'webmd.com',
      'thelancet.com',
      'nejm.org',
      'bmj.com',
      'jamanetwork.com',
      'fda.gov',
      'who.int',
      'medscape.com',
    ],
  },
  {
    expertId: 'legal',
    weight: 0.9,
    hosts: [
      'law.cornell.edu',
      'law.com',
      'law360.com',
      'justia.com',
      'oyez.org',
      'supremecourt.gov',
      'abajournal.com',
      'heinonline.org',
      'westlaw.com',
      'lexisnexis.com',
    ],
  },
  {
    expertId: 'finance',
    weight: 0.88,
    hosts: [
      'bloomberg.com',
      'wsj.com',
      'ft.com',
      'cnbc.com',
      'marketwatch.com',
      'seekingalpha.com',
      'investopedia.com',
      'economist.com',
      'morningstar.com',
      'coindesk.com',
      'cointelegraph.com',
      'decrypt.co',
      'theblock.co',
      'tradingview.com',
      'barrons.com',
      'yicai.com',
      'caixin.com',
    ],
  },
  {
    expertId: 'tech-code',
    weight: 0.86,
    hosts: [
      'github.com',
      'gist.github.com',
      'gitlab.com',
      'stackoverflow.com',
      'stackexchange.com',
      'developer.mozilla.org',
      'npmjs.com',
      'crates.io',
      'docs.rs',
      'pypi.org',
      'pkg.go.dev',
      'huggingface.co',
      'react.dev',
      'nextjs.org',
      'vuejs.org',
      'typescriptlang.org',
      'rust-lang.org',
      'kubernetes.io',
      'docker.com',
      'cloudflare.com',
      'vercel.com',
      'w3.org',
      'whatwg.org',
      'web.dev',
      'developer.chrome.com',
      'dev.to',
      'hashnode.dev',
    ],
  },
  {
    expertId: 'social-x',
    weight: 0.88,
    hosts: [
      'x.com',
      'twitter.com',
      'reddit.com',
      'old.reddit.com',
      'threads.net',
      'bsky.app',
      'news.ycombinator.com',
      'producthunt.com',
      'v2ex.com',
      'linux.do',
    ],
  },
  {
    expertId: 'gaming-esports',
    weight: 0.86,
    hosts: [
      'store.steampowered.com',
      'steamcommunity.com',
      'ign.com',
      'gamespot.com',
      'kotaku.com',
      'pcgamer.com',
      'polygon.com',
      'eurogamer.net',
      'twitch.tv',
      'hltv.org',
      'vlr.gg',
      'liquipedia.net',
    ],
  },
  {
    expertId: 'sports',
    weight: 0.86,
    hosts: [
      'espn.com',
      'nba.com',
      'fifa.com',
      'uefa.com',
      'formula1.com',
      'skysports.com',
      'theathletic.com',
      'bleacherreport.com',
      'motorsport.com',
      'mlb.com',
      'nfl.com',
    ],
  },
  {
    expertId: 'music-lyrics',
    weight: 0.88,
    hosts: [
      'music.youtube.com',
      'genius.com',
      'billboard.com',
      'pitchfork.com',
      'rollingstone.com',
      'spotify.com',
      'soundcloud.com',
      'bandcamp.com',
      'uta-net.com',
      'j-lyric.net',
      'melon.com',
    ],
  },
  {
    expertId: 'ecommerce',
    weight: 0.86,
    hosts: [
      'amazon.com',
      'amazon.co.jp',
      'amazon.co.uk',
      'amazon.de',
      'ebay.com',
      'shopify.com',
      'temu.com',
      'aliexpress.com',
      'etsy.com',
      'walmart.com',
      'bestbuy.com',
      'rakuten.co.jp',
    ],
  },
  {
    expertId: 'literature',
    weight: 0.86,
    hosts: [
      'archiveofourown.org',
      'gutenberg.org',
      'wattpad.com',
      'royalroad.com',
      'fanfiction.net',
      'goodreads.com',
      'webnovel.com',
      'syosetu.com',
    ],
  },
  {
    expertId: 'news',
    weight: 0.78,
    hosts: [
      'nytimes.com',
      'bbc.com',
      'bbc.co.uk',
      'reuters.com',
      'theguardian.com',
      'apnews.com',
      'cnn.com',
      'washingtonpost.com',
      'npr.org',
      'aljazeera.com',
      'nhk.or.jp',
      'nikkei.com',
    ],
  },
];

// 音乐 / MV / 演唱会 / 歌词强特征（覆盖英/中/日/韩多语种歌手与现场舞台）
const MUSIC_STRONG_TITLE_RE =
  /(?:\b(?:Official\s+(?:Music\s+|Lyric\s+|Live\s+)?Video|Official\s+(?:Live\s+)?MV|Music\s+Video|Lyric\s+Video|Live\s+MV|Full\s+MV|M\/V|MV|THE\s+FIRST\s+TAKE|Tiny\s+Desk\s+Concert|Acoustic\s+Live|Live\s+Concert|World\s+Tour|Encore|Lyrics|Sing-?along|Soundtrack|OST|(?:Online\s+|Music\s+|Rock\s+)?Festival)\b|\bLIVE\b(?=.*(?:["「『]|Tour|Festival|Fes|Party|Stage|Session|映像|公演))|LIVE映像|ライブ映像|ライブ|フェス|歌ってみた|弾き語り|歌唱|新曲|主題歌|作詞|作曲|歌詞|音楽|武道館|불후의\s*명곡|불후의|뮤직비디오|뮤직|라이브|가사|노래|콘서트|인기가요|뮤직뱅크|음악중심|엠카운트다운|演唱会|音乐现场|歌词版|纯享版|音综)/i;

const MUSIC_NOTE_SYMBOL_RE = /(?:[♪♫♬♩]|\[(?:Music|音楽|음악|歌声|♪)\])/i;

const MUSIC_ARTIST_OR_GENRE_RE =
  /(?:\b(?:feat\.|ft\.|Prod\.\s*by|Remix|Symphony|Orchestra|Vocal|Choir|Cover\s+by|K-?Pop|J-?Pop|Hip-?Hop|Rap|Ballad|YOASOBI|IU|BTS|BLACKPINK|NewJeans|aespa|TWICE|Ado|Kenshi\s+Yonezu|Official\s+Audio)\b|歌手|乐队|合唱|交响|说唱|独唱)/i;

const TECH_KEYWORD_RE =
  /\b(?:TypeScript|JavaScript|Python|Rust|Golang|C\+\+|CUDA|React|Next\.js|Vue|Svelte|Node\.js|Deno|Bun|Docker|Kubernetes|Linux|Kernel|Compiler|Runtime|LLM|Transformer|Diffusion|RAG|Agentic|API|SDK|CLI|DOM|HTML5?|CSS3?|W3C|WHATWG|WebRTC|WebGPU|WebAssembly|Wasm|GraphQL|PostgreSQL|SQLite|Redis|IndexedDB|Git|GitHub|Pull\s+Request|Claude\s+Code|OpenAI|DeepSeek|Anthropic|useOptimistic|useEffect|useState|async|await|Hydration|SSR|XSS|CSRF|Trusted\s+Types|Microservice|Distributed\s+Systems|Latency|Throughput|Benchmark|Refactor|Debugging|Extension|Manifest\s+V3)\b/gi;

const ACADEMIC_KEYWORD_RE =
  /(?:\b(?:arXiv|et\s+al\.|Abstract|Introduction|Methodology|Related\s+Work|Ablation\s+Study|Experimental\s+Results|Theorem|Lemma|Corollary|Proposition|Proof|Supplementary\s+Material|Peer-?Reviewed|State-of-the-Art|SOTA|Baseline|Perplexity|Backpropagation|Gradient\s+Descent|Eigenvalue|Stochastic|Empirical|Proceedings\s+of|Dissertation)\b|p\s*[<≤]\s*0\.0\d|95%\s*CI|论文|学术|定理|消融实验|综述)/gi;

const FINANCE_KEYWORD_RE =
  /(?:\b(?:Federal\s+Reserve|FOMC|Interest\s+Rate|Yield\s+Curve|Treasury\s+Bond|Inflation|Deflation|CPI|PPI|Non-?farm\s+Payroll|GDP|EBITDA|EPS|Free\s+Cash\s+Flow|YoY|QoQ|bps|Basis\s+Points|Hawkish|Dovish|Bull\s+Market|Bear\s+Market|IPO|M&A|SEC\s+10-[KQ]|Earnings\s+Call|Balance\s+Sheet|Valuation|Hedge\s+Fund|Wall\s+Street|S&P\s*500|Nasdaq|Dow\s+Jones|Macroeconomic|Tariff|Central\s+Bank|Quantitative\s+Easing|DeFi|Stablecoin)\b|\$[A-Z]{2,5}\b|美联储|收益率|财报|降息|加息|基点|市盈率|宏观经济|第一财经|投研)/gi;

const GAMING_KEYWORD_RE =
  /(?:\b(?:Esports?|Gameplay|Walkthrough|Playthrough|Speedrun|Boss\s+Fight|Patch\s+Notes|Valorant|League\s+of\s+Legends|Counter-?Strike|CS2|Dota\s*2|Overwatch|Elden\s+Ring|Genshin\s+Impact|Minecraft|Cyberpunk|Baldur's\s+Gate|Respawn|Cooldown|Hitbox|DPS|Buff|Nerf|Teamfight|Shoutcast|LCK|LPL|VCT)\b|电竞|实况|通关|攻略|无畏契约|英雄联盟)/gi;

const SPORTS_KEYWORD_RE =
  /(?:\b(?:NBA|NFL|MLB|NHL|Premier\s+League|Champions\s+League|UEFA|FIFA|World\s+Cup|Formula\s*1|Grand\s+Prix|Wimbledon|Olympics|Touchdown|Slam\s+Dunk|Three-?Pointer|Penalty\s+Kick|Offside|Hat-?trick|Playoffs?|Match\s+Highlights|Team\s+Radio|Pole\s+Position|Lap\s+Time)\b|欧冠|世界杯|总决赛|全场集锦|体育解说)/gi;

const MEDICAL_KEYWORD_RE =
  /(?:\b(?:Clinical\s+Trial|Randomized\s+Controlled|Placebo|Double-?Blind|Pathology|Diagnosis|Prognosis|Pharmacology|Dosage|Contraindication|Adverse\s+Events|Oncology|Cardiology|Neurology|Immunotherapy|Biomarker|Cohort|Epidemiology|FDA\s+Approval|Symptom|Syndrome)\b|临床试验|病理|药理|适应症|禁忌症)/gi;

const LEGAL_KEYWORD_RE =
  /(?:\b(?:Terms\s+of\s+Service|Terms\s+and\s+Conditions|Privacy\s+Policy|Hereinafter|Indemnif(?:y|ication)|Pursuant\s+to|Notwithstanding|Jurisdiction|Arbitration|Governing\s+Law|Limitation\s+of\s+Liability|Intellectual\s+Property|Plaintiff|Defendant|Breach\s+of\s+Contract|GDPR|Statute)\b|服务条款|隐私政策|免责声明|管辖权|违约责任)/gi;

const SOCIAL_KEYWORD_RE =
  /(?:\b(?:Subreddit|r\/[A-Za-z0-9_]+|AITA|TIL|ELI5|IMO|IMHO|TBH|NGL|LMAO|Shitpost|Hot\s+Take|Thread)\b|(?:^|\s)@[A-Za-z0-9_]{2,20}\b|(?:^|\s)#[A-Za-z0-9_]{2,24}\b)/gi;

const NEWS_KEYWORD_RE =
  /(?:\b(?:Breaking\s+News|Press\s+Conference|White\s+House|Prime\s+Minister|Parliament|Foreign\s+Ministry|Correspondent|Associated\s+Press|Exclusive\s+Report|Geopolitics|Ceasefire|Summit|Election)\b|新闻发布会|白宫|特派记者|突发新闻)/gi;

const LITERATURE_KEYWORD_RE =
  /(?:\b(?:Chapter\s+(?:\d+|[IVXLC]+)|Prologue|Epilogue|Novel\s+Excerpt|Short\s+Story|Audiobook|Fanfiction)\b|第[一二三四五六七八九十百千万\d]+章|序章|楔子)/gi;

const ECOMMERCE_KEYWORD_RE =
  /(?:\b(?:Add\s+to\s+Cart|Buy\s+Now|Customer\s+Reviews|Verified\s+Purchase|Free\s+Shipping|Product\s+Specifications|Unboxing)\b|加入购物车|买家评价|开箱测评)/gi;

function parseUrlParts(rawUrl?: string): { hostname: string; pathname: string } {
  if (!rawUrl) return { hostname: '', pathname: '' };
  try {
    const u = new URL(rawUrl);
    return {
      hostname: u.hostname.toLowerCase(),
      pathname: u.pathname.toLowerCase(),
    };
  } catch {
    const lower = rawUrl.toLowerCase();
    return { hostname: lower, pathname: lower };
  }
}

function hostMatches(hostname: string, target: string): boolean {
  if (!hostname) return false;
  return hostname === target || hostname.endsWith(`.${target}`);
}

function wildcardPatternMatches(url: string, hostname: string, pattern: string): boolean {
  const trimmed = pattern.trim().toLowerCase();
  if (!trimmed) return false;
  if (!trimmed.includes('*') && !trimmed.includes('/')) {
    return hostMatches(hostname, trimmed) || url.includes(trimmed);
  }
  const escaped = trimmed
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(url) || new RegExp(escaped, 'i').test(url);
  } catch {
    return url.includes(trimmed.replace(/\*/g, ''));
  }
}

function countDistinctMatches(re: RegExp, text: string, cap = 8): number {
  if (!text) return 0;
  re.lastIndex = 0;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    seen.add(m[0].toLowerCase().trim());
    if (seen.size >= cap) break;
  }
  return seen.size;
}

/**
 * `< 1ms` 零网络确定性混合启发式专家路由器：
 * 同时支持网页 DOM 信号与视频字幕元数据信号，输出最佳专家 ID、徽标与置信度。
 */
export function routeAiExpertHeuristic(signals: AiExpertRouteSignals): AiExpertRouteResult {
  const rawUrl = (signals.url ?? '').trim();
  const lowerUrl = rawUrl.toLowerCase();
  const { hostname, pathname } = parseUrlParts(rawUrl);

  // 0. 用户自定义专家 URL 绑定最高优先级
  if (signals.customExperts && signals.customExperts.length > 0 && rawUrl) {
    for (const custom of signals.customExperts) {
      if (
        custom.urlPatterns &&
        custom.urlPatterns.some((pat) => wildcardPatternMatches(lowerUrl, hostname, pat))
      ) {
        const resolved = resolveAiExpert(custom.id, signals.customExperts);
        return {
          expertId: resolved.id,
          badge: resolved.badge,
          confidence: 0.96,
          matchedSignals: [`custom-url:${custom.id}`],
        };
      }
    }
  }

  const scores = new Map<ScorableExpertId, number>();
  const reasons = new Map<ScorableExpertId, string[]>();

  const addScore = (id: ScorableExpertId, delta: number, reason: string): void => {
    if (delta <= 0) return;
    scores.set(id, (scores.get(id) ?? 0) + delta);
    const list = reasons.get(id);
    if (list) list.push(reason);
    else reasons.set(id, [reason]);
  };

  // 1. 域名与路径规则打分
  for (const rule of HOST_RULES) {
    for (const h of rule.hosts) {
      if (hostMatches(hostname, h)) {
        addScore(rule.expertId, rule.weight, `host:${h}`);
        break;
      }
    }
  }

  if (
    hostname.startsWith('docs.') ||
    hostname.startsWith('developer.') ||
    hostname.startsWith('developers.') ||
    /(?:^|\/)(?:docs|documentation|api|sdk|reference|article-tech)(?:\/|$|-)/.test(pathname)
  ) {
    addScore('tech-code', 0.72, 'path:tech-docs');
  }
  if (/(?:^|\/)(?:abs|pdf|paper|papers)(?:\/|$)/.test(pathname)) {
    addScore('academic', 0.45, 'path:academic');
  }
  if (/(?:^|\/)(?:terms|terms-of-service|tos|privacy|privacy-policy|legal|eula)(?:\/|$)/.test(pathname)) {
    addScore('legal', 0.82, 'path:legal-policy');
  }
  if (/(?:^|\/)(?:markets|finance|investing|stocks|economy|earnings)(?:\/|$)/.test(pathname)) {
    addScore('finance', 0.65, 'path:finance');
  }
  if (/(?:^|\/)(?:sports|nba|nfl|soccer|football|f1)(?:\/|$)/.test(pathname)) {
    addScore('sports', 0.65, 'path:sports');
  }

  // 2. JSON-LD / DOM 结构特征打分（代码密度 & 数学公式）
  if (signals.jsonLdTypes && signals.jsonLdTypes.length > 0) {
    const ldJoined = signals.jsonLdTypes.join(' ').toLowerCase();
    if (/scholarlyarticle|medicalscholarlyarticle|thesis/.test(ldJoined)) {
      addScore('academic', 0.78, 'jsonld:scholarly');
    }
    if (/techarticle|apireference|softwareapplication|softwaresourcecode/.test(ldJoined)) {
      addScore('tech-code', 0.76, 'jsonld:tech');
    }
    if (/newsarticle|reportagenewsarticle/.test(ldJoined)) {
      addScore('news', 0.68, 'jsonld:news');
    }
    if (/musicrecording|musicvideoobject|musicalbum|musiccomposition/.test(ldJoined)) {
      addScore('music-lyrics', 0.85, 'jsonld:music');
    }
    if (/product|offer/.test(ldJoined)) {
      addScore('ecommerce', 0.65, 'jsonld:product');
    }
    if (/medicalwebpage|drug|medicalcondition/.test(ldJoined)) {
      addScore('medical', 0.78, 'jsonld:medical');
    }
  }

  const codeDensity = signals.codeDensity ?? 0;
  if (codeDensity >= 0.04) {
    addScore('tech-code', 0.62, 'dom:high-code-density');
  } else if (codeDensity >= 0.015) {
    addScore('tech-code', 0.36, 'dom:code-density');
  }

  if (signals.hasMath) {
    addScore('academic', 0.46, 'dom:math-formula');
  }

  // 3. 标题 + 频道 + 章节标题 + 抽样文本 + 候选术语语义打分（打破 YouTube/B站/Medium 泛域名盲区！）
  const headerText = [
    signals.title ?? '',
    signals.channelName ?? '',
    ...(signals.headings ? signals.headings.slice(0, 12) : []),
  ]
    .filter(Boolean)
    .join(' | ');

  const bodyText = [
    signals.description ?? '',
    signals.metaDescription ?? '',
    (signals.sampleText ?? '').slice(0, 2400),
    ...(signals.candidateTerms ? signals.candidateTerms.slice(0, 25) : []),
  ]
    .filter(Boolean)
    .join(' ');

  const combinedText = `${headerText}\n${bodyText}`;

  // 音乐 / MV / Live 演唱会 / 歌词检测
  if (MUSIC_STRONG_TITLE_RE.test(headerText)) {
    addScore('music-lyrics', 0.84, 'title:music-mv-live');
  } else if (MUSIC_STRONG_TITLE_RE.test(bodyText)) {
    addScore('music-lyrics', 0.48, 'body:music-mv-live');
  }
  if (MUSIC_ARTIST_OR_GENRE_RE.test(headerText)) {
    addScore('music-lyrics', 0.36, 'title:music-artist');
  }
  if (MUSIC_NOTE_SYMBOL_RE.test(combinedText)) {
    addScore('music-lyrics', 0.56, 'text:music-notes');
  }

  // 各垂直领域关键词频次与标题加权
  const applyKeywordRule = (
    expertId: ScorableExpertId,
    re: RegExp,
    headerUnitWeight: number,
    bodyUnitWeight: number,
    maxBonus: number,
    tag: string,
  ): void => {
    const hHits = countDistinctMatches(re, headerText, 6);
    const bHits = countDistinctMatches(re, bodyText, 8);
    if (hHits === 0 && bHits === 0) return;
    const raw = hHits * headerUnitWeight + bHits * bodyUnitWeight;
    addScore(expertId, Math.min(maxBonus, raw), `${tag}:${hHits}h+${bHits}b`);
  };

  applyKeywordRule('tech-code', TECH_KEYWORD_RE, 0.28, 0.14, 0.88, 'kw:tech');
  applyKeywordRule('academic', ACADEMIC_KEYWORD_RE, 0.3, 0.15, 0.88, 'kw:academic');
  applyKeywordRule('finance', FINANCE_KEYWORD_RE, 0.3, 0.15, 0.88, 'kw:finance');
  applyKeywordRule('gaming-esports', GAMING_KEYWORD_RE, 0.32, 0.15, 0.86, 'kw:gaming');
  applyKeywordRule('sports', SPORTS_KEYWORD_RE, 0.32, 0.15, 0.86, 'kw:sports');
  applyKeywordRule('medical', MEDICAL_KEYWORD_RE, 0.32, 0.16, 0.88, 'kw:medical');
  applyKeywordRule('legal', LEGAL_KEYWORD_RE, 0.34, 0.17, 0.88, 'kw:legal');
  applyKeywordRule('social-x', SOCIAL_KEYWORD_RE, 0.22, 0.12, 0.72, 'kw:social');
  applyKeywordRule('news', NEWS_KEYWORD_RE, 0.26, 0.13, 0.76, 'kw:news');
  applyKeywordRule('literature', LITERATURE_KEYWORD_RE, 0.3, 0.14, 0.78, 'kw:literature');
  applyKeywordRule('ecommerce', ECOMMERCE_KEYWORD_RE, 0.3, 0.14, 0.78, 'kw:ecommerce');

  // 代码标识符结构奖励（如 `useOptimistic()`、`--load-extension`、`const x =`）
  if (/(?:\b[a-z]+[A-Z][A-Za-z0-9]*\(\)|--[a-z]{2,}-[a-z-]+|\bconst\s+\w+\s*=|=>)/.test(combinedText)) {
    addScore('tech-code', 0.32, 'syntax:code-identifiers');
  }

  // 择优仲裁
  let bestId: ScorableExpertId | null = null;
  let bestScore = 0;
  for (const [id, sc] of scores.entries()) {
    if (sc > bestScore) {
      bestScore = sc;
      bestId = id;
    }
  }

  const isVideoPlatform =
    signals.surface === 'subtitle' ||
    (signals.platform !== undefined &&
      signals.platform !== 'web' &&
      signals.platform !== '') ||
    VIDEO_HOSTS.some((vh) => hostMatches(hostname, vh));

  if (bestId && bestScore >= 0.42) {
    const resolved = resolveAiExpert(bestId, signals.customExperts);
    return {
      expertId: resolved.id,
      badge: resolved.badge,
      confidence: Math.min(0.98, Number((0.45 + bestScore * 0.45).toFixed(2))),
      matchedSignals: reasons.get(bestId) ?? [],
    };
  }

  // 视频平台无显著垂直领域特征时默认进入「影视口语」；其他来源默认回退「通用」
  if (isVideoPlatform) {
    const cinema = resolveAiExpert('cinema-spoken', signals.customExperts);
    return {
      expertId: cinema.id,
      badge: cinema.badge,
      confidence: 0.56,
      matchedSignals: ['fallback:video-cinema-spoken'],
    };
  }

  const general = resolveAiExpert('general', signals.customExperts);
  return {
    expertId: general.id,
    badge: general.badge,
    confidence: 0.5,
    matchedSignals: ['fallback:general'],
  };
}
