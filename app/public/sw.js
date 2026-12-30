/* Lantern Books service worker: app shell offline, cover cache, and offline audio
 * assembled from 4 MB chunks with proper Range (206) responses so seeking works. */
const SHELL = 'bh-shell-v1';
const ASSETS = 'bh-assets-v1';
const COVERS = 'bh-covers-v1';
const AUDIO = 'bh-audio-v1';
const EBOOKS = 'bh-ebooks-v1';
const CHUNK = 4 * 1024 * 1024;
// Filled in by the build (scripts/postbuild.mjs): this version's files, and a stamp that makes
// every deploy a new service worker, so its files are saved when it installs.
const BUILD = '__BUILD__';
const PRECACHE = self.__PRECACHE__;

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL);
      await shell.addAll(['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon.svg', '/icons/badge-96.png']);
      // Every screen, so all of the app opens offline, not only the screens opened before.
      // One that fails is fetched when needed instead; it does not stop the install.
      if (Array.isArray(PRECACHE)) {
        const assets = await caches.open(ASSETS);
        await Promise.all(
          PRECACHE.map(async (url) => {
            if (await assets.match(url)) return;
            const res = await fetch(url).catch(() => null);
            if (res && res.ok) await assets.put(url, res);
          }),
        );
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      const keep = [SHELL, ASSETS, COVERS, AUDIO, EBOOKS];
      for (const k of await caches.keys()) if (!keep.includes(k)) await caches.delete(k);
      // Files of older versions: keep the newest few (a page still open may need them), drop the rest.
      if (Array.isArray(PRECACHE)) {
        const assets = await caches.open(ASSETS);
        const current = new Set(PRECACHE.map((u) => new URL(u, self.location.origin).href));
        const old = (await assets.keys()).filter((r) => new URL(r.url).pathname.startsWith('/assets/') && !current.has(r.url));
        for (const r of old.slice(0, Math.max(0, old.length - 40))) await assets.delete(r);
      }
      await self.clients.claim();
    })(),
  );
});

function idbGet(store, key) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('lantern-books');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const req = db.transaction(store, 'readonly').objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (err) {
        reject(err);
      }
    };
  });
}

async function offlineAudio(request, id, fileIdx) {
  const dl = await idbGet('downloads', id);
  const file = dl && dl.files[fileIdx];
  if (!file) return new Response('Not downloaded', { status: 404 });
  const size = file.size;
  const range = request.headers.get('range');
  let start = 0;
  let end = size - 1;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, size - Number(m[2]));
      } else {
        start = Number(m[1] || 0);
        if (m[2] !== '') end = Math.min(size - 1, Number(m[2]));
      }
    }
  }
  if (start >= size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  // Keep responses moderate so memory stays low on phones.
  if (end - start + 1 > 2 * CHUNK) end = start + 2 * CHUNK - 1;
  const cache = await caches.open(AUDIO);
  const parts = [];
  for (let c = Math.floor(start / CHUNK); c <= Math.floor(end / CHUNK); c++) {
    const res = await cache.match(`/offline-chunk/${encodeURIComponent(id)}/${fileIdx}/${c}`);
    if (!res) return new Response('Chunk missing', { status: 404 });
    const buf = await res.arrayBuffer();
    const cs = c * CHUNK;
    parts.push(buf.slice(Math.max(0, start - cs), Math.min(buf.byteLength, end - cs + 1)));
  }
  const body = new Blob(parts, { type: file.mime });
  return new Response(body, {
    status: 206,
    headers: {
      'content-type': file.mime,
      'content-length': String(body.size),
      'content-range': `bytes ${start}-${start + body.size - 1}/${size}`,
      'accept-ranges': 'bytes',
    },
  });
}

/**
 * The page itself: the saved copy at once (the app starts without waiting for the network),
 * refreshed in the background for next time. The first visit, with nothing saved, goes to the network.
 */
async function shellFast(e) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match('/');
  const fresh = fetch(e.request)
    .then(async (res) => {
      if (res.ok && res.headers.get('content-type')?.includes('text/html')) await cache.put('/', res.clone());
      return res;
    })
    .catch(() => null);
  if (hit) {
    e.waitUntil(fresh);
    return hit;
  }
  return (await fresh) || Response.error();
}

// Trimming a cache lists every entry in it: done once per 40 new entries, not on each one.
const sinceTrim = {};
async function trim(cache, cacheName, maxEntries) {
  sinceTrim[cacheName] = (sinceTrim[cacheName] || 0) + 1;
  // Covers are many and small; e-books few and big, so those are trimmed every time.
  if (cacheName === COVERS && sinceTrim[cacheName] < 40) return;
  sinceTrim[cacheName] = 0;
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - maxEntries; i++) await cache.delete(keys[i]);
}

async function cacheFirst(request, cacheName, maxEntries, e) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) {
    await cache.put(request, res.clone());
    if (maxEntries) {
      const work = trim(cache, cacheName, maxEntries);
      if (e) e.waitUntil(work);
    }
  }
  return res;
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  const net = fetch(request)
    .then((res) => {
      if (res.ok) cache.put(request, res.clone());
      return res;
    })
    .catch(() => hit || Response.error());
  return hit || net;
}

/**
 * Streaming a book that is partly downloaded: the part already on the device is read from
 * there (no data used, works through a dead spot); the rest comes from the network.
 */
async function partialAudio(request, url) {
  const m = /^\/api\/abs\/api\/items\/([^/]+)\/file\/([^/?]+)/.exec(url.pathname);
  const range = request.headers.get('range');
  const viaNet = () => fetch(request);
  if (!m || !range) return viaNet();
  const id = decodeURIComponent(m[1]);
  const dl = await idbGet('downloads', id).catch(() => null);
  if (!dl) return viaNet();
  const want = new URL(`/api/abs/api/items/${m[1]}/file/${m[2]}`, self.location.origin).href;
  const fi = dl.files.findIndex((f) => new URL(f.url, self.location.origin).href === want);
  const file = dl.files[fi];
  if (!file || !file.size) return viaNet();
  const r = /bytes=(\d+)-(\d*)/.exec(range);
  if (!r) return viaNet();
  const start = Number(r[1]);
  const first = Math.floor(start / CHUNK);
  const have = new Set(file.done || []);
  if (!have.has(first) || start >= file.size) return viaNet();
  // As far as the downloaded chunks run on from there (at most 2), within what was asked.
  let last = first;
  while (last - first < 1 && have.has(last + 1)) last++;
  let end = Math.min(file.size - 1, (last + 1) * CHUNK - 1);
  if (r[2] !== '') end = Math.min(end, Number(r[2]));
  const cache = await caches.open(AUDIO);
  const parts = [];
  for (let c = first; c <= Math.floor(end / CHUNK); c++) {
    const res = await cache.match(chunkKey(id, fi, c));
    if (!res) return viaNet();
    const buf = await res.arrayBuffer();
    const cs = c * CHUNK;
    parts.push(buf.slice(Math.max(0, start - cs), Math.min(buf.byteLength, end - cs + 1)));
  }
  const body = new Blob(parts, { type: file.mime });
  return new Response(body, {
    status: 206,
    headers: {
      'content-type': file.mime,
      'content-length': String(body.size),
      'content-range': `bytes ${start}-${start + body.size - 1}/${file.size}`,
      'accept-ranges': 'bytes',
    },
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  const off = /^\/offline\/([^/]+)\/(\d+)$/.exec(url.pathname);
  if (off) {
    e.respondWith(offlineAudio(req, decodeURIComponent(off[1]), Number(off[2])));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(shellFast(e));
    return;
  }
  // Audio streamed from Silo, when part of that book is downloaded (the downloader's own requests pass).
  if (url.pathname.startsWith('/api/abs/api/items/') && url.pathname.includes('/file/') && req.headers.get('range') && req.destination === 'audio') {
    e.respondWith(partialAudio(req, url));
    return;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || url.pathname.startsWith('/fonts/')) {
    e.respondWith(cacheFirst(req, ASSETS, 0, e));
    return;
  }
  // E-books you open are kept (the newest 25), so they read offline and open at once next time.
  if (/^\/api\/ebooks\/[^/]+\/files\/[^/]+$/.test(url.pathname) && !req.headers.get('range')) {
    e.respondWith(cacheFirst(req, EBOOKS, 25, e));
    return;
  }
  if (url.pathname.startsWith('/api/cover/') || url.pathname.startsWith('/api/free/cover/')) {
    e.respondWith(cacheFirst(req, COVERS, 1500, e));
    return;
  }
  if (url.pathname === '/manifest.webmanifest') {
    e.respondWith(staleWhileRevalidate(req, SHELL));
  }
});

self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

// ---------------- background downloads ----------------
// The app hands a book to Background Fetch ("dl:<id>"); the browser shows a persistent
// progress notification and keeps going with the app closed. When it is in, the files
// are stored as 4 MB chunks, the way offline playback reads them.

function idbPut(store, value) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('lantern-books');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      try {
        const tx = open.result.transaction(store, 'readwrite');
        tx.objectStore(store).put(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      } catch (err) {
        reject(err);
      }
    };
  });
}

const chunkKey = (id, file, chunk) => `/offline-chunk/${encodeURIComponent(id)}/${file}/${chunk}`;

/** Store one downloaded file as chunks, reading it as a stream so memory stays low. */
async function storeChunks(cache, id, fi, res, mime) {
  const reader = res.body.getReader();
  let buf = new Uint8Array(CHUNK);
  let fill = 0;
  let c = 0;
  let size = 0;
  const flush = async () => {
    if (!fill) return;
    const body = buf.slice(0, fill);
    await cache.put(chunkKey(id, fi, c), new Response(body, { headers: { 'content-type': mime, 'content-length': String(fill) } }));
    c++;
    size += fill;
    fill = 0;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let off = 0;
    while (off < value.length) {
      const n = Math.min(CHUNK - fill, value.length - off);
      buf.set(value.subarray(off, off + n), fill);
      fill += n;
      off += n;
      if (fill === CHUNK) await flush();
    }
  }
  await flush();
  return { size, chunks: c };
}

async function tellClients(msg) {
  for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage(msg);
}

async function notify(d, ok) {
  // Always, also with the app in front: it replaces the "Downloading … %" notification.
  if (!d.notify || self.Notification?.permission !== 'granted') return;
  await self.registration
    .showNotification(ok ? d.notify.done : d.notify.failed, {
      body: ok ? d.notify.body : undefined,
      tag: `dl-${d.id}`,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { url: ok ? d.notify.url : '/library?tab=downloads' },
    })
    .catch(() => {});
}

self.addEventListener('backgroundfetchsuccess', (e) => {
  const reg = e.registration;
  if (!reg.id.startsWith('dl:')) return;
  e.waitUntil(
    (async () => {
      const id = reg.id.slice(3);
      const d = await idbGet('downloads', id);
      if (!d) return; // removed meanwhile
      try {
        const records = await reg.matchAll();
        const cache = await caches.open(AUDIO);
        let total = 0;
        for (let fi = 0; fi < d.files.length; fi++) {
          const f = d.files[fi];
          const want = new URL(f.url, self.location.origin).href;
          const rec = records.find((r) => r.request.url === want);
          const res = rec && (await rec.responseReady);
          if (!res || !res.ok) throw new Error(`file ${fi}: ${res ? res.status : 'missing'}`);
          const { size, chunks } = await storeChunks(cache, id, fi, res, f.mime);
          f.size = size;
          f.chunks = chunks;
          f.done = Array.from({ length: chunks }, (_, i) => i);
          total += size;
        }
        d.status = 'done';
        d.bg = false;
        d.bytesDone = d.bytesTotal = total;
        await idbPut('downloads', d);
        await e.updateUI({ title: d.notify ? d.notify.done : d.title }).catch(() => {});
        await notify(d, true);
        await tellClients({ type: 'bh-download', id, ok: true, title: d.title });
      } catch (err) {
        d.status = 'error';
        d.bg = false;
        d.error = String(err);
        await idbPut('downloads', d);
        await notify(d, false);
        await tellClients({ type: 'bh-download', id, ok: false, title: d.title });
      }
    })(),
  );
});

self.addEventListener('backgroundfetchfail', (e) => {
  const reg = e.registration;
  if (!reg.id.startsWith('dl:')) return;
  e.waitUntil(
    (async () => {
      const d = await idbGet('downloads', reg.id.slice(3));
      if (!d) return;
      d.status = 'error';
      d.bg = false;
      d.error = reg.failureReason || 'failed';
      await idbPut('downloads', d);
      await e.updateUI({ title: d.notify ? d.notify.failed : d.title }).catch(() => {});
      await notify(d, false);
      await tellClients({ type: 'bh-download', id: d.id, ok: false, title: d.title });
    })(),
  );
});

// Stopped from the notification (or paused in the app): keep what the app knows, as paused.
self.addEventListener('backgroundfetchabort', (e) => {
  const reg = e.registration;
  if (!reg.id.startsWith('dl:')) return;
  e.waitUntil(
    (async () => {
      for (const n of await self.registration.getNotifications({ tag: `dl-${reg.id.slice(3)}` })) n.close();
      const d = await idbGet('downloads', reg.id.slice(3));
      if (!d || !d.bg) return;
      d.status = 'paused';
      d.bg = false;
      d.bytesDone = 0;
      await idbPut('downloads', d);
      await tellClients({ type: 'bh-download', id: d.id });
    })(),
  );
});

async function openApp(url) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
  if (win) {
    await win.focus();
    if ('navigate' in win) await win.navigate(url).catch(() => {});
    return;
  }
  await self.clients.openWindow(url);
}

self.addEventListener('backgroundfetchclick', (e) => {
  e.waitUntil(openApp('/library?tab=downloads'));
});

// A push from the server (new books from people you follow).
self.addEventListener('push', (e) => {
  let m = {};
  try {
    m = e.data ? e.data.json() : {};
  } catch {
    m = { title: 'Lantern Books', body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(
    self.registration.showNotification(m.title || 'Lantern Books', {
      body: m.body || '',
      tag: m.tag || 'push',
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      image: m.image,
      data: { url: m.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(openApp((e.notification.data && e.notification.data.url) || '/'));
});
