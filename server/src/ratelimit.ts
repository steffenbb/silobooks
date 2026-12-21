import type { Context, Env, MiddlewareHandler } from 'hono';

export interface RateLimitOptions {
  /** Maximum requests allowed within one window per key. */
  max: number;
  /** Window duration in milliseconds. */
  windowMs: number;
  /** Cap tracked keys to bound memory under high-cardinality traffic. */
  maxEntries?: number;
  /** Background stale-entry sweep interval in milliseconds (0 disables timer). */
  pruneIntervalMs?: number;
  /** Optional clock for deterministic testing. */
  now?: () => number;
}

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterSec: number;
  resetAt: number;
}

interface Entry {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  readonly max: number;
  readonly windowMs: number;
  readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  private readonly timer?: ReturnType<typeof setInterval>;

  constructor(opts: RateLimitOptions) {
    this.max = opts.max;
    this.windowMs = opts.windowMs;
    this.maxEntries = opts.maxEntries ?? 5000;
    this.now = opts.now ?? Date.now;
    const interval = opts.pruneIntervalMs ?? Math.min(Math.max(this.windowMs, 60_000), 10 * 60_000);
    if (interval > 0) {
      this.timer = setInterval(() => this.prune(), interval);
      this.timer.unref();
    }
  }

  check(key: string): RateLimitResult {
    const t = this.now();
    const existing = this.entries.get(key);
    if (!existing || t >= existing.resetAt) {
      if (existing) this.entries.delete(key);
      if (this.entries.size >= this.maxEntries) {
        this.prune(t);
        if (this.entries.size >= this.maxEntries) {
          const oldest = this.entries.keys().next().value;
          if (oldest !== undefined) this.entries.delete(oldest);
        }
      }
      const entry: Entry = { count: 1, resetAt: t + this.windowMs };
      this.entries.set(key, entry);
      return { ok: true, remaining: Math.max(0, this.max - 1), retryAfterSec: 0, resetAt: entry.resetAt };
    }
    if (existing.count >= this.max) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - t) / 1000));
      return { ok: false, remaining: 0, retryAfterSec, resetAt: existing.resetAt };
    }
    existing.count += 1;
    return { ok: true, remaining: Math.max(0, this.max - existing.count), retryAfterSec: 0, resetAt: existing.resetAt };
  }

  prune(t = this.now()): number {
    let removed = 0;
    for (const [k, v] of this.entries) {
      if (t >= v.resetAt) {
        this.entries.delete(k);
        removed++;
      }
    }
    return removed;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

/** Extract client IP from reverse-proxy headers (X-Real-IP / first X-Forwarded-For), fallback 'local'. */
export function clientIp(c: Context): string {
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'local';
}

export function rateLimitResponse(c: Context, retryAfterSec: number) {
  c.header('Retry-After', String(retryAfterSec));
  return c.json({ error: 'rate_limited', retryAfter: retryAfterSec }, 429);
}

export function rateLimit<E extends Env = Env>(
  limiter: RateLimiter,
  keyOf: (c: Context<E>) => string,
): MiddlewareHandler<E> {
  return async (c, next) => {
    const res = limiter.check(keyOf(c));
    if (!res.ok) return rateLimitResponse(c, res.retryAfterSec);
    await next();
  };
}
