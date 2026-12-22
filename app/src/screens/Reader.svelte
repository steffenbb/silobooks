<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { addActivity, flushActivity } from '../lib/activity.svelte.ts';
  import { api, ApiError, invalidate, cached } from '../lib/api.ts';
  import { router, back, navigate } from '../lib/router.svelte.ts';
  import { t, formatDuration } from '../lib/i18n.svelte.ts';
  import { buzz, haptic } from '../lib/haptics.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { EbookInfo, WorkPlace } from '../lib/types.ts';
  import SiloConnect from '../components/SiloConnect.svelte';
  import Toggle from '../components/Toggle.svelte';
  import { ChevronLeft, List, Type, X, Minus, Plus, Headphones, Bookmark, BookmarkCheck, Search, Copy, Trash2, NotebookPen, Share2 } from '@lucide/svelte';
  import { share } from '../lib/share.ts';
  import { savePlace, storeLocalPlace, localPlace } from '../lib/ebookPlace.ts';
  import type { Book, Rendition, NavItem, EpubCFI } from 'epubjs';

  const id = router.route.params.id!;
  let el = $state<HTMLDivElement>();
  let info = $state<EbookInfo | null>(null);
  let problem = $state('');
  let loading = $state(true);
  let chrome = $state(true);
  let panel = $state<'' | 'nav' | 'type'>('');
  let navTab = $state<'toc' | 'notes' | 'search'>('toc');
  let toc = $state<NavItem[]>([]);
  let fraction = $state(0);
  let chapter = $state('');
  let pdfUrl = $state('');

  type Theme = 'dark' | 'sepia' | 'light';
  const THEMES: Record<Theme, { bg: string; fg: string; link: string }> = {
    dark: { bg: '#0d0b0a', fg: '#e9e1d4', link: '#f5a54a' },
    sepia: { bg: '#f4ecd8', fg: '#3b2f22', link: '#9a5a12' },
    light: { bg: '#fbfaf7', fg: '#1d1a17', link: '#9a5a12' },
  };
  let theme = $state<Theme>((localStorage.getItem('bh.reader.theme') as Theme) || 'dark');
  let size = $state(Number(localStorage.getItem('bh.reader.size')) || 100);

  /** How the text is set: kept on this device, for every book. */
  type Font = 'book' | 'serif' | 'sans' | 'easy';
  interface Prefs {
    font: Font;
    spacing: number;
    margin: number;
    justify: boolean;
    spread: boolean;
    awake: boolean;
  }
  const DEFAULT_PREFS: Prefs = { font: 'serif', spacing: 1.55, margin: 1, justify: false, spread: true, awake: true };
  const prefs = $state<Prefs>({
    ...DEFAULT_PREFS,
    ...(() => {
      try {
        return JSON.parse(localStorage.getItem('bh.reader.prefs') ?? '{}') as Partial<Prefs>;
      } catch {
        return {};
      }
    })(),
  });
  const FONTS: Record<Font, string | null> = {
    book: null,
    serif: 'Georgia, "Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif',
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif',
    // Wide, open letters with more room between letters and words: easier with dyslexia.
    easy: 'Verdana, "Atkinson Hyperlegible", Tahoma, "Trebuchet MS", system-ui, sans-serif',
  };
  const SPACINGS = [1.35, 1.55, 1.8];
  const MARGINS = ['0.5rem', '1.25rem', '2.75rem'];
  const SPREAD_MIN = 900;

  let book: Book | null = null;
  let rendition: Rendition | null = null;
  let fileId = '';
  let lastCfi = '';
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let locationsReady = false;

  const fileUrl = (f: string) => `/api/ebooks/${encodeURIComponent(id)}/files/${encodeURIComponent(f)}`;
  const pct = (f: number) => `${Math.round(f * 100)} %`;

  // ---------- saving ----------

  let saved = '';
  /** When this device last saved a place here: anything newer elsewhere is another device. */
  let lastSavedAt = 0;
  function save(now = false): Promise<unknown> | undefined {
    if (!lastCfi || !fileId) return;
    if (saveTimer) clearTimeout(saveTimer);
    const body = JSON.stringify({ fileId, location: lastCfi, progress: fraction });
    if (body === saved) return now ? Promise.resolve() : undefined;
    // Persist immediately on-device so force-close/offline never loses a page turn; debounce server sync to 20s.
    storeLocalPlace(id, { fileId, location: lastCfi, progress: fraction }, Date.now());
    const send = () => {
      saveTimer = null;
      const cur = JSON.stringify({ fileId, location: lastCfi, progress: fraction });
      if (cur === saved) return Promise.resolve();
      saved = cur;
      lastSavedAt = Date.now();
      // Kept on the device first (offline reading is not lost), then sent with keepalive so the last one leaves with the page.
      return savePlace(id, { fileId, location: lastCfi, progress: fraction }, lastSavedAt);
    };
    if (now) return send();
    saveTimer = setTimeout(send, 20_000);
  }

  /** The audiobook of this book, to switch to from where you are reading. */
  let audio = $state<string | null>(null);
  async function listen() {
    if (!audio) return;
    buzz('medium');
    await save(true);
    invalidate('home.');
    navigate(`/book/${encodeURIComponent(audio)}?v=1`);
  }
  let hiddenAt = 0;
  const onHide = () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      save(true);
    } else {
      keepAwake();
      if (hiddenAt && Date.now() - hiddenAt > 60_000) void checkElsewhere();
      hiddenAt = 0;
    }
  };

  /**
   * Back to a book left open: if you got further on another device (or in the audiobook)
   * meanwhile, offer to go there rather than overwrite it with this page.
   */
  async function checkElsewhere() {
    if (!navigator.onLine || loading) return;
    const wp = await api.get<{ place: WorkPlace | null }>(`/api/books/${encodeURIComponent(id)}/place`).catch(() => null);
    const p = wp?.place;
    if (!p || p.finished || p.updatedAt <= lastSavedAt + 5000 || Math.abs(p.fraction - fraction) < 0.005) return;
    toast(t(p.format === 'audio' ? 'ebook.newerAudio' : 'ebook.newerElsewhere', { pct: pct(p.fraction) }), 'bookmark', 8000, {
      label: t('ebook.goThere'),
      run: () => seekTo(p.fraction),
    });
  }

  // ---------- keeping the screen on while reading ----------

  let lock: WakeLockSentinel | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  async function keepAwake() {
    if (!prefs.awake || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    if (idle) clearTimeout(idle);
    // Let the screen sleep if no page has turned for a while (the reader put the phone down).
    idle = setTimeout(letSleep, 8 * 60_000);
    if (lock) return;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => (lock = null));
    } catch {
      lock = null;
    }
  }
  function letSleep() {
    if (idle) clearTimeout(idle);
    idle = null;
    lock?.release().catch(() => {});
    lock = null;
  }

  // ---------- time left (from how fast you turn pages) ----------

  let pageMs = $state(Number(localStorage.getItem('bh.reader.pageMs')) || 0);
  let fracPerPage = $state(0);
  let pagesLeftInChapter = $state(-1);
  let lastTurn = 0;
  let lastFrac = -1;
  function learnPace(f: number) {
    const now = Date.now();
    const dt = now - lastTurn;
    const df = f - lastFrac;
    // One forward page, read rather than skimmed or left lying
    if (lastTurn && dt > 2500 && dt < 4 * 60_000 && df > 0 && df < 0.02) {
      pageMs = pageMs ? pageMs * 0.85 + dt * 0.15 : dt;
      if (locationsReady) fracPerPage = fracPerPage ? fracPerPage * 0.8 + df * 0.2 : df;
      localStorage.setItem('bh.reader.pageMs', String(Math.round(pageMs)));
    }
    lastTurn = now;
    lastFrac = f;
  }
  const chapterLeft = $derived(pageMs && pagesLeftInChapter > 0 ? (pagesLeftInChapter * pageMs) / 1000 : 0);
  const bookLeft = $derived(pageMs && fracPerPage ? ((1 - fraction) / fracPerPage) * (pageMs / 1000) : 0);

  // ---------- locations (fractions of the whole book) ----------

  const locKey = () => `bh.loc.${id}.${fileId}`;
  async function ensureLocations() {
    if (!book || locationsReady) return;
    const cached = (() => {
      try {
        return localStorage.getItem(locKey());
      } catch {
        return null;
      }
    })();
    if (cached) book.locations.load(cached);
    else {
      await book.locations.generate(1200);
      try {
        // Keep a handful of books' page maps; drop the oldest when storage is full.
        const keys = JSON.parse(localStorage.getItem('bh.loc.keys') ?? '[]') as string[];
        const next = [...keys.filter((k) => k !== locKey()), locKey()];
        while (next.length > 12) localStorage.removeItem(next.shift()!);
        localStorage.setItem(locKey(), book.locations.save());
        localStorage.setItem('bh.loc.keys', JSON.stringify(next));
      } catch {
        /* storage full: generate again next time */
      }
    }
    locationsReady = true;
    if (lastCfi) fraction = book.locations.percentageFromCfi(lastCfi) ?? fraction;
  }

  // ---------- theme ----------

  function applyTheme() {
    if (!rendition) return;
    const th = THEMES[theme];
    const font = FONTS[prefs.font];
    const lh = `${prefs.spacing} !important`;
    const rules: Record<string, Record<string, string>> = {
      body: { background: `${th.bg} !important`, color: `${th.fg} !important`, 'line-height': lh, ...(font ? { 'font-family': `${font} !important` } : {}) },
      a: { color: `${th.link} !important` },
      'p, li, span, div, blockquote, dd, dt': { color: `${th.fg} !important`, 'line-height': lh, ...(font ? { 'font-family': 'inherit !important' } : {}) },
      '::selection': { background: 'rgba(245, 165, 74, 0.35)' },
    };
    if (prefs.font === 'easy') {
      const wide = { 'letter-spacing': '0.035em !important', 'word-spacing': '0.16em !important' };
      Object.assign(rules.body, wide);
      Object.assign(rules['p, li, span, div, blockquote, dd, dt'], wide);
    }
    if (prefs.justify && prefs.font !== 'easy') rules['p'] = { 'text-align': 'justify !important', hyphens: 'auto', '-webkit-hyphens': 'auto' };
    rendition.themes.default(rules);
    rendition.themes.fontSize(`${size}%`);
    localStorage.setItem('bh.reader.theme', theme);
    localStorage.setItem('bh.reader.size', String(size));
    localStorage.setItem('bh.reader.prefs', JSON.stringify(prefs));
  }
  $effect(() => {
    void theme;
    void size;
    void prefs.font;
    void prefs.spacing;
    void prefs.justify;
    applyTheme();
  });
  // Margins and spreads change the page box: lay the book out again.
  $effect(() => {
    void prefs.margin;
    const spread = prefs.spread;
    localStorage.setItem('bh.reader.prefs', JSON.stringify(prefs));
    if (!rendition) return;
    rendition.spread(spread ? 'auto' : 'none', SPREAD_MIN);
  });
  // Any change to the page box (margins, rotation, a wider window): lay out again once it settles.
  let boxTimer: ReturnType<typeof setTimeout> | null = null;
  const box = new ResizeObserver(() => {
    if (boxTimer) clearTimeout(boxTimer);
    boxTimer = setTimeout(async () => {
      if (!rendition || !el?.clientWidth || loading) return;
      const at = lastCfi;
      rendition.resize(el.clientWidth, el.clientHeight);
      // Page columns are worked out when a page is shown: show the same place again.
      if (at) await rendition.display(at).catch(() => {});
    }, 150);
  });
  $effect(() => {
    if (el) box.observe(el);
    return () => box.disconnect();
  });
  $effect(() => {
    if (prefs.awake) keepAwake();
    else letSleep();
  });

  // ---------- paging ----------

  const next = () => (buzz('selection'), rendition?.next());
  const prev = () => (buzz('selection'), rendition?.prev());
  function onKey(e: KeyboardEvent) {
    if ((e.target as HTMLElement | null)?.closest?.('input, textarea')) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') next();
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') prev();
    else if (e.key === 'Escape') ((panel = ''), (editing = null), (sel = null));
  }

  // ---------- bookmarks and highlights (kept in Silo, so other Silo readers see them too) ----------

  interface Ann {
    id: string;
    kind: 'bookmark' | 'highlight' | 'note';
    location: string | null;
    cfiRange: string | null;
    text: string;
    note: string;
    color: string;
    label: string;
    progress: number | null;
    createdAt: string;
    etag: string;
    pending?: 'save' | 'delete';
  }
  const COLORS: Record<string, string> = { yellow: '#f5c84b', green: '#7bd88f', blue: '#6cb6ff', pink: '#f78fb3' };
  const annKey = `bh.ann.${id}`;
  let anns = $state<Ann[]>(
    (() => {
      try {
        return JSON.parse(localStorage.getItem(annKey) ?? '[]') as Ann[];
      } catch {
        return [];
      }
    })(),
  );
  const shown = $derived(anns.filter((a) => a.pending !== 'delete').sort((a, b) => (a.progress ?? 0) - (b.progress ?? 0)));
  let sel = $state<{ cfiRange: string; text: string } | null>(null);
  let selContents: { window: Window } | null = null;
  let editing = $state<Ann | null>(null);
  let noteDraft = $state('');
  let startCfi = $state('');
  let endCfi = $state('');
  let CFI: (new () => EpubCFI) | null = null;
  const drawn = new Set<string>();
  let warned = false;

  const keepLocal = () => {
    try {
      localStorage.setItem(annKey, JSON.stringify($state.snapshot(anns)));
    } catch {
      /* full: Silo still has them */
    }
  };
  const annApi = `/api/ebooks/${encodeURIComponent(id)}/annotations`;

  function draw(a: Ann) {
    if (!rendition || !a.cfiRange || a.kind === 'bookmark' || a.pending === 'delete') return;
    if (drawn.has(a.id)) rendition.annotations.remove(a.cfiRange, 'highlight');
    rendition.annotations.highlight(a.cfiRange, { id: a.id }, () => openAnn(a.id), 'bh-hl', { fill: COLORS[a.color] ?? COLORS.yellow, 'fill-opacity': '0.38', 'mix-blend-mode': theme === 'dark' ? 'normal' : 'multiply' });
    drawn.add(a.id);
  }
  function undraw(a: Ann) {
    if (rendition && a.cfiRange && drawn.has(a.id)) rendition.annotations.remove(a.cfiRange, 'highlight');
    drawn.delete(a.id);
  }

  async function push(a: Ann) {
    try {
      if (a.pending === 'delete') {
        await api.del(`${annApi}/${encodeURIComponent(a.id)}${a.etag ? `?etag=${encodeURIComponent(a.etag)}` : ''}`);
        anns = anns.filter((x) => x.id !== a.id);
      } else {
        const out = await api.post<Ann>(annApi, a);
        anns = anns.map((x) => (x.id === a.id && x.pending === 'save' ? { ...out } : x));
      }
      keepLocal();
    } catch (e) {
      // Not connected to Silo, or offline: kept here and sent next time the book opens
      if (!warned && !(e instanceof ApiError && e.status === 403)) {
        warned = true;
        toast(t('ebook.notesFailed'), 'error');
      }
    }
  }

  async function syncAnns() {
    try {
      const { items } = await api.get<{ items: Ann[] }>(annApi);
      const local = anns.filter((a) => a.pending);
      const gone = new Set(local.filter((a) => a.pending === 'delete').map((a) => a.id));
      const mine = new Map(local.map((a) => [a.id, a]));
      anns = [...items.filter((a) => !mine.has(a.id) && !gone.has(a.id)), ...local];
      keepLocal();
      for (const a of local) void push(a);
    } catch {
      /* offline or not connected: the copy here stands in */
    }
    for (const a of anns) draw(a);
  }

  function upsert(a: Ann) {
    a.pending = 'save';
    anns = [...anns.filter((x) => x.id !== a.id), a];
    keepLocal();
    draw(a);
    void push(a);
  }
  /** Gone from the page at once; deleted in Silo after a few seconds, unless you undo it. */
  function remove(a: Ann) {
    undraw(a);
    const before = a.pending;
    anns = anns.map((x) => (x.id === a.id ? { ...x, pending: 'delete' as const } : x));
    keepLocal();
    let undone = false;
    const timer = setTimeout(() => {
      if (!undone) void push({ ...a, pending: 'delete' });
    }, 5000);
    toast(t(a.kind === 'bookmark' ? 'ebook.bookmarkRemoved' : a.note ? 'ebook.noteRemoved' : 'ebook.highlightRemoved'), 'check', 5000, {
      label: t('common.undo'),
      run: () => {
        undone = true;
        clearTimeout(timer);
        anns = anns.map((x) => (x.id === a.id ? { ...x, pending: before } : x));
        keepLocal();
        draw(a);
      },
    });
  }

  const where = (cfi: string) => (locationsReady && book ? (book.locations.percentageFromCfi(cfi) ?? fraction) : fraction);
  const newAnn = (p: Partial<Ann>): Ann => ({ id: crypto.randomUUID(), kind: 'highlight', location: null, cfiRange: null, text: '', note: '', color: 'yellow', label: chapter, progress: fraction, createdAt: new Date().toISOString(), etag: '', ...p });

  function clearSelection() {
    selContents?.window.getSelection()?.removeAllRanges();
    sel = null;
  }
  function highlight(color: string, withNote = false) {
    if (!sel) return;
    buzz('light');
    const a = newAnn({ kind: 'highlight', cfiRange: sel.cfiRange, location: sel.cfiRange, text: sel.text, color, progress: where(sel.cfiRange) });
    clearSelection();
    upsert(a);
    if (withNote) openAnn(a.id);
  }
  function openAnn(aid: string) {
    const a = anns.find((x) => x.id === aid);
    if (!a) return;
    sel = null;
    panel = '';
    editing = a;
    noteDraft = a.note;
  }
  function saveEditing(patch: Partial<Ann> = {}) {
    if (!editing) return;
    const a = { ...$state.snapshot(editing), ...patch, note: noteDraft.trim() } as Ann;
    a.kind = a.kind === 'bookmark' ? 'bookmark' : a.note ? 'note' : 'highlight';
    upsert(a);
    editing = patch.color ? a : null;
  }
  /** A quote with where it is from, and a link to the book. */
  function sharePassage(text: string) {
    buzz('selection');
    const from = [info?.book.title, info?.book.author].filter(Boolean).join(' – ');
    share({ title: info?.book.title ?? '', text: `“${text.trim()}”${from ? `\n— ${from}` : ''}`, path: `/book/${encodeURIComponent(id)}` });
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(t('ebook.copied'), 'check', 1500);
    } catch {
      /* no clipboard here */
    }
  }

  /** Bookmarks on the page(s) showing now. */
  const here = $derived.by(() => {
    const from = startCfi;
    const to = endCfi;
    const marks = shown.filter((a) => a.kind === 'bookmark');
    if (!CFI || !from || !to || !marks.length) return [] as Ann[];
    const c = new CFI();
    return marks.filter((a) => a.kind === 'bookmark' && a.location && c.compare(a.location, from) >= 0 && c.compare(a.location, to) <= 0);
  });
  function toggleBookmark() {
    if (!startCfi) return;
    buzz('medium');
    if (here.length) for (const a of here) remove(a);
    else {
      upsert(newAnn({ kind: 'bookmark', location: startCfi, progress: fraction }));
      toast(t('ebook.bookmarked'), 'bookmark', 1500);
    }
  }
  async function goToAnn(a: Ann) {
    panel = '';
    const target = a.cfiRange ?? a.location;
    if (target) await rendition?.display(target);
  }

  // ---------- search in the book ----------

  let query = $state('');
  let hits = $state<{ cfi: string; excerpt: string; chapter: string }[]>([]);
  let searching = $state(false);
  let searched = $state(false);
  let searchRun = 0;
  const chapterOf = (href: string) => {
    const flat = toc.flatMap((x) => [x, ...(x.subitems ?? [])]);
    return flat.find((x) => href.endsWith(x.href.split('#')[0]!))?.label?.trim() ?? '';
  };
  async function runSearch() {
    const q = query.trim();
    if (!book || q.length < 2) return;
    const run = ++searchRun;
    searching = true;
    searched = false;
    hits = [];
    const items = (book.spine as unknown as { spineItems: { href: string; load: (r: unknown) => Promise<unknown>; find: (q: string) => { cfi: string; excerpt: string }[]; unload: () => void }[] }).spineItems;
    for (const item of items) {
      try {
        await item.load(book.load.bind(book));
        const found = item.find(q);
        item.unload();
        if (run !== searchRun) return;
        if (found.length) hits = [...hits, ...found.map((f) => ({ cfi: f.cfi, excerpt: f.excerpt.trim(), chapter: chapterOf(item.href) }))];
      } catch {
        /* a part that will not load: skip it */
      }
      if (hits.length >= 300) break;
    }
    searching = false;
    searched = true;
  }
  async function goToHit(cfi: string) {
    panel = '';
    await rendition?.display(cfi);
    rendition?.annotations.highlight(cfi, {}, () => {}, 'bh-hit', { fill: '#f5a54a', 'fill-opacity': '0.45' });
    setTimeout(() => rendition?.annotations.remove(cfi, 'highlight'), 2500);
  }

  async function seekTo(f: number) {
    if (!book || !rendition) return;
    await ensureLocations();
    const cfi = book.locations.cfiFromPercentage(Math.max(0, Math.min(1, f)));
    if (cfi) await rendition.display(cfi);
  }

  async function goTo(href: string) {
    navTab = 'toc';
    panel = '';
    await rendition?.display(href);
  }

  // ---------- opening ----------

  // Reading time (for goals and streaks): counted while the page is shown and you turned a page or touched it lately.
  let lastActive = Date.now();
  const markActive = () => (lastActive = Date.now());
  const readTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && !loading && Date.now() - lastActive < 180_000) addActivity('read', 15);
  }, 15_000);

  onMount(async () => {
    document.addEventListener('visibilitychange', onHide);
    document.addEventListener('pointerdown', markActive);
    document.addEventListener('scroll', markActive, { capture: true, passive: true });
    api
      .get<{ versions: { id: string; format?: string; removed?: boolean }[]; preferred: string | null }>(`/api/books/${encodeURIComponent(id)}/versions`)
      .then((v) => {
        const audios = v.versions.filter((b) => b.format !== 'ebook' && !b.removed);
        audio = (audios.find((b) => b.id === v.preferred) ?? audios[0])?.id ?? null;
      })
      .catch(() => {});
    window.addEventListener('keyup', onKey);
    await open();
  });

  /** Tell the server what this reader saw when a book would not open (no content), so the cause is in the log. */
  function report(d: Record<string, unknown>) {
    fetch(`/api/ebooks/${encodeURIComponent(id)}/problem`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) }).catch(() => {});
  }

  /** What a file really is, by its first bytes (the listed format can be wrong). */
  function sniff(buf: ArrayBuffer): string {
    const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 2048));
    const at = (o: number, n: number) => String.fromCharCode(...b.slice(o, o + n));
    if (at(0, 4) === '%PDF') return 'pdf';
    if (b[0] === 0x50 && b[1] === 0x4b) {
      const head = at(0, 2048);
      if (head.includes('application/epub+zip') || head.includes('META-INF')) return 'epub';
      if (/\.fb2/i.test(head)) return 'fb2';
      if (/\.(jpe?g|png|webp|gif)/i.test(head)) return 'cbz';
      return 'zip';
    }
    if (at(0, 4) === 'Rar!') return 'cbr';
    if (at(60, 8) === 'BOOKMOBI' || at(60, 8) === 'TEXtREAd') return 'mobi';
    const text = new TextDecoder().decode(b).toLowerCase();
    if (text.includes('<fictionbook')) return 'fb2';
    if (text.trimStart().startsWith('{')) return 'json';
    if (text.includes('<html') || text.includes('<!doctype')) return 'html';
    return 'unknown';
  }

  const FORMAT_NAMES: Record<string, string> = { mobi: 'MOBI/Kindle', fb2: 'FB2', cbz: 'CBZ (tegneserie)', cbr: 'CBR (tegneserie)', zip: 'ZIP', html: 'HTML', unknown: '' };
  let problemDownload = $state('');
  let canRetry = $state(false);
  let needsLogin = $state(false);
  let fetched = $state(0);
  let total = $state(0);
  let pdfBlob = '';

  async function open() {
    loading = true;
    problem = '';
    needsLogin = false;
    problemDownload = '';
    canRetry = false;
    let stage = 'info';
    let format = '';
    let status = 0;
    let contentType = '';
    let kind = '';
    let bytes = 0;
    try {
      const [i, wp] = await Promise.all([
        // The last copy stands in offline; the book itself is kept by the service worker.
        cached<EbookInfo>(`ebookinfo.${id}`, 30_000, () => api.get<EbookInfo>(`/api/ebooks/${encodeURIComponent(id)}`)),
        api.get<{ place: WorkPlace | null }>(`/api/books/${encodeURIComponent(id)}/place?for=ebook`).catch(() => ({ place: null })),
      ]);
      info = i;
      const file = i.files.find((f) => f.format === 'epub') ?? i.files.find((f) => f.format === 'pdf') ?? i.files[0];
      if (!file) throw new ApiError(404, 'no-file');
      fileId = file.fileId;
      format = file.format;
      stage = 'download';
      const res = await fetch(fileUrl(file.fileId), { credentials: 'same-origin' });
      status = res.status;
      contentType = res.headers.get('content-type') ?? '';
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string; detail?: string } | null;
        throw new ApiError(res.status, body?.error ?? 'file');
      }
      // The download, with how far it has got (a large book on a slow line takes a while).
      total = Number(res.headers.get('content-length')) || file.size || 0;
      const reader = res.body?.getReader();
      let data: ArrayBuffer;
      if (reader) {
        const parts: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
          fetched += value.length;
        }
        const all = new Uint8Array(fetched);
        let o = 0;
        for (const p of parts) (all.set(p, o), (o += p.length));
        data = all.buffer;
      } else data = await res.arrayBuffer();
      bytes = data.byteLength;
      kind = sniff(data);
      stage = 'render';
      if (kind === 'pdf') {
        pdfBlob = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
        pdfUrl = pdfBlob;
        loading = false;
        return;
      }
      if (kind !== 'epub' && kind !== 'zip') {
        problem = t('ebook.format', { format: FORMAT_NAMES[kind] || format.toUpperCase() || '?' });
        problemDownload = fileUrl(file.fileId);
        loading = false;
        report({ stage, format, sniff: kind, contentType, status, bytes, error: 'format' });
        return;
      }
      const mod = await import('epubjs');
      CFI = mod.EpubCFI as unknown as new () => EpubCFI;
      book = mod.default(data);
      await book.ready;
      rendition = book.renderTo(el!, { width: '100%', height: '100%', spread: prefs.spread ? 'auto' : 'none', minSpreadWidth: SPREAD_MIN, flow: 'paginated', allowScriptedContent: false } as Parameters<Book['renderTo']>[1]);
      applyTheme();
      type Loc = { cfi: string; href: string; percentage: number; index: number; displayed: { page: number; total: number } };
      rendition.on('relocated', (loc: { start: Loc; end: Loc }) => {
        lastCfi = loc.start.cfi;
        startCfi = loc.start.cfi;
        endCfi = loc.end?.cfi ?? loc.start.cfi;
        const end = loc.end?.displayed ?? loc.start.displayed;
        pagesLeftInChapter = end.total - end.page;
        if (locationsReady && book) fraction = book.locations.percentageFromCfi(lastCfi) ?? fraction;
        else if (book) {
          // Until the page map is ready: chapter position within the spine.
          const n = (book.spine as unknown as { length: number }).length || 1;
          fraction = Math.min(1, (loc.start.index + (loc.start.displayed.page - 1) / Math.max(1, loc.start.displayed.total)) / n);
        }
        chapter = toc.find((x) => loc.start.href.endsWith(x.href.split('#')[0]!))?.label?.trim() ?? chapter;
        // Opening the book is not reading it: only save places you moved to (the first one is rough).
        markActive();
        if (!loading) {
          save();
          learnPace(fraction);
          keepAwake();
        }
      });
      rendition.on('click', () => {
        if (sel || editing) {
          sel = null;
          editing = null;
          return;
        }
        chrome = !chrome;
        panel = '';
      });
      rendition.on('selected', (cfiRange: string, contents: { window: Window }) => {
        const text = rendition?.getRange(cfiRange)?.toString().replace(/\s+/g, ' ').trim() ?? '';
        if (!text) return;
        selContents = contents;
        editing = null;
        sel = { cfiRange, text: text.slice(0, 4000) };
      });
      rendition.on('keyup', onKey);
      // Swipes inside the page.
      rendition.hooks.content.register((contents: { document: Document }) => {
        let x0 = 0;
        let y0 = 0;
        contents.document.addEventListener('touchstart', (e) => ((x0 = e.touches[0]!.clientX), (y0 = e.touches[0]!.clientY)), { passive: true });
        contents.document.addEventListener('touchend', (e) => {
          const dx = e.changedTouches[0]!.clientX - x0;
          const dy = e.changedTouches[0]!.clientY - y0;
          if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3) (dx < 0 ? next : prev)();
        });
      });
      book.loaded.navigation.then((nav) => (toc = nav.toc)).catch(() => {});

      // Where to open: your place here (the newer of this device's and Silo's), or further on in the
      // audiobook if you listened more recently.
      const mine = localPlace(id);
      const own = mine && mine.at > (i.place?.updatedAt ?? 0) ? { ...mine, updatedAt: mine.at } : i.place;
      lastSavedAt = own?.updatedAt ?? 0;
      const fromAudio = wp.place && wp.place.format === 'audio' && !wp.place.finished && wp.place.updatedAt > (own?.updatedAt ?? 0) ? wp.place : null;
      if (fromAudio) {
        await seekTo(fromAudio.fraction);
        toast(t('ebook.fromAudio', { pct: pct(fromAudio.fraction) }), 'bookmark', 4000);
      } else if (own?.location && own.fileId === fileId) {
        await rendition.display(own.location).catch(() => rendition!.display());
      } else await rendition.display();
      loading = false;
      setTimeout(() => (chrome = false), 1800);
      lastTurn = Date.now();
      lastFrac = fraction;
      keepAwake();
      void syncAnns();
      void ensureLocations();
    } catch (e) {
      loading = false;
      const code = e instanceof ApiError ? e.message : '';
      const offline = !navigator.onLine;
      problem =
        code === 'no-silo-key' ? t('ebook.noKey')
        : code === 'not-allowed' ? t('ebook.notAllowed')
        : code === 'gone' ? t('ebook.gone')
        : offline ? t('ebook.offline')
        : stage === 'render' ? t('ebook.broken')
        : t('ebook.failed');
      needsLogin = code === 'silo-login' || code === 'no-silo-key';
      canRetry = !['no-silo-key', 'silo-login', 'not-allowed', 'gone'].includes(code);
      if (stage === 'render' && fileId) problemDownload = fileUrl(fileId);
      if (!offline) report({ stage, format, sniff: kind, contentType, status, bytes, error: code || String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }

  onDestroy(() => {
    clearInterval(readTimer);
    document.removeEventListener('pointerdown', markActive);
    document.removeEventListener('scroll', markActive, { capture: true });
    void flushActivity();
    save(true);
    letSleep();
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('keyup', onKey);
    invalidate('home.all');
    invalidate(`ebookinfo.${id}`);
    rendition?.destroy();
    book?.destroy();
    if (pdfBlob) URL.revokeObjectURL(pdfBlob);
  });
</script>

<main class="fixed inset-0 z-40 flex flex-col" style:background={THEMES[theme].bg}>
  <!-- top bar -->
  <header
    class="pt-safe absolute inset-x-0 top-0 z-20 flex items-center gap-2 px-3 pb-2 transition-all duration-300 {chrome || loading || problem ? 'translate-y-0 opacity-100' : 'pointer-events-none -translate-y-3 opacity-0'}"
    style="background: linear-gradient(180deg, {THEMES[theme].bg} 60%, transparent);"
  >
    <button {@attach haptic()} class="glass grid h-10 w-10 shrink-0 place-items-center rounded-full" onclick={() => back(`/book/${encodeURIComponent(id)}`)} aria-label={t('common.back')}>
      <ChevronLeft size={22} />
    </button>
    <div class="min-w-0 flex-1 text-center" style:color={THEMES[theme].fg}>
      <p class="truncate text-small font-semibold">{info?.book.title ?? ''}</p>
      {#if chapter}<p class="truncate text-2xs opacity-60">{chapter}</p>{/if}
    </div>
    {#if audio}
      <button {@attach haptic()} class="glass grid h-10 w-10 shrink-0 place-items-center rounded-full" onclick={listen} aria-label={t('ebook.listen')} title={t('ebook.listen')}><Headphones size={19} /></button>
    {/if}
    {#if !pdfUrl && !problem}
      <button
        {@attach haptic()}
        class="glass grid h-10 w-10 shrink-0 place-items-center rounded-full {here.length ? 'text-ember-300' : ''}"
        onclick={toggleBookmark}
        aria-label={here.length ? t('ebook.bookmarkRemove') : t('ebook.bookmarkAdd')}
        aria-pressed={here.length > 0}
        title={here.length ? t('ebook.bookmarkRemove') : t('ebook.bookmarkAdd')}
      >
        {#if here.length}<BookmarkCheck size={19} />{:else}<Bookmark size={19} />{/if}
      </button>
      <button {@attach haptic()} class="glass grid h-10 w-10 shrink-0 place-items-center rounded-full" onclick={() => (panel = panel === 'nav' ? '' : 'nav')} aria-label={t('ebook.contents')} aria-expanded={panel === 'nav'}><List size={19} /></button>
      <button {@attach haptic()} class="glass grid h-10 w-10 shrink-0 place-items-center rounded-full" onclick={() => (panel = panel === 'type' ? '' : 'type')} aria-label={t('ebook.layout')} aria-expanded={panel === 'type'}><Type size={19} /></button>
    {/if}
  </header>

  <!-- page -->
  <div
    class="relative mx-auto min-h-0 w-full flex-1"
    style="padding: calc(var(--safe-top) + 3.25rem) {pdfUrl ? '0.75rem' : MARGINS[prefs.margin]} calc(var(--safe-bottom) + 3rem); max-width: {pdfUrl ? 'none' : prefs.spread ? '1240px' : '46rem'};"
  >
    {#if pdfUrl}
      <iframe src={pdfUrl} title={info?.book.title ?? ''} class="h-full w-full rounded-lg bg-white"></iframe>
    {:else}
      <div bind:this={el} class="h-full w-full"></div>
      <!-- edge taps turn pages; the middle of the page shows or hides the bars -->
      {#if !loading && !problem}
        <button class="absolute inset-y-0 left-0 w-[18%]" onclick={prev} aria-label={t('ebook.prevPage')}></button>
        <button class="absolute inset-y-0 right-0 w-[18%]" onclick={next} aria-label={t('ebook.nextPage')}></button>
      {/if}
    {/if}
    {#if loading}
      <div class="absolute inset-0 grid place-items-center" style:color={THEMES[theme].fg}>
        <div class="flex flex-col items-center gap-3">
          <span class="h-7 w-7 animate-spin rounded-full border-2 border-ember-300 border-t-transparent"></span>
          <p class="text-sm opacity-70">{t('ebook.opening')}</p>
          {#if fetched > 0 && total > 0}
            <div class="h-1 w-40 overflow-hidden rounded-full bg-current/15"><div class="h-full rounded-full bg-ember-400 transition-[width]" style:width="{Math.min(100, (fetched / total) * 100)}%"></div></div>
          {/if}
        </div>
      </div>
    {:else if problem}
      <div class="absolute inset-0 grid place-items-center px-8 text-center" style:color={THEMES[theme].fg}>
        <div class="flex max-w-sm flex-col items-center gap-4">
          {#if needsLogin}
            <SiloConnect onconnected={() => open()} />
          {:else}
            <p class="leading-relaxed">{problem}</p>
          {/if}
          <div class="flex flex-wrap justify-center gap-2">
            {#if canRetry}
              <button {@attach haptic()} class="ember-gradient rounded-full px-5 py-2.5 text-sm font-semibold text-ink-950" onclick={() => open()}>{t('common.retry')}</button>
            {/if}
            {#if problemDownload}
              <a href={problemDownload} download class="glass rounded-full px-5 py-2.5 text-sm font-semibold">{t('ebook.download')}</a>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  </div>

  <!-- bottom: place in the book -->
  {#if !pdfUrl && !problem}
    <footer
      class="pb-safe absolute inset-x-0 bottom-0 z-20 px-5 pt-2 transition-opacity duration-300 {chrome ? 'opacity-100' : 'pointer-events-none opacity-0'}"
      style="background: linear-gradient(0deg, {THEMES[theme].bg} 60%, transparent); color: {THEMES[theme].fg};"
    >
      <input
        type="range"
        min="0"
        max="1000"
        value={Math.round(fraction * 1000)}
        onchange={(e) => seekTo(Number((e.currentTarget as HTMLInputElement).value) / 1000)}
        class="w-full accent-ember-400"
        aria-label={t('ebook.read.pct', { pct: pct(fraction) })}
      />
      <p class="pb-2 text-center text-meta tabular-nums opacity-70">
        {t('ebook.read.pct', { pct: pct(fraction) })}
        {#if chapterLeft}· {t('ebook.leftChapter', { time: formatDuration(chapterLeft, true) })}{:else if pagesLeftInChapter === 0}· {t('ebook.lastPage')}{/if}
        {#if bookLeft}<span class="hidden sm:inline">· {t('ebook.leftBook', { time: formatDuration(bookLeft, true) })}</span>{/if}
      </p>
    </footer>
    {#if !chrome && !sel && !editing}
      <p class="pb-safe pointer-events-none absolute inset-x-0 bottom-1 text-center text-2xs tabular-nums opacity-45" style:color={THEMES[theme].fg}>
        {pct(fraction)}{#if chapterLeft}&nbsp;· {t('ebook.leftChapter', { time: formatDuration(chapterLeft, true) })}{/if}
      </p>
    {/if}
  {/if}

  <!-- text you selected: highlight, note, copy -->
  {#if sel}
    <div class="glass-strong pb-safe absolute inset-x-3 bottom-3 z-30 mx-auto flex max-w-md items-center gap-1.5 rounded-2xl p-2" role="toolbar" aria-label={t('ebook.highlight')}>
      {#each Object.entries(COLORS) as [name, c] (name)}
        <button class="grid h-10 w-10 shrink-0 place-items-center rounded-full" onclick={() => highlight(name)} aria-label="{t('ebook.highlight')} ({name})">
          <span class="h-6 w-6 rounded-full ring-2 ring-white/20" style:background={c}></span>
        </button>
      {/each}
      <span class="mx-1 h-6 w-px bg-cream-50/15"></span>
      <button class="flex h-10 items-center gap-1.5 rounded-full px-3 text-sm font-semibold" onclick={() => highlight('yellow', true)}><NotebookPen size={17} />{t('ebook.addNote')}</button>
      <button class="ml-auto grid h-10 w-10 place-items-center rounded-full" onclick={() => (copy(sel!.text), clearSelection())} aria-label={t('ebook.copy')}><Copy size={17} /></button>
      <button class="grid h-10 w-10 place-items-center rounded-full" onclick={() => (sharePassage(sel!.text), clearSelection())} aria-label={t('share.passage')}><Share2 size={17} /></button>
    </div>
  {/if}

  <!-- a highlight or bookmark you tapped -->
  {#if editing}
    <div class="glass-strong pb-safe absolute inset-x-3 bottom-3 z-30 mx-auto max-w-md rounded-2xl p-3">
      {#if editing.text}
        <p class="line-clamp-3 border-l-[3px] pl-3 font-serif text-label leading-snug text-cream-200" style:border-color={COLORS[editing.color] ?? COLORS.yellow}>{editing.text}</p>
      {:else}
        <p class="text-sm font-semibold">{editing.label || t('ebook.bookmark')} · {pct(editing.progress ?? 0)}</p>
      {/if}
      <textarea
        bind:value={noteDraft}
        rows="2"
        maxlength="4000"
        placeholder={t('ebook.notePlaceholder')}
        class="mt-3 w-full resize-none rounded-xl bg-cream-50/8 px-3 py-2 text-label outline-none focus:ring-2 focus:ring-ember-400/60"
      ></textarea>
      <div class="mt-2 flex items-center gap-1">
        {#if editing.kind !== 'bookmark'}
          {#each Object.entries(COLORS) as [name, c] (name)}
            <button class="grid h-9 w-9 place-items-center rounded-full" onclick={() => saveEditing({ color: name })} aria-label={name} aria-pressed={editing.color === name}>
              <span class="h-5 w-5 rounded-full {editing.color === name ? 'ring-2 ring-cream-50' : ''}" style:background={c}></span>
            </button>
          {/each}
          <button class="grid h-9 w-9 place-items-center rounded-full" onclick={() => copy(editing!.text)} aria-label={t('ebook.copy')}><Copy size={16} /></button>
          {#if editing.text}<button class="grid h-9 w-9 place-items-center rounded-full" onclick={() => sharePassage(editing!.text)} aria-label={t('share.passage')}><Share2 size={16} /></button>{/if}
        {/if}
        <button class="grid h-9 w-9 place-items-center rounded-full text-red-300" onclick={() => (remove(editing!), (editing = null))} aria-label={t('ebook.delete')}><Trash2 size={16} /></button>
        <button class="ember-gradient ml-auto rounded-full px-4 py-2 text-sm font-semibold text-ink-950" onclick={() => saveEditing()}>{t('ebook.saveNote')}</button>
      </div>
    </div>
  {/if}

  <!-- panels -->
  {#if panel === 'nav'}
    <div class="glass-strong absolute inset-x-3 z-30 flex max-h-[70vh] flex-col overflow-hidden rounded-2xl lg:left-auto lg:w-[26rem]" style="top: calc(var(--safe-top) + 3.5rem);">
      <div class="flex items-center gap-1 p-2">
        <div class="flex flex-1 gap-1 rounded-full bg-cream-50/6 p-1" role="tablist">
          {#each [['toc', t('ebook.contents')], ['notes', t('ebook.notesTab')], ['search', t('ebook.searchTab')]] as [key, label] (key)}
            <button role="tab" aria-selected={navTab === key} class="min-h-9 flex-1 truncate rounded-full px-2 text-small font-semibold transition {navTab === key ? 'bg-cream-50/14 text-cream-50' : 'text-cream-300'}" onclick={() => (navTab = key as typeof navTab)}>{label}</button>
          {/each}
        </div>
        <button class="grid h-9 w-9 shrink-0 place-items-center rounded-full" onclick={() => (panel = '')} aria-label={t('common.close')}><X size={18} /></button>
      </div>
      <div class="min-h-0 overflow-y-auto px-2 pb-2">
        {#if navTab === 'toc'}
          <ul>
            {#each toc as item (item.id ?? item.href)}
              <li><button class="w-full rounded-xl px-3 py-2.5 text-left text-body active:bg-cream-50/8 {item.label.trim() === chapter ? 'font-semibold text-ember-300' : ''}" onclick={() => goTo(item.href)}>{item.label.trim()}</button></li>
              {#each item.subitems ?? [] as sub (sub.id ?? sub.href)}
                <li><button class="w-full rounded-xl py-2 pr-3 pl-7 text-left text-small text-cream-300 active:bg-cream-50/8" onclick={() => goTo(sub.href)}>{sub.label.trim()}</button></li>
              {/each}
            {/each}
          </ul>
        {:else if navTab === 'notes'}
          {#if shown.length === 0}
            <p class="px-3 py-6 text-center text-sm leading-relaxed text-cream-300">{t('ebook.noNotes')}</p>
          {:else}
            <ul>
              {#each shown as a (a.id)}
                <li class="flex items-start gap-1">
                  <button class="min-w-0 flex-1 rounded-xl px-3 py-2.5 text-left active:bg-cream-50/8" onclick={() => goToAnn(a)}>
                    {#if a.kind === 'bookmark'}
                      <span class="flex items-center gap-2 text-label font-semibold"><Bookmark size={15} class="shrink-0 text-ember-300" />{a.label || t('ebook.bookmark')}</span>
                    {:else}
                      <span class="line-clamp-3 border-l-[3px] pl-2.5 font-serif text-label leading-snug" style:border-color={COLORS[a.color] ?? COLORS.yellow}>{a.text}</span>
                      {#if a.note}<span class="mt-1 block pl-3.5 text-small text-cream-300 italic">{a.note}</span>{/if}
                    {/if}
                    <span class="mt-0.5 block pl-3.5 text-2xs text-cream-400 tabular-nums">{pct(a.progress ?? 0)}{#if a.kind !== 'bookmark' && a.label} · {a.label}{/if}</span>
                  </button>
                  <button class="mt-1 grid h-9 w-9 shrink-0 place-items-center rounded-full text-cream-400" onclick={() => remove(a)} aria-label={t('ebook.delete')}><Trash2 size={15} /></button>
                </li>
              {/each}
            </ul>
          {/if}
        {:else}
          <form class="relative px-1 pt-1" onsubmit={(e) => (e.preventDefault(), runSearch())}>
            <Search size={16} class="pointer-events-none absolute top-1/2 left-4 z-10 mt-0.5 -translate-y-1/2 text-cream-400" />
            <!-- svelte-ignore a11y_autofocus -->
            <input
              bind:value={query}
              type="search"
              enterkeyhint="search"
              autofocus
              placeholder={t('ebook.searchHint')}
              class="w-full rounded-xl bg-cream-50/8 py-2.5 pr-3 pl-9 text-body outline-none focus:ring-2 focus:ring-ember-400/60"
            />
          </form>
          {#if searching || searched}
            <p class="px-3 pt-2 pb-1 text-meta text-cream-400" aria-live="polite">{searching ? t('ebook.searching') : hits.length ? t('ebook.hits', { n: hits.length }) : t('ebook.noHits')}</p>
          {/if}
          <ul>
            {#each hits as h, i (h.cfi + i)}
              <li>
                <button class="w-full rounded-xl px-3 py-2 text-left active:bg-cream-50/8" onclick={() => goToHit(h.cfi)}>
                  <span class="line-clamp-2 text-small leading-snug">{h.excerpt}</span>
                  {#if h.chapter}<span class="text-2xs text-cream-400">{h.chapter}</span>{/if}
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
  {:else if panel === 'type'}
    <div class="glass-strong absolute inset-x-3 z-30 max-h-[75vh] overflow-y-auto rounded-2xl p-4 lg:left-auto lg:w-[24rem]" style="top: calc(var(--safe-top) + 3.5rem);">
      <p class="text-sm font-semibold">{t('ebook.textSize')}</p>
      <div class="mt-2 flex items-center gap-3">
        <button class="glass grid h-10 w-10 place-items-center rounded-full" onclick={() => (size = Math.max(70, size - 10))} aria-label={t('ebook.smaller')}><Minus size={18} /></button>
        <p class="flex-1 text-center tabular-nums">{size} %</p>
        <button class="glass grid h-10 w-10 place-items-center rounded-full" onclick={() => (size = Math.min(200, size + 10))} aria-label={t('ebook.larger')}><Plus size={18} /></button>
      </div>
      <div class="mt-4 grid grid-cols-3 gap-2">
        {#each Object.entries(THEMES) as [name, th] (name)}
          <button
            class="h-11 rounded-xl text-sm font-semibold ring-2 {theme === name ? 'ring-ember-400' : 'ring-transparent'}"
            style:background={th.bg}
            style:color={th.fg}
            aria-pressed={theme === name}
            onclick={() => (theme = name as Theme)}>Aa</button
          >
        {/each}
      </div>
      <p class="mt-4 text-sm font-semibold">{t('ebook.font')}</p>
      <div class="mt-2 grid grid-cols-4 gap-1 rounded-xl bg-cream-50/6 p-1">
        {#each ['book', 'serif', 'sans', 'easy'] as const as f (f)}
          <button
            class="min-h-9 rounded-lg text-small transition {prefs.font === f ? 'bg-cream-50/14 font-semibold text-cream-50' : 'text-cream-300'}"
            style:font-family={FONTS[f] ?? 'inherit'}
            aria-pressed={prefs.font === f}
            onclick={() => (prefs.font = f)}>{t(`ebook.font.${f}` as const)}</button
          >
        {/each}
      </div>
      <p class="mt-4 text-sm font-semibold">{t('ebook.spacing')}</p>
      <div class="mt-2 grid grid-cols-3 gap-1 rounded-xl bg-cream-50/6 p-1">
        {#each SPACINGS as sp, i (sp)}
          <button class="grid min-h-9 place-items-center rounded-lg transition {prefs.spacing === sp ? 'bg-cream-50/14 text-cream-50' : 'text-cream-300'}" aria-pressed={prefs.spacing === sp} aria-label="{t('ebook.spacing')} {i + 1}" onclick={() => (prefs.spacing = sp)}>
            <span class="flex w-6 flex-col" style:gap="{2 + i * 2}px">{#each [0, 1, 2] as k (k)}<span class="h-0.5 rounded bg-current"></span>{/each}</span>
          </button>
        {/each}
      </div>
      <p class="mt-4 text-sm font-semibold">{t('ebook.margins')}</p>
      <div class="mt-2 grid grid-cols-3 gap-1 rounded-xl bg-cream-50/6 p-1">
        {#each MARGINS as _m, i (i)}
          <button class="grid min-h-9 place-items-center rounded-lg transition {prefs.margin === i ? 'bg-cream-50/14 text-cream-50' : 'text-cream-300'}" aria-pressed={prefs.margin === i} aria-label="{t('ebook.margins')} {i + 1}" onclick={() => (prefs.margin = i)}>
            <span class="flex h-5 w-7 rounded-sm border border-current" style:padding="0 {1 + i * 3}px"><span class="flex-1 rounded-[1px] bg-current/60"></span></span>
          </button>
        {/each}
      </div>
      <div class="mt-4 space-y-1">
        {#each [['justify', t('ebook.justify')], ['spread', t('ebook.spread')], ['awake', t('ebook.screenOn')]] as [key, label] (key)}
          <div class="flex min-h-11 items-center justify-between gap-3 text-label">
            <span>{label}</span>
            <Toggle bind:checked={prefs[key as 'justify' | 'spread' | 'awake']} {label} />
          </div>
        {/each}
      </div>
    </div>
  {/if}
</main>
