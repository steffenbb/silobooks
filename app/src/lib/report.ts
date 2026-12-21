/**
 * Tell the server what went wrong on the device (logged there), so a problem someone
 * hits can be traced without asking them. At most a handful per visit.
 */
let sent = 0;
export function report(event: string, detail: string, extra: Record<string, unknown> = {}) {
  if (sent++ >= 8 || import.meta.env.DEV) return;
  void fetch('/api/diag', {
    method: 'POST',
    credentials: 'same-origin',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, detail: detail.slice(0, 300), path: location.pathname, ua: navigator.userAgent, ...extra }),
  }).catch(() => {});
}

const text = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message} ${(e.stack ?? '').split('\n')[1]?.trim() ?? ''}` : String(e));

export function reportError(e: unknown, where = 'error') {
  report(where, text(e));
}

if (typeof window !== 'undefined') {
  addEventListener('error', (e) => {
    // Resource load errors (an image, a font) are not crashes.
    if (e.error) reportError(e.error);
  });
  addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { name?: string; status?: number } | undefined;
    if (r?.name === 'AbortError' || r?.name === 'TimeoutError' || (r?.status && r.status < 500)) return; // expected
    reportError(e.reason, 'rejection');
  });
}
