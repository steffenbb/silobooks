import type { MiddlewareHandler } from 'hono';

export const APP_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; frame-src 'self' blob:; connect-src 'self' blob:; worker-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

/** Multi-label public suffixes where sharing the suffix does not imply same-site ownership. */
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'net.au',
  'co.nz',
  'co.jp',
  'com.br',
  'co.za',
  'fly.dev',
  'onrender.com',
  'vercel.app',
  'netlify.app',
  'github.io',
  'pages.dev',
  'workers.dev',
  'herokuapp.com',
  'railway.app',
  'up.railway.app',
  'duckdns.org',
  'ts.net',
]);

const PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
]);

const PUSH_SUFFIX_HOSTS = [
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
];

export function isLocalOrIpHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return (
    !h ||
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) ||
    h.startsWith('[') ||
    h.includes(':')
  );
}

/** Return the registrable site (eTLD+1) for a hostname, handling common multi-label public suffixes. */
function registrableDomain(raw: string): string | null {
  const h = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!h || isLocalOrIpHost(h) || /^\d+(?:\.\d+)*$/.test(h)) return null;
  const parts = h.split('.');
  if (parts.length < 2 || parts.some((p) => !p)) return null;
  if (parts.length >= 3) {
    const last3 = parts.slice(-3).join('.');
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(last3)) {
      return parts.length >= 4 ? parts.slice(-4).join('.') : null;
    }
  }
  const last2 = parts.slice(-2).join('.');
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(last2)) {
    return parts.length >= 3 ? parts.slice(-3).join('.') : null;
  }
  return last2;
}

/**
 * True when both hosts share the same registrable domain (e.g. app.example.com / api.example.com),
 * while refusing shared multi-label public suffixes (e.g. a.fly.dev vs b.fly.dev, a.co.uk vs b.co.uk).
 */
export function sameSite(a: string, b: string): boolean {
  const ra = registrableDomain(a);
  const rb = registrableDomain(b);
  return ra !== null && ra === rb;
}

function matchesAllowedPushHost(host: string, extraAllowedRaw?: string): boolean {
  if (PUSH_EXACT_HOSTS.has(host)) return true;
  for (const suffix of PUSH_SUFFIX_HOSTS) {
    if (host.endsWith(suffix) && host.length > suffix.length) return true;
  }
  const extra = (extraAllowedRaw ?? process.env.PUSH_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\.+$/, ''))
    .filter(Boolean);
  for (const rule of extra) {
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1); // '.example.com'
      if (suffix.slice(1).includes('.') && host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (rule.startsWith('.')) {
      if (rule.slice(1).includes('.') && host.endsWith(rule) && host.length > rule.length) return true;
    } else if (rule.includes('.') && host === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Validate Web Push subscription endpoints against HTTPS, port 443, non-local/non-IP hosts,
 * and known Web Push vendor domains (plus optional comma-separated PUSH_ALLOWED_HOSTS).
 */
export function isSafePushEndpoint(raw: string, extraAllowedRaw?: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (u.port && u.port !== '443') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (isLocalOrIpHost(host)) return false;
    return matchesAllowedPushHost(host, extraAllowedRaw);
  } catch {
    return false;
  }
}

export function sanitizeProxyHeaders(out: Headers): void {
  const ct = (out.get('content-type') ?? '').toLowerCase();
  if (/(?:text\/html|image\/svg|xhtml|text\/xml|application\/xml|javascript)/.test(ct)) {
    out.set('content-type', 'application/octet-stream');
    out.set('content-disposition', 'attachment');
  }
  out.set('content-security-policy', "default-src 'none'; sandbox");
}

/** App-wide security headers (preserves stricter CSP already set by proxied/sandboxed routes). */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    if (!c.req.path.startsWith('/api/')) c.header('X-Frame-Options', 'DENY');
    if (!c.res.headers.has('content-security-policy')) {
      c.header('Content-Security-Policy', APP_CSP);
    }
    const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (proto === 'https' || c.req.url.startsWith('https:')) {
      c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  };
}
