/**
 * The registry against a REAL Postgres: heartbeats flushed by the real
 * TelemetryService, forwarded batches through the real ingress sanitiser,
 * runs attributed by (system, trigger), and history derived without writing.
 *
 *     TEST_DATABASE_URL=postgresql://…:5435/… npx vitest run src/registry/registry.db.spec.ts
 *
 * Skips without TEST_DATABASE_URL, and REFUSES port 5433 (the owner's
 * development database). Every row it writes carries the `p2test-` marker and
 * is deleted afterwards.
 */
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LeaderElectionService } from '../common/leader-election';
import type { PrismaService } from '../prisma/prisma.service';
import { sanitizeBatch } from '../telemetry/telemetry-ingest.controller';
import { TelemetryService } from '../telemetry/telemetry.service';
import { ABANDONED_RUN_MS, RegistryService } from './registry.service';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
const hasDatabase = DATABASE_URL.length > 0;
if (/:5433\//.test(DATABASE_URL)) {
  throw new Error('registry.db.spec refuses to run against port 5433 (the shared development database).');
}

const MARK = `p2test-${Date.now()}`;
const leader = { register: () => undefined, isLeader: () => true } as unknown as LeaderElectionService;

describe.skipIf(!hasDatabase)('registry (real Postgres)', () => {
  let prisma: PrismaClient;
  let telemetry: TelemetryService;
  let registry: RegistryService;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
    await prisma.$connect();
    telemetry = new TelemetryService(prisma as unknown as PrismaService, leader);
    registry = new RegistryService(prisma as unknown as PrismaService, telemetry);
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.componentHeartbeat.deleteMany({ where: { instanceId: { startsWith: MARK } } });
    await prisma.componentHeartbeat.deleteMany({ where: { instanceId: telemetry.instanceId } });
    await prisma.agentRun.deleteMany({ where: { runId: { startsWith: MARK } } });
    await prisma.$disconnect();
  });

  it('coalesces heartbeats per (component, instance) and counts beats and errors', async () => {
    const at = Date.now();
    telemetry.heartbeat({ componentId: 'api.square-off', status: 'ok', kind: 'cycle', detail: 'one', at: at - 2_000 });
    telemetry.heartbeat({ componentId: 'api.square-off', status: 'error', kind: 'cycle', error: 'db down', at: at - 1_000 });
    telemetry.heartbeat({ componentId: 'api.square-off', status: 'ok', kind: 'cycle', detail: 'three', at });
    await telemetry.flush();
    const row = await prisma.componentHeartbeat.findUnique({
      where: { componentId_instanceId: { componentId: 'api.square-off', instanceId: telemetry.instanceId } },
    });
    expect(row?.beatCount).toBe(3);
    expect(row?.errorCount).toBe(1);
    expect(row?.lastError).toBe('db down');
    expect(row?.status).toBe('ok');
    expect(row?.detail).toBe('three');

    // A second window adds to the same row instead of a new one.
    telemetry.heartbeat({ componentId: 'api.square-off', status: 'ok', kind: 'cycle', at: Date.now() });
    await telemetry.flush();
    const again = await prisma.componentHeartbeat.findMany({ where: { componentId: 'api.square-off', instanceId: telemetry.instanceId } });
    expect(again).toHaveLength(1);
    expect(again[0].beatCount).toBe(4);
  });

  it('a forwarded heartbeat is filed under the authenticated sender, and drives the status', async () => {
    const { batch } = sanitizeBatch('sentinel', {
      source: 'sentinel',
      instanceId: `${MARK}-sentinel`,
      heartbeats: [
        { componentId: 'sentinel.market-watch', status: 'ok', kind: 'cycle', detail: '4 symbol(s) swept', at: Date.now() },
        // Not Sentinel's to report — dropped by the sanitiser.
        { componentId: 'api.paper-execution', status: 'ok', kind: 'cycle', at: Date.now() },
      ],
    });
    telemetry.ingest('sentinel', batch, ['sentinel']);
    await telemetry.flush();
    const rows = await prisma.componentHeartbeat.findMany({ where: { instanceId: `${MARK}-sentinel` } });
    expect(rows.map((r) => r.componentId)).toEqual(['sentinel.market-watch']);
    expect(rows[0].process).toBe('sentinel');

    const snap = await registry.snapshot();
    const mw = snap.components.find((c) => c.id === 'sentinel.market-watch')!;
    expect(mw.status).toBe('running');
    expect(snap.remoteSenders.find((s) => s.source === 'sentinel')?.batches).toBeGreaterThan(0);
  });

  it('attributes Sentinel runs by trigger: Layer B observe runs are not the desk’s', async () => {
    const now = new Date();
    await prisma.agentRun.createMany({
      data: [
        { runId: `${MARK}-observe`, system: 'sentinel', trigger: 'observe', agentsRan: [], status: 'ok', startedAt: new Date(now.getTime() - 30_000) },
        { runId: `${MARK}-reason`, system: 'sentinel', trigger: 'reason', agentsRan: [], status: 'error', error: 'x', startedAt: new Date(now.getTime() - 3 * 3_600_000) },
      ],
    });
    const snap = await registry.snapshot(now);
    const orch = snap.components.find((c) => c.id === 'sentinel.orchestrator')!;
    const desk = snap.components.find((c) => c.id === 'sentinel.intelligence-desk')!;
    // The observe run at -30 s makes the orchestrator active; the desk's own
    // last run is 3 h old, so the desk must NOT be credited with the newer one.
    expect(orch.status === 'active' || orch.status === 'degraded').toBe(true);
    expect(new Date(desk.lastWorkAt!).getTime()).toBeLessThan(now.getTime() - 3_600_000);
  });

  it('derives abandoned runs at read time and never writes the row', async () => {
    const started = new Date(Date.now() - ABANDONED_RUN_MS - 60_000);
    await prisma.agentRun.create({
      data: { runId: `${MARK}-stuck`, system: 'sentinel', trigger: 'observe', agentsRan: [], status: 'running', confidence: 72, startedAt: started },
    });
    const detail = await registry.component('sentinel.orchestrator');
    const run = detail.history.runs.find((r) => r.runId === `${MARK}-stuck`)!;
    expect(run.abandoned).toBe(true);
    expect(run.confidence01).toBeCloseTo(0.72);
    const row = await prisma.agentRun.findUnique({ where: { runId: `${MARK}-stuck` } });
    expect(row?.status).toBe('running');
    expect(row?.confidence).toBe(72);
  });

  it('a forwarded run end cannot close a run of another system', async () => {
    await prisma.agentRun.create({
      data: { runId: `${MARK}-api-run`, system: 'autonomous', trigger: 'observe', agentsRan: [], status: 'running' },
    });
    const { batch } = sanitizeBatch('tradew-ai', {
      source: 'tradew-ai',
      instanceId: `${MARK}-ai`,
      runEnds: [{ runId: `${MARK}-api-run`, status: 'error', agentsRan: [], surfaced: false, error: 'spoofed', durationMs: 1, at: Date.now() }],
    });
    telemetry.ingest('tradew-ai', batch, ['tradew-ai']);
    await telemetry.flush();
    const row = await prisma.agentRun.findUnique({ where: { runId: `${MARK}-api-run` } });
    expect(row?.status).toBe('running');
    expect(row?.error).toBeNull();
  });

  it('every registered component gets a status, and nothing unmeasured is called healthy', async () => {
    const snap = await registry.snapshot();
    expect(snap.components.length).toBeGreaterThan(60);
    for (const c of snap.components) {
      if (c.status === 'running' || c.status === 'active') expect(c.lastWorkAt, c.id).not.toBeNull();
    }
  });
});
