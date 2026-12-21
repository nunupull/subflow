import type React from 'react';
import { useId, useMemo, useState } from 'react';
import {
  BUILTIN_AI_EXPERTS,
  formatAiExpertDisplayLabel,
  type AiExpertPreset,
} from '@/core/refine/experts';
import type {
  AiExpertId,
  CustomAiExpert,
  DeepPartial,
  ExtensionSettings,
  LlmProfile,
} from '@/shared/types';

export type BuiltinExpertMeta = AiExpertPreset;

export const BUILTIN_EXPERT_OPTIONS: readonly AiExpertPreset[] = BUILTIN_AI_EXPERTS;

export const REFINE_TOOLTIP_COPY =
  '开启后，翻译时 AI 会自动关联上下文，深度理解当前语境，翻译质量更优。';

export function inferDomainBadgeFromHostname(hostname?: string | null): string | undefined {
  if (!hostname) return undefined;
  const h = hostname.trim().toLowerCase();
  if (!h) return undefined;
  if (
    h.includes('github.com') ||
    h.includes('stackoverflow.com') ||
    h.includes('developer.mozilla.org') ||
    h.includes('npmjs.com') ||
    h.includes('crates.io') ||
    h.includes('pypi.org') ||
    h.includes('huggingface.co') ||
    h.startsWith('docs.')
  ) {
    return '编程技术';
  }
  if (
    h.includes('arxiv.org') ||
    h.includes('openreview.net') ||
    h.includes('nature.com') ||
    h.includes('science.org') ||
    h.includes('ieee.org') ||
    h.includes('acm.org') ||
    h.includes('sciencedirect.com')
  ) {
    return '学术论文';
  }
  if (
    h.includes('bloomberg.com') ||
    h.includes('wsj.com') ||
    h.includes('ft.com') ||
    h.includes('cnbc.com') ||
    h.includes('coindesk.com') ||
    h.includes('seekingalpha.com')
  ) {
    return '财经商业';
  }
  if (
    h === 'x.com' ||
    h.endsWith('.x.com') ||
    h.includes('twitter.com') ||
    h.includes('reddit.com') ||
    h.includes('bsky.app')
  ) {
    return '推文社交';
  }
  if (
    h.includes('nytimes.com') ||
    h.includes('bbc.com') ||
    h.includes('reuters.com') ||
    h.includes('theguardian.com')
  ) {
    return '新闻资讯';
  }
  if (
    h.includes('steampowered.com') ||
    h.includes('ign.com') ||
    h.includes('gamespot.com')
  ) {
    return '游戏电竞';
  }
  if (h.includes('ncbi.nlm.nih.gov') || h.includes('mayoclinic.org')) {
    return '医学健康';
  }
  if (h.includes('law.cornell.edu')) {
    return '法律合规';
  }
  if (h.includes('gutenberg.org') || h.includes('archiveofourown.org')) {
    return '文学叙事';
  }
  if (h.includes('amazon.') || h.includes('ebay.')) {
    return '跨境电商';
  }
  return undefined;
}

function formatProviderShortName(profile: LlmProfile): string {
  const byId: Record<string, string> = {
    deepseek: 'DeepSeek',
    openai: 'OpenAI',
    gemini: 'Google Gemini',
    'anthropic-claude': 'Anthropic Claude',
    siliconflow: 'SiliconFlow',
    'groq-llm': 'Groq',
    ollama: 'Ollama',
    'custom-llm': 'OpenAI 兼容',
  };
  return byId[profile.id] ?? (profile.name.split('（')[0]?.trim() || profile.name);
}

export function ProviderBadgeIcon({ profile }: { profile: LlmProfile | undefined }): React.ReactElement {
  const id = profile?.id ?? 'deepseek';
  const kind = profile?.kind ?? 'openai-compatible';
  const gradUid = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  // DeepSeek 官方标准蓝鲸矢量徽标
  if (id === 'deepseek' || /deepseek/i.test(profile?.baseUrl ?? '')) {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"
          fill="#4D6BFE"
        />
      </svg>
    );
  }

  // OpenAI 官方六瓣交织花结矢量徽标
  if (id === 'openai' || /openai\.com/i.test(profile?.baseUrl ?? '')) {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"
          fill="#0D0D0D"
        />
      </svg>
    );
  }

  // Google Gemini 官方四色渐变星芒徽标
  if (id === 'gemini' || kind === 'gemini') {
    const g0 = `sf-gem-0-${gradUid}`;
    const g1 = `sf-gem-1-${gradUid}`;
    const g2 = `sf-gem-2-${gradUid}`;
    const starD =
      'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z';
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d={starD} fill="#3186FF" />
        <path d={starD} fill={`url(#${g0})`} />
        <path d={starD} fill={`url(#${g1})`} />
        <path d={starD} fill={`url(#${g2})`} />
        <defs>
          <linearGradient gradientUnits="userSpaceOnUse" id={g0} x1="7" x2="11" y1="15.5" y2="12">
            <stop stopColor="#08B962" />
            <stop offset="1" stopColor="#08B962" stopOpacity="0" />
          </linearGradient>
          <linearGradient gradientUnits="userSpaceOnUse" id={g1} x1="8" x2="11.5" y1="5.5" y2="11">
            <stop stopColor="#F94543" />
            <stop offset="1" stopColor="#F94543" stopOpacity="0" />
          </linearGradient>
          <linearGradient gradientUnits="userSpaceOnUse" id={g2} x1="3.5" x2="17.5" y1="13.5" y2="12">
            <stop stopColor="#FABC12" />
            <stop offset="0.46" stopColor="#FABC12" stopOpacity="0" />
          </linearGradient>
        </defs>
      </svg>
    );
  }

  // Anthropic Claude 官方暖陶色星芒矢量徽标
  if (id === 'anthropic-claude' || kind === 'anthropic') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
          fill="#D97757"
          fillRule="nonzero"
        />
      </svg>
    );
  }

  // SiliconFlow / SiliconCloud 官方矢量徽标
  if (id === 'siliconflow') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M22.956 6.521H12.522c-.577 0-1.044.468-1.044 1.044v3.13c0 .577-.466 1.044-1.043 1.044H1.044c-.577 0-1.044.467-1.044 1.044v4.174C0 17.533.467 18 1.044 18h10.434c.577 0 1.044-.467 1.044-1.043v-3.13c0-.578.466-1.044 1.043-1.044h9.391c.577 0 1.044-.467 1.044-1.044V7.565c0-.576-.467-1.044-1.044-1.044z"
          fill="#6E29F6"
        />
      </svg>
    );
  }

  // Groq 官方几何 g 字矢量徽标
  if (id === 'groq-llm') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12.036 2c-3.853-.035-7 3-7.036 6.781-.035 3.782 3.055 6.872 6.908 6.907h2.42v-2.566h-2.292c-2.407.028-4.38-1.866-4.408-4.23-.029-2.362 1.901-4.298 4.308-4.326h.1c2.407 0 4.358 1.915 4.365 4.278v6.305c0 2.342-1.944 4.25-4.323 4.279a4.375 4.375 0 01-3.033-1.252l-1.851 1.818A7 7 0 0012.029 22h.092c3.803-.056 6.858-3.083 6.879-6.816v-6.5C18.907 4.963 15.817 2 12.036 2z"
          fill="#F55036"
        />
      </svg>
    );
  }

  // Ollama 官方羊驼矢量徽标
  if (id === 'ollama') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M7.905 1.09c.216.085.411.225.588.41.295.306.544.744.734 1.263.191.522.315 1.1.362 1.68a5.054 5.054 0 012.049-.636l.051-.004c.87-.07 1.73.087 2.48.474.101.053.2.11.297.17.05-.569.172-1.134.36-1.644.19-.52.439-.957.733-1.264a1.67 1.67 0 01.589-.41c.257-.1.53-.118.796-.042.401.114.745.368 1.016.737.248.337.434.769.561 1.287.23.934.27 2.163.115 3.645l.053.04.026.019c.757.576 1.284 1.397 1.563 2.35.435 1.487.216 3.155-.534 4.088l-.018.021.002.003c.417.762.67 1.567.724 2.4l.002.03c.064 1.065-.2 2.137-.814 3.19l-.007.01.01.024c.472 1.157.62 2.322.438 3.486l-.006.039a.651.651 0 01-.747.536.648.648 0 01-.54-.742c.167-1.033.01-2.069-.48-3.123a.643.643 0 01.04-.617l.004-.006c.604-.924.854-1.83.8-2.72-.046-.779-.325-1.544-.8-2.273a.644.644 0 01.18-.886l.009-.006c.243-.159.467-.565.58-1.12a4.229 4.229 0 00-.095-1.974c-.205-.7-.58-1.284-1.105-1.683-.595-.454-1.383-.673-2.38-.61a.653.653 0 01-.632-.371c-.314-.665-.772-1.141-1.343-1.436a3.288 3.288 0 00-1.772-.332c-1.245.099-2.343.801-2.67 1.686a.652.652 0 01-.61.425c-1.067.002-1.893.252-2.497.703-.522.39-.878.935-1.066 1.588a4.07 4.07 0 00-.068 1.886c.112.558.331 1.02.582 1.269l.008.007c.212.207.257.53.109.785-.36.622-.629 1.549-.673 2.44-.05 1.018.186 1.902.719 2.536l.016.019a.643.643 0 01.095.69c-.576 1.236-.753 2.252-.562 3.052a.652.652 0 01-1.269.298c-.243-1.018-.078-2.184.473-3.498l.014-.035-.008-.012a4.339 4.339 0 01-.598-1.309l-.005-.019a5.764 5.764 0 01-.177-1.785c.044-.91.278-1.842.622-2.59l.012-.026-.002-.002c-.293-.418-.51-.953-.63-1.545l-.005-.024a5.352 5.352 0 01.093-2.49c.262-.915.777-1.701 1.536-2.269.06-.045.123-.09.186-.132-.159-1.493-.119-2.73.112-3.67.127-.518.314-.95.562-1.287.27-.368.614-.622 1.015-.737.266-.076.54-.059.797.042zm4.116 9.09c.936 0 1.8.313 2.446.855.63.527 1.005 1.235 1.005 1.94 0 .888-.406 1.58-1.133 2.022-.62.375-1.451.557-2.403.557-1.009 0-1.871-.259-2.493-.734-.617-.47-.963-1.13-.963-1.845 0-.707.398-1.417 1.056-1.946.668-.537 1.55-.849 2.485-.849zm0 .896a3.07 3.07 0 00-1.916.65c-.461.37-.722.835-.722 1.25 0 .428.21.829.61 1.134.455.347 1.124.548 1.943.548.799 0 1.473-.147 1.932-.426.463-.28.7-.686.7-1.257 0-.423-.246-.89-.683-1.256-.484-.405-1.14-.643-1.864-.643zm.662 1.21l.004.004c.12.151.095.37-.056.49l-.292.23v.446a.375.375 0 01-.376.373.375.375 0 01-.376-.373v-.46l-.271-.218a.347.347 0 01-.052-.49.353.353 0 01.494-.051l.215.172.22-.174a.353.353 0 01.49.051zm-5.04-1.919c.478 0 .867.39.867.871a.87.87 0 01-.868.871.87.87 0 01-.867-.87.87.87 0 01.867-.872zm8.706 0c.48 0 .868.39.868.871a.87.87 0 01-.868.871.87.87 0 01-.867-.87.87.87 0 01.867-.872zM7.44 2.3l-.003.002a.659.659 0 00-.285.238l-.005.006c-.138.189-.258.467-.348.832-.17.692-.216 1.631-.124 2.782.43-.128.899-.208 1.404-.237l.01-.001.019-.034c.046-.082.095-.161.148-.239.123-.771.022-1.692-.253-2.444-.134-.364-.297-.65-.453-.813a.628.628 0 00-.107-.09L7.44 2.3zm9.174.04l-.002.001a.628.628 0 00-.107.09c-.156.163-.32.45-.453.814-.29.794-.387 1.776-.23 2.572l.058.097.008.014h.03a5.184 5.184 0 011.466.212c.086-1.124.038-2.043-.128-2.722-.09-.365-.21-.643-.349-.832l-.004-.006a.659.659 0 00-.285-.239h-.004z"
          fill="#18181B"
        />
      </svg>
    );
  }

  // 自定义 OpenAI 兼容网关徽标
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3.6L19.2 7.8V16.2L12 20.4L4.8 16.2V7.8L12 3.6Z"
        stroke="#6366F1"
        strokeWidth="2.1"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="2.4" fill="#6366F1" />
    </svg>
  );
}

function SelectChevron(): React.ReactElement {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      style={{
        position: 'absolute',
        right: '11px',
        top: '50%',
        transform: 'translateY(-50%)',
        pointerEvents: 'none',
        flexShrink: 0,
      }}
    >
      <path d="M2.6 4.4L6 8L9.4 4.4" fill="#8F8F99" />
    </svg>
  );
}

export interface AiRefineControlCardProps {
  settings: ExtensionSettings;
  onUpdateSettings: (patch: DeepPartial<ExtensionSettings>) => void;
  /** 当前实时命中的 AI 专家短标签（如 "编程技术" | "音乐歌词" | "学术论文" | "影视口语"） */
  resolvedExpertBadge?: string;
  /** 当前已锁定的动态术语数量 */
  termCount?: number;
  /** 当前页面域名（用于在未启动任务前提供零延迟启发式预览标签） */
  hostname?: string | null;
  /** 播放器内嵌紧凑尺寸模式（保留完整三行控制结构，全 px 安全） */
  compact?: boolean;
  /** 自定义测试 ID（默认 sf-refine-card） */
  testId?: string;
}

export function AiRefineControlCard(props: AiRefineControlCardProps): React.ReactElement {
  const {
    settings,
    onUpdateSettings,
    resolvedExpertBadge,
    termCount,
    hostname,
    compact = false,
    testId = 'sf-refine-card',
  } = props;

  const [tooltipOpen, setTooltipOpen] = useState(false);

  const refine = settings.refine ?? {
    enabled: true,
    expertId: 'auto' as AiExpertId,
    customExperts: [] as CustomAiExpert[],
  };

  const profiles = settings.llm.profiles;
  const activeProfile =
    profiles.find((p) => p.id === settings.llm.activeProfileId) ?? profiles[0];
  const activeProfileId = activeProfile?.id ?? settings.llm.activeProfileId;

  const customExperts = refine.customExperts ?? [];
  const selectedExpertId = refine.expertId || 'auto';

  const effectiveAutoBadge = useMemo(() => {
    const live = resolvedExpertBadge?.trim();
    if (live) return live;
    const hostHint = inferDomainBadgeFromHostname(hostname);
    if (hostHint) return hostHint;
    return '通用';
  }, [hostname, resolvedExpertBadge]);

  const expertOptions = useMemo(() => {
    const builtinItems = BUILTIN_EXPERT_OPTIONS.map((item) => ({
      id: item.id as string,
      label:
        item.id === 'auto'
          ? formatAiExpertDisplayLabel('auto', customExperts, effectiveAutoBadge)
          : item.name,
    }));
    const customItems = customExperts.map((item) => ({
      id: item.id,
      label: item.badge && item.badge !== item.name ? `${item.name} (${item.badge})` : item.name,
    }));
    return [...builtinItems, ...customItems];
  }, [customExperts, effectiveAutoBadge]);

  const normalizedSelectedExpertId = expertOptions.some((opt) => opt.id === selectedExpertId)
    ? selectedExpertId
    : 'auto';

  const rowFontPx = compact ? '12.5px' : '13.5px';
  const valueFontPx = compact ? '13px' : '14px';
  const badgeSizePx = compact ? '22px' : '24px';

  return (
    <div
      data-testid={testId}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        padding: compact ? '6px 8px' : '8px 10px',
        borderRadius: '12px',
        backgroundColor: '#202024',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        boxSizing: 'border-box',
        flexShrink: 0,
        color: '#F4F4F6',
        fontFamily:
          "'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, -apple-system, sans-serif",
      }}
    >
      {/* Row 1: 翻译服务（内嵌高亮胶囊子卡片 + 24px 纯白圆底品牌徽标 + 引擎切换下拉） */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: compact ? '7px' : '9px',
          padding: compact ? '6px 10px' : '8px 12px',
          borderRadius: '10px',
          backgroundColor: '#2A2A30',
          minHeight: compact ? '34px' : '40px',
          boxSizing: 'border-box',
        }}
      >
        <span
          title="当前 AI 翻译与断句使用的大模型服务"
          style={{
            fontSize: rowFontPx,
            lineHeight: '18px',
            color: '#9E9EA8',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          翻译服务:
        </span>

        <div
          aria-hidden="true"
          style={{
            width: badgeSizePx,
            height: badgeSizePx,
            borderRadius: '9999px',
            backgroundColor: '#FFFFFF',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.28)',
          }}
        >
          <ProviderBadgeIcon profile={activeProfile} />
        </div>

        <select
          data-testid="sf-refine-provider-select"
          aria-label="翻译服务"
          value={activeProfileId}
          onChange={(e) => {
            onUpdateSettings({ llm: { activeProfileId: e.target.value } });
          }}
          style={{
            flex: 1,
            minWidth: 0,
            appearance: 'none',
            WebkitAppearance: 'none',
            backgroundColor: 'transparent',
            border: 'none',
            outline: 'none',
            color: '#F4F4F6',
            fontSize: valueFontPx,
            fontWeight: 500,
            lineHeight: '20px',
            padding: '1px 20px 1px 0px',
            margin: '0px',
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          {profiles.map((profile) => (
            <option
              key={profile.id}
              value={profile.id}
              style={{
                backgroundColor: '#1E1E24',
                color: '#F4F4F6',
              }}
            >
              {formatProviderShortName(profile)}
            </option>
          ))}
        </select>

        <SelectChevron />
      </div>

      {/* Row 2: AI 专家（动态回显 智能选择 (<activeBadge>) + 16 内置专家与自定义专家下拉） */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: compact ? '6px' : '8px',
          padding: compact ? '7px 10px' : '9px 12px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
          minHeight: compact ? '34px' : '39px',
          boxSizing: 'border-box',
        }}
      >
        <span
          title="领域翻译策略与语域路由"
          style={{
            fontSize: rowFontPx,
            lineHeight: '18px',
            color: '#9E9EA8',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          AI 专家:
        </span>

        <select
          data-testid="sf-refine-expert-select"
          aria-label="AI 专家"
          value={normalizedSelectedExpertId}
          onChange={(e) => {
            onUpdateSettings({
              refine: {
                expertId: e.target.value as AiExpertId,
              },
            });
          }}
          style={{
            flex: 1,
            minWidth: 0,
            appearance: 'none',
            WebkitAppearance: 'none',
            backgroundColor: 'transparent',
            border: 'none',
            outline: 'none',
            color: '#F4F4F6',
            fontSize: valueFontPx,
            fontWeight: 500,
            lineHeight: '20px',
            padding: '1px 20px 1px 0px',
            margin: '0px',
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          {expertOptions.map((opt) => (
            <option
              key={opt.id}
              value={opt.id}
              style={{
                backgroundColor: '#1E1E24',
                color: '#F4F4F6',
              }}
            >
              {opt.label}
            </option>
          ))}
        </select>

        <SelectChevron />
      </div>

      {/* Row 3: 启用 AI 精翻 + 蓝紫渐变 Pro 胶囊 + (?) 帮助触发器 + 36×20px 开关（BYOK 100% 免费解锁） */}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: compact ? '7px 10px 5px' : '9px 12px 7px',
          minHeight: compact ? '34px' : '38px',
          boxSizing: 'border-box',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '7px',
            minWidth: 0,
          }}
        >
          <span
            title={REFINE_TOOLTIP_COPY}
            style={{
              fontSize: rowFontPx,
              lineHeight: '18px',
              fontWeight: 500,
              color: refine.enabled ? '#ECECF2' : '#B2B2BC',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              transition: 'color 150ms ease-out',
            }}
          >
            启用 AI 精翻
          </span>

          <span
            title="BYOK 自有密钥已免费解锁全部 Pro 语境精翻能力"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '18px',
              padding: '0 6px',
              borderRadius: '4.5px',
              background: 'linear-gradient(135deg, #A78BFA 0%, #7C83F7 48%, #60A5FA 100%)',
              boxShadow:
                'inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 1px 3px rgba(96, 165, 250, 0.2)',
              color: '#FFFFFF',
              fontSize: '11px',
              fontWeight: 700,
              lineHeight: '18px',
              letterSpacing: '0.01em',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              userSelect: 'none',
            }}
          >
            Pro
          </span>

          <button
            type="button"
            data-testid="sf-refine-help"
            aria-label="了解启用 AI 精翻"
            aria-expanded={tooltipOpen}
            onMouseEnter={() => setTooltipOpen(true)}
            onMouseLeave={() => setTooltipOpen(false)}
            onFocus={() => setTooltipOpen(true)}
            onBlur={() => setTooltipOpen(false)}
            onClick={(e) => {
              e.stopPropagation();
              setTooltipOpen((prev) => !prev);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '16px',
              height: '16px',
              padding: '0px',
              margin: '0px',
              borderRadius: '9999px',
              border: '1.3px solid rgba(255, 255, 255, 0.56)',
              backgroundColor: 'transparent',
              color: 'rgba(255, 255, 255, 0.82)',
              fontSize: '11px',
              fontWeight: 600,
              lineHeight: '1',
              cursor: 'help',
              flexShrink: 0,
            }}
          >
            ?
          </button>
        </div>

        <button
          type="button"
          role="switch"
          data-testid="sf-refine-toggle"
          aria-checked={refine.enabled}
          aria-label="启用 AI 精翻"
          title={refine.enabled ? '已启用 AI 精翻（BYOK 免费解锁）' : '点击启用 AI 精翻'}
          onClick={() => {
            onUpdateSettings({
              refine: {
                enabled: !refine.enabled,
              },
            });
          }}
          style={{
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            width: '36px',
            height: '20px',
            padding: '0px',
            margin: '0px',
            borderRadius: '9999px',
            border: 'none',
            background: refine.enabled
              ? 'linear-gradient(135deg, #8B5CF6 0%, #6366F1 100%)'
              : '#63636B',
            cursor: 'pointer',
            flexShrink: 0,
            transition: 'background 160ms ease-out',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: '2px',
              left: refine.enabled ? '18px' : '2px',
              width: '16px',
              height: '16px',
              borderRadius: '9999px',
              backgroundColor: '#FFFFFF',
              boxShadow: '0 1px 3px rgba(0, 0, 0, 0.38)',
              transition: 'left 160ms ease-out',
            }}
          />
        </button>
      </div>

      {/* 激活态下的轻量 BYOK 术语锁定回显（不占主开关视线） */}
      {refine.enabled && typeof termCount === 'number' && termCount > 0 && (
        <div
          title={`已启用 BYOK 本地语境预读 · 已锁定 ${termCount} 项专业术语`}
          style={{
            padding: compact ? '2px 10px 3px' : '2px 12px 4px',
            fontSize: '11px',
            lineHeight: '15px',
            color: '#A5B4FC',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          已启用 BYOK 本地语境预读 · 已锁定 {termCount} 项术语
        </div>
      )}

      {/* 悬浮 / 聚焦 (?) 浮层卡片（1:1 复刻截图 2 纯黑圆角浮窗，锚定在 (?) 正上方且绝不越界裁剪） */}
      {tooltipOpen && (
        <div
          role="tooltip"
          data-testid="sf-refine-tooltip"
          onMouseEnter={() => setTooltipOpen(true)}
          onMouseLeave={() => setTooltipOpen(false)}
          style={{
            position: 'absolute',
            left: compact ? '14px' : '24px',
            right: compact ? '14px' : '24px',
            bottom: refine.enabled && typeof termCount === 'number' && termCount > 0 ? '58px' : '40px',
            zIndex: 30,
            padding: '10px 14px',
            borderRadius: '10px',
            backgroundColor: '#0B0B0E',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            boxShadow: '0 10px 28px rgba(0, 0, 0, 0.72)',
            color: '#FFFFFF',
            fontSize: compact ? '12px' : '12.5px',
            lineHeight: '19px',
            fontWeight: 400,
            textAlign: 'left',
            pointerEvents: 'auto',
          }}
        >
          {REFINE_TOOLTIP_COPY}
        </div>
      )}
    </div>
  );
}
