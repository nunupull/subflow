import type {
  ClientResponseMap,
  ClientToBackgroundMessage,
  MessageResponse,
} from '@/shared/messages';
import type { SubtitleCue } from '@/shared/types';

export interface PlayerLocalPrefs {
  blurTranslation: boolean;
  hoverPause: boolean;
}

const PLAYER_PREFS_KEY = 'subflow_player_prefs_v1';

export const DEFAULT_PLAYER_LOCAL_PREFS: PlayerLocalPrefs = {
  blurTranslation: false,
  hoverPause: false,
};

export function isExtensionContextValid(): boolean {
  try {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

export async function sendBgMessage<T extends ClientToBackgroundMessage>(
  message: T,
): Promise<MessageResponse<ClientResponseMap[T['type']]>> {
  if (!isExtensionContextValid()) {
    return {
      ok: false,
      error: {
        code: 'UNKNOWN',
        message: '扩展上下文已失效，请刷新页面。',
        retryable: false,
      },
    };
  }

  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: unknown) => {
        const lastError = chrome.runtime?.lastError;
        if (lastError) {
          resolve({
            ok: false,
            error: {
              code: 'NETWORK_ERROR',
              message: lastError.message ?? '消息通信失败',
              retryable: true,
            },
          });
          return;
        }
        if (response && typeof response === 'object' && 'ok' in response) {
          resolve(response as MessageResponse<ClientResponseMap[T['type']]>);
          return;
        }
        resolve({
          ok: false,
          error: {
            code: 'UNKNOWN',
            message: '后台未返回有效响应',
            retryable: true,
          },
        });
      });
    } catch (err) {
      resolve({
        ok: false,
        error: {
          code: 'UNKNOWN',
          message: err instanceof Error ? err.message : '发送消息异常',
          retryable: false,
        },
      });
    }
  });
}

export async function loadPlayerLocalPrefs(): Promise<PlayerLocalPrefs> {
  if (!isExtensionContextValid() || !chrome.storage?.local) {
    return { ...DEFAULT_PLAYER_LOCAL_PREFS };
  }
  try {
    const result = await chrome.storage.local.get(PLAYER_PREFS_KEY);
    const raw = result?.[PLAYER_PREFS_KEY];
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      return {
        blurTranslation: Boolean(rec.blurTranslation),
        hoverPause: Boolean(rec.hoverPause),
      };
    }
  } catch {
    // 忽略存储读取异常，返回默认值
  }
  return { ...DEFAULT_PLAYER_LOCAL_PREFS };
}

export async function savePlayerLocalPrefs(prefs: PlayerLocalPrefs): Promise<void> {
  if (!isExtensionContextValid() || !chrome.storage?.local) return;
  try {
    await chrome.storage.local.set({ [PLAYER_PREFS_KEY]: prefs });
  } catch {
    // 忽略存储写入异常
  }
}

export function mergeCues(
  existing: ReadonlyArray<SubtitleCue>,
  incoming: ReadonlyArray<SubtitleCue>,
  mode: 'replace' | 'upsert',
): SubtitleCue[] {
  if (mode === 'replace') {
    return [...incoming].sort((a, b) => a.startMs - b.startMs || a.index - b.index);
  }
  const map = new Map<string, SubtitleCue>();
  for (const cue of existing) {
    map.set(cue.id, cue);
  }
  for (const cue of incoming) {
    map.set(cue.id, cue);
  }
  return Array.from(map.values()).sort((a, b) => a.startMs - b.startMs || a.index - b.index);
}

export function hexToRgba(hex: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 0.72));
  const clean = hex.trim().replace(/^#/, '');
  let r = 10;
  let g = 11;
  let b = 14;
  if (clean.length === 3) {
    r = Number.parseInt(clean[0] + clean[0], 16);
    g = Number.parseInt(clean[1] + clean[1], 16);
    b = Number.parseInt(clean[2] + clean[2], 16);
  } else if (clean.length === 6) {
    r = Number.parseInt(clean.slice(0, 2), 16);
    g = Number.parseInt(clean.slice(2, 4), 16);
    b = Number.parseInt(clean.slice(4, 6), 16);
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return `rgba(10, 11, 14, ${clamped.toFixed(3)})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
}

export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 某些无焦点/HTTP 场景降级失败
  }
  return false;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function startVisibilityAwareInterval(
  callback: () => void,
  intervalMs: number,
  options: { runOnResume?: boolean; isPaused?: () => boolean } = {},
): () => void {
  let timerId: number | null = null;
  const stop = () => {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };
  const start = () => {
    if (timerId !== null || document.hidden) return;
    timerId = window.setInterval(() => {
      if (document.hidden || options.isPaused?.()) return;
      callback();
    }, intervalMs);
  };
  const onVisibility = () => {
    if (document.hidden) {
      stop();
    } else {
      if (options.runOnResume && !options.isPaused?.()) {
        callback();
      }
      start();
    }
  };
  start();
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
