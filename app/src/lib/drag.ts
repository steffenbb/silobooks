/**
 * Drag-to-dismiss for bottom sheets: follows the finger with rubber-banding and
 * decides on release from distance and velocity. Works with mouse and touch.
 */
import { buzz } from './haptics.ts';

export interface DragOpts {
  onMove?: (y: number) => void;
  onDismiss: () => void;
  onRelease?: (dismissed: boolean) => void;
  /** Only start when the scrollable content is at the top. */
  scroller?: () => HTMLElement | null;
  threshold?: number;
}

export function dragDismiss(opts: DragOpts) {
  return (el: HTMLElement) => {
    let startY = 0;
    let y = 0;
    let lastY = 0;
    let lastT = 0;
    let v = 0;
    let active = false;
    let pid = -1;
    let armed = false;

    const down = (e: PointerEvent) => {
      const sc = opts.scroller?.();
      if (sc && sc.scrollTop > 2 && !(e.target as HTMLElement).closest('[data-drag-handle]')) return;
      if ((e.target as HTMLElement).closest('input,button[data-no-drag],[data-no-drag]')) return;
      active = true;
      pid = e.pointerId;
      startY = e.clientY;
      lastY = e.clientY;
      lastT = performance.now();
      y = 0;
      v = 0;
      armed = false;
    };
    const move = (e: PointerEvent) => {
      if (!active || e.pointerId !== pid) return;
      const dy = e.clientY - startY;
      if (dy < 0 && y === 0) return;
      if (dy > 6 && !el.hasPointerCapture(pid)) el.setPointerCapture(pid);
      y = dy > 0 ? dy : dy / 4;
      const now = performance.now();
      v = (e.clientY - lastY) / Math.max(1, now - lastT);
      lastY = e.clientY;
      lastT = now;
      el.style.transition = 'none';
      el.style.transform = `translate3d(0, ${Math.max(0, y)}px, 0)`;
      opts.onMove?.(Math.max(0, y));
      // One tick when letting go would close it, one when it would not any more.
      const past = y > (opts.threshold ?? 140);
      if (past !== armed) {
        armed = past;
        buzz(past ? 'light' : 'selection');
      }
    };
    const up = (e: PointerEvent) => {
      if (!active || e.pointerId !== pid) return;
      active = false;
      const dismiss = y > (opts.threshold ?? 140) || (v > 0.65 && y > 30);
      el.style.transition = 'transform 420ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = dismiss ? 'translate3d(0, 105%, 0)' : 'translate3d(0, 0, 0)';
      opts.onMove?.(dismiss ? window.innerHeight : 0);
      opts.onRelease?.(dismiss);
      if (y > 6 && !dismiss) buzz('selection'); // snaps back
      if (dismiss) setTimeout(opts.onDismiss, 260);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
  };
}
