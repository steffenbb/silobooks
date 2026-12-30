import { abs, api, coverUrl, cached, fileUrl, freeAudioUrl, freeCover } from './api.ts';
import { idb, offlineUrl, type LocalProgress } from './store.ts';
import { getDownload, downloadAbs } from './downloads.svelte.ts';
import { settings, saveSettings } from './settings.svelte.ts';
import { toast } from './toast.svelte.ts';
import { t, clock } from './i18n.svelte.ts';
import { buzz, isIOS } from './haptics.ts';
import { report } from './report.ts';
import { addActivity } from './activity.svelte.ts';
import { queue, shiftQueue, nextInSeries, inQueue, dequeue } from './queue.svelte.ts';

export interface Chapter {
  start: number;
  end: number;
  title: string;
}
interface Track {
  url: string;
  start: number; // offset in book seconds
  duration: number;
  title?: string;
}

export interface NowPlaying {
  kind: 'abs' | 'free';
  id: string;
  title: string;
  author: string | null;
  narrator: string | null;
  cover: string;
  duration: number;
  chapters: Chapter[];
  tracks: Track[];
}

type SleepMode = { mode: 'off' } | { mode: 'time'; endsAt: number; minutes: number } | { mode: 'chapter' };

export const player = $state({
  now: null as NowPlaying | null,
  playing: false,
  buffering: false,
  time: 0, // seconds into the whole book
  rate: settings.speed,
  offline: false,
  error: null as string | null,
  sleep: { mode: 'off' } as SleepMode,
  sleepLeft: 0,
  trackIndex: 0,
});

const audio = typeof document !== 'undefined' ? document.createElement('audio') : (null as unknown as HTMLAudioElement);
if (audio) {
  audio.preload = 'none';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('x-webkit-airplay', 'allow');
  audio.style.display = 'none';
  document.body.appendChild(audio);
  try {
    (navigator as Navigator & { audioSession?: { type: string } }).audioSession!.type = 'playback';
  } catch {
    /* not supported */
  }
}

// ---------------- derived helpers ----------------

export function currentChapter(): { index: number; chapter: Chapter | null } {
  const ch = player.now?.chapters ?? [];
  if (!ch.length) return { index: -1, chapter: null };
  let i = ch.findIndex((c) => player.time >= c.start && player.time < c.end);
  if (i < 0) i = player.time >= ch[ch.length - 1]!.end ? ch.length - 1 : 0;
  return { index: i, chapter: ch[i]! };
}

export function remaining(): number {
  if (!player.now) return 0;
  return Math.max(0, (player.now.duration - player.time) / (player.rate || 1));
}

// ---------------- session state ----------------

let sessionId: string | null = null;
let localSession: { id: string; startedAt: number; timeListening: number; startTime: number } | null = null;
let listenedSinceSync = 0;
let lastTick = 0;
let lastSync = 0;
let pausedAt = 0;
/** When the current book was loaded: a book restored paused may have moved on elsewhere since. */
let loadedAt = 0;
let needsReload = false;
let loadToken = 0;
/** The Silo play session is created in the background (it can take ~10 s); audio starts at once. */
let playPending: Promise<unknown> | null = null;
let beginSession: (() => void) | null = null;

const deviceId = (() => {
  let id = localStorage.getItem('bh.deviceId');
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem('bh.deviceId', id);
  }
  return id;
})();
const deviceInfo = () => ({
  deviceId,
  clientName: 'Lantern Books',
  clientVersion: '1.0.0',
  manufacturer: navigator.vendor || 'web',
  model: /iPhone|iPad/.test(navigator.userAgent) ? 'iOS PWA' : /Android/.test(navigator.userAgent) ? 'Android PWA' : 'Web',
});

async function saveLocal(finished = false) {
  if (!player.now) return;
  const p: LocalProgress = {
    id: player.now.id,
    currentTime: player.time,
    duration: player.now.duration,
    isFinished: finished,
    updatedAt: Date.now(),
    track: player.trackIndex,
  };
  await (await idb()).put('progress', p);
}

export async function localProgress(id: string) {
  return (await idb()).get('progress', id);
}

// ---------------- loading ----------------

interface AbsPlaySession {
  id: string;
  currentTime: number;
  duration: number;
  displayTitle: string;
  displayAuthor: string;
  chapters: { start: number; end: number; title: string }[];
  audioTracks: { index: number; startOffset: number; duration: number; contentUrl: string; title?: string }[];
  mediaMetadata?: { narratorName?: string; narrators?: string[] };
}

interface AbsItemFull {
  id: string;
  media: {
    duration: number;
    chapters?: Chapter[];
    metadata: { title: string; authorName?: string; narratorName?: string };
    audioFiles?: { ino: string; duration: number; index?: number }[];
  };
  userMediaProgress?: { currentTime: number; lastUpdate: number; isFinished: boolean } | null;
}

interface AbsItemLike {
  id: string;
  media: {
    duration?: number;
    chapters?: Chapter[];
    metadata: { title: string; authorName?: string; narratorName?: string };
    tracks?: { index: number; startOffset: number; duration: number; contentUrl: string }[];
    audioFiles?: { ino: string; duration: number; index?: number }[];
  };
}

async function enrichedChapters(id: string): Promise<Chapter[]> {
  try {
    const m = await api.get<{ enrichment: { chapters: Chapter[] } | null }>(`/api/books/${encodeURIComponent(id)}/meta`);
    return m.enrichment?.chapters ?? [];
  } catch {
    return [];
  }
}

/** Play a Silo book. Uses the download when there is one; otherwise streams through the relay. */
export async function playAbs(id: string, opts: { at?: number; autoplay?: boolean } = {}) {
  const token = ++loadToken;
  beginSession = null;
  await stopSession();
  player.error = null;
  player.buffering = true;
  queue.offer = null;
  if (inQueue(id)) dequeue(id);
  const dl = await getDownload(id);
  const offlineReady = dl?.status === 'done';
  let now: NowPlaying;
  let start = opts.at;

  if (offlineReady) {
    const item = dl.item as AbsItemLike;
    const files = item.media.audioFiles ?? [];
    let offset = 0;
    const tracks: Track[] = dl.files.map((f, i) => {
      const d = files[i]?.duration ?? f.duration ?? 0;
      const tr = { url: offlineUrl(id, i), start: offset, duration: d };
      offset += d;
      return tr;
    });
    now = {
      kind: 'abs',
      id,
      title: dl.title,
      author: dl.author,
      narrator: item.media.metadata.narratorName ?? null,
      cover: dl.cover ? URL.createObjectURL(dl.cover) : coverUrl(id, 600),
      duration: item.media.duration ?? offset,
      chapters: item.media.chapters?.length ? item.media.chapters : (dl.chapters ?? []),
      tracks,
    };
    if (start === undefined) {
      const [local, server] = await Promise.all([
        localProgress(id),
        navigator.onLine ? abs.get<{ currentTime: number; lastUpdate: number; isFinished: boolean }>(`/api/me/progress/${id}`).catch(() => null) : null,
      ]);
      const serverNewer = !!server && (!local || server.lastUpdate > local.updatedAt);
      const best = serverNewer ? server!.currentTime : local?.currentTime;
      start = best ?? 0;
      // Two places far apart (another device, or clocks that disagree): open at the newer one,
      // and offer the other, so a place is never silently lost.
      const other = serverNewer ? local?.currentTime : server?.currentTime;
      if (other !== undefined && server && !server.isFinished && Math.abs(other - start) > 120) {
        const at = other;
        setTimeout(() => {
          if (player.now?.id !== id) return;
          toast(t('player.otherPlace', { time: clock(at) }), 'bookmark', 8000, { label: t('ebook.goThere'), run: () => seek(at) });
        }, 600);
      }
    }
    player.offline = true;
    localSession = { id: `play_local_${crypto.randomUUID()}`, startedAt: Date.now(), timeListening: 0, startTime: start };
  } else {
    let item: AbsItemFull;
    try {
      item = await cached(`item.${id}`, 120_000, () => abs.get<AbsItemFull>(`/api/items/${id}?expanded=1&include=progress`));
    } catch (e) {
      player.buffering = false;
      player.error = t('player.error');
      throw e;
    }
    if (token !== loadToken) return;
    const files = [...(item.media.audioFiles ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    let offset = 0;
    const tracks: Track[] = files.map((f) => {
      const tr = { url: fileUrl(id, f.ino), start: offset, duration: f.duration };
      offset += f.duration;
      return tr;
    });
    const md = item.media.metadata;
    now = {
      kind: 'abs',
      id,
      title: md.title,
      author: md.authorName ?? null,
      narrator: md.narratorName ?? null,
      cover: coverUrl(id, 600),
      duration: item.media.duration || offset,
      chapters: item.media.chapters ?? [],
      tracks,
    };
    if (!now.chapters.length) {
      void enrichedChapters(id).then((ch) => {
        if (ch.length && player.now?.id === id && !player.now.chapters.length) player.now.chapters = ch;
      });
    }
    if (start === undefined) {
      const local = await localProgress(id);
      const server = item.userMediaProgress;
      if (server && (!local || server.lastUpdate > local.updatedAt)) start = server.isFinished ? 0 : server.currentTime;
      else start = local && !local.isFinished ? local.currentTime : 0;
    }
    player.offline = false;
    const began = start ?? 0;
    // Create the Silo listening session when sound actually starts (not when the app merely restores the last book).
    beginSession = () => {
      beginSession = null;
      const pending = abs
        .post<AbsPlaySession>(`/api/items/${id}/play`, {
          deviceInfo: deviceInfo(),
          mediaPlayer: 'html5',
          forceDirectPlay: true,
          forceTranscode: false,
          supportedMimeTypes: ['audio/mpeg', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/wav'],
        })
        .then((s) => {
          if (token !== loadToken) {
            // The listener moved on before Silo answered: close the orphan session.
            abs.post(`/api/session/${s.id}/close`, {}).catch(() => undefined);
            return;
          }
          sessionId = s.id;
        })
        .catch(() => {
          if (token !== loadToken) return;
          localSession ??= { id: `play_local_${crypto.randomUUID()}`, startedAt: Date.now(), timeListening: 0, startTime: began };
        })
        .finally(() => {
          if (playPending === pending) playPending = null;
        });
      playPending = pending;
    };
  }
  if (token !== loadToken) return;
  player.now = now;
  player.rate = rateFor(now.id);
  loadedAt = Date.now();
  const autoplay = opts.autoplay ?? true;
  void load(start ?? 0, autoplay, !autoplay);
}

export interface FreeBookData {
  id: string;
  title: string;
  author: string | null;
  reader: string | null;
  coverUrl: string | null;
  duration: number | null;
  tracks: { title: string; url: string; duration: number | null }[];
}

/** Play a free Danish book (each part is its own MP3; parts act as chapters). */
export async function playFree(book: FreeBookData, opts: { track?: number; at?: number; autoplay?: boolean } = {}) {
  ++loadToken;
  rememberFree(book);
  await stopSession();
  player.error = null;
  const dl = await getDownload(book.id);
  const offline = dl?.status === 'done';
  let offset = 0;
  const tracks: Track[] = book.tracks.map((tr, i) => {
    const d = tr.duration ?? dl?.files[i]?.duration ?? 0;
    // AI-read chapters (tts://) stream from our server; other free audio plays straight from its source.
    const url = offline ? offlineUrl(book.id, i) : tr.url.startsWith('tts://') ? freeAudioUrl(tr.url) : tr.url;
    const x = { url, start: offset, duration: d, title: tr.title };
    offset += d;
    return x;
  });
  player.rate = rateFor(book.id);
  player.now = {
    kind: 'free',
    id: book.id,
    title: book.title,
    author: book.author,
    narrator: book.reader,
    cover: dl?.cover ? URL.createObjectURL(dl.cover) : (freeCover(book.coverUrl, 600) ?? '/icons/icon-512.png'),
    duration: offset,
    chapters: tracks.map((tr) => ({ start: tr.start, end: tr.start + tr.duration, title: tr.title ?? '' })),
    tracks,
  };
  player.offline = offline;
  let at = opts.at;
  let track = opts.track;
  if (at === undefined && track === undefined) {
    const local = await localProgress(book.id);
    if (local) {
      track = local.track ?? 0;
      at = local.currentTime;
    }
    try {
      const server = (await api.get<{ progress: { book_id: string; track: number; position: number; updated_at: number }[] }>('/api/free/progress')).progress.find((p) => p.book_id === book.id);
      if (server && (!local || server.updated_at > local.updatedAt)) {
        track = server.track;
        at = (tracks[server.track]?.start ?? 0) + server.position;
      }
    } catch {
      /* offline */
    }
  }
  if (at === undefined) at = tracks[track ?? 0]?.start ?? 0;
  const autoplay = opts.autoplay ?? true;
  void load(at, autoplay, !autoplay);
}

function trackAt(time: number): number {
  const tr = player.now?.tracks ?? [];
  for (let i = tr.length - 1; i >= 0; i--) if (time >= tr[i]!.start) return i;
  return 0;
}

async function load(time: number, autoplay: boolean, defer = false) {
  if (!player.now) return;
  const i = trackAt(time);
  const tr = player.now.tracks[i];
  if (!tr) {
    // A book without audio files (broken in Silo): say so instead of failing silently.
    player.buffering = false;
    player.error = t('player.error');
    return;
  }
  player.trackIndex = i;
  player.time = time;
  // Restoring a paused book on cold boot: defer fetching audio bytes until play() is pressed.
  if (defer && !autoplay) {
    needsReload = true;
    player.buffering = false;
    audio.preload = 'none';
    audio.removeAttribute('src');
    updateMediaSession();
    return;
  }
  needsReload = false;
  audio.preload = 'auto';
  audio.src = tr.url;
  audio.playbackRate = player.rate;
  (audio as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
  const local = Math.max(0, time - tr.start);
  await new Promise<void>((resolve) => {
    const done = () => {
      audio.removeEventListener('loadedmetadata', done);
      audio.removeEventListener('error', done);
      resolve();
    };
    audio.addEventListener('loadedmetadata', done);
    audio.addEventListener('error', done);
    audio.load();
  });
  // Silo reports 0 s for books it has not measured yet (e.g. just added): use the file's own length.
  if (!(tr.duration > 0) && isFinite(audio.duration) && audio.duration > 0 && player.now) {
    const grow = audio.duration - (tr.duration || 0);
    tr.duration = audio.duration;
    for (const later of player.now.tracks.slice(i + 1)) later.start += grow;
    player.now.duration = player.now.tracks.reduce((sum, x) => sum + x.duration, 0);
  }
  try {
    audio.currentTime = local;
  } catch {
    /* some browsers need canplay first */
  }
  updateMediaSession();
  if (autoplay) await play();
  else player.buffering = false;
}

// ---------------- transport ----------------

/**
 * Before playing a book that sat paused: if you got further since on another
 * device, or in its e-book, continue from there rather than overwrite it.
 */
async function catchUp() {
  const n = player.now;
  if (!n || n.kind !== 'abs' || !navigator.onLine) return;
  if (Date.now() - (pausedAt || loadedAt) < 30_000) return;
  const server = await abs.get<{ currentTime: number; lastUpdate: number; isFinished: boolean }>(`/api/me/progress/${n.id}`).catch(() => null);
  if (!server || player.now !== n || server.isFinished) return;
  const local = await localProgress(n.id);
  if (server.lastUpdate <= (local?.updatedAt ?? 0) || Math.abs(server.currentTime - player.time) < 5) return;
  player.time = server.currentTime;
  needsReload = true;
  pausedAt = 0; // no auto-rewind on top
  toast(t('player.caughtUp', { time: clock(server.currentTime) }), 'bookmark', 4000);
}

/** Whether you meant it to be playing (a dropped stream is resumed only then). */
let wantPlaying = false;

export async function play() {
  if (!player.now) return;
  wantPlaying = true;
  await catchUp().catch(() => undefined);
  if (needsReload) {
    needsReload = false;
    player.buffering = true;
    const at = player.time;
    await load(at, false, false);
  }
  if (pausedAt && settings.autoRewind) {
    const away = (Date.now() - pausedAt) / 1000;
    const back = away > 3600 ? 30 : away > 300 ? 15 : away > 30 ? 3 : 0;
    if (back) seek(Math.max(0, player.time - back));
  }
  pausedAt = 0;
  audio.playbackRate = player.rate;
  try {
    await audio.play();
    beginSession?.();
  } catch (e) {
    if ((e as DOMException).name !== 'AbortError') {
      player.error = t('player.error');
      player.playing = false;
    }
  }
}

export function pause() {
  wantPlaying = false;
  audio.pause();
}

export function toggle() {
  buzz('medium');
  if (audio.paused) void play();
  else pause();
}

export function seek(time: number) {
  if (!player.now) return;
  time = Math.max(0, Math.min(player.now.duration - 0.25, time));
  const i = trackAt(time);
  const tr = player.now.tracks[i];
  if (!tr) return;
  player.time = time;
  if (needsReload) {
    player.trackIndex = i;
    updatePosition();
    return;
  }
  if (i !== player.trackIndex) {
    const wasPlaying = !audio.paused;
    void load(time, wasPlaying);
    return;
  }
  audio.currentTime = time - tr.start;
  updatePosition();
}

export function skip(delta: number) {
  buzz('light');
  seek(player.time + delta);
}

export function nextChapter() {
  const { index } = currentChapter();
  const ch = player.now?.chapters ?? [];
  if (index >= 0 && index < ch.length - 1) seek(ch[index + 1]!.start);
  buzz('light');
}

export function prevChapter() {
  const { index, chapter } = currentChapter();
  const ch = player.now?.chapters ?? [];
  if (!chapter) return;
  // Within the first 3 s of a chapter go to the previous one, otherwise restart this one.
  if (player.time - chapter.start < 3 && index > 0) seek(ch[index - 1]!.start);
  else seek(chapter.start);
  buzz('light');
}

/** Each book keeps the speed you last chose for it; a new book starts at your latest speed. */
function rates(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem('bh.rates') ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}
function rateFor(id: string) {
  return rates()[id] ?? settings.speed;
}

export function setRate(r: number) {
  player.rate = Math.round(r * 100) / 100;
  audio.playbackRate = player.rate;
  settings.speed = player.rate;
  if (player.now) {
    const m = rates();
    delete m[player.now.id];
    m[player.now.id] = player.rate;
    const keys = Object.keys(m);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete m[k];
    try {
      localStorage.setItem('bh.rates', JSON.stringify(m));
    } catch {
      /* full */
    }
  }
  saveSettings();
  updatePosition();
}

export function setSleep(mode: 'off' | 'chapter' | number) {
  buzz('selection');
  restoreVolume();
  if (mode === 'off') player.sleep = { mode: 'off' };
  else if (mode === 'chapter') player.sleep = { mode: 'chapter' };
  else player.sleep = { mode: 'time', minutes: mode, endsAt: Date.now() + mode * 60_000 };
  checkSleep();
}

let fading = false;
function restoreVolume() {
  fading = false;
  audio.volume = 1;
}

function sleepNow() {
  player.sleep = { mode: 'off' };
  player.sleepLeft = 0;
  sleepEndedAt = Date.now();
  const canFade = !/iPhone|iPad/.test(navigator.userAgent);
  if (!canFade) {
    pause();
    sleepRewind();
    return;
  }
  fading = true;
  // Felt as it starts to fade: shake now to keep listening (when that is on).
  buzz('warning');
  const steps = 16;
  let n = 0;
  const id = setInterval(() => {
    if (!fading) {
      clearInterval(id);
      return;
    }
    n++;
    audio.volume = Math.max(0, 1 - n / steps);
    if (n >= steps) {
      clearInterval(id);
      pause();
      audio.volume = 1;
      fading = false;
      sleepRewind();
    }
  }, 400);
}

/** The sleep timer stopped: go back a little, so what you dozed through is heard again. */
function sleepRewind() {
  if (settings.sleepRewind && player.now) seek(Math.max(0, player.time - 30));
}

/** Add ten minutes to the sleep timer (a shake, or the button); a fading stop is called off. */
export function extendSleep(minutes = 10) {
  const s = player.sleep;
  const base = s.mode === 'time' ? Math.max(s.endsAt, Date.now()) : Date.now() + Math.max(0, player.sleepLeft) * 1000;
  player.sleep = { mode: 'time', minutes, endsAt: base + minutes * 60_000 };
  if (fading) {
    restoreVolume();
    if (audio.paused) void play();
  }
  toast(t('player.sleepExtended', { n: minutes }), 'check', 2500);
}

// Shake the phone while the sleep timer runs (and a little after it stopped) to add ten minutes.
let lastShake = 0;
let shakes = 0;
let sleepEndedAt = 0;
function onMotion(e: DeviceMotionEvent) {
  const a = e.acceleration ?? e.accelerationIncludingGravity;
  if (!a) return;
  const g = e.acceleration ? 0 : 9.81;
  const force = Math.abs(Math.hypot(a.x ?? 0, a.y ?? 0, a.z ?? 0) - g);
  if (force < 14) return;
  const now = Date.now();
  shakes = now - lastShake < 800 ? shakes + 1 : 1;
  lastShake = now;
  if (shakes < 3) return;
  shakes = 0;
  if (player.sleep.mode !== 'off' || fading || now - sleepEndedAt < 60_000) extendSleep(10);
}
let listening = false;
$effect.root(() => {
  $effect(() => {
    const want = settings.shakeExtend && (player.sleep.mode !== 'off' || fading);
    if (want && !listening) {
      addEventListener('devicemotion', onMotion);
      listening = true;
    } else if (!want && listening) {
      // keep listening one minute after the timer stopped, to wake it again
      setTimeout(() => {
        if (player.sleep.mode === 'off' && listening) {
          removeEventListener('devicemotion', onMotion);
          listening = false;
        }
      }, 60_000);
    }
  });
});

/** iOS asks before giving motion events: call from a tap (turning the setting on). */
export async function allowMotion(): Promise<boolean> {
  const D = DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> };
  if (typeof D?.requestPermission !== 'function') return true;
  try {
    return (await D.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}

/** Choose where the sound plays: AirPlay on Apple devices, Cast/Remote Playback elsewhere. */
export function canPickOutput(): boolean {
  const a = audio as HTMLAudioElement & { webkitShowPlaybackTargetPicker?: () => void; remote?: unknown };
  return !!a && (typeof a.webkitShowPlaybackTargetPicker === 'function' || !!a.remote);
}
export function pickOutput() {
  const a = audio as HTMLAudioElement & { webkitShowPlaybackTargetPicker?: () => void; remote?: { prompt: () => Promise<void> } };
  if (typeof a.webkitShowPlaybackTargetPicker === 'function') a.webkitShowPlaybackTargetPicker();
  else a.remote?.prompt().catch((e: Error) => {
    if (e.name === 'NotFoundError') toast(t('player.noOutputs'), 'error');
  });
}

function checkSleep() {
  const s = player.sleep;
  if (s.mode === 'time') {
    player.sleepLeft = Math.max(0, (s.endsAt - Date.now()) / 1000);
    if (player.sleepLeft <= 0 && !audio.paused) sleepNow();
  } else if (s.mode === 'chapter') {
    const { chapter } = currentChapter();
    player.sleepLeft = chapter ? (chapter.end - player.time) / (player.rate || 1) : 0;
    if (chapter && player.time >= chapter.end - 0.4 && !audio.paused) sleepNow();
  } else player.sleepLeft = 0;
}
setInterval(checkSleep, 1000);

// ---------------- syncing ----------------

export async function syncNow(final = false) {
  if (!player.now) return;
  if (player.now.kind === 'abs' && !sessionId && !localSession && playPending) {
    if (final) await playPending;
    else return void saveLocal(isFinished());
  }
  const listened = Math.round(listenedSinceSync);
  listenedSinceSync = 0;
  lastSync = Date.now();
  await saveLocal(isFinished());
  const now = player.now;
  if (now.kind === 'free') {
    const tr = now.tracks[player.trackIndex]!;
    api
      .put(`/api/free/progress/${encodeURIComponent(now.id)}`, { track: player.trackIndex, position: player.time - tr.start, finished: isFinished(), updatedAt: Date.now() })
      .catch(() => undefined);
    return;
  }
  const body = { currentTime: player.time, timeListened: listened, duration: now.duration };
  if (sessionId && navigator.onLine) {
    try {
      await abs.post(`/api/session/${sessionId}/${final ? 'close' : 'sync'}`, body);
      localStorage.setItem('bh.syncedAt', String(Date.now()));
      api.post('/api/progress-hook', { bookId: now.id, progress: player.time / now.duration, isFinished: isFinished(), currentTime: player.time }).catch(() => undefined);
      if (final) sessionId = null;
      return;
    } catch {
      // Lost the connection: carry on as an offline session from here.
      if (!localSession) {
        localSession = { id: `play_local_${crypto.randomUUID()}`, startedAt: Date.now(), timeListening: 0, startTime: player.time };
        if (!navigator.onLine) toast(t('toast.offlineSaved'), 'offline');
      }
      sessionId = null;
      if (!navigator.onLine) player.offline = true;
    }
  }
  if (localSession) {
    localSession.timeListening += listened;
    await (await idb()).put('outbox', {
      id: localSession.id,
      libraryItemId: now.id,
      updatedAt: Date.now(),
      body: {
        id: localSession.id,
        libraryItemId: now.id,
        mediaType: 'book',
        displayTitle: now.title,
        displayAuthor: now.author,
        duration: now.duration,
        playMethod: 3,
        mediaPlayer: 'html5',
        startTime: localSession.startTime,
        currentTime: player.time,
        timeListening: localSession.timeListening,
        startedAt: localSession.startedAt,
        updatedAt: Date.now(),
        deviceInfo: deviceInfo(),
      },
    });
    void flushOutbox();
  }
}

/** Send offline listening sessions to Silo when we're back online. */
export async function flushOutbox() {
  if (!navigator.onLine) return;
  const db = await idb();
  const all = await db.getAll('outbox');
  if (!all.length) return;
  try {
    await abs.post('/api/session/local-all', { sessions: all.map((o) => o.body), deviceInfo: deviceInfo() });
    localStorage.setItem('bh.syncedAt', String(Date.now()));
    for (const o of all) {
      if (localSession && o.id === localSession.id && !audio.paused) continue; // still growing
      await db.delete('outbox', o.id);
    }
  } catch {
    /* try again later */
  }
}
addEventListener('online', () => void flushOutbox());

function isFinished() {
  return !!player.now && player.now.duration - player.time < 30;
}

async function stopSession() {
  if (player.now && (sessionId || localSession)) await syncNow(true).catch(() => undefined);
  sessionId = null;
  localSession = null;
  listenedSinceSync = 0;
}

/** Stop and forget the current book (signing out): its place is saved first. */
export async function closePlayer() {
  ++loadToken;
  beginSession = null;
  audio.pause();
  await stopSession();
  player.now = null;
  player.playing = false;
  player.sleep = { mode: 'off' };
  audio.removeAttribute('src');
  audio.load();
}

export async function markFinished(id: string, finished: boolean) {
  await abs.patch(`/api/me/progress/${id}`, { isFinished: finished, ...(finished ? {} : { currentTime: 0, progress: 0 }) });
  api.post('/api/progress-hook', { bookId: id, progress: finished ? 1 : 0, isFinished: finished, currentTime: 0 }).catch(() => undefined);
}

// ---------------- media session ----------------

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !player.now) return;
  const { chapter } = currentChapter();
  const n = player.now;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: chapter?.title && n.chapters.length > 1 ? chapter.title : n.title,
    artist: n.author ?? '',
    album: n.title,
    artwork: artwork(n.cover),
  });
  updatePosition();
}

/**
 * Cover sizes for the lock screen and the media notification. A downloaded book's cover is a
 * stored blob, so it shows offline too; our resized covers come in the sizes each system asks for.
 */
function artwork(cover: string): MediaImage[] {
  if (!/[?&]w=\d+/.test(cover)) return [{ src: cover, sizes: '512x512' }];
  // The sizes the cover endpoints already keep resized, so these are cache hits.
  return [160, 320, 480, 800].map((w) => ({ src: cover.replace(/([?&])w=\d+/, `$1w=${w}`), sizes: `${w}x${w}`, type: 'image/webp' }));
}

let lastPos = 0;
function updatePosition() {
  if (!('mediaSession' in navigator) || !player.now || !player.now.duration) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: player.now.duration,
      playbackRate: player.rate,
      position: Math.min(player.now.duration, Math.max(0, player.time)),
    });
  } catch {
    /* invalid state while loading */
  }
}

if (audio && 'mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => {
    try {
      ms.setActionHandler(a, h);
    } catch {
      /* unsupported action */
    }
  };
  set('play', () => void play());
  set('pause', () => pause());
  set('stop', () => pause());
  set('seekbackward', (d) => skip(-(d.seekOffset ?? settings.skipBack)));
  set('seekforward', (d) => skip(d.seekOffset ?? settings.skipForward));
  set('seekto', (d) => d.seekTime !== undefined && seek(d.seekTime));
  // iOS shows either chapter buttons or ±seconds on the lock screen, never both: for an
  // audiobook the 15/30-second jumps are what people reach for, so leave chapters out there.
  if (!isIOS) {
    set('previoustrack', () => prevChapter());
    set('nexttrack', () => nextChapter());
  }
}

// ---------------- audio events ----------------

if (audio) {
  audio.addEventListener('playing', () => {
    player.playing = true;
    player.buffering = false;
    player.error = null;
    lastTick = performance.now();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });
  audio.addEventListener('pause', () => {
    player.playing = false;
    pausedAt = Date.now();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    void syncNow();
  });
  // ---------- getting a dropped stream back ----------
  // A tunnel, a lift, a weak signal: the stream errors or stalls. Try again at the same
  // place a few times (waiting for the network if it is gone), and switch to the copy on
  // the device if the book was downloaded meanwhile. Only then show an error.
  let retries = 0;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let waitingToast = false;
  const recover = (why: string) => {
    const n = player.now;
    if (!n || player.offline || retries >= 4) return false;
    const attempt = ++retries;
    const at = player.time;
    const resume = wantPlaying;
    player.buffering = true;
    player.error = null;
    setTimeout(async () => {
      if (player.now !== n) return;
      if (n.kind === 'abs') {
        const dl = await getDownload(n.id).catch(() => undefined);
        if (dl?.status === 'done') return void playAbs(n.id, { at, autoplay: resume }).catch(() => undefined);
      }
      if (!navigator.onLine) {
        if (!waitingToast) toast(t('player.waitingNet'), 'offline', 4000);
        waitingToast = true;
        await new Promise((r) => addEventListener('online', r, { once: true }));
      }
      if (player.now !== n) return;
      report('stream', `${why}, retry ${attempt}`);
      await load(at, resume);
    }, 800 * 2 ** (attempt - 1));
    return true;
  };
  const clearStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
  };
  audio.addEventListener('waiting', () => {
    player.buffering = true;
    clearStall();
    // Stuck buffering for long while meant to play: the connection is gone without an error.
    stallTimer = setTimeout(() => {
      if (wantPlaying && player.buffering && !audio.paused) recover('stalled');
    }, 20_000);
  });
  audio.addEventListener('canplay', () => {
    player.buffering = false;
    clearStall();
  });
  audio.addEventListener('playing', () => {
    retries = 0;
    waitingToast = false;
    clearStall();
  });
  audio.addEventListener('error', () => {
    if (!audio.src) return;
    clearStall();
    if (recover(`error ${audio.error?.code ?? ''}`)) return;
    player.buffering = false;
    player.playing = false;
    player.error = t('player.error');
    buzz('warning');
  });
  let lastChapterIndex = -1;
  audio.addEventListener('timeupdate', () => {
    if (!player.now) return;
    const tr = player.now.tracks[player.trackIndex];
    if (!tr) return;
    player.time = tr.start + audio.currentTime;
    const nowT = performance.now();
    if (!audio.paused && lastTick) {
      listenedSinceSync += Math.min(2, (nowT - lastTick) / 1000) * (player.rate || 1);
      // Silo counts its own books' time; the free books' time is counted here (for goals and streaks)
      if (player.now.kind === 'free') addActivity('free', Math.min(2, (nowT - lastTick) / 1000));
    }
    lastTick = nowT;
    checkSleep();
    const { index } = currentChapter();
    if (index !== lastChapterIndex) {
      lastChapterIndex = index;
      updateMediaSession();
    } else if (nowT - lastPos > 5000) {
      lastPos = nowT;
      updatePosition();
    }
    if (Date.now() - lastSync > 60_000 && !audio.paused) void syncNow();
    maybeFetchNext();
    warmNextTrack();
  });
  audio.addEventListener('ended', () => {
    if (!player.now) return;
    const next = player.trackIndex + 1;
    if (next < player.now.tracks.length) {
      void load(player.now.tracks[next]!.start, true);
      return;
    }
    player.playing = false;
    player.time = player.now.duration;
    const ended = player.now;
    void syncNow(true).then(() => {
      if (ended.kind === 'abs') void markFinished(ended.id, true).catch(() => undefined);
    });
    buzz('success');
    // Up next: the queue first, else offer the next book in the series.
    const up = shiftQueue(ended.id);
    if (up) {
      toast(t('queue.nowPlaying', { title: up.title }), 'check', 3500);
      void playAbs(up.id, { autoplay: true }).catch(() => toast(t('player.error'), 'error'));
    } else if (ended.kind === 'abs') {
      void nextInSeries(ended.id).then((n) => {
        if (!n || player.now?.id !== ended.id) return;
        if (settings.autoNext && n.format !== 'ebook') {
          toast(t('queue.nowPlaying', { title: n.title }), 'check', 3500);
          void playAbs(n.id, { autoplay: true }).catch(() => (queue.offer = n));
        } else queue.offer = n;
      });
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (player.now) void syncNow();
    } else if (audio.paused && player.now && pausedAt && Date.now() - pausedAt > 30_000) {
      // iOS home-screen apps can come back with a silent element: rebuild it on next play.
      needsReload = true;
    }
  });
  addEventListener('pagehide', () => {
    if (player.now) void syncNow();
  });
}

/**
 * Books in several files: 25 s before a file ends, fetch the start of the next one, so the
 * browser has it (the files are cacheable) and the change of file is not a pause to load.
 */
let warmed = '';
function warmNextTrack() {
  const n = player.now;
  if (!n || player.offline || audio.paused) return;
  const tr = n.tracks[player.trackIndex];
  const next = n.tracks[player.trackIndex + 1];
  if (!tr || !next || warmed === next.url || next.url.startsWith('/offline/')) return;
  if (tr.start + tr.duration - player.time > 25) return;
  warmed = next.url;
  void fetch(next.url, { headers: { Range: 'bytes=0-1048575' }, credentials: 'same-origin' })
    .then((r) => r.arrayBuffer())
    .catch(() => undefined);
}

/** Near the end of a book: download the next in its series, when you asked for that. */
let fetchedNextFor = '';
function maybeFetchNext() {
  const n = player.now;
  if (!settings.autoDownloadNext || !n || n.kind !== 'abs' || fetchedNextFor === n.id || !n.duration || player.time / n.duration < 0.85) return;
  fetchedNextFor = n.id;
  void nextInSeries(n.id).then(async (next) => {
    if (!next || next.format === 'ebook' || (await getDownload(next.id))) return;
    await downloadAbs({ id: next.id, media: { metadata: { title: next.title } } }).catch(() => {});
    toast(t('queue.downloadingNext', { title: next.title }), 'download', 3000);
  });
}

/** Restore the last book (paused) when the app opens. */
export async function restoreLast() {
  const raw = localStorage.getItem('bh.last');
  if (!raw || player.now) return;
  try {
    const last = JSON.parse(raw) as { kind: 'abs' | 'free'; id: string; free?: FreeBookData };
    if (last.kind === 'abs') {
      const dl = await getDownload(last.id);
      if (!navigator.onLine && dl?.status !== 'done') return;
      // No position given: the newer of this device's and Silo's place wins.
      await playAbs(last.id, { autoplay: false });
    } else if (last.free) {
      await playFree(last.free, { autoplay: false });
    }
  } catch {
    /* ignore */
  }
}

$effect.root(() => {
  $effect(() => {
    const n = player.now;
    if (n?.kind === 'abs') localStorage.setItem('bh.last', JSON.stringify({ kind: 'abs', id: n.id }));
  });
});

export function rememberFree(book: FreeBookData) {
  localStorage.setItem('bh.last', JSON.stringify({ kind: 'free', id: book.id, free: book }));
}
