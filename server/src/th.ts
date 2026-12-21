/**
 * Requests to TrackHyggeren. The internal address (TRACKHYGGEREN_URL) is
 * tried first; when it does not answer at all (a network error, not an HTTP
 * error), the public address takes over for twelve hours, so readers' keys and
 * progress keep flowing if the private network between services breaks.
 */
import { config } from './config.ts';
import { errText, logger } from './log.ts';

const log = logger('trackhyggeren');
let publicUntil = 0;

export async function thFetch(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${config.trackhyggerenSecret}`);
  headers.set('User-Agent', config.userAgent);
  const go = (base: string) => fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(init.timeoutMs ?? 20_000) });
  const pub = config.trackhyggerenPublicUrl;
  if (pub && pub !== config.trackhyggerenUrl && Date.now() < publicUntil) return go(pub);
  try {
    return await go(config.trackhyggerenUrl);
  } catch (e) {
    if (!pub || pub === config.trackhyggerenUrl || !(e instanceof Error) || (e.name !== 'TypeError' && e.name !== 'TimeoutError')) throw e;
    log.warn(`internal address did not answer (${errText(e)}); using ${new URL(pub).host} for a while`);
    publicUntil = Date.now() + 12 * 3600_000;
    return go(pub);
  }
}
