import { settings } from './settings.svelte.ts';

export const isIOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

export type HapticStyle = 'light' | 'medium' | 'heavy' | 'success' | 'warning' | 'selection';
const patterns: Record<HapticStyle, number | number[]> = {
  selection: 6,
  light: 10,
  medium: 18,
  heavy: 30,
  success: [12, 60, 18],
  warning: [20, 40, 20, 40, 20],
};

/**
 * iOS (Safari 18+) has no vibration API, but toggling a `<input type=checkbox switch>`
 * gives a real Taptic tick. Clicking its label from inside a user gesture is enough.
 */
let iosLabel: HTMLLabelElement | null = null;
function iosTick() {
  if (!iosLabel) {
    iosLabel = document.createElement('label');
    iosLabel.setAttribute('aria-hidden', 'true');
    iosLabel.style.cssText = 'position:fixed;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;left:-9px;top:-9px';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    input.tabIndex = -1;
    iosLabel.append(input);
    document.body.append(iosLabel);
  }
  iosLabel.click();
}

/** Haptic feedback. Android: vibration patterns. iOS: one tick, and only inside a tap handler. */
export function buzz(style: HapticStyle = 'light') {
  if (!settings.haptics) return;
  if (isIOS) {
    try {
      iosTick();
    } catch {
      /* unsupported */
    }
    return;
  }
  try {
    navigator.vibrate?.(patterns[style]);
  } catch {
    /* unsupported */
  }
}

/** Svelte attachment: `<button {@attach haptic()}>` gives feedback on every tap. */
export function haptic(style: HapticStyle = 'light') {
  return (el: HTMLElement) => {
    const on = () => buzz(style);
    el.addEventListener('click', on);
    return () => el.removeEventListener('click', on);
  };
}
