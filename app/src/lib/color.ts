/** Pull a pleasant "mood" colour out of a cover image (same-origin, so canvas is readable). */
const cache = new Map<string, string>();

export async function moodColor(src: string): Promise<string> {
  const hit = cache.get(src);
  if (hit) return hit;
  const img = new Image();
  img.decoding = 'async';
  img.src = src;
  try {
    await img.decode();
  } catch {
    return '245 154 53';
  }
  const c = document.createElement('canvas');
  const n = 24;
  c.width = n;
  c.height = n;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '245 154 53';
  ctx.drawImage(img, 0, 0, n, n);
  const { data } = ctx.getImageData(0, 0, n, n);
  let best = { score: -1, r: 245, g: 154, b: 53 };
  const buckets = new Map<string, { r: number; g: number; b: number; count: number; sat: number }>();
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 510;
    const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
    if (l < 0.12 || l > 0.9) continue;
    const key = `${r >> 5}-${g >> 5}-${b >> 5}`;
    const e = buckets.get(key) ?? { r: 0, g: 0, b: 0, count: 0, sat: 0 };
    e.r += r; e.g += g; e.b += b; e.count += 1; e.sat += sat;
    buckets.set(key, e);
  }
  for (const e of buckets.values()) {
    const score = e.count * (0.35 + e.sat / e.count);
    if (score > best.score) best = { score, r: e.r / e.count, g: e.g / e.count, b: e.b / e.count };
  }
  // Lift dark colours so the glow is visible on the dark background.
  const lift = (v: number) => Math.round(Math.min(255, v + (255 - v) * 0.18));
  const out = `${lift(best.r)} ${lift(best.g)} ${lift(best.b)}`;
  cache.set(src, out);
  return out;
}

export function setAmbient(rgb: string) {
  document.documentElement.style.setProperty('--ambient', rgb);
}
