import { useEffect, useRef } from 'react';
import type { ExtensionSettings } from '@/shared/types';

export interface KeyboardShortcutHandlers {
  shortcuts: ExtensionSettings['shortcuts'];
  enabled: boolean;
  onToggleSubtitles: () => void;
  onCycleMode: () => void;
  onRequestSubtitle: () => void;
  onToggleSidebar: () => void;
  onToggleOrder: () => void;
  onToggleLoopCue?: () => void;
  onPrevCue?: () => void;
  onNextCue?: () => void;
  onAdjustOffset?: (deltaMs: number) => void;
}

function isEditableElement(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  const tag = node.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    return true;
  }
  if (node instanceof HTMLElement && node.isContentEditable) {
    return true;
  }
  const role = node.getAttribute('role');
  return role === 'textbox' || role === 'searchbox' || role === 'combobox';
}

function isEventFromEditable(event: KeyboardEvent): boolean {
  if (isEditableElement(event.target)) return true;
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath();
    for (const item of path) {
      if (isEditableElement(item)) return true;
    }
  }
  return false;
}

function formatCombo(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('ctrl');
  if (event.altKey) parts.push('alt');
  if (event.shiftKey) parts.push('shift');
  if (event.metaKey) parts.push('meta');
  const key = event.key.toLowerCase();
  if (key !== 'control' && key !== 'alt' && key !== 'shift' && key !== 'meta') {
    parts.push(key);
  }
  return parts.join('+');
}

function normalizeCombo(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join('+');
}

export function useKeyboardShortcuts(handlers: KeyboardShortcutHandlers): void {
  const latestRef = useRef(handlers);
  latestRef.current = handlers;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const current = latestRef.current;
      if (!current.enabled) return;
      if (event.repeat || event.isComposing) return;
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (isEventFromEditable(event)) return;

      const combo = formatCombo(event);
      const toggleSub = normalizeCombo(current.shortcuts.toggleSubtitles);
      const toggleSidebar = normalizeCombo(current.shortcuts.toggleSidebar);
      const toggleMode = normalizeCombo(current.shortcuts.toggleMode);
      const toggleLoop = normalizeCombo(current.shortcuts.toggleLoopCue);
      const prevCue = normalizeCombo(current.shortcuts.prevCue);
      const nextCue = normalizeCombo(current.shortcuts.nextCue);

      if (combo === 'alt+s' || (toggleSub && combo === toggleSub)) {
        event.preventDefault();
        event.stopPropagation();
        current.onToggleSubtitles();
        return;
      }
      if (combo === 'alt+b' || (toggleMode && combo === toggleMode)) {
        event.preventDefault();
        event.stopPropagation();
        current.onCycleMode();
        return;
      }
      if ((combo === 'alt+l' || (toggleLoop && combo === toggleLoop)) && current.onToggleLoopCue) {
        event.preventDefault();
        event.stopPropagation();
        current.onToggleLoopCue();
        return;
      }
      if (combo === 'alt+r') {
        event.preventDefault();
        event.stopPropagation();
        current.onRequestSubtitle();
        return;
      }
      if (combo === 'alt+t' || (toggleSidebar && combo === toggleSidebar)) {
        event.preventDefault();
        event.stopPropagation();
        current.onToggleSidebar();
        return;
      }
      if (combo === 'alt+o') {
        event.preventDefault();
        event.stopPropagation();
        current.onToggleOrder();
        return;
      }
      if ((combo === 'alt+,' || (prevCue && combo === prevCue)) && current.onPrevCue) {
        event.preventDefault();
        event.stopPropagation();
        current.onPrevCue();
        return;
      }
      if ((combo === 'alt+.' || (nextCue && combo === nextCue)) && current.onNextCue) {
        event.preventDefault();
        event.stopPropagation();
        current.onNextCue();
        return;
      }
      if (combo === 'alt+[' && current.onAdjustOffset) {
        event.preventDefault();
        event.stopPropagation();
        current.onAdjustOffset(-250);
        return;
      }
      if (combo === 'alt+]' && current.onAdjustOffset) {
        event.preventDefault();
        event.stopPropagation();
        current.onAdjustOffset(250);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);
}
