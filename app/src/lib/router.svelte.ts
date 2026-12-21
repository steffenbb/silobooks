import { tick } from 'svelte';

export type RouteName = 'home' | 'discover' | 'search' | 'library' | 'book' | 'free' | 'settings' | 'login' | 'read' | 'year';

interface Route {
  name: RouteName;
  params: Record<string, string>;
  query: URLSearchParams;
  path: string;
}

const table: [RegExp, RouteName, string[]][] = [
  [/^\/$/, 'home', []],
  [/^\/discover$/, 'discover', []],
  [/^\/search$/, 'search', []],
  [/^\/library$/, 'library', []],
  [/^\/settings$/, 'settings', []],
  [/^\/year$/, 'year', []],
  [/^\/book\/([^/]+)$/, 'book', ['id']],
  [/^\/free\/(.+)$/, 'free', ['id']],
  [/^\/read\/([^/]+)$/, 'read', ['id']],
];

function parse(url: URL): Route {
  for (const [re, name, keys] of table) {
    const m = re.exec(url.pathname);
    if (m) {
      const params: Record<string, string> = {};
      keys.forEach((k, i) => {
        // A link with broken %-escapes must not take the whole app down.
        try {
          params[k] = decodeURIComponent(m[i + 1]!);
        } catch {
          params[k] = m[i + 1]!;
        }
      });
      return { name, params, query: url.searchParams, path: url.pathname + url.search };
    }
  }
  return { name: 'home', params: {}, query: new URLSearchParams(), path: '/' };
}

export const router = $state({ route: parse(new URL(location.href)) as Route, depth: (history.state?.depth as number) ?? 0 });

// We put each screen back where it was ourselves, inside the transition; the browser doing it
// too would jump the old screen before it is captured.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
const scrolls = new Map<number, number>();
let key = (history.state?.key as number) ?? Date.now();
if (!history.state?.key) history.replaceState({ ...history.state, key, depth: 0 }, '');

type Sheet = string | null;
export const sheets = $state({ open: null as Sheet });

const TABS: RouteName[] = ['home', 'discover', 'search', 'library'];
/** The cover you tapped to leave each history entry, so going back can land the cover where it came from. */
const coverFrom = new Map<number, string>();
let tapped: HTMLElement | null = null;

const named = () => document.querySelectorAll<HTMLElement>('[data-vt], [data-cover]');
const visible = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
};

/**
 * Change screens inside a view transition: the page slides (tabs cross-fade), the
 * tapped cover grows into the book's cover and back, and the new screen is laid out
 * (scrolled, covers shown) before it is captured, so nothing jumps afterwards.
 */
async function transition(update: () => void, opts: { back: boolean; tab: boolean; scroll: number; cover?: string }) {
  const doc = document as Document & { startViewTransition?: (cb: () => Promise<void> | void) => { finished: Promise<void>; ready: Promise<void> } };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const settle = () => {
    // What is on screen already does not play its entrance again inside the slide
    for (const el of document.querySelectorAll('.rise')) el.classList.add('risen');
    scrollTo({ top: opts.scroll, behavior: 'instant' as ScrollBehavior });
  };
  const from = tapped;
  tapped = null;
  if (!doc.startViewTransition || reduce) {
    update();
    await tick();
    settle();
    return;
  }
  // One shared cover at a time: the one tapped (or the screen's own), never two.
  if (from) {
    for (const el of named()) el.style.viewTransitionName = el === from ? 'hero-cover' : 'none';
  }
  // The cover that moves: the tapped one, or the one this screen shows as its own
  const moving = from?.dataset.cover ?? document.querySelector<HTMLElement>('[data-vt]')?.dataset.cover;
  const root = document.documentElement;
  root.classList.toggle('vt-back', opts.back);
  root.classList.toggle('vt-tab', opts.tab);
  const vt = doc.startViewTransition(async () => {
    update();
    await tick();
    settle();
    if (opts.back && opts.cover) {
      // Back to a list: the book's cover returns to its card (the one in view)
      const cards = [...document.querySelectorAll<HTMLElement>(`[data-cover="${CSS.escape(opts.cover)}"]`)];
      const card = cards.find(visible);
      if (card) {
        for (const el of named()) el.style.viewTransitionName = el === card ? 'hero-cover' : 'none';
        return;
      }
    }
    // A screen's own cover only takes part when it is the same book, and in view
    for (const el of document.querySelectorAll<HTMLElement>('[data-vt]')) if (el.dataset.cover !== moving || !visible(el)) el.style.viewTransitionName = 'none';
  });
  await vt.finished.catch(() => undefined);
  root.classList.remove('vt-back', 'vt-tab');
}

export function navigate(path: string, opts: { replace?: boolean } = {}) {
  const url = new URL(path, location.origin);
  if (url.pathname + url.search === router.route.path && !opts.replace) return;
  scrolls.set(key, scrollY);
  const cover = tapped?.dataset.cover;
  if (cover && !opts.replace) coverFrom.set(key, cover);
  const depth = opts.replace ? router.depth : router.depth + 1;
  key = Date.now();
  if (opts.replace) history.replaceState({ key, depth }, '', url);
  else history.pushState({ key, depth }, '', url);
  const next = parse(url);
  const tab = TABS.includes(router.route.name) && TABS.includes(next.name);
  if (!cover) tapped = null;
  void transition(
    () => {
      router.route = next;
      router.depth = depth;
      sheets.open = null;
    },
    { back: false, tab, scroll: 0 },
  );
}

export function back(fallback = '/') {
  if (router.depth > 0) history.back();
  else navigate(fallback, { replace: true });
}

/** Open an overlay sheet (player, timer…) that the system back button/gesture closes. */
export function openSheet(name: string) {
  if (sheets.open === name) return;
  history.pushState({ key, depth: router.depth, sheet: name }, '');
  sheets.open = name;
}
export function closeSheet() {
  if (!sheets.open) return;
  if (history.state?.sheet) history.back();
  else sheets.open = null;
}

addEventListener('popstate', (e: PopStateEvent) => {
  const st = (e.state ?? {}) as { key?: number; depth?: number; sheet?: string };
  if (sheets.open && !st.sheet) {
    sheets.open = null;
    // Popped a sheet entry only; route unchanged.
    if (parse(new URL(location.href)).path === router.route.path) return;
  }
  if (st.sheet) {
    sheets.open = st.sheet;
    return;
  }
  const goingBack = (st.depth ?? 0) < router.depth;
  scrolls.set(key, scrollY);
  key = st.key ?? Date.now();
  const restore = scrolls.get(key) ?? 0;
  const next = parse(new URL(location.href));
  const tab = TABS.includes(router.route.name) && TABS.includes(next.name);
  tapped = null;
  void transition(
    () => {
      router.route = next;
      router.depth = st.depth ?? 0;
    },
    { back: goingBack, tab, scroll: restore, cover: goingBack ? coverFrom.get(key) : undefined },
  );
});

/** Svelte attachment for internal links: `<a href="/x" {@attach link}>`. */
export function link(el: HTMLAnchorElement) {
  const on = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const href = el.getAttribute('href');
    if (!href || !href.startsWith('/') || el.target === '_blank') return;
    e.preventDefault();
    // The cover inside the link grows into the next screen's cover
    tapped = el.querySelector<HTMLElement>('[data-cover]');
    navigate(href);
  };
  el.addEventListener('click', on);
  return () => el.removeEventListener('click', on);
}
