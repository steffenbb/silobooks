import { buzz } from './haptics.ts';

/**
 * Swipe a row left to act on it (remove). The row follows the finger; past the
 * threshold it ticks once, and letting go there slides it out and runs `onSwipe`.
 * Vertical scrolling wins when the finger moves more up/down than sideways.
 */
export function swipeAway(onSwipe: () => void, threshold = 96) {
  return (el: HTMLElement) => {
    let x0 = 0;
    let y0 = 0;
    let dx = 0;
    let mode: 'idle' | 'maybe' | 'swipe' | 'scroll' = 'idle';
    let armed = false;
    let swiped = false;
    const bg = el.parentElement;

    const set = (x: number, anim = false) => {
      el.style.transition = anim ? 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
      el.style.transform = x ? `translateX(${x}px)` : '';
      if (bg) bg.style.setProperty('--swipe', String(Math.min(1, -x / threshold)));
    };
    const down = (e: TouchEvent) => {
      const t = e.touches[0]!;
      x0 = t.clientX;
      y0 = t.clientY;
      dx = 0;
      mode = 'maybe';
      armed = false;
    };
    const move = (e: TouchEvent) => {
      if (mode === 'idle' || mode === 'scroll') return;
      const t = e.touches[0]!;
      const mx = t.clientX - x0;
      const my = t.clientY - y0;
      if (mode === 'maybe') {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        mode = Math.abs(mx) > Math.abs(my) * 1.3 && mx < 0 ? 'swipe' : 'scroll';
        if (mode === 'scroll') return;
      }
      e.preventDefault();
      dx = Math.min(0, mx);
      const past = -dx > threshold;
      if (past !== armed) {
        armed = past;
        buzz(past ? 'medium' : 'selection');
      }
      set(dx > -threshold ? dx : -threshold - (-dx - threshold) * 0.35);
    };
    const up = () => {
      if (mode === 'swipe') {
        swiped = true;
        setTimeout(() => (swiped = false), 350);
        if (armed) {
          set(-el.offsetWidth, true);
          setTimeout(onSwipe, 220);
        } else set(0, true);
      }
      mode = 'idle';
    };
    // A swipe is not a tap on the link underneath.
    const click = (e: MouseEvent) => {
      if (!swiped) return;
      e.preventDefault();
      e.stopPropagation();
    };
    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', up);
    el.addEventListener('touchcancel', up);
    el.addEventListener('click', click, true);
    return () => {
      el.removeEventListener('touchstart', down);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', up);
      el.removeEventListener('touchcancel', up);
      el.removeEventListener('click', click, true);
    };
  };
}

/**
 * Press and hold (or right-click) to act on something that is also a link:
 * a tick when it fires, and the tap that would follow is swallowed.
 */
export function longPress(onHold: () => void, ms = 520) {
  return (el: HTMLElement) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let fired = false;
    let x0 = 0;
    let y0 = 0;
    const cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const down = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') return; // a mouse right-clicks instead
      fired = false;
      x0 = e.clientX;
      y0 = e.clientY;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        fired = true;
        buzz('medium');
        onHold();
      }, ms);
    };
    const move = (e: PointerEvent) => {
      if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) cancel();
    };
    const click = (e: MouseEvent) => {
      if (!fired) return;
      fired = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const context = (e: Event) => {
      e.preventDefault();
      if (fired) return; // touch: the hold already acted
      buzz('medium');
      onHold();
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('click', click, true);
    el.addEventListener('contextmenu', context);
    // No text selection or iOS callout while holding.
    el.style.setProperty('-webkit-touch-callout', 'none');
    el.style.userSelect = 'none';
    return () => {
      cancel();
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', cancel);
      el.removeEventListener('pointercancel', cancel);
      el.removeEventListener('click', click, true);
      el.removeEventListener('contextmenu', context);
    };
  };
}

/**
 * A soft fade at the right edge of a sideways-scrolling row, only while there is
 * more to scroll to (so a chip at the end is never half hidden for nothing).
 */
export function fadeMore(el: HTMLElement) {
  const check = () => el.classList.toggle('fade-end', el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  check();
  const ro = new ResizeObserver(check);
  ro.observe(el);
  const mo = new MutationObserver(check);
  mo.observe(el, { childList: true, subtree: true, characterData: true });
  el.addEventListener('scroll', check, { passive: true });
  return () => {
    ro.disconnect();
    mo.disconnect();
    el.removeEventListener('scroll', check);
  };
}
