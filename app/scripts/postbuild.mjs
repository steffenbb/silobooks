// After the build:
// 1. the service worker gets the list of this build's files (saved when it installs, so every
//    screen opens offline) and a version stamp, so each deploy installs a fresh one;
// 2. Brotli and gzip copies of the text files, served as-is by the server (no work per request).
import { readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';

const root = new URL('../dist/', import.meta.url).pathname;

async function* every(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* every(p);
    else yield p;
  }
}
const assets = [];
for await (const f of every(join(root, 'assets'))) if (/\.(js|css)$/.test(f) || /latin.*\.woff2$/.test(f)) assets.push('/' + relative(root, f));
assets.sort();
const version = createHash('sha256').update(assets.join('\n')).digest('hex').slice(0, 12);
const swPath = join(root, 'sw.js');
const sw = await readFile(swPath, 'utf8');
if (!sw.includes('self.__PRECACHE__')) throw new Error('sw.js: no __PRECACHE__ placeholder');
await writeFile(swPath, sw.replace('self.__PRECACHE__', JSON.stringify(assets)).replace('__BUILD__', version));
console.log(`service worker ${version}: ${assets.length} files to keep`);

const TEXT = /\.(js|mjs|css|html|svg|json|webmanifest|txt|map)$/;

async function* files(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (TEXT.test(e.name)) yield p;
  }
}

let n = 0, raw = 0, br = 0;
for await (const f of files(root)) {
  if ((await stat(f)).size < 1024) continue;
  const buf = await readFile(f);
  const b = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: buf.length } });
  await writeFile(`${f}.br`, b);
  await writeFile(`${f}.gz`, gzipSync(buf, { level: 9 }));
  n++; raw += buf.length; br += b.length;
}
console.log(`precompressed ${n} files: ${Math.round(raw / 1024)} KB → ${Math.round(br / 1024)} KB brotli`);
