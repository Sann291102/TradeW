import { PROCESSES, type ProcessId } from '../registry/catalog';
import { connectionById, httpConnectionFor } from '../registry/connections';
import { recordEdge } from './edges';
import { TELEMETRY_INGEST_PATH } from './forwarder';

/**
 * Observe every HTTP call this process makes to another TradeW process.
 *
 * Wraps `globalThis.fetch` once. A call whose destination is not a TradeW
 * process (Stripe, an LLM provider, NSE) passes through untouched and
 * unrecorded. A call to a TradeW process is timed and recorded against the
 * connection it belongs to — or, when it matches none, against
 * `<from>-><to>:unlisted`, so an undocumented dependency is visible.
 *
 * Success means the other side ANSWERED usefully: any status below 500,
 * except 401/403/407/408/429, which mean the link itself is not working
 * (wrong token, throttled, timed out at a proxy), and except a 404 on a fixed
 * endpoint, which means something other than the expected service is
 * listening. A 404 on a lookup endpoint (`notFoundIsAnswer`) is a working
 * connection carrying a negative answer.
 *
 * Not recorded here: health probes (the service probe records those as
 * process heartbeats) and telemetry forwarding (recorded by the receiver).
 */
const LINK_FAILURE_STATUSES = new Set([401, 403, 407, 408, 429]);

/**
 * Names the calling process on every TradeW-bound request, so the receiver can
 * account for who it served (the live-feed bridge's per-consumer distribution
 * counters). Same value as `CALLER_HEADER` in @tradew/market-data.
 */
export const TRADEW_CALLER_HEADER = 'x-tradew-caller';

function withCaller(self: string, input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): [Parameters<typeof fetch>[0], Parameters<typeof fetch>[1]] {
  try {
    if (typeof Request !== 'undefined' && input instanceof Request) {
      if (input.headers.has(TRADEW_CALLER_HEADER)) return [input, init];
      const headers = new Headers(input.headers);
      headers.set(TRADEW_CALLER_HEADER, self);
      return [new Request(input, { headers }), init];
    }
    const headers = new Headers(init?.headers);
    if (!headers.has(TRADEW_CALLER_HEADER)) headers.set(TRADEW_CALLER_HEADER, self);
    return [input, { ...init, headers }];
  } catch {
    return [input, init];
  }
}

/** Every URL env var a process is reached through, across all callers. */
const URL_ENVS: Partial<Record<ProcessId, string[]>> = {
  sentinel: ['SENTINEL_SERVICE_URL', 'SENTINEL_URL'],
  'sentinel-py': ['SENTINEL_PY_SERVICE_URL'],
  'tradew-ai': ['TRADEW_AI_SERVICE_URL'],
  'live-feed': ['DHAN_LIVE_URL', 'SENTINEL_LIVE_FEED_URL'],
  api: ['TELEMETRY_INGEST_URL', 'SENTINEL_PY_API_URL', 'API_URL'],
  'market-data-ingestor': ['MARKET_DATA_URL'],
  'company-data': ['COMPANY_DATA_URL'],
};

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

interface Target {
  process: ProcessId;
  origin: string | null;
  basePath: string;
  loopbackPort: string | null;
}

function targets(self: ProcessId, env: NodeJS.ProcessEnv): Target[] {
  const out: Target[] = [];
  for (const p of PROCESSES) {
    if (p.id === self || p.id === 'postgres' || p.id === 'web' || p.id === 'admin') continue;
    for (const name of URL_ENVS[p.id] ?? []) {
      const raw = (env[name] ?? '').trim();
      if (!raw) continue;
      try {
        const u = new URL(raw);
        out.push({ process: p.id, origin: u.origin, basePath: u.pathname.replace(/\/$/, ''), loopbackPort: null });
      } catch {
        /* an unparsable URL is the caller's problem, not ours */
      }
    }
    const port = (p.portEnv ? env[p.portEnv] : undefined) ?? (p.defaultPort ? String(p.defaultPort) : null);
    if (port) out.push({ process: p.id, origin: null, basePath: '', loopbackPort: port });
  }
  return out;
}

export function resolveDestination(url: URL, list: Target[]): { process: ProcessId; path: string } | null {
  // Configured URLs first (exact origin), then loopback on a known port.
  for (const t of list) {
    if (t.origin && url.origin === t.origin && (t.basePath === '' || url.pathname.startsWith(t.basePath))) {
      return { process: t.process, path: url.pathname.slice(t.basePath.length) || '/' };
    }
  }
  if (LOOPBACK.has(url.hostname)) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const t = list.find((x) => x.loopbackPort === port);
    if (t) return { process: t.process, path: url.pathname || '/' };
  }
  return null;
}

let installed: { restore: () => void } | null = null;

export function installFetchObserver(self: ProcessId, env: NodeJS.ProcessEnv = process.env): () => void {
  if (installed) return installed.restore;
  const original = globalThis.fetch;
  if (typeof original !== 'function') return () => undefined;
  const list = targets(self, env);

  const observed: typeof fetch = async (input, init) => {
    let url: URL | null = null;
    try {
      url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    } catch {
      url = null;
    }
    const dest = url ? resolveDestination(url, list) : null;
    if (!dest || dest.path === '/health' || dest.path.startsWith(TELEMETRY_INGEST_PATH)) return original(input, init);

    const edgeId = httpConnectionFor(self, dest.process, dest.path);
    const startedAt = Date.now();
    const [callInput, callInit] = withCaller(self, input, init);
    try {
      const res = await original(callInput, callInit);
      const failed =
        res.status >= 500 ||
        LINK_FAILURE_STATUSES.has(res.status) ||
        // A missing ROUTE is the wrong service on the port; a missing RESOURCE
        // on a lookup endpoint is an answer.
        (res.status === 404 && !connectionById(edgeId)?.notFoundIsAnswer);
      recordEdge(edgeId, {
        ok: !failed,
        latencyMs: Date.now() - startedAt,
        error: failed ? `HTTP ${res.status} on ${dest.path.slice(0, 80)}` : undefined,
      });
      return res;
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timed out / aborted' : e?.cause?.code ?? e?.message ?? String(err);
      recordEdge(edgeId, { ok: false, latencyMs: Date.now() - startedAt, error: `${reason} on ${dest.path.slice(0, 80)}` });
      throw err;
    }
  };

  globalThis.fetch = observed;
  installed = {
    restore: () => {
      if (globalThis.fetch === observed) globalThis.fetch = original;
      installed = null;
    },
  };
  return installed.restore;
}
