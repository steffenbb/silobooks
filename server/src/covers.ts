/**
 * Covers, resized and kept on disk.
 *
 * Silo sends every audiobook cover whole (a 500 px JPEG of ~250 KB, whatever
 * width is asked for), and e-book posters sit behind short-lived signed URLs.
 * A home screen shows a hundred covers, so each is fetched once, scaled to the
 * width asked for (in a few steps) as WebP, and served from disk after that.
 */
import { mkdirSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { config } from './config.ts';
import { logger } from './log.ts';

const log = logger('covers');
const dir = join(config.dataDir, 'covers');
mkdirSync(dir, { recursive: true });

const WIDTHS = [160, 320, 480, 800];
export const MASTER_WIDTH = WIDTHS[WIDTHS.length - 1]!;
/** The smallest step at least as wide as asked. */
export const stepFor = (w: number) => WIDTHS.find((x) => x >= w) ?? MASTER_WIDTH;

const MAX_BYTES = 3 * 1024 ** 3;
const MAX_AGE = 30 * 86400_000; // e-book covers can change; audiobook covers rarely do

const busy = new Map<string, Promise<Buffer | null>>();
const busyMaster = new Map<string, Promise<Buffer | Response | null>>();
let tmpSeq = 0;

async function writeAtomic(file: string, buf: Buffer) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
  await writeFile(tmp, buf);
  await rename(tmp, file);
}

async function encodeWebp(input: Buffer, width: number): Promise<Buffer> {
  return sharp(input, { failOn: 'none' }).resize({ width, withoutEnlargement: true }).webp({ quality: 74, effort: 4 }).toBuffer();
}

/**
 * The cover of `id` at width `w` as WebP, from disk or made now from `load`
 * (the original image, or null when there is none).
 *
 * When a smaller width misses disk cache, resizes locally from the 800px master
 * if it is already on disk. On a fresh upstream fetch, saves the 800px master
 * too so subsequent widths resize locally without hitting Silo.
 */
export async function cover(
  id: string,
  w: number,
  load: () => Promise<Response>,
  beforeFetch?: () => Response | null,
): Promise<Buffer | null | Response> {
  const step = stepFor(w);
  const sub = join(dir, id.slice(-2));
  const file = join(sub, `${id}-${step}.webp`);
  const hit = await readFile(file).catch(() => null);
  if (hit) return hit;

  const key = `${id}-${step}`;
  const running = busy.get(key);
  if (running) return running;

  const masterFile = join(sub, `${id}-${MASTER_WIDTH}.webp`);
  if (step < MASTER_WIDTH) {
    const masterHit = await readFile(masterFile).catch(() => null);
    if (masterHit) {
      const resizeJob = (async () => {
        const out = await encodeWebp(masterHit, step);
        await writeAtomic(file, out);
        return out;
      })().finally(() => busy.delete(key));
      busy.set(key, resizeJob);
      return resizeJob;
    }
  }

  let masterPromise = busyMaster.get(id);
  if (!masterPromise) {
    const blocked = beforeFetch?.();
    if (blocked) return blocked;
    masterPromise = (async (): Promise<Buffer | Response | null> => {
      const res = await load();
      if (!res.ok) return res;
      const original = Buffer.from(await res.arrayBuffer());
      const master = await encodeWebp(original, MASTER_WIDTH);
      await writeAtomic(masterFile, master);
      return master;
    })().finally(() => busyMaster.delete(id));
    busyMaster.set(id, masterPromise);
  }

  let upstream: Response | null = null;
  const job = (async () => {
    const master = await masterPromise!;
    if (master instanceof Response) {
      upstream = master;
      return null;
    }
    if (!master) return null;
    if (step === MASTER_WIDTH) return master;
    const out = await encodeWebp(master, step);
    await writeAtomic(file, out);
    return out;
  })().finally(() => busy.delete(key));
  busy.set(key, job);
  const out = await job;
  return out ?? upstream;
}

const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

/** Keep the folder under its size: old files go first, and anything past a month. */
export async function sweepCovers() {
  const files: { path: string; at: number; size: number }[] = [];
  const subs = await readdir(dir).catch(() => [] as string[]);
  for (const sub of subs) {
    const d = join(dir, sub);
    const names = await readdir(d).catch(() => null);
    if (!names) continue;
    for (let i = 0; i < names.length; i += 64) {
      const batch = names.slice(i, i + 64);
      const stats = await Promise.all(
        batch.map(async (n) => {
          const p = join(d, n);
          const st = await stat(p).catch(() => null);
          return st ? { path: p, at: st.mtimeMs, size: st.size } : null;
        }),
      );
      for (const item of stats) if (item) files.push(item);
      await yieldLoop();
    }
  }
  files.sort((a, b) => a.at - b.at);
  let total = files.reduce((s, f) => s + f.size, 0);
  let removed = 0;
  const now = Date.now();
  const toDelete: string[] = [];
  for (const f of files) {
    if (total <= MAX_BYTES && now - f.at < MAX_AGE) break;
    toDelete.push(f.path);
    total -= f.size;
    removed++;
  }
  for (let i = 0; i < toDelete.length; i += 64) {
    await Promise.all(toDelete.slice(i, i + 64).map((p) => rm(p, { force: true }).catch(() => {})));
    await yieldLoop();
  }
  if (removed) log.info(`covers: removed ${removed} old files, ${Math.round(total / 1024 ** 2)} MB kept`);
}

export function startCoverSweep() {
  setTimeout(() => void sweepCovers(), 60_000).unref();
  setInterval(() => void sweepCovers(), 6 * 3600_000).unref();
}
