import { Injectable, NotFoundException } from '@nestjs/common';
import { COMPONENTS, PROCESSES, componentById, gateIsOn, type ComponentSpec } from '@tradew/ai-core';
import { PrismaService } from '../prisma/prisma.service';
import { probeUrl } from './service-probe.service';
import { TelemetryService } from '../telemetry/telemetry.service';
import {
  deriveStatus,
  type ActivityEvidence,
  type ComponentEvidence,
  type HeartbeatEvidence,
  type LeaseEvidence,
  type PerceptorEvidence,
  type RunEvidence,
} from './component-status';

const DAY_MS = 86_400_000;
/** A run still `running` this long after it started is reported as abandoned (derived, never written). */
export const ABANDONED_RUN_MS = 10 * 60_000;

/** Processes other than the API run their own env; their gates are reported by their heartbeats. */
function gateOnHere(spec: ComponentSpec): boolean {
  return spec.process === 'api' ? gateIsOn(spec.gate, process.env) : true;
}

/**
 * The agent registry, joined to everything the database knows about each
 * component's runtime. Read-only: nothing here writes, and nothing here
 * guesses — see `component-status.ts` for how a status is decided.
 */
@Injectable()
export class RegistryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telemetry: TelemetryService,
  ) {}

  async snapshot(now = new Date()) {
    const since = new Date(now.getTime() - DAY_MS);
    const [heartbeats, activity, runs, leases, perceptors, aiCalls] = await Promise.all([
      this.prisma.componentHeartbeat.findMany({ orderBy: { lastBeatAt: 'desc' }, take: 2_000 }),
      this.activityStats(since),
      this.runStats(since, now),
      this.prisma.jobLease.findMany(),
      this.prisma.perceptorState.findMany(),
      this.prisma.aiCallLog.groupBy({
        by: ['system', 'agent', 'status'],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
        _sum: { costUsd: true },
      }),
    ]);

    const hbByComponent = new Map<string, HeartbeatEvidence[]>();
    for (const h of heartbeats) {
      const list = hbByComponent.get(h.componentId) ?? [];
      list.push({
        instanceId: h.instanceId,
        process: h.process,
        status: h.status,
        kind: h.kind,
        detail: h.detail,
        beatCount: h.beatCount,
        errorCount: h.errorCount,
        lastError: h.lastError,
        lastErrorAt: h.lastErrorAt,
        lastBeatAt: h.lastBeatAt,
      });
      hbByComponent.set(h.componentId, list);
    }
    const leaseByJob = new Map<string, LeaseEvidence>(leases.map((l) => [l.name, { holder: l.holder, renewedAt: l.renewedAt, expiresAt: l.expiresAt }]));
    const perceptorById = new Map<string, PerceptorEvidence>(
      perceptors.map((p) => [
        p.perceptorId,
        {
          enabled: p.enabled,
          status: p.status,
          lastSensedAt: p.lastSensedAt,
          totalPercepts: p.totalPercepts,
          consecutiveFailures: p.consecutiveFailures,
          lastError: p.lastError,
        },
      ]),
    );

    const components = COMPONENTS.map((spec) => {
      const t = spec.telemetry;
      const evidence: ComponentEvidence = {
        heartbeats: hbByComponent.get(spec.id) ?? [],
        activity: t.system && t.agent ? activity.get(`${t.system}|${t.agent}`) ?? null : null,
        // Runs are attributed by (system, trigger): Sentinel's Layer B runs are
        // `observe`, Layer A's are `reason` / `watch`, and they must not be
        // credited to each other.
        runs: t.system && t.runTriggers ? mergeRuns(t.runTriggers.map((tr) => runs.get(`${t.system}|${tr}`))) : null,
        lease: t.leaseJob ? leaseByJob.get(t.leaseJob) ?? null : null,
        perceptor: t.perceptorId ? perceptorById.get(t.perceptorId) ?? null : null,
      };
      const gateOn = gateOnHere(spec);
      const derived = deriveStatus(spec, evidence, gateOn, now);
      const ai = aiCalls.filter((a) => t.system && a.system === t.system && (!t.agent || a.agent === t.agent));
      return {
        ...spec,
        gateOn,
        ...derived,
        evidence: {
          ...evidence,
          aiCalls24h: {
            count: ai.reduce((n, a) => n + a._count._all, 0),
            errors: ai.filter((a) => a.status !== 'ok').reduce((n, a) => n + a._count._all, 0),
            costUsd: ai.reduce((n, a) => n + (a._sum.costUsd ?? 0), 0),
          },
        },
      };
    });

    const counts: Record<string, number> = {};
    for (const c of components) counts[c.status] = (counts[c.status] ?? 0) + 1;

    return {
      generatedAt: now,
      processes: this.processes(hbByComponent, now),
      components,
      counts,
      remoteSenders: this.telemetry.remoteSenders(),
    };
  }

  /** One component, with its recent history: runs, transitions, heartbeats, errors. */
  async component(id: string, now = new Date()) {
    const spec = componentById(id);
    if (!spec) throw new NotFoundException(`No registered component "${id}"`);
    const snap = await this.snapshot(now);
    const entry = snap.components.find((c) => c.id === id)!;
    const t = spec.telemetry;
    const [recentActivity, recentRuns, recentErrors] = await Promise.all([
      t.system && t.agent
        ? this.prisma.agentActivity.findMany({ where: { system: t.system, agent: t.agent }, orderBy: { createdAt: 'desc' }, take: 50 })
        : Promise.resolve([]),
      t.system
        ? this.prisma.agentRun.findMany({
            // The same attribution the status uses: by trigger where the
            // catalog names one, otherwise by the agent having run in it.
            where: t.runTriggers
              ? { system: t.system, trigger: { in: t.runTriggers } }
              : t.agent
                ? { system: t.system, agentsRan: { has: t.agent } }
                : { system: t.system },
            orderBy: { startedAt: 'desc' },
            take: 25,
          })
        : Promise.resolve([]),
      t.system && t.agent
        ? this.prisma.agentActivity.findMany({ where: { system: t.system, agent: t.agent, state: 'error' }, orderBy: { createdAt: 'desc' }, take: 20 })
        : Promise.resolve([]),
    ]);
    return {
      ...entry,
      children: snap.components.filter((c) => c.parent === id).map((c) => ({ id: c.id, name: c.name, status: c.status })),
      history: {
        activity: recentActivity,
        runs: recentRuns.map((r) => ({
          ...r,
          // Derived for display only — the row is never updated.
          abandoned: r.status === 'running' && now.getTime() - r.startedAt.getTime() > ABANDONED_RUN_MS,
          // AgentRun.confidence is 0..100 from Sentinel Layer B and 0..1 elsewhere;
          // the wire carries 0..1 everywhere so the UI formats it once.
          confidence01: r.confidence == null ? null : r.confidence > 1 ? r.confidence / 100 : r.confidence,
        })),
        errors: recentErrors,
      },
    };
  }

  private processes(hbByComponent: Map<string, HeartbeatEvidence[]>, now: Date) {
    const senders = new Map(this.telemetry.remoteSenders().map((s) => [s.source, s]));
    return PROCESSES.map((p) => {
      const probe = (hbByComponent.get(`process.${p.id}`) ?? [])[0] ?? null;
      const sender = senders.get(p.id) ?? null;
      let status: 'up' | 'down' | 'unknown' = 'unknown';
      let reason = !p.healthPath && p.id !== 'postgres'
        ? 'No health endpoint to probe.'
        : !probeUrl(p) && p.id !== 'postgres'
          ? `The API has no URL for it${p.urlEnv ? ` (${p.urlEnv} unset)` : ''}, so it cannot be probed from here.`
          : 'Not probed yet.';
      if (p.id === 'api') {
        status = 'up';
        reason = 'This response was served by it.';
      } else if (probe) {
        const age = now.getTime() - probe.lastBeatAt.getTime();
        if (age > 3 * 60_000) {
          status = 'unknown';
          reason = `Last probe ${Math.round(age / 60_000)} min ago — the probe itself is not running.`;
        } else {
          status = probe.status === 'ok' || probe.status === 'degraded' ? 'up' : 'down';
          reason = probe.detail ?? probe.lastError ?? probe.status;
        }
      }
      return {
        ...p,
        status,
        reason,
        lastProbeAt: probe?.lastBeatAt ?? null,
        telemetry: sender
          ? { forwarding: now.getTime() - sender.lastBatchAt.getTime() < 60_000, lastBatchAt: sender.batches ? sender.lastBatchAt : null, batches: sender.batches, events: sender.events, droppedBySender: sender.droppedBySender, rejectedBatches: sender.rejectedBatches, lastRejectedAt: sender.lastRejectedAt }
          : null,
      };
    });
  }

  private async activityStats(since: Date): Promise<Map<string, ActivityEvidence>> {
    const rows = await this.prisma.$queryRaw<
      Array<{ system: string; agent: string; count: bigint; errors: bigint; lastAt: Date; lastState: string; lastDetail: string | null }>
    >`
      WITH w AS (
        SELECT system, agent, state, detail, "createdAt" FROM "AgentActivity" WHERE "createdAt" >= ${since}
      ), agg AS (
        SELECT system, agent, COUNT(*) AS count, COUNT(*) FILTER (WHERE state = 'error') AS errors FROM w GROUP BY system, agent
      ), last AS (
        SELECT DISTINCT ON (system, agent) system, agent, "createdAt" AS "lastAt", state AS "lastState", detail AS "lastDetail"
        FROM w ORDER BY system, agent, "createdAt" DESC
      )
      SELECT agg.system, agg.agent, agg.count, agg.errors, last."lastAt", last."lastState", last."lastDetail"
      FROM agg JOIN last USING (system, agent)`;
    return new Map(
      rows.map((r) => [
        `${r.system}|${r.agent}`,
        { count24h: Number(r.count), errors24h: Number(r.errors), lastAt: r.lastAt, lastState: r.lastState, lastDetail: r.lastDetail },
      ]),
    );
  }

  private async runStats(since: Date, now: Date): Promise<Map<string, RunEvidence>> {
    const abandonedBefore = new Date(now.getTime() - ABANDONED_RUN_MS);
    const rows = await this.prisma.$queryRaw<
      Array<{ system: string; trigger: string; count: bigint; errors: bigint; abandoned: bigint; lastStartedAt: Date; lastStatus: string; lastError: string | null }>
    >`
      WITH w AS (
        SELECT system, trigger, status, error, "startedAt" FROM "AgentRun" WHERE "startedAt" >= ${since}
      ), agg AS (
        SELECT system, trigger, COUNT(*) AS count,
               COUNT(*) FILTER (WHERE status = 'error') AS errors,
               COUNT(*) FILTER (WHERE status = 'running' AND "startedAt" < ${abandonedBefore}) AS abandoned
        FROM w GROUP BY system, trigger
      ), last AS (
        SELECT DISTINCT ON (system, trigger) system, trigger, "startedAt" AS "lastStartedAt", status AS "lastStatus", error AS "lastError"
        FROM w ORDER BY system, trigger, "startedAt" DESC
      )
      SELECT agg.system, agg.trigger, agg.count, agg.errors, agg.abandoned, last."lastStartedAt", last."lastStatus", last."lastError"
      FROM agg JOIN last USING (system, trigger)`;
    return new Map(
      rows.map((r) => [
        `${r.system}|${r.trigger}`,
        {
          count24h: Number(r.count),
          errors24h: Number(r.errors),
          abandoned24h: Number(r.abandoned),
          lastStartedAt: r.lastStartedAt,
          lastStatus: r.lastStatus,
          lastError: r.lastError,
        },
      ]),
    );
  }
}

function mergeRuns(parts: Array<RunEvidence | undefined>): RunEvidence | null {
  const present = parts.filter((p): p is RunEvidence => !!p);
  if (!present.length) return null;
  const newest = present.reduce((a, b) => ((a.lastStartedAt?.getTime() ?? 0) >= (b.lastStartedAt?.getTime() ?? 0) ? a : b));
  return {
    count24h: present.reduce((n, p) => n + p.count24h, 0),
    errors24h: present.reduce((n, p) => n + p.errors24h, 0),
    abandoned24h: present.reduce((n, p) => n + p.abandoned24h, 0),
    lastStartedAt: newest.lastStartedAt,
    lastStatus: newest.lastStatus,
    lastError: newest.lastError,
  };
}
