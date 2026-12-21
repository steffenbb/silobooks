/**
 * Requests to SiloTrack. The internal address (SILOTRACK_URL) is
 * tried first; when it does not answer at all (a network error, not an HTTP
 * error), the public address takes over for twelve hours, so readers' keys and
 * progress keep flowing if the private network between services breaks.
 */
import { config } from './config.ts';
import { errText, logger } from './log.ts';

const log = logger('silotrack');
let publicUntil = 0;

export async function thFetch(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${config.silotrackSecret}`);
  headers.set('User-Agent', config.userAgent);
  const go = (base: string) => fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(init.timeoutMs ?? 20_000) });
  const pub = config.silotrackPublicUrl;
  if (pub && pub !== config.silotrackUrl && Date.now() < publicUntil) return go(pub);
  try {
    return await go(config.silotrackUrl);
  } catch (e) {
    if (!pub || pub === config.silotrackUrl || !(e instanceof Error) || (e.name !== 'TypeError' && e.name !== 'TimeoutError')) throw e;
    log.warn(`internal address did not answer (${errText(e)}); using ${new URL(pub).host} for a while`);
    publicUntil = Date.now() + 12 * 3600_000;
    return go(pub);
  }
}
