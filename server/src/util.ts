export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Sleep for `ms`, rejecting early if `signal` aborts. */
export function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Parse an HTTP Retry-After header (delta-seconds or HTTP-date), clamped to [minSec, maxSec]. */
export function parseRetryAfterMs(header: string | null | undefined, defaultSec = 60, minSec = 5, maxSec = 300): number {
  let sec = defaultSec;
  if (header) {
    const trimmed = header.trim();
    const num = Number(trimmed);
    if (trimmed !== '' && Number.isFinite(num)) {
      sec = num;
    } else {
      const at = Date.parse(trimmed);
      if (Number.isFinite(at)) sec = (at - Date.now()) / 1000;
    }
  }
  return Math.round(Math.max(minSec, Math.min(maxSec, sec)) * 1000);
}

/** Simple serial rate limiter: at most one task every `intervalMs`. */
export class Pacer {
  private next = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private intervalMs: number;
  constructor(intervalMs: number) {
    this.intervalMs = intervalMs;
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(async () => {
      const wait = this.next - Date.now();
      if (wait > 0) await sleep(wait);
      this.next = Date.now() + this.intervalMs;
      return fn();
    });
    this.chain = p.catch(() => undefined);
    return p;
  }
}

/** Token bucket allowing short bursts: `rate` per second, `burst` capacity. */
export class TokenBucket {
  private tokens: number;
  private last = Date.now();
  private rate: number;
  private burst: number;
  constructor(rate: number, burst: number) {
    this.rate = rate;
    this.burst = burst;
    this.tokens = burst;
  }
  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - this.tokens) / this.rate) * 1000));
    }
  }
}

/** Lowercase, strip accents, punctuation and filler for fuzzy title/author comparison. */
export function normalize(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\b(unabridged|abridged|a novel|uforkortet)\b/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9æøå]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Title without subtitle ("Foo: Bar" / "Foo - Bar" -> "Foo"). */
export function mainTitle(t: string): string {
  return t.split(/:\s| - /)[0]!.trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Similarity 0..1 between two strings after normalising. */
export function similarity(a: string, b: string): number {
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  // token containment helps "The X" vs "X: A Y novel"
  const tx = new Set(x.split(' '));
  const ty = new Set(y.split(' '));
  const inter = [...tx].filter((t) => ty.has(t)).length;
  const tokenScore = inter / Math.max(tx.size, ty.size);
  const lev = 1 - levenshtein(x, y) / Math.max(x.length, y.length);
  return Math.max(tokenScore, lev);
}

export function nowMs() {
  return Date.now();
}

/** Hour in Danish local time. */
export function danishHour(d = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Europe/Copenhagen' }).format(d));
}
