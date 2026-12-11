import { getTelemetrySink } from './bus';
import type { ConnectionEdgeEvent } from './interfaces';

/**
 * Per-connection traffic, aggregated into one-minute windows in memory and
 * handed to the telemetry sink as DELTAS every few seconds (the receiver adds
 * them up). One call per transmission; never a timer that fabricates traffic.
 *
 * With no sink installed, nothing accumulates: a process that cannot report
 * must not slowly fill its heap with what it could not report.
 */
export interface EdgeOutcome {
  ok: boolean;
  latencyMs?: number;
  error?: string;
  /** Age of the newest payload carried, when the caller knows it. */
  freshnessMs?: number;
  observedFrom?: 'out' | 'in';
  at?: number;
}

const WINDOW_MS = 60_000;
const FLUSH_MS = 5_000;
const MAX_OPEN_WINDOWS = 1_000;
const MAX_SAMPLES = 50;

interface Window {
  edgeId: string;
  windowStart: number;
  observedFrom: 'out' | 'in';
  attempts: number;
  successes: number;
  failures: number;
  latencyMsSum: number;
  latencyMsMax: number;
  latencySamples: number[];
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  freshnessMs: number | null;
}

const open = new Map<string, Window>();
let timer: NodeJS.Timeout | null = null;

export function recordEdge(edgeId: string, outcome: EdgeOutcome): void {
  try {
    if (!getTelemetrySink()?.edge) return;
    const at = outcome.at ?? Date.now();
    const observedFrom = outcome.observedFrom ?? 'out';
    const windowStart = at - (at % WINDOW_MS);
    const key = `${edgeId}|${observedFrom}|${windowStart}`;
    let w = open.get(key);
    if (!w) {
      if (open.size >= MAX_OPEN_WINDOWS) return;
      w = {
        edgeId,
        windowStart,
        observedFrom,
        attempts: 0,
        successes: 0,
        failures: 0,
        latencyMsSum: 0,
        latencyMsMax: 0,
        latencySamples: [],
        lastSuccessAt: null,
        lastErrorAt: null,
        lastError: null,
        freshnessMs: null,
      };
      open.set(key, w);
    }
    w.attempts++;
    if (outcome.ok) {
      w.successes++;
      w.lastSuccessAt = Math.max(w.lastSuccessAt ?? 0, at);
    } else {
      w.failures++;
      w.lastErrorAt = Math.max(w.lastErrorAt ?? 0, at);
      w.lastError = (outcome.error ?? 'failed').slice(0, 300);
    }
    if (typeof outcome.latencyMs === 'number' && Number.isFinite(outcome.latencyMs)) {
      const ms = Math.max(0, Math.round(outcome.latencyMs));
      w.latencyMsSum += ms;
      w.latencyMsMax = Math.max(w.latencyMsMax, ms);
      if (w.latencySamples.length < MAX_SAMPLES) w.latencySamples.push(ms);
    }
    if (typeof outcome.freshnessMs === 'number' && Number.isFinite(outcome.freshnessMs)) {
      w.freshnessMs = w.freshnessMs === null ? outcome.freshnessMs : Math.min(w.freshnessMs, outcome.freshnessMs);
    }
    ensureTimer();
  } catch {
    /* telemetry never breaks the caller */
  }
}

/**
 * Measure one in-process hand-off: `fn` returning is a successful
 * transmission, `fn` throwing is a failed one. The result or error passes
 * through untouched.
 */
export async function withEdge<T>(
  edgeId: string,
  fn: () => Promise<T>,
  options: {
    /**
     * Whether a thrown error means the LINK failed. Default: every error does.
     * A service that answers "no" by throwing (an order rejected for margin)
     * passes a classifier, so a refusal is a working link carrying a refusal.
     */
    isLinkFailure?: (err: unknown) => boolean;
  } = {},
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await fn();
    recordEdge(edgeId, { ok: true, latencyMs: Date.now() - startedAt });
    return result;
  } catch (err) {
    const linkFailed = options.isLinkFailure ? safeClassify(options.isLinkFailure, err) : true;
    recordEdge(edgeId, {
      ok: !linkFailed,
      latencyMs: Date.now() - startedAt,
      error: linkFailed ? (err instanceof Error ? err.message : String(err)) : undefined,
    });
    throw err;
  }
}

function safeClassify(fn: (err: unknown) => boolean, err: unknown): boolean {
  try {
    return fn(err);
  } catch {
    return true;
  }
}

/** Hand every open window's delta to the sink and reset it. Exposed for tests and shutdown. */
export function flushEdges(): void {
  const sink = getTelemetrySink();
  const windows = [...open.values()];
  open.clear();
  if (!sink?.edge) return;
  for (const w of windows) {
    if (w.attempts === 0) continue;
    try {
      const event: ConnectionEdgeEvent = { ...w, latencySamples: [...w.latencySamples] };
      sink.edge(event);
    } catch {
      /* never breaks the caller */
    }
  }
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(flushEdges, FLUSH_MS);
  timer.unref?.();
}

/** Stop the flush timer (tests, shutdown). Pending windows are flushed first. */
export function stopEdgeFlushing(): void {
  flushEdges();
  if (timer) clearInterval(timer);
  timer = null;
}
