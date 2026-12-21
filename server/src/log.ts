type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const min = order[(process.env.LOG_LEVEL?.toLowerCase() as Level) || 'info'] ?? 20;

function emit(level: Level, scope: string, msg: string, extra?: unknown) {
  if (order[level] < min) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  if (extra === undefined) out(line);
  else out(line, extra instanceof Error ? errText(extra) : extra);
}

/** An error's message with what lies under it ("fetch failed" says nothing; its cause says which host and why). */
export function errText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  type Net = { code?: string; message?: string; hostname?: string; address?: string; port?: number; errors?: Net[] };
  const c = (e as Error & { cause?: unknown }).cause as Net | undefined;
  if (!c) return e.message;
  const at = (n: Net) => n.hostname ?? (n.address ? `${n.address}${n.port ? `:${n.port}` : ''}` : '');
  const where = at(c) || (c.errors ?? []).map(at).filter(Boolean).join(', ');
  return `${e.message} (${[c.code, c.message, where].filter(Boolean).join(' – ')})`;
}

export function logger(scope: string) {
  return {
    debug: (m: string, e?: unknown) => emit('debug', scope, m, e),
    info: (m: string, e?: unknown) => emit('info', scope, m, e),
    warn: (m: string, e?: unknown) => emit('warn', scope, m, e),
    error: (m: string, e?: unknown) => emit('error', scope, m, e),
  };
}
