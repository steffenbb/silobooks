/**
 * Covers, resized and kept on disk.
 *
 * Silo sends every audiobook cover whole (a 500 px JPEG of ~250 KB, whatever
 * width is asked for), and e-book posters sit behind short-lived signed URLs.
 * A home screen shows a hundred covers, so each is fetched once, scaled to the
 * width asked for (in a few steps) as WebP, and served from disk after that.
 */
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { config } from './config.ts';
import { logger } from './log.ts';

const log = logger('covers');
const dir = join(config.dataDir, 'covers');
mkdirSync(dir, { recursive: true });

const WIDTHS = [160, 320, 480, 800];
/** The smallest step at least as wide as asked. */
export const stepFor = (w: number) => WIDTHS.find((x) => x >= w) ?? WIDTHS[WIDTHS.length - 1]!;

const MAX_BYTES = 3 * 1024 ** 3;
const MAX_AGE = 30 * 86400_000; // e-book covers can change; audiobook covers rarely do

const busy = new Map<string, Promise<Buffer | null>>();

/**
 * The cover of `id` at width `w` as WebP, from disk or made now from `load`
 * (the original image, or null when there is none).
 */
export async function cover(id: string, w: number, load: () => Promise<Response>): Promise<Buffer | null | Response> {
  const step = stepFor(w);
  const file = join(dir, id.slice(-2), `${id}-${step}.webp`);
  const hit = await readFile(file).catch(() => null);
  if (hit) return hit;
  const key = `${id}-${step}`;
  const running = busy.get(key);
  if (running) return running;
  let upstream: Response | null = null;
  const job = (async () => {
    const res = await load();
    if (!res.ok) {
      upstream = res;
      return null;
    }
    const original = Buffer.from(await res.arrayBuffer());
    const out = await sharp(original, { failOn: 'none' }).resize({ width: step, withoutEnlargement: true }).webp({ quality: 74, effort: 4 }).toBuffer();
    mkdirSync(join(dir, id.slice(-2)), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, out);
    await rename(tmp, file);
    return out;
  })().finally(() => busy.delete(key));
  busy.set(key, job);
  const out = await job;
  return out ?? upstream;
}

/** Keep the folder under its size: old files go first, and anything past a month. */
export function sweepCovers() {
  const files: { path: string; at: number; size: number }[] = [];
  for (const sub of readdirSync(dir)) {
    const d = join(dir, sub);
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names) {
      const p = join(d, n);
      try {
        const st = statSync(p);
        files.push({ path: p, at: st.mtimeMs, size: st.size });
      } catch {
        /* gone meanwhile */
      }
    }
  }
  files.sort((a, b) => a.at - b.at);
  let total = files.reduce((s, f) => s + f.size, 0);
  let removed = 0;
  for (const f of files) {
    if (total <= MAX_BYTES && Date.now() - f.at < MAX_AGE) break;
    rmSync(f.path, { force: true });
    total -= f.size;
    removed++;
  }
  if (removed) log.info(`covers: removed ${removed} old files, ${Math.round(total / 1024 ** 2)} MB kept`);
}

export function startCoverSweep() {
  setTimeout(() => sweepCovers(), 60_000).unref();
  setInterval(() => sweepCovers(), 6 * 3600_000).unref();
}
