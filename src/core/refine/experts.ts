// ============================================================
// SubFlow v2.0 — AI 专家（AI Experts）全量预设注册表与解析器
// 覆盖 16 大内置预设（含智能选择 auto）与用户自定义专家 CustomAiExpert
// 零 DOM / 零 chrome.* 依赖
// ============================================================

import type { AiExpertId, BuiltinAiExpertId, CustomAiExpert } from '../../shared/types';

export interface AiExpertPreset {
  id: BuiltinAiExpertId;
  /** 下拉选择器完整中文名称 */
  name: string;
  /** 动态括号回显紧凑徽标，如 `智能选择 (编程技术)` */
  badge: string;
  /** 简短领域策略说明 */
  description: string;
  /** 视频双语字幕专属翻译规范 */
  subtitleSystemRules: string;
}

export interface ResolvedAiExpert {
  id: string;
  name: string;
  badge: string;
  description?: string;
  subtitleSystemRules: string;
  isAuto: boolean;
  isCustom: boolean;
}

export const BUILTIN_AI_EXPERTS: readonly AiExpertPreset[] = [
  {
    id: 'auto',
    name: '智能选择',
    badge: '通用',
    description: '综合 URL、标题、频道特征与语义预读自动匹配最佳视频领域专家',
    subtitleSystemRules:
      'Adapt naturally to the detected video domain, speaker tone, and conversational rhythm. Keep subtitle lines concise, idiomatic, and effortless to scan within 2-3 seconds.',
  },
  {
    id: 'general',
    name: '通用专家',
    badge: '通用',
    description: '信达雅均衡，自然母语表达，消除生硬机翻腔',
    subtitleSystemRules:
      'Translate with balanced accuracy and natural spoken fluency. Eliminate stiff machine-translation phrasing while keeping every subtitle line crisp and easy to read at playback speed.',
  },
  {
    id: 'cinema-spoken',
    name: '影视与日常口语',
    badge: '影视口语',
    description: '蓝光影视字幕语感，精炼对白节奏，贴合人物情绪与潜台词',
    subtitleSystemRules:
      'Adopt Blu-ray cinema & conversational subtitle craft: capture speaker emotion, subtext, humor, and colloquial contractions. Trim filler redundancies while preserving interpersonal tone and punchy 2-second reading cadence.',
  },
  {
    id: 'music-lyrics',
    name: '音乐与现场歌词',
    badge: '音乐歌词',
    description: 'MV / Live 演唱会 / 歌词意境、韵律节奏与情感张力还原',
    subtitleSystemRules:
      'Translate as poetic song lyrics / live concert subtitles: preserve imagery, emotional resonance, rhythm, and lyrical cadence. Keep repeated refrains consistent across verses, and keep non-lexical vocals or stage interjections natural and concise.',
  },
  {
    id: 'tech-code',
    name: '编程与科技演讲',
    badge: '编程技术',
    description: '保留 API / 函数名 / CLI 参数原名，精准处理计算机与 AI 工程术语',
    subtitleSystemRules:
      'Adopt senior software & AI engineering register: NEVER forcefully translate code identifiers, API/Hook names (e.g. useOptimistic, Promise, Props), CLI flags, file paths, model names, or standard acronyms. Use precise developer terminology (`latency`, `hydration`, `concurrency`, `KV cache`).',
  },
  {
    id: 'academic',
    name: '学术讲座与科研',
    badge: '学术论文',
    description: '严谨学术讲解语体，保护数学公式引用、统计区间与方法论术语',
    subtitleSystemRules:
      'Use clear, authoritative academic lecture style: preserve technical nomenclature, theorem/equation references, and logical transitions (`hypothesis`, `ablation`, `baseline`) while breaking overly nested clauses into clean spoken academic phrasing.',
  },
  {
    id: 'finance',
    name: '财经商业与投研',
    badge: '财经商业',
    description: '宏观经济、财报指标、投行访谈与金融衍生品零误差专业表达',
    subtitleSystemRules:
      'Use institutional financial & market broadcast register: distinguish `YoY` (同比) vs `QoQ` (环比), `bps` (基点), `guidance` (业绩指引), `hawkish/dovish` (鹰派/鸽派), and verify numerical/currency magnitudes (`million`/`billion`) with zero error.',
  },
  {
    id: 'social-x',
    name: '社交媒体与创作者',
    badge: '推文社交',
    description: '保护 @提及 / #标签 / $代码，地道还原互联网玩梗、缩写与反讽语气',
    subtitleSystemRules:
      'Capture authentic internet creator & community banter: render slang, abbreviations (`IMO`, `TBH`, `NGL`, `GOAT`), irony, and memes into idiomatic contemporary expressions without stiff formal phrasing.',
  },
  {
    id: 'news',
    name: '新闻媒体与时政',
    badge: '新闻资讯',
    description: '客观克制的新闻播报体，规范机构头衔、地名与直接引语立场',
    subtitleSystemRules:
      'Use crisp broadcast news anchor & correspondent register: keep facts, titles, institutions, and quotes objective, neutral, and sharply articulated.',
  },
  {
    id: 'gaming-esports',
    name: '游戏与电竞解说',
    badge: '游戏电竞',
    description: '职业赛事激情解说、游戏机制数值、装备技能与玩家社区黑话',
    subtitleSystemRules:
      'Use dynamic gaming & esports shoutcasting style: capture fast-paced match excitement, teamfight callouts, mechanics (`cooldown`, `DPS`, `buff/nerf`, `clutch`, `aggro`), and player/hero callsigns authentically.',
  },
  {
    id: 'sports',
    name: '体育赛事与解说',
    badge: '体育解说',
    description: 'NBA / 足球 / F1 等实时赛况、战术术语与现场解说张力还原',
    subtitleSystemRules:
      'Use energetic live sports commentary register: convey match tempo, tactical formations, score/clock context, F1 team radio or court/pitch terminology, and standardized athlete/club names.',
  },
  {
    id: 'medical',
    name: '医学健康与生命科学',
    badge: '医学健康',
    description: '临床解剖、药理剂量、循证医学缩写与禁忌限定词严密传达',
    subtitleSystemRules:
      'Use precise clinical & biomedical terminology: render anatomical terms, drug names, dosages, trial endpoints, and uncertainty qualifiers (`associated with`, `contraindicated`) accurately and clearly.',
  },
  {
    id: 'legal',
    name: '法律合规与庭审',
    badge: '法律合规',
    description: '法规判例、庭审辩论与权利义务限定词零歧义表达',
    subtitleSystemRules:
      'Use formal legal & regulatory precision: strictly distinguish binding obligations (`shall`/`must`), permissions (`may`), liabilities, and conditions without omitting any legal qualifier.',
  },
  {
    id: 'literature',
    name: '文学叙事与有声书',
    badge: '文学叙事',
    description: '纪录片旁白与有声书修辞意象、心理描写、人物口吻与叙事节奏',
    subtitleSystemRules:
      'Use expressive literary & audiobook narration style: preserve metaphor, rhythm, period atmosphere, and distinct character voices.',
  },
  {
    id: 'ecommerce',
    name: '数码评测与带货',
    badge: '跨境电商',
    description: '产品开箱评测核心卖点、规格参数单位保留与真实体验地道表达',
    subtitleSystemRules:
      'Use persuasive product showcase & review style: highlight product features clearly while keeping model numbers, dimensions, and units exact.',
  },
  {
    id: 'literal',
    name: '严谨直译与精听',
    badge: '严谨直译',
    description: '贴近原文句法结构与词汇对应关系，适合外语视频精听对照学习',
    subtitleSystemRules:
      'Stay closely faithful to the original lexical choices and clause structure while remaining grammatical, aiding language learners comparing source and translation word-for-word.',
  },
];

const BUILTIN_EXPERT_MAP = new Map<string, AiExpertPreset>(
  BUILTIN_AI_EXPERTS.map((preset) => [preset.id, preset]),
);

const GENERAL_PRESET = BUILTIN_EXPERT_MAP.get('general')!;

function customToResolved(custom: CustomAiExpert, isAuto: boolean): ResolvedAiExpert {
  const prompt = custom.systemPrompt.trim() || GENERAL_PRESET.subtitleSystemRules;
  return {
    id: custom.id,
    name: custom.name.trim() || '自定义专家',
    badge: custom.badge.trim() || custom.name.trim() || '自定义',
    description: custom.description,
    subtitleSystemRules: prompt,
    isAuto,
    isCustom: true,
  };
}

function presetToResolved(preset: AiExpertPreset, isAuto: boolean): ResolvedAiExpert {
  return {
    id: preset.id,
    name: preset.name,
    badge: preset.badge,
    description: preset.description,
    subtitleSystemRules: preset.subtitleSystemRules,
    isAuto,
    isCustom: false,
  };
}

/**
 * 解析当前生效的 AI 专家：
 * - 当 `expertId === 'auto'`（或为空）时，若提供 `resolvedAutoId` 则激活该目标专家并标记 `isAuto: true`；否则回退至 `通用`
 * - 支持匹配用户自定义专家 `customExperts`
 */
export function resolveAiExpert(
  expertId?: AiExpertId,
  customExperts?: ReadonlyArray<CustomAiExpert>,
  resolvedAutoId?: string,
): ResolvedAiExpert {
  const requested = (expertId ?? 'auto').trim() || 'auto';
  const isAuto = requested === 'auto';
  const lookupId =
    isAuto && resolvedAutoId && resolvedAutoId.trim() && resolvedAutoId.trim() !== 'auto'
      ? resolvedAutoId.trim()
      : isAuto
        ? 'general'
        : requested;

  if (customExperts && customExperts.length > 0) {
    const customHit = customExperts.find((c) => c.id === lookupId);
    if (customHit) {
      return customToResolved(customHit, isAuto);
    }
  }

  const builtinHit = BUILTIN_EXPERT_MAP.get(lookupId);
  if (builtinHit && builtinHit.id !== 'auto') {
    return presetToResolved(builtinHit, isAuto);
  }

  return presetToResolved(GENERAL_PRESET, isAuto);
}

/**
 * 生成 UI 展示标签：
 * - `expertId === 'auto'` -> `智能选择 (<badge>)`（默认 `智能选择 (通用)`）
 * - 手动指定专家 -> 对应专家名称
 */
export function formatAiExpertDisplayLabel(
  expertId?: AiExpertId,
  customExperts?: ReadonlyArray<CustomAiExpert>,
  resolvedBadgeOrId?: string,
): string {
  const requested = (expertId ?? 'auto').trim() || 'auto';
  if (requested === 'auto') {
    if (resolvedBadgeOrId && resolvedBadgeOrId.trim()) {
      const candidate = resolvedBadgeOrId.trim();
      const byId =
        customExperts?.find((c) => c.id === candidate)?.badge ||
        (BUILTIN_EXPERT_MAP.get(candidate)?.id !== 'auto'
          ? BUILTIN_EXPERT_MAP.get(candidate)?.badge
          : undefined);
      return `智能选择 (${byId || candidate})`;
    }
    return '智能选择 (通用)';
  }
  const resolved = resolveAiExpert(requested, customExperts);
  return resolved.name;
}
