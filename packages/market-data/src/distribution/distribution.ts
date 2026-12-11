/**
 * Live market-data DISTRIBUTION, measured at the source: who the live-feed
 * bridge served, which routes, how fast, and how often it failed them; plus
 * the bridge's own health verdict from its feed state and tick freshness.
 *
 * The consumer is named by the `x-tradew-caller` header, which every TradeW
 * process's fetch observer adds to its calls (see
 * packages/ai-core/src/telemetry/observe-fetch.ts) and sentinel-py adds to its
 * own. A browser (an Origin header, through the web app's /feed proxy) is
 * `web`; anything else is `unknown` — counted, never guessed.
 *
 * Pure and dependency-free so the bridge can use it and the API suite can test
 * it.
 */

export const CALLER_HEADER = 'x-tradew-caller';

const KNOWN_ROUTES = [
  '/quotes',
  '/candles/option',
  '/candles',
  '/optionchain/expirylist',
  '/optionchain',
  '/instrument/option',
  '/instrument',
  '/companyinfo',
  '/stream',
  '/status',
  '/health',
] as const;

export function routeOf(pathname: string): string {
  for (const r of KNOWN_ROUTES) if (pathname === r || pathname.startsWith(`${r}/`)) return r;
  return 'other';
}

export function consumerOf(headers: Record<string, string | string[] | undefined>): string {
  const raw = headers[CALLER_HEADER];
  const named = Array.isArray(raw) ? raw[0] : raw;
  if (typeof named === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(named)) return named;
  if (headers.origin || headers.referer) return 'web';
  return 'unknown';
}

interface RouteStats {
  requests: number;
  failures: number;
  latencyMsSum: number;
  latencyMsMax: number;
  lastServedAt: number | null;
  lastFailureAt: number | null;
  lastFailureStatus: number | null;
}

export interface ConsumerSnapshot {
  consumer: string;
  requests: number;
  failures: number;
  lastServedAt: string | null;
  routes: Array<{
    route: string;
    requests: number;
    failures: number;
    meanLatencyMs: number | null;
    maxLatencyMs: number;
    lastServedAt: string | null;
    lastFailureAt: string | null;
    lastFailureStatus: number | null;
  }>;
}

const MAX_CONSUMERS = 50;

/** Counters since the bridge started. In memory: the bridge is a singleton and a restart is itself an event. */
export class DistributionStats {
  readonly since = Date.now();
  private readonly byConsumer = new Map<string, Map<string, RouteStats>>();

  /** One served request. `status` ≥ 500 (or 0 for a dropped connection) is a failure to serve. */
  record(consumer: string, route: string, status: number, latencyMs: number, at = Date.now()): void {
    let routes = this.byConsumer.get(consumer);
    if (!routes) {
      if (this.byConsumer.size >= MAX_CONSUMERS) return;
      routes = new Map();
      this.byConsumer.set(consumer, routes);
    }
    let s = routes.get(route);
    if (!s) {
      s = { requests: 0, failures: 0, latencyMsSum: 0, latencyMsMax: 0, lastServedAt: null, lastFailureAt: null, lastFailureStatus: null };
      routes.set(route, s);
    }
    s.requests++;
    const ms = Math.max(0, Math.round(latencyMs));
    s.latencyMsSum += ms;
    s.latencyMsMax = Math.max(s.latencyMsMax, ms);
    if (status >= 500 || status === 0) {
      s.failures++;
      s.lastFailureAt = at;
      s.lastFailureStatus = status;
    } else {
      s.lastServedAt = at;
    }
  }

  snapshot(): ConsumerSnapshot[] {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return [...this.byConsumer.entries()]
      .map(([consumer, routes]) => {
        const list = [...routes.entries()].map(([route, s]) => ({
          route,
          requests: s.requests,
          failures: s.failures,
          meanLatencyMs: s.requests ? Math.round(s.latencyMsSum / s.requests) : null,
          maxLatencyMs: s.latencyMsMax,
          lastServedAt: iso(s.lastServedAt),
          lastFailureAt: iso(s.lastFailureAt),
          lastFailureStatus: s.lastFailureStatus,
        }));
        const last = Math.max(0, ...[...routes.values()].map((s) => s.lastServedAt ?? 0));
        return {
          consumer,
          requests: list.reduce((n, r) => n + r.requests, 0),
          failures: list.reduce((n, r) => n + r.failures, 0),
          lastServedAt: last ? new Date(last).toISOString() : null,
          routes: list.sort((a, b) => b.requests - a.requests),
        };
      })
      .sort((a, b) => b.requests - a.requests);
  }
}

/** Ticks seen by the bridge: when the last arrived and how many in the trailing minute. */
export class TickClock {
  private last: number | null = null;
  private readonly buckets = new Map<number, number>();

  tick(at = Date.now()): void {
    this.last = at;
    const second = Math.floor(at / 1000);
    this.buckets.set(second, (this.buckets.get(second) ?? 0) + 1);
    if (this.buckets.size > 120) {
      for (const k of this.buckets.keys()) if (k < second - 60) this.buckets.delete(k);
    }
  }

  lastAt(): number | null {
    return this.last;
  }

  perMinute(at = Date.now()): number {
    const floor = Math.floor(at / 1000) - 60;
    let n = 0;
    for (const [k, v] of this.buckets) if (k > floor) n += v;
    return n;
  }
}

export interface BridgeHealthInput {
  marketOpen: boolean;
  feedStatus: string;
  feedReason?: string;
  lastTickAgeMs: number | null;
  credentialHealthy: boolean;
  credentialFault?: string | null;
}

/** Ticks older than this during an open session mean the feed is not delivering. */
export const TICK_STALE_MS = 60_000;

/**
 * The bridge's verdict on itself. ALWAYS answered with HTTP 200 while the
 * process is alive — the verdict is in the body — so a closed market or a
 * dead token never makes a container orchestrator restart-loop a process
 * that is doing the right thing by waiting.
 */
export function bridgeHealth(i: BridgeHealthInput): { status: 'ok' | 'degraded'; reason: string | null } {
  const reasons: string[] = [];
  if (!i.credentialHealthy) reasons.push(`Dhan credential unhealthy${i.credentialFault ? `: ${i.credentialFault}` : ''}`);
  if (i.marketOpen) {
    if (i.feedStatus !== 'connected') reasons.push(`feed ${i.feedStatus}${i.feedReason ? `: ${i.feedReason}` : ''} during an open session`);
    if (i.lastTickAgeMs === null) reasons.push('no tick received yet during an open session');
    else if (i.lastTickAgeMs > TICK_STALE_MS) reasons.push(`last tick ${Math.round(i.lastTickAgeMs / 1000)} s ago during an open session`);
  }
  return { status: reasons.length ? 'degraded' : 'ok', reason: reasons.length ? reasons.join('; ') : null };
}
