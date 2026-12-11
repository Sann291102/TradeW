import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import {
  setTelemetrySink,
  type AgentActivityEvent,
  type AgentRunEndEvent,
  type AgentRunStartEvent,
  type AiCallEvent,
  type ComponentHeartbeatEvent,
  type ConnectionEdgeEvent,
  type TelemetryBatch,
  type TelemetrySink,
} from '@tradew/ai-core';
import { randomUUID } from 'node:crypto';
import { LeaderElectionService } from '../common/leader-election';
import { PrismaService } from '../prisma/prisma.service';

/** Per-buffer cap. ~5k rows of small objects is a few MB — bounded enough to be
 *  safe, large enough to ride out a minute-long database blip. */
const MAX_BUFFER = 5_000;

/**
 * Telemetry retention.
 *
 * The in-memory buffers were bounded from the start; the TABLES were not. Every
 * HTTP request writes an `ApiCallLog` row, so table growth is a direct function
 * of traffic with no ceiling and no expiry — at the 500-concurrent-user target
 * that is on the order of tens of millions of rows a month, on the same
 * Postgres instance that serves orders and positions. Left alone it degrades
 * the admin queries first (they all filter on `createdAt`) and then the disk.
 *
 * 30 days is chosen against what the admin portal actually offers: its
 * timeseries views are day- and week-scoped, so nothing in the product reads
 * further back than this. Anything that needs a longer horizon needs an export
 * to cold storage, not a bigger operational table.
 */
const RETENTION_DAYS = Number(process.env.TELEMETRY_RETENTION_DAYS ?? 30);
/** Once an hour is far more often than a day-granular cutoff needs, and keeps
 *  each delete small enough not to hold long locks. */
const RETENTION_SWEEP_MS = 60 * 60_000;
/** Bound per statement so one sweep after a long outage cannot lock the table
 *  for minutes. Whatever is left is collected by the next sweep. */
const RETENTION_BATCH = 20_000;
/** Lease name — see common/leader-election.ts. */
const RETENTION_JOB = 'telemetry-retention';

/** One HTTP request, as recorded by `ApiCallInterceptor`. */
export interface ApiCallRecord {
  requestId: string;
  method: string;
  path: string;
  routeParams?: Record<string, unknown>;
  statusCode: number;
  durationMs: number;
  userId?: string;
  ip?: string;
  userAgent?: string;
  error?: string;
}

/**
 * TelemetryService — the sink. Buffers telemetry in memory and flushes it to
 * Postgres in batches, and re-broadcasts agent events in-process so the admin
 * portal's live stream does not have to poll the database.
 *
 * Three properties this has to hold, in priority order:
 *
 *  1. **It can never slow down or fail a user request.** Records are pushed
 *     onto an array and the caller returns immediately. Writes happen on a
 *     timer, off the request path. A `createMany` that throws is logged once
 *     and the batch is dropped.
 *  2. **It can never grow without bound.** Buffers are capped. Under a write
 *     outage or a traffic spike the OLDEST records are discarded, not the
 *     newest — during an incident the recent past is what an operator needs,
 *     and an unbounded buffer would turn a database problem into an
 *     out-of-memory problem in the trading API.
 *  3. **Live views must be live.** `bus` emits every agent event synchronously
 *     as it arrives, so the SSE endpoint streams at event latency rather than
 *     at flush latency. The database write is for history; the bus is for now.
 *
 * Buffering is what makes (1) affordable: a single Sentinel observation
 * produces one API row, several AI rows and a dozen activity rows, and writing
 * each one inline would add more round-trips to the request than the actual
 * work does.
 */
@Injectable()
export class TelemetryService implements TelemetrySink, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryService.name);

  /** Live fan-out for the admin SSE endpoint. Events: 'activity' | 'run' | 'ai'. */
  readonly bus = new EventEmitter();

  private apiCalls: ApiCallRecord[] = [];
  private aiCalls: AiCallEvent[] = [];
  private activity: AgentActivityEvent[] = [];
  private runStarts: AgentRunStartEvent[] = [];
  /**
   * `onlySystems` is set on ends forwarded by another process: such an end may
   * only close a run of a system that sender may speak for, so a forwarded
   * run id can never close (or overwrite) one of the API's own runs.
   */
  private runEnds: Array<AgentRunEndEvent & { onlySystems?: string[] }> = [];
  /**
   * Heartbeats coalesce per (component, instance) between flushes: a 2 s
   * manager loop beating every tick would otherwise be one upsert per beat.
   * What survives a flush window is the LATEST beat plus how many arrived and
   * how many were errors — which is everything the registry reads.
   */
  private heartbeats = new Map<string, { event: ComponentHeartbeatEvent; count: number; errors: number; lastError?: { message: string; at: number } }>();

  /**
   * Connection traffic deltas, coalesced per (edge, instance, side, minute)
   * between flushes and added to the stored row on flush.
   */
  private edges = new Map<string, ConnectionEdgeEvent>();

  /** This API process's own instance id, stamped on the heartbeats it emits. */
  readonly instanceId = `api-${process.pid}-${randomUUID().slice(0, 8)}`;

  /**
   * Per remote sender, what its forwarder last delivered. In memory only: it
   * answers "is sentinel's telemetry arriving right now?", which is a property
   * of this process's ingress, not history worth a table.
   */
  private readonly remoteSources = new Map<
    string,
    { instanceId: string; lastBatchAt: number; batches: number; events: number; droppedBySender: number }
  >();

  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  /** Flush cadence. Two seconds keeps the admin tables feeling immediate
   *  without turning every page of traffic into its own transaction. */
  private static readonly FLUSH_MS = 2_000;

  private retentionTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {
    // The SSE endpoint attaches one listener per connected admin; the default
    // ceiling of 10 would start printing spurious leak warnings with a handful
    // of open tabs.
    // Nine listeners per connected admin tab since the command-center events.
    this.bus.setMaxListeners(200);
  }

  onModuleInit(): void {
    // Installing the sink here — not in main.ts — means anything that resolves
    // ai-core through Nest is instrumented before the first request is served.
    setTelemetrySink(this);
    this.timer = setInterval(() => void this.flush(), TelemetryService.FLUSH_MS);
    // Do not hold the process open for a telemetry timer during shutdown.
    this.timer.unref?.();

    // Flushing is per-instance (each holds its own buffers). PRUNING is not:
    // it is one shared decision about shared rows, so it is leader-gated —
    // otherwise every replica issues the same large DELETE at the same moment.
    this.leader.register(RETENTION_JOB);
    this.retentionTimer = setInterval(() => void this.pruneOldTelemetry(), RETENTION_SWEEP_MS);
    this.retentionTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    setTelemetrySink(null);
    // Best-effort final flush so a clean restart doesn't lose the last window.
    await this.flush();
  }

  /**
   * Delete telemetry older than the retention window.
   *
   * Each table is deleted independently and failures are logged rather than
   * thrown: retention is housekeeping, and a retention error must never
   * propagate into the request path or stop the other tables being trimmed.
   * `createdAt`/`startedAt` are indexed on all four tables, so the cutoff
   * predicate is an index range scan rather than a sequential scan.
   */
  async pruneOldTelemetry(): Promise<void> {
    if (!this.leader.isLeader(RETENTION_JOB)) return;
    if (!Number.isFinite(RETENTION_DAYS) || RETENTION_DAYS <= 0) return;

    const cutoff = new Date(Date.now() - RETENTION_DAYS * 86_400_000);
    const deletions: Array<[string, () => Promise<{ count: number }>]> = [
      ['apiCallLog', () => this.deleteBatch('ApiCallLog', 'createdAt', cutoff)],
      ['aiCallLog', () => this.deleteBatch('AiCallLog', 'createdAt', cutoff)],
      ['agentActivity', () => this.deleteBatch('AgentActivity', 'createdAt', cutoff)],
      ['agentRun', () => this.deleteBatch('AgentRun', 'startedAt', cutoff)],
      ['connectionEdgeMetric', () => this.deleteBatch('ConnectionEdgeMetric', 'windowStart', cutoff)],
      ['connectionStatusEvent', () => this.deleteBatch('ConnectionStatusEvent', 'at', cutoff)],
      // A heartbeat row is one (component, instance) pair; an instance that
      // has not beaten for the whole retention window is a process long gone.
      ['componentHeartbeat', () => this.deleteBatch('ComponentHeartbeat', 'lastBeatAt', cutoff)],
    ];

    for (const [label, run] of deletions) {
      try {
        const { count } = await run();
        if (count > 0) this.logger.log(`retention: pruned ${count} ${label} rows older than ${RETENTION_DAYS}d`);
      } catch (err) {
        this.logger.warn(`retention: pruning ${label} failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * One bounded DELETE. Prisma's `deleteMany` has no LIMIT, and an unbounded
   * delete over a backlog can hold row locks long enough to stall writes on the
   * same table — which here means stalling the flush that serves live traffic.
   * Table and column names are compile-time constants from the call site above,
   * never request data.
   */
  private async deleteBatch(table: string, column: string, cutoff: Date): Promise<{ count: number }> {
    const count = await this.prisma.$executeRawUnsafe(
      `DELETE FROM "${table}" WHERE ctid IN (
         SELECT ctid FROM "${table}" WHERE "${column}" < $1 LIMIT ${RETENTION_BATCH}
       )`,
      cutoff,
    );
    return { count };
  }

  // ---------------------------------------------------------------- ingest

  recordApiCall(record: ApiCallRecord): void {
    push(this.apiCalls, record);
    // Live fan-out for the admin system graph, which lights a route node the
    // moment the route is hit. Gated on `listenerCount` because unlike the AI
    // and agent events below, this one is on the path of EVERY request the API
    // serves — including order placement. With no console attached the check is
    // a property read and the emit never happens; with one attached the cost is
    // a synchronous callback that writes to an SSE socket. The alternative,
    // polling `ApiCallLog` from the browser, would put the same load on
    // Postgres once per second per open tab and still be two seconds late.
    if (this.bus.listenerCount('api') > 0) this.bus.emit('api', record);
  }

  aiCall(event: AiCallEvent): void {
    push(this.aiCalls, event);
    this.bus.emit('ai', event);
  }

  agentActivity(event: AgentActivityEvent): void {
    push(this.activity, event);
    this.bus.emit('activity', event);
  }

  runStart(event: AgentRunStartEvent): void {
    push(this.runStarts, event);
    this.bus.emit('run', { phase: 'start', ...event });
  }

  runEnd(event: AgentRunEndEvent): void {
    push(this.runEnds, event);
    this.bus.emit('run', { phase: 'end', ...event });
  }

  edge(event: ConnectionEdgeEvent): void {
    const stamped: ConnectionEdgeEvent = {
      ...event,
      instanceId: event.instanceId ?? this.instanceId,
      process: event.process ?? 'api',
    };
    const key = `${stamped.edgeId}|${stamped.instanceId}|${stamped.observedFrom}|${stamped.windowStart}`;
    const prev = this.edges.get(key);
    if (!prev) {
      if (this.edges.size >= MAX_BUFFER) return;
      this.edges.set(key, stamped);
    } else {
      prev.attempts += stamped.attempts;
      prev.successes += stamped.successes;
      prev.failures += stamped.failures;
      prev.latencyMsSum += stamped.latencyMsSum;
      prev.latencyMsMax = Math.max(prev.latencyMsMax, stamped.latencyMsMax);
      if ((stamped.lastSuccessAt ?? 0) > (prev.lastSuccessAt ?? 0)) prev.lastSuccessAt = stamped.lastSuccessAt;
      if ((stamped.lastErrorAt ?? 0) > (prev.lastErrorAt ?? 0)) {
        prev.lastErrorAt = stamped.lastErrorAt;
        prev.lastError = stamped.lastError;
      }
      if (stamped.freshnessMs != null) prev.freshnessMs = prev.freshnessMs == null ? stamped.freshnessMs : Math.min(prev.freshnessMs, stamped.freshnessMs);
    }
    this.bus.emit('edge', stamped);
  }

  heartbeat(event: ComponentHeartbeatEvent): void {
    const stamped: ComponentHeartbeatEvent = {
      ...event,
      instanceId: event.instanceId ?? this.instanceId,
      process: event.process ?? 'api',
    };
    const key = `${stamped.componentId}|${stamped.instanceId}`;
    const prev = this.heartbeats.get(key);
    const isError = stamped.status === 'error';
    const lastError = isError ? { message: stamped.error ?? stamped.detail ?? 'error', at: stamped.at } : prev?.lastError;
    this.heartbeats.set(key, {
      event: !prev || prev.event.at <= stamped.at ? stamped : prev.event,
      count: (prev?.count ?? 0) + 1,
      errors: (prev?.errors ?? 0) + (isError ? 1 : 0),
      lastError,
    });
    // Bounded like every other buffer: a runaway emitter cannot grow this.
    if (this.heartbeats.size > MAX_BUFFER) {
      const oldest = this.heartbeats.keys().next().value;
      if (oldest !== undefined) this.heartbeats.delete(oldest);
    }
    this.bus.emit('heartbeat', stamped);
  }

  /**
   * Accept one batch forwarded by another process (`createForwardingSink`).
   *
   * `source` is the AUTHENTICATED sender, decided by the controller — never
   * read from the body. Every event is re-stamped with it, so a sender can
   * only ever write rows attributed to itself.
   */
  ingest(source: string, batch: TelemetryBatch, systems: readonly string[] = []): { accepted: number } {
    const instanceId = String(batch.instanceId ?? 'unknown').slice(0, 80);
    let accepted = 0;
    for (const e of batch.runStarts ?? []) { this.runStart({ ...e, system: e.system }); accepted++; }
    for (const e of batch.activity ?? []) { this.agentActivity(e); accepted++; }
    for (const e of batch.aiCalls ?? []) { this.aiCall(e); accepted++; }
    for (const e of batch.runEnds ?? []) {
      push(this.runEnds, { ...e, onlySystems: [...systems] });
      accepted++;
    }
    for (const e of batch.heartbeats ?? []) {
      this.heartbeat({ ...e, instanceId, process: source });
      accepted++;
    }
    for (const e of batch.edges ?? []) {
      this.edge({ ...e, instanceId, process: source });
      accepted++;
    }
    const prev = this.remoteSources.get(source);
    this.remoteSources.set(source, {
      instanceId,
      lastBatchAt: Date.now(),
      batches: (prev?.batches ?? 0) + 1,
      events: (prev?.events ?? 0) + accepted,
      droppedBySender: (prev?.droppedBySender ?? 0) + Math.max(0, Number(batch.dropped) || 0),
    });
    return { accepted };
  }

  /** Batches refused at the ingress per claimed sender (bad token), in memory. */
  private readonly rejectedBySource = new Map<string, { count: number; lastAt: number }>();

  noteRejectedBatch(source: string): void {
    const prev = this.rejectedBySource.get(source);
    this.rejectedBySource.set(source, { count: (prev?.count ?? 0) + 1, lastAt: Date.now() });
  }

  /** What each remote sender's forwarder last delivered (see `remoteSources`). */
  remoteSenders() {
    const sources = new Set([...this.remoteSources.keys(), ...this.rejectedBySource.keys()]);
    return [...sources].map((source) => {
      const s = this.remoteSources.get(source);
      const r = this.rejectedBySource.get(source);
      return {
        source,
        instanceId: s?.instanceId ?? null,
        lastBatchAt: new Date(s?.lastBatchAt ?? 0),
        batches: s?.batches ?? 0,
        events: s?.events ?? 0,
        droppedBySender: s?.droppedBySender ?? 0,
        rejectedBatches: r?.count ?? 0,
        lastRejectedAt: r ? new Date(r.lastAt) : null,
      };
    });
  }

  // ----------------------------------------------------------------- flush

  /**
   * Drain every buffer into Postgres.
   *
   * Buffers are swapped out BEFORE any await, so records arriving mid-flush
   * land in the fresh array and are picked up next tick rather than being
   * silently dropped or double-written. `flushing` guards against a slow write
   * overlapping the next timer tick.
   */
  async flush(): Promise<void> {
    if (this.flushing) return;
    const apiCalls = this.apiCalls;
    const aiCalls = this.aiCalls;
    const activity = this.activity;
    const runStarts = this.runStarts;
    const runEnds = this.runEnds;
    const heartbeats = this.heartbeats;
    const edges = this.edges;
    if (!apiCalls.length && !aiCalls.length && !activity.length && !runStarts.length && !runEnds.length && !heartbeats.size && !edges.size) return;

    this.apiCalls = [];
    this.aiCalls = [];
    this.activity = [];
    this.runStarts = [];
    this.runEnds = [];
    this.heartbeats = new Map();
    this.edges = new Map();
    this.flushing = true;

    try {
      // `skipDuplicates` on every insert: these tables are append-only with
      // generated ids, so a duplicate can only come from a retry, and dropping
      // it is strictly better than failing the batch.
      if (apiCalls.length) {
        await this.prisma.apiCallLog.createMany({
          data: apiCalls.map((c) => ({
            requestId: c.requestId,
            method: c.method,
            path: c.path,
            routeParams: (c.routeParams ?? undefined) as never,
            statusCode: c.statusCode,
            durationMs: c.durationMs,
            userId: c.userId ?? null,
            ip: c.ip ?? null,
            userAgent: c.userAgent?.slice(0, 512) ?? null,
            error: c.error?.slice(0, 500) ?? null,
          })),
          skipDuplicates: true,
        });
      }

      if (aiCalls.length) {
        await this.prisma.aiCallLog.createMany({
          data: aiCalls.map((c) => ({
            requestId: c.requestId ?? null,
            system: c.system,
            agent: c.agent,
            provider: c.provider,
            model: c.model,
            tier: c.tier ?? null,
            promptTokens: c.promptTokens,
            completionTokens: c.completionTokens,
            costUsd: c.costUsd,
            latencyMs: c.latencyMs,
            status: c.status,
            error: c.error?.slice(0, 500) ?? null,
            userId: c.userId ?? null,
          })),
          skipDuplicates: true,
        });
      }

      if (activity.length) {
        await this.prisma.agentActivity.createMany({
          data: activity.map((a) => ({
            runId: a.runId,
            requestId: a.requestId ?? null,
            system: a.system,
            agent: a.agent,
            state: a.state,
            peer: a.peer ?? null,
            detail: a.detail?.slice(0, 300) ?? null,
            durationMs: a.durationMs ?? null,
            createdAt: new Date(a.at),
          })),
          skipDuplicates: true,
        });
      }

      if (runStarts.length) {
        await this.prisma.agentRun.createMany({
          data: runStarts.map((r) => ({
            runId: r.runId,
            requestId: r.requestId ?? null,
            system: r.system,
            trigger: r.trigger,
            symbol: r.symbol ?? null,
            userId: r.userId ?? null,
            agentsRan: [],
            status: 'running',
            startedAt: new Date(r.at),
          })),
          skipDuplicates: true,
        });
      }

      // Ends are updates, so they cannot be batched into one statement. They
      // are also far rarer than activity rows (one per run, not one per
      // transition), so the loop is bounded by run count, not traffic.
      //
      // A missing start row means the run began before this process did — a
      // restart mid-run. `catch` and move on: losing the tail of one run is not
      // worth failing the batch that follows it.
      for (const end of runEnds) {
        const data = {
          status: end.status,
          agentsRan: end.agentsRan,
          surfaced: end.surfaced,
          confidence: end.confidence ?? null,
          error: end.error?.slice(0, 500) ?? null,
          durationMs: end.durationMs,
          finishedAt: new Date(end.at),
        };
        if (end.onlySystems) {
          await this.prisma.agentRun
            .updateMany({ where: { runId: end.runId, system: { in: end.onlySystems } }, data })
            .catch(() => undefined);
          continue;
        }
        await this.prisma.agentRun
          .update({
            where: { runId: end.runId },
            data: {
              status: end.status,
              agentsRan: end.agentsRan,
              surfaced: end.surfaced,
              confidence: end.confidence ?? null,
              error: end.error?.slice(0, 500) ?? null,
              durationMs: end.durationMs,
              finishedAt: new Date(end.at),
            },
          })
          .catch(() => undefined);
      }

      // One upsert per (component, instance) per window. Bounded by the number
      // of registered components times instances — dozens, not traffic.
      for (const { event, count, errors, lastError } of heartbeats.values()) {
        const at = new Date(event.at);
        const common = {
          process: (event.process ?? 'api').slice(0, 40),
          status: event.status,
          kind: event.kind ?? 'cycle',
          detail: event.detail?.slice(0, 300) ?? null,
          meta: (event.meta ?? undefined) as never,
          lastBeatAt: at,
          ...(lastError ? { lastError: lastError.message.slice(0, 500), lastErrorAt: new Date(lastError.at) } : {}),
        };
        await this.prisma.componentHeartbeat
          .upsert({
            where: { componentId_instanceId: { componentId: event.componentId.slice(0, 120), instanceId: event.instanceId ?? this.instanceId } },
            create: { componentId: event.componentId.slice(0, 120), instanceId: event.instanceId ?? this.instanceId, ...common, beatCount: count, errorCount: errors, firstBeatAt: at },
            update: { ...common, beatCount: { increment: count }, errorCount: { increment: errors } },
          })
          .catch((err: unknown) => this.logger.warn(`heartbeat upsert failed for ${event.componentId}: ${err instanceof Error ? err.message : String(err)}`));
      }

      // Connection traffic: add each delta to its minute's row. Raw SQL for
      // the GREATEST / COALESCE merge, which Prisma's upsert cannot express.
      for (const e of edges.values()) {
        const windowStart = new Date(e.windowStart);
        const lastSuccessAt = e.lastSuccessAt ? new Date(e.lastSuccessAt) : null;
        const lastErrorAt = e.lastErrorAt ? new Date(e.lastErrorAt) : null;
        await this.prisma.$executeRaw`
          INSERT INTO "ConnectionEdgeMetric"
            ("id", "edgeId", "instanceId", "process", "observedFrom", "windowStart", "attempts", "successes", "failures",
             "latencyMsSum", "latencyMsMax", "lastSuccessAt", "lastErrorAt", "lastError", "freshnessMs", "updatedAt")
          VALUES (${randomUUID()}, ${e.edgeId.slice(0, 160)}, ${(e.instanceId ?? this.instanceId).slice(0, 80)}, ${(e.process ?? 'api').slice(0, 40)},
                  ${e.observedFrom === 'in' ? 'in' : 'out'}, ${windowStart}, ${e.attempts}, ${e.successes}, ${e.failures},
                  ${BigInt(Math.round(e.latencyMsSum))}, ${Math.round(e.latencyMsMax)}, ${lastSuccessAt}, ${lastErrorAt},
                  ${e.lastError?.slice(0, 300) ?? null}, ${e.freshnessMs == null ? null : Math.round(e.freshnessMs)}, NOW())
          ON CONFLICT ("edgeId", "instanceId", "observedFrom", "windowStart") DO UPDATE SET
            "attempts"      = "ConnectionEdgeMetric"."attempts" + EXCLUDED."attempts",
            "successes"     = "ConnectionEdgeMetric"."successes" + EXCLUDED."successes",
            "failures"      = "ConnectionEdgeMetric"."failures" + EXCLUDED."failures",
            "latencyMsSum"  = "ConnectionEdgeMetric"."latencyMsSum" + EXCLUDED."latencyMsSum",
            "latencyMsMax"  = GREATEST("ConnectionEdgeMetric"."latencyMsMax", EXCLUDED."latencyMsMax"),
            "lastSuccessAt" = GREATEST("ConnectionEdgeMetric"."lastSuccessAt", EXCLUDED."lastSuccessAt"),
            "lastError"     = CASE WHEN EXCLUDED."lastErrorAt" IS NOT NULL
                                    AND ("ConnectionEdgeMetric"."lastErrorAt" IS NULL OR EXCLUDED."lastErrorAt" >= "ConnectionEdgeMetric"."lastErrorAt")
                                   THEN EXCLUDED."lastError" ELSE "ConnectionEdgeMetric"."lastError" END,
            "lastErrorAt"   = GREATEST("ConnectionEdgeMetric"."lastErrorAt", EXCLUDED."lastErrorAt"),
            "freshnessMs"   = LEAST("ConnectionEdgeMetric"."freshnessMs", EXCLUDED."freshnessMs"),
            "updatedAt"     = NOW()`.catch((err: unknown) =>
          this.logger.warn(`edge metric upsert failed for ${e.edgeId}: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    } catch (err) {
      // One line, not one per record — a database outage must not also produce
      // a log flood. The batch is gone; that is the accepted trade.
      this.logger.warn(
        `telemetry flush dropped ${apiCalls.length + aiCalls.length + activity.length} records: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      this.flushing = false;
    }
  }
}

/** Append with a cap, discarding oldest-first. See property (2) above. */
function push<T>(buffer: T[], record: T): void {
  buffer.push(record);
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);
}
