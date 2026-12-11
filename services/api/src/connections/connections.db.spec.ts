/**
 * Connection monitoring against a REAL Postgres: deltas from several flushes
 * add up in one minute row, forwarded edges pass the ingress only for their
 * own caller, the monitor derives status from the stored traffic, and only
 * the lease holder records a transition.
 *
 *     TEST_DATABASE_URL=postgresql://…:5435/… npx vitest run src/connections/connections.db.spec.ts
 *
 * Skips without TEST_DATABASE_URL; refuses port 5433. Rows it writes are
 * marked and deleted afterwards.
 */
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LeaderElectionService } from '../common/leader-election';
import type { PrismaService } from '../prisma/prisma.service';
import { sanitizeBatch } from '../telemetry/telemetry-ingest.controller';
import { TelemetryService } from '../telemetry/telemetry.service';
import { ConnectionMonitorService } from './connection-monitor.service';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
const hasDatabase = DATABASE_URL.length > 0;
if (/:5433\//.test(DATABASE_URL)) {
  throw new Error('connections.db.spec refuses to run against port 5433 (the shared development database).');
}

const MARK = `p3test-${Date.now()}`;
const EDGE = 'api->live-feed:status';
const UNLISTED = 'api->sentinel:unlisted';

describe.skipIf(!hasDatabase)('connection monitoring (real Postgres)', () => {
  let prisma: PrismaClient;
  let telemetry: TelemetryService;
  let leaderOn = true;
  const leader = { register: () => undefined, isLeader: () => leaderOn } as unknown as LeaderElectionService;
  let monitor: ConnectionMonitorService;
  const windowStart = (() => {
    const t = Date.now();
    return t - (t % 60_000);
  })();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
    await prisma.$connect();
    telemetry = new TelemetryService(prisma as unknown as PrismaService, leader);
    monitor = new ConnectionMonitorService(prisma as unknown as PrismaService, telemetry, leader);
    // Clean slate for the edges this spec asserts on (they are test-only on 5435).
    await prisma.connectionEdgeMetric.deleteMany({ where: { edgeId: { in: [EDGE, UNLISTED, 'sentinel->live-feed:candles'] } } });
    await prisma.connectionStatusEvent.deleteMany({ where: { edgeId: { in: [EDGE, UNLISTED] } } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.connectionEdgeMetric.deleteMany({ where: { edgeId: { in: [EDGE, UNLISTED, 'sentinel->live-feed:candles'] } } });
    await prisma.connectionStatusEvent.deleteMany({ where: { edgeId: { in: [EDGE, UNLISTED] } } });
    await prisma.componentHeartbeat.deleteMany({ where: { instanceId: telemetry.instanceId } });
    await prisma.$disconnect();
  });

  const delta = (over: Partial<Parameters<TelemetryService['edge']>[0]> = {}) => ({
    edgeId: EDGE,
    windowStart,
    attempts: 2,
    successes: 2,
    failures: 0,
    latencyMsSum: 40,
    latencyMsMax: 25,
    latencySamples: [15, 25],
    lastSuccessAt: Date.now() - 1_000,
    lastErrorAt: null,
    lastError: null,
    freshnessMs: null,
    observedFrom: 'out' as const,
    ...over,
  });

  it('adds deltas from separate flushes into one minute row', async () => {
    telemetry.edge(delta());
    await telemetry.flush();
    telemetry.edge(delta({ attempts: 3, successes: 2, failures: 1, latencyMsSum: 300, latencyMsMax: 200, lastErrorAt: Date.now(), lastError: 'ECONNREFUSED on /status' }));
    await telemetry.flush();
    const rows = await prisma.connectionEdgeMetric.findMany({ where: { edgeId: EDGE } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 5, successes: 4, failures: 1, latencyMsMax: 200, lastError: 'ECONNREFUSED on /status' });
    expect(Number(rows[0].latencyMsSum)).toBe(340);
  });

  it('derives status from stored traffic, and a later success recovers it', async () => {
    let view = (await monitor.list()).find((c) => c.id === EDGE)!;
    expect(view.status).toBe('failing');
    expect(view.messages24h).toBe(5);
    telemetry.edge(delta({ attempts: 1, successes: 1, latencyMsSum: 10, latencyMsMax: 10, lastSuccessAt: Date.now() + 500 }));
    await telemetry.flush();
    view = (await monitor.list()).find((c) => c.id === EDGE)!;
    expect(['healthy', 'degraded']).toContain(view.status);
    expect(view.verified).toBe(true);
  });

  it('a forwarded edge is accepted only from its caller, and unlisted calls surface', async () => {
    const { batch } = sanitizeBatch('sentinel', {
      source: 'sentinel',
      instanceId: `${MARK}-s`,
      edges: [
        delta({ edgeId: 'sentinel->live-feed:candles' }),
        delta({ edgeId: EDGE }), // the API's link — not Sentinel's to report
        delta({ edgeId: 'sentinel->api:telemetry' }), // recorded by the receiver only
        delta({ edgeId: 'sentinel->live-feed:candles', attempts: 3, successes: 1, failures: 1 }), // inconsistent counts
      ],
    });
    expect(batch.edges.map((e) => e.edgeId)).toEqual(['sentinel->live-feed:candles']);
    telemetry.ingest('sentinel', batch, ['sentinel']);
    telemetry.edge(delta({ edgeId: UNLISTED }));
    await telemetry.flush();
    const views = await monitor.list();
    const unlisted = views.find((c) => c.id === UNLISTED)!;
    expect(unlisted.listed).toBe(false);
    expect(unlisted.toProcess).toBe('sentinel');
    expect(views.find((c) => c.id === 'sentinel->live-feed:candles')?.observedBy).toContain('sentinel:out');
  });

  it('records a transition once, and only on the lease holder', async () => {
    await prisma.connectionStatusEvent.deleteMany({ where: { edgeId: EDGE } });
    const follower = new ConnectionMonitorService(prisma as unknown as PrismaService, telemetry, { register: () => undefined, isLeader: () => false } as unknown as LeaderElectionService);
    const followerChanges = await follower.tick();
    expect(followerChanges.some((c) => c.edgeId === EDGE)).toBe(true);
    expect(await prisma.connectionStatusEvent.count({ where: { edgeId: EDGE } })).toBe(0);

    const changes = await monitor.tick();
    expect(changes.some((c) => c.edgeId === EDGE)).toBe(true);
    expect(await prisma.connectionStatusEvent.count({ where: { edgeId: EDGE } })).toBe(1);
    // Nothing changed: nothing written.
    await monitor.tick();
    expect(await prisma.connectionStatusEvent.count({ where: { edgeId: EDGE } })).toBe(1);

    const detail = await monitor.detail(EDGE);
    expect(detail.series.length).toBeGreaterThan(0);
    expect(detail.history[0].edgeId).toBe(EDGE);
  });
});
