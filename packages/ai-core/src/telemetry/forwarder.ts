import { randomUUID } from 'node:crypto';
import type {
  AgentActivityEvent,
  AgentRunEndEvent,
  AgentRunStartEvent,
  AiCallEvent,
  ComponentHeartbeatEvent,
  ConnectionEdgeEvent,
  TelemetrySink,
} from './interfaces';

/**
 * A telemetry sink for a process that has no database of its own to write to:
 * `services/sentinel`, `services/tradew-ai`. It buffers events in memory and
 * posts them in batches to the API's `POST /internal/telemetry/ingest`, which
 * hands them to the same `TelemetryService` the API's own agents write through.
 *
 * Until this existed, those processes installed no sink at all, so every run,
 * transition and LLM call their agents emitted was dropped on the floor — and
 * the admin portal drew them as idle, which was never a measurement.
 *
 * ## The rules it keeps, in priority order
 *
 *  1. **It never throws and never blocks the caller.** Every sink method only
 *     pushes onto an array. The network happens on a timer.
 *  2. **It never grows without bound.** Each buffer is capped; under an outage
 *     the OLDEST events go first and are counted, so the operator sees that
 *     telemetry was lost rather than a quiet gap that looks like inactivity.
 *  3. **It has no default destination.** A missing `TELEMETRY_INGEST_URL`
 *     means no forwarding at all. A default of `localhost:4000` would let a
 *     test or a second checkout silently write into whatever API happens to be
 *     on that port — which, on a developer machine, is the real one.
 */
export interface ForwardingSinkOptions {
  /** Base URL of the API, e.g. `http://127.0.0.1:4000`. The path is appended. */
  url: string;
  /** Shared service token, sent as `x-service-token`. */
  token: string;
  /** The sending process, e.g. `sentinel`. The API checks the token may claim it. */
  source: string;
  instanceId?: string;
  flushMs?: number;
  maxBuffer?: number;
  timeoutMs?: number;
  /**
   * Most events one POST carries. The API's JSON body limit is Nest's default
   * 100 kB; an uncapped backlog after an outage would exceed it on every retry
   * and never drain. The remainder goes on the next tick.
   */
  maxPerBatch?: number;
  fetchImpl?: typeof fetch;
  /** Called with a one-line message when a flush fails. Defaults to silence. */
  onError?: (message: string) => void;
}

export interface ForwardingSinkStats {
  source: string;
  instanceId: string;
  sentBatches: number;
  failedBatches: number;
  dropped: number;
  pending: number;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
}

export interface ForwardingSink extends TelemetrySink {
  heartbeat(event: ComponentHeartbeatEvent): void;
  edge(event: ConnectionEdgeEvent): void;
  flush(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
  stats(): ForwardingSinkStats;
}

/** The ingest route. Kept here so the client and the controller cannot drift. */
export const TELEMETRY_INGEST_PATH = '/internal/telemetry/ingest';

/** What travels over the wire. One batch, every kind of event. */
export interface TelemetryBatch {
  source: string;
  instanceId: string;
  sentAt: number;
  /** Events this sender had to discard since its previous successful batch. */
  dropped: number;
  aiCalls: AiCallEvent[];
  activity: AgentActivityEvent[];
  runStarts: AgentRunStartEvent[];
  runEnds: AgentRunEndEvent[];
  heartbeats: ComponentHeartbeatEvent[];
  edges: ConnectionEdgeEvent[];
}

type BufferKey = 'aiCalls' | 'activity' | 'runStarts' | 'runEnds' | 'heartbeats' | 'edges';

export function createForwardingSink(options: ForwardingSinkOptions): ForwardingSink {
  const instanceId = options.instanceId ?? `${options.source}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const flushMs = options.flushMs ?? 2_000;
  const maxBuffer = options.maxBuffer ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const maxPerBatch = options.maxPerBatch ?? 250;
  const doFetch = options.fetchImpl ?? fetch;
  const endpoint = options.url.replace(/\/$/, '') + TELEMETRY_INGEST_PATH;

  const buffers: Record<BufferKey, unknown[]> = {
    aiCalls: [],
    activity: [],
    runStarts: [],
    runEnds: [],
    heartbeats: [],
    edges: [],
  };
  let dropped = 0;
  let timer: NodeJS.Timeout | null = null;
  let flushing = false;
  const stats: Omit<ForwardingSinkStats, 'pending' | 'dropped'> = {
    source: options.source,
    instanceId,
    sentBatches: 0,
    failedBatches: 0,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
  };

  function push(key: BufferKey, event: unknown): void {
    try {
      const buf = buffers[key];
      buf.push(event);
      if (buf.length > maxBuffer) {
        const excess = buf.length - maxBuffer;
        buf.splice(0, excess);
        dropped += excess;
      }
    } catch {
      /* never throws into the caller */
    }
  }

  function pending(): number {
    return Object.values(buffers).reduce((n, b) => n + b.length, 0);
  }

  async function flush(): Promise<void> {
    if (flushing || pending() === 0) return;
    flushing = true;
    // Heartbeats and run boundaries first: they are few and they are what the
    // registry reads; activity rows are the bulk and can wait a tick.
    const order: BufferKey[] = ['heartbeats', 'runStarts', 'runEnds', 'edges', 'aiCalls', 'activity'];
    const taken = {} as Record<BufferKey, unknown[]>;
    let room = maxPerBatch;
    for (const key of order) {
      taken[key] = buffers[key].splice(0, Math.max(0, room));
      room -= taken[key].length;
    }
    const droppedNow = dropped;
    const batch: TelemetryBatch = {
      source: options.source,
      instanceId,
      sentAt: Date.now(),
      dropped: droppedNow,
      aiCalls: taken.aiCalls as AiCallEvent[],
      activity: taken.activity as AgentActivityEvent[],
      runStarts: taken.runStarts as AgentRunStartEvent[],
      runEnds: taken.runEnds as AgentRunEndEvent[],
      heartbeats: taken.heartbeats as ComponentHeartbeatEvent[],
      edges: taken.edges as ConnectionEdgeEvent[],
    };
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-service-token': options.token },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`ingest answered HTTP ${res.status}`);
      stats.sentBatches += 1;
      stats.lastSuccessAt = Date.now();
      dropped -= droppedNow;
    } catch (err) {
      stats.failedBatches += 1;
      stats.lastErrorAt = Date.now();
      stats.lastError = err instanceof Error ? err.message : String(err);
      // Put the batch back in front of anything that arrived meanwhile, then
      // re-apply the cap: a long outage keeps the newest events, not the oldest.
      for (const key of Object.keys(taken) as BufferKey[]) {
        buffers[key] = [...taken[key], ...buffers[key]];
        if (buffers[key].length > maxBuffer) {
          const excess = buffers[key].length - maxBuffer;
          buffers[key].splice(0, excess);
          dropped += excess;
        }
      }
      try {
        options.onError?.(`telemetry forward to ${endpoint} failed: ${stats.lastError}`);
      } catch {
        /* a logger that throws must not break the flush loop */
      }
    } finally {
      flushing = false;
    }
  }

  return {
    aiCall: (event) => push('aiCalls', event),
    agentActivity: (event) => push('activity', event),
    runStart: (event) => push('runStarts', event),
    runEnd: (event) => push('runEnds', event),
    heartbeat: (event) => push('heartbeats', event),
    edge: (event) => push('edges', event),
    flush,
    start() {
      if (timer) return;
      timer = setInterval(() => void flush(), flushMs);
      timer.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await flush();
    },
    stats: () => ({ ...stats, dropped, pending: pending() }),
  };
}

/**
 * Build the sink from the environment, or `null` when forwarding is not
 * configured. Both variables are required; neither has a default.
 *
 *   TELEMETRY_INGEST_URL — base URL of the API that ingests telemetry
 *   <tokenVar>           — the service token this process already holds
 */
export function forwardingSinkFromEnv(
  source: string,
  tokenVar: string,
  env: NodeJS.ProcessEnv = process.env,
  extra: Partial<ForwardingSinkOptions> = {},
): ForwardingSink | null {
  const url = (env.TELEMETRY_INGEST_URL ?? '').trim();
  const token = (env[tokenVar] ?? '').trim();
  if (!url || !token) return null;
  return createForwardingSink({ url, token, source, ...extra });
}
