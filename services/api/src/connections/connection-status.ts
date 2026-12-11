import type { ConnectionSpec } from '@tradew/ai-core';

/**
 * How a connection's status is decided — from observed traffic only. Pure, so
 * the rules are pinned by `connection-status.spec.ts`.
 *
 *  · `healthy`      — a timed link that delivered within its expected interval
 *  · `active`       — an on-demand link that delivered in the last 15 min
 *  · `idle`         — on-demand and quiet, or session-bound outside the session
 *  · `degraded`     — delivering, but >10 % of the last 15 min failed, or slow
 *  · `failing`      — the most recent transmission failed and none has succeeded since
 *  · `stale`        — expected now, but the last success (or data) is too old
 *  · `disabled`     — the link only exists when a switch is on, and it is off
 *  · `not-observed` — no traffic recorded at all. Never drawn as healthy.
 *
 * "Verified" in the console means exactly: the status rests on observed
 * traffic. Only `not-observed` and `disabled` are not verified.
 */
export type ConnectionStatus = 'healthy' | 'active' | 'idle' | 'degraded' | 'failing' | 'stale' | 'disabled' | 'not-observed';

export interface TrafficWindow {
  attempts: number;
  successes: number;
  failures: number;
  latencyMsSum: number;
}

export interface ConnectionEvidence {
  last15m: TrafficWindow;
  last24h: TrafficWindow & { latencyMsMax: number };
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  /** Database links: age of the newest row the writer produced. */
  dataAgeMs: number | null;
}

export interface DerivedConnection {
  status: ConnectionStatus;
  reason: string;
  verified: boolean;
  /** How long since the last successful transmission (or newest row). */
  freshnessMs: number | null;
  meanLatencyMs: number | null;
}

export const ACTIVE_WINDOW_MS = 15 * 60_000;
export const STALE_MULTIPLIER = 3;
export const STALE_FLOOR_MS = 90_000;
export const DEGRADED_FAILURE_RATIO = 0.1;
export const DEGRADED_MIN_ATTEMPTS = 3;

function ago(ms: number): string {
  if (ms < 90_000) return `${Math.round(ms / 1000)} s ago`;
  if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 48 * 3_600_000) return `${Math.round(ms / 3_600_000)} h ago`;
  return `${Math.round(ms / 86_400_000)} d ago`;
}

export function deriveConnection(
  spec: ConnectionSpec | null,
  ev: ConnectionEvidence,
  ctx: { gateOn: boolean; sessionOpen: boolean; senderForwarding: boolean | null },
  now: Date,
): DerivedConnection {
  const meanLatencyMs = ev.last15m.attempts > 0 ? Math.round(ev.last15m.latencyMsSum / ev.last15m.attempts) : ev.last24h.attempts > 0 ? Math.round(ev.last24h.latencyMsSum / ev.last24h.attempts) : null;
  const database = spec?.transport === 'database';
  const freshnessMs = database ? ev.dataAgeMs : ev.lastSuccessAt ? now.getTime() - ev.lastSuccessAt.getTime() : null;
  const base = { freshnessMs, meanLatencyMs };

  if (spec && !ctx.gateOn) {
    return { ...base, status: 'disabled', verified: false, reason: `${spec.gate?.env ?? 'Its switch'} is off, so this link is not expected to carry traffic.` };
  }

  const expectedNow = !spec?.sessionBound || ctx.sessionOpen;

  // ── database links: judged by the age of the newest row, not by calls ──
  if (database) {
    if (ev.dataAgeMs === null) return { ...base, status: 'not-observed', verified: false, reason: 'The writer has produced no rows.' };
    const max = spec?.maxFreshnessMs ?? STALE_FLOOR_MS;
    if (ev.dataAgeMs > max) {
      return expectedNow
        ? { ...base, status: 'stale', verified: true, reason: `Newest row is ${ago(ev.dataAgeMs)}; expected within ${Math.round(max / 1000)} s while the session is open.` }
        : { ...base, status: 'idle', verified: true, reason: `Market closed; newest row ${ago(ev.dataAgeMs)}.` };
    }
    return { ...base, status: 'healthy', verified: true, reason: `Newest row ${ago(ev.dataAgeMs)}.` };
  }

  const lastAt = Math.max(ev.lastSuccessAt?.getTime() ?? 0, ev.lastErrorAt?.getTime() ?? 0);
  if (!lastAt) {
    const why =
      spec?.transport === 'telemetry'
        ? 'Nothing has arrived from this sender: it is not running, or TELEMETRY_INGEST_URL is not set there.'
        : spec && spec.fromProcess !== 'api' && ctx.senderForwarding === false
          ? `No traffic reported: ${spec.fromProcess} is not forwarding telemetry, so its calls cannot be observed from here.`
          : 'No traffic has been observed on this link in the retention window.';
    return { ...base, status: 'not-observed', verified: false, reason: why };
  }

  // Most recent transmission failed, and nothing has succeeded since.
  if (ev.lastErrorAt && (!ev.lastSuccessAt || ev.lastErrorAt.getTime() > ev.lastSuccessAt.getTime())) {
    const since = ev.lastSuccessAt ? `last success ${ago(now.getTime() - ev.lastSuccessAt.getTime())}` : 'no success recorded';
    return { ...base, status: 'failing', verified: true, reason: `Last transmission failed ${ago(now.getTime() - ev.lastErrorAt.getTime())}: ${ev.lastError ?? 'error'} (${since}).`.slice(0, 400) };
  }

  const sinceSuccess = now.getTime() - (ev.lastSuccessAt as Date).getTime();
  if (spec?.expectedIntervalMs != null && expectedNow) {
    const limit = Math.max(spec.expectedIntervalMs * STALE_MULTIPLIER, STALE_FLOOR_MS);
    if (sinceSuccess > limit) {
      return { ...base, status: 'stale', verified: true, reason: `Last success ${ago(sinceSuccess)}; expected every ${Math.round(spec.expectedIntervalMs / 1000)} s.` };
    }
  }

  const w = ev.last15m;
  if (w.attempts >= DEGRADED_MIN_ATTEMPTS && w.failures / w.attempts > DEGRADED_FAILURE_RATIO) {
    return { ...base, status: 'degraded', verified: true, reason: `${w.failures} of ${w.attempts} transmissions failed in the last 15 min; last error: ${ev.lastError ?? 'unknown'}.`.slice(0, 400) };
  }
  if (spec?.latencyBudgetMs && meanLatencyMs !== null && w.attempts > 0 && meanLatencyMs > spec.latencyBudgetMs) {
    return { ...base, status: 'degraded', verified: true, reason: `Mean latency ${meanLatencyMs} ms over the last 15 min, above its ${spec.latencyBudgetMs} ms budget.` };
  }

  if (spec?.expectedIntervalMs != null && expectedNow) {
    return { ...base, status: 'healthy', verified: true, reason: `Last success ${ago(sinceSuccess)}.` };
  }
  if (sinceSuccess <= ACTIVE_WINDOW_MS) {
    return { ...base, status: 'active', verified: true, reason: `Last success ${ago(sinceSuccess)}.` };
  }
  return {
    ...base,
    status: 'idle',
    verified: true,
    reason: spec?.sessionBound && !ctx.sessionOpen ? `Market closed; last success ${ago(sinceSuccess)}.` : `On demand; last success ${ago(sinceSuccess)}.`,
  };
}
