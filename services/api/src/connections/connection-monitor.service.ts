import { Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { CONNECTIONS, connectionById, emitHeartbeat, gateIsOn, type ConnectionSpec } from '@tradew/ai-core';
import { isVenueOpen } from '@tradew/market-data';
import { LeaderElectionService } from '../common/leader-election';
import { PrismaService } from '../prisma/prisma.service';
import { TelemetryService } from '../telemetry/telemetry.service';
import { deriveConnection, type ConnectionEvidence, type ConnectionStatus, type DerivedConnection } from './connection-status';

const MONITOR_JOB = 'connection-monitor';
export const MONITOR_MS = 15_000;
const DAY_MS = 86_400_000;
const WINDOW_15M_MS = 15 * 60_000;

interface Aggregate {
  edgeId: string;
  attempts24h: number;
  successes24h: number;
  failures24h: number;
  latencySum24h: number;
  latencyMax24h: number;
  attempts15m: number;
  successes15m: number;
  failures15m: number;
  latencySum15m: number;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  observers: string[];
}

export interface ConnectionView extends DerivedConnection {
  id: string;
  from: string;
  to: string;
  fromProcess: string;
  toProcess: string;
  transport: string;
  carries: string;
  callers: string[];
  listed: boolean;
  expectedIntervalMs: number | null;
  sessionBound: boolean;
  messages24h: number;
  successes24h: number;
  failures24h: number;
  messages15m: number;
  failures15m: number;
  latencyMaxMs24h: number | null;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  observedBy: string[];
}

/**
 * Evaluates every registered connection from observed traffic, every 15 s.
 *
 * Every instance evaluates (so its own console reads are current), and every
 * instance emits status changes on the live stream; only the lease holder
 * WRITES the change to `ConnectionStatusEvent`, so the failure history has one
 * row per transition, not one per replica.
 */
@Injectable()
export class ConnectionMonitorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConnectionMonitorService.name);
  private timer: NodeJS.Timeout | null = null;
  private evaluating = false;
  /** Last status per connection; seeded from the persisted history at boot. */
  private last = new Map<string, ConnectionStatus>();
  private seeded = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telemetry: TelemetryService,
    private readonly leader: LeaderElectionService,
  ) {}

  onModuleInit(): void {
    if ((process.env.CONNECTION_MONITOR_ENABLED ?? 'true').toLowerCase() === 'false') return;
    this.leader.register(MONITOR_JOB);
    this.timer = setInterval(() => void this.tick(), MONITOR_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One evaluation pass. Public for tests and for an on-demand refresh. */
  async tick(now = new Date()): Promise<Array<{ edgeId: string; from: ConnectionStatus; to: ConnectionStatus; reason: string }>> {
    if (this.evaluating) return [];
    this.evaluating = true;
    try {
      await this.seed();
      const views = await this.list(now);
      const changes: Array<{ edgeId: string; from: ConnectionStatus; to: ConnectionStatus; reason: string }> = [];
      for (const v of views) {
        const prev = this.last.get(v.id) ?? 'not-observed';
        if (prev !== v.status) changes.push({ edgeId: v.id, from: prev, to: v.status, reason: v.reason });
        this.last.set(v.id, v.status);
      }
      for (const c of changes) this.telemetry.bus.emit('connection', { ...c, at: now.getTime() });
      if (changes.length && this.leader.isLeader(MONITOR_JOB)) {
        await this.prisma.connectionStatusEvent.createMany({
          data: changes.map((c) => ({ edgeId: c.edgeId, fromStatus: c.from, toStatus: c.to, reason: c.reason.slice(0, 500), at: now })),
        });
        for (const c of changes.filter((x) => x.to === 'failing' || x.to === 'stale')) {
          this.logger.warn(`connection ${c.edgeId}: ${c.from} → ${c.to} — ${c.reason}`);
        }
      }
      const bad = views.filter((v) => v.status === 'failing' || v.status === 'stale').length;
      emitHeartbeat('api.connection-monitor', 'ok', { detail: `${views.length} connection(s) evaluated, ${bad} failing or stale, ${changes.length} change(s)` });
      return changes;
    } catch (err) {
      emitHeartbeat('api.connection-monitor', 'error', { error: err instanceof Error ? err.message : String(err) });
      this.logger.warn(`connection evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    } finally {
      this.evaluating = false;
    }
  }

  /** The baseline is the last RECORDED status, so a restart does not re-announce every link. */
  private async seed(): Promise<void> {
    if (this.seeded) return;
    const rows = await this.prisma.$queryRaw<Array<{ edgeId: string; toStatus: string }>>`
      SELECT DISTINCT ON ("edgeId") "edgeId", "toStatus" FROM "ConnectionStatusEvent" ORDER BY "edgeId", "at" DESC`;
    for (const r of rows) this.last.set(r.edgeId, r.toStatus as ConnectionStatus);
    this.seeded = true;
  }

  async list(now = new Date()): Promise<ConnectionView[]> {
    const [aggregates, quoteAge] = await Promise.all([this.aggregates(now), this.quoteAgeMs(now)]);
    const senders = new Map(this.telemetry.remoteSenders().map((s) => [s.source, s]));
    const sessionOpen = isVenueOpen('NSE', now);
    const specs: Array<ConnectionSpec | { id: string; unlisted: true }> = [...CONNECTIONS];
    for (const id of aggregates.keys()) if (!connectionById(id)) specs.push({ id, unlisted: true });

    return specs.map((s) => {
      const spec = 'unlisted' in s ? null : s;
      const a = aggregates.get(s.id);
      const evidence: ConnectionEvidence = {
        last15m: { attempts: a?.attempts15m ?? 0, successes: a?.successes15m ?? 0, failures: a?.failures15m ?? 0, latencyMsSum: a?.latencySum15m ?? 0 },
        last24h: { attempts: a?.attempts24h ?? 0, successes: a?.successes24h ?? 0, failures: a?.failures24h ?? 0, latencyMsSum: a?.latencySum24h ?? 0, latencyMsMax: a?.latencyMax24h ?? 0 },
        lastSuccessAt: a?.lastSuccessAt ?? null,
        lastErrorAt: a?.lastErrorAt ?? null,
        lastError: a?.lastError ?? null,
        dataAgeMs: spec?.transport === 'database' ? quoteAge : null,
      };
      const fromProcess = spec?.fromProcess ?? s.id.split('->')[0];
      const sender = senders.get(fromProcess);
      const derived = deriveConnection(
        spec,
        evidence,
        {
          // The telemetry gate lives in the SENDER's env, not ours; whether it
          // is on shows up as traffic or its absence.
          gateOn: !spec || spec.transport === 'telemetry' ? true : gateIsOn(spec.gate, process.env),
          sessionOpen,
          senderForwarding: fromProcess === 'api' ? null : sender ? now.getTime() - sender.lastBatchAt.getTime() < 120_000 : false,
        },
        now,
      );
      const [, rest = ''] = s.id.split('->');
      return {
        id: s.id,
        from: spec?.from ?? fromProcess,
        to: spec?.to ?? rest.split(':')[0],
        fromProcess,
        toProcess: spec?.toProcess ?? rest.split(':')[0],
        transport: spec?.transport ?? 'http',
        carries: spec?.carries ?? 'Calls that match no registered connection — an undocumented dependency.',
        callers: spec?.callers ?? [],
        listed: !!spec,
        expectedIntervalMs: spec?.expectedIntervalMs ?? null,
        sessionBound: !!spec?.sessionBound,
        messages24h: evidence.last24h.attempts,
        successes24h: evidence.last24h.successes,
        failures24h: evidence.last24h.failures,
        messages15m: evidence.last15m.attempts,
        failures15m: evidence.last15m.failures,
        latencyMaxMs24h: a ? a.latencyMax24h : null,
        lastSuccessAt: evidence.lastSuccessAt,
        lastErrorAt: evidence.lastErrorAt,
        lastError: evidence.lastError,
        observedBy: a?.observers ?? [],
        ...derived,
      };
    });
  }

  /** One connection with its per-minute traffic (last 6 h) and its status history. */
  async detail(id: string, now = new Date()) {
    const views = await this.list(now);
    const view = views.find((v) => v.id === id);
    if (!view) throw new NotFoundException(`No connection "${id}"`);
    const since = new Date(now.getTime() - 6 * 3_600_000);
    const [series, events] = await Promise.all([
      this.prisma.$queryRaw<Array<{ windowStart: Date; attempts: bigint; successes: bigint; failures: bigint; latencyMsSum: bigint; latencyMsMax: number }>>`
        SELECT "windowStart", SUM("attempts") AS attempts, SUM("successes") AS successes, SUM("failures") AS failures,
               SUM("latencyMsSum") AS "latencyMsSum", MAX("latencyMsMax") AS "latencyMsMax"
        FROM "ConnectionEdgeMetric" WHERE "edgeId" = ${id} AND "windowStart" >= ${since}
        GROUP BY "windowStart" ORDER BY "windowStart"`,
      this.prisma.connectionStatusEvent.findMany({ where: { edgeId: id }, orderBy: { at: 'desc' }, take: 50 }),
    ]);
    return {
      ...view,
      series: series.map((r) => ({
        at: r.windowStart,
        attempts: Number(r.attempts),
        successes: Number(r.successes),
        failures: Number(r.failures),
        meanLatencyMs: Number(r.attempts) > 0 ? Math.round(Number(r.latencyMsSum) / Number(r.attempts)) : null,
        maxLatencyMs: r.latencyMsMax,
      })),
      history: events,
    };
  }

  private async aggregates(now: Date): Promise<Map<string, Aggregate>> {
    const since = new Date(now.getTime() - DAY_MS);
    const recent = new Date(now.getTime() - WINDOW_15M_MS);
    const rows = await this.prisma.$queryRaw<
      Array<{
        edgeId: string;
        a24: bigint; s24: bigint; f24: bigint; l24: bigint; lmax: number | null;
        a15: bigint; s15: bigint; f15: bigint; l15: bigint;
        lastSuccessAt: Date | null; lastErrorAt: Date | null; lastError: string | null; observers: string[];
      }>
    >`
      WITH w AS (SELECT * FROM "ConnectionEdgeMetric" WHERE "windowStart" >= ${since}),
      agg AS (
        SELECT "edgeId",
          SUM("attempts") AS a24, SUM("successes") AS s24, SUM("failures") AS f24, SUM("latencyMsSum") AS l24, MAX("latencyMsMax") AS lmax,
          COALESCE(SUM("attempts") FILTER (WHERE "windowStart" >= ${recent}), 0) AS a15,
          COALESCE(SUM("successes") FILTER (WHERE "windowStart" >= ${recent}), 0) AS s15,
          COALESCE(SUM("failures") FILTER (WHERE "windowStart" >= ${recent}), 0) AS f15,
          COALESCE(SUM("latencyMsSum") FILTER (WHERE "windowStart" >= ${recent}), 0) AS l15,
          MAX("lastSuccessAt") AS "lastSuccessAt", MAX("lastErrorAt") AS "lastErrorAt",
          ARRAY_AGG(DISTINCT "process" || ':' || "observedFrom") AS observers
        FROM w GROUP BY "edgeId"
      ),
      err AS (
        SELECT DISTINCT ON ("edgeId") "edgeId", "lastError" FROM w WHERE "lastErrorAt" IS NOT NULL ORDER BY "edgeId", "lastErrorAt" DESC
      )
      SELECT agg.*, err."lastError" FROM agg LEFT JOIN err USING ("edgeId")`;
    return new Map(
      rows.map((r) => [
        r.edgeId,
        {
          edgeId: r.edgeId,
          attempts24h: Number(r.a24),
          successes24h: Number(r.s24),
          failures24h: Number(r.f24),
          latencySum24h: Number(r.l24),
          latencyMax24h: r.lmax ?? 0,
          attempts15m: Number(r.a15),
          successes15m: Number(r.s15),
          failures15m: Number(r.f15),
          latencySum15m: Number(r.l15),
          lastSuccessAt: r.lastSuccessAt,
          lastErrorAt: r.lastErrorAt,
          lastError: r.lastError,
          observers: r.observers ?? [],
        },
      ]),
    );
  }

  /** Age of the newest LIVE quote the ingestor wrote (simulated rows excluded). */
  private async quoteAgeMs(now: Date): Promise<number | null> {
    const rows = await this.prisma.$queryRaw<Array<{ newest: Date | null }>>`
      SELECT MAX("updatedAt") AS newest FROM "Quote" WHERE "source" <> 'simulated'`;
    const newest = rows[0]?.newest;
    return newest ? Math.max(0, now.getTime() - newest.getTime()) : null;
  }
}
