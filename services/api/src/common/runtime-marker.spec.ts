/**
 * Telling "the stack was off" apart from "the stack was broken".
 *
 * The audit found activity on nine days since September and no way to say
 * which gaps were the machine being off. These tests pin the distinction, and
 * — more importantly — pin the cases where the honest answer is `unknown`,
 * because a confident wrong answer here is worse than no answer: it would
 * either manufacture an incident or explain away a real one.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildRuns,
  classifyGap,
  RUNTIME_EVENT_TYPES,
  RUNTIME_STARTED,
  RUNTIME_STOPPED,
  type RuntimeMarkerRow,
  type RuntimeRun,
} from './runtime-marker';
import { isDeploymentEvent, isSecurityEvent } from '../graph/graph.projection';
import { RuntimeMarkerService } from './runtime-marker.service';
import type { PrismaService } from '../prisma/prisma.service';
import { LeaderElectionService, RUNTIME_HEARTBEAT_JOB } from './leader-election';

const T = (iso: string) => new Date(iso);

const start = (at: string, bootId: string, meta: Record<string, unknown> = {}): RuntimeMarkerRow => ({
  eventType: RUNTIME_STARTED,
  createdAt: T(at),
  metadata: { bootId, pid: 1234, version: '0.1.0', loops: { paperExecution: true }, ...meta },
});

const stop = (at: string, bootId: string): RuntimeMarkerRow => ({
  eventType: RUNTIME_STOPPED,
  createdAt: T(at),
  metadata: { bootId },
});

describe('the event names', () => {
  it('never match the auth perceptor’s substring filter', () => {
    // `AuthAnomalyPerceptor.sense` selects audit rows with
    // `eventType: { contains: 'fail' }` and turns the count into an
    // authentication-anomaly percept. A name like `runtime.start-failed`
    // would be read as credential stuffing. A comment would not stop the
    // next name; this does.
    for (const name of RUNTIME_EVENT_TYPES) {
      expect(name).not.toMatch(/fail/i);
    }
  });

  it('land as deployment events on the system graph, not security events', () => {
    // Reusing the existing classifiers rather than adding one — but only if
    // they actually classify these names, which is what this asserts.
    for (const name of RUNTIME_EVENT_TYPES) {
      expect(isDeploymentEvent(name)).toBe(true);
      expect(isSecurityEvent(name)).toBe(false);
    }
  });
});

describe('buildRuns', () => {
  it('pairs a stop to its start by boot id, not by time order', () => {
    // Two runs whose rows interleave. Stitching by time would close run A
    // with run B's stop and report both endings wrongly.
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), start('2026-12-01T09:05:00Z', 'B'), stop('2026-12-01T09:10:00Z', 'A')],
      null,
    );
    const a = runs.find((r) => r.bootId === 'A')!;
    const b = runs.find((r) => r.bootId === 'B')!;
    expect(a.ending).toEqual({ kind: 'stopped-cleanly', at: T('2026-12-01T09:10:00Z') });
    expect(b.ending.kind).toBe('no-stop-recorded');
  });

  it('calls the live run running by THIS process’s boot id, not by newest', () => {
    // A start write can fail while the process serves happily, so the newest
    // start row is not proof of what is running. The reader's own id is.
    const rows = [start('2026-12-01T09:00:00Z', 'mine'), start('2026-12-01T09:05:00Z', 'other')];
    expect(buildRuns(rows, 'mine').find((r) => r.bootId === 'mine')!.ending.kind).toBe('running');
    expect(buildRuns(rows, 'mine').find((r) => r.bootId === 'other')!.ending.kind).toBe('no-stop-recorded');
  });

  it('never reports a missing stop as a crash', () => {
    // On this machine `taskkill /F` is the NORMAL stop path and delivers no
    // signal, so a missing stop row is what an ordinary restart looks like.
    // Calling it a crash would replace an unexplained gap with an invented
    // incident.
    const runs = buildRuns([start('2026-12-01T09:00:00Z', 'A')], null);
    expect(runs[0]!.ending.kind).toBe('no-stop-recorded');
    expect(JSON.stringify(runs)).not.toMatch(/crash/i);
  });

  it('takes a killed run’s last-seen from the NEXT run’s boot-time reading', () => {
    // This is the whole mechanism: run N+1 reads `JobLease.renewedAt` before
    // it registers anything, so it knows when run N was last alive. Run N
    // could not have recorded its own death.
    const runs = buildRuns(
      [
        start('2026-12-01T09:00:00Z', 'A'),
        start('2026-12-02T09:00:00Z', 'B', { previousRunLastSeenAt: '2026-12-01T15:31:40.000Z' }),
      ],
      null,
    );
    const a = runs.find((r) => r.bootId === 'A')!;
    expect(a.ending).toEqual({
      kind: 'no-stop-recorded',
      lastSeenAt: T('2026-12-01T15:31:40.000Z'),
    });
  });

  it('leaves last-seen null when the next run could not read the heartbeat', () => {
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), start('2026-12-02T09:00:00Z', 'B')],
      null,
    );
    expect(runs.find((r) => r.bootId === 'A')!.ending).toEqual({
      kind: 'no-stop-recorded',
      lastSeenAt: null,
    });
  });

  it('discards a last-seen instant from before the run even started', () => {
    // Evidence about some OTHER run — a stale heartbeat row, or a reading
    // taken while a different process held the lease. Claiming a run died
    // before it began would be worse than admitting the ending is unknown.
    const runs = buildRuns(
      [
        start('2026-12-02T09:00:00Z', 'A'),
        start('2026-12-02T10:00:00Z', 'B', { previousRunLastSeenAt: '2026-12-01T08:00:00Z' }),
      ],
      null,
    );
    expect(runs.find((r) => r.bootId === 'A')!.ending).toEqual({
      kind: 'no-stop-recorded',
      lastSeenAt: null,
    });
  });

  it('measures how long nothing was running before a run', () => {
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), stop('2026-12-01T10:00:00Z', 'A'), start('2026-12-01T12:00:00Z', 'B')],
      null,
    );
    expect(runs.find((r) => r.bootId === 'B')!.offForMsBefore).toBe(2 * 3_600_000);
    // Nothing is known to precede the first run on record.
    expect(runs.find((r) => r.bootId === 'A')!.offForMsBefore).toBeNull();
  });

  it('leaves the off-duration null when the previous run’s end is unknown', () => {
    // An unmeasured end must not become a measured gap.
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), start('2026-12-02T09:00:00Z', 'B')],
      null,
    );
    expect(runs.find((r) => r.bootId === 'B')!.offForMsBefore).toBeNull();
  });

  it('returns newest first, and keeps the loop flags and version', () => {
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), start('2026-12-02T09:00:00Z', 'B')],
      null,
    );
    expect(runs.map((r) => r.bootId)).toEqual(['B', 'A']);
    expect(runs[0]!.loops).toEqual({ paperExecution: true });
    expect(runs[0]!.version).toBe('0.1.0');
  });

  it('ignores rows with no boot id rather than inventing one', () => {
    const rows: RuntimeMarkerRow[] = [
      { eventType: RUNTIME_STARTED, createdAt: T('2026-12-01T09:00:00Z'), metadata: null },
      start('2026-12-01T10:00:00Z', 'A'),
    ];
    expect(buildRuns(rows, null).map((r) => r.bootId)).toEqual(['A']);
  });

  it('keeps the earliest stop when a boot id has two', () => {
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), stop('2026-12-01T10:00:00Z', 'A'), stop('2026-12-01T11:00:00Z', 'A')],
      null,
    );
    expect(runs[0]!.ending).toEqual({ kind: 'stopped-cleanly', at: T('2026-12-01T10:00:00Z') });
  });

  it('discards an unparseable last-seen instead of passing it through', () => {
    const runs = buildRuns(
      [start('2026-12-01T09:00:00Z', 'A'), start('2026-12-02T09:00:00Z', 'B', { previousRunLastSeenAt: 'not a date' })],
      null,
    );
    expect(runs.find((r) => r.bootId === 'A')!.ending).toEqual({
      kind: 'no-stop-recorded',
      lastSeenAt: null,
    });
  });
});

describe('classifyGap — is this silence a fault?', () => {
  const NOW = T('2026-12-04T12:00:00Z');

  const runsFrom = (rows: RuntimeMarkerRow[], boot: string | null = null) => buildRuns(rows, boot);

  it('says the stack was off, so silence is correct', () => {
    // The Phase 4.2 requirement itself: monitoring must not read the stack
    // being off as an outage.
    const runs = runsFrom([
      start('2026-11-20T09:00:00Z', 'A'),
      stop('2026-11-20T10:00:00Z', 'A'),
      start('2026-12-01T09:00:00Z', 'B'),
      stop('2026-12-01T10:00:00Z', 'B'),
    ]);
    const read = classifyGap(T('2026-11-25T00:00:00Z'), T('2026-11-26T00:00:00Z'), runs, NOW);
    expect(read.verdict).toBe('stack-was-off');
    expect(read.coveredMs).toBe(0);
    expect(read.detail).toContain('nothing here to investigate');
  });

  it('says a covered window that produced nothing is a real fault', () => {
    const runs = runsFrom([start('2026-12-01T00:00:00Z', 'A'), stop('2026-12-03T00:00:00Z', 'A')]);
    const read = classifyGap(T('2026-12-01T10:00:00Z'), T('2026-12-01T18:00:00Z'), runs, NOW);
    expect(read.verdict).toBe('running-and-silent');
    expect(read.detail).toContain('NOT explained');
  });

  it('counts a still-running run up to now, and no further', () => {
    const runs = runsFrom([start('2026-12-04T06:00:00Z', 'live')], 'live');
    const read = classifyGap(T('2026-12-04T07:00:00Z'), T('2026-12-04T11:00:00Z'), runs, NOW);
    expect(read.verdict).toBe('running-and-silent');
    expect(read.coveredMs).toBe(4 * 3_600_000);
  });

  it('reports a partly covered window as partly covered', () => {
    const runs = runsFrom([start('2026-12-01T12:00:00Z', 'A'), stop('2026-12-01T13:00:00Z', 'A')]);
    const read = classifyGap(T('2026-12-01T11:00:00Z'), T('2026-12-01T14:00:00Z'), runs, NOW);
    expect(read.verdict).toBe('partly-covered');
    expect(read.coveredMs).toBe(3_600_000);
    expect(read.detail).toContain('judge only the covered part');
  });

  it('is unknown with no markers at all — not "off"', () => {
    // Everything before this ships reads this way, including the
    // September–December gaps the audit lists. They are NOT explained
    // retroactively, and must not be reported as explained.
    const read = classifyGap(T('2026-09-01T00:00:00Z'), T('2026-09-02T00:00:00Z'), [], NOW);
    expect(read.verdict).toBe('unknown');
    expect(read.detail).toContain('not evidence of an outage');
  });

  it('is unknown for a window that predates the oldest marker', () => {
    // The dangerous case. Nothing covers the window, but the reason is that
    // records start later — not that the machine was off. Answering
    // "stack-was-off" here would explain away a real historical outage.
    const runs = runsFrom([start('2026-12-01T09:00:00Z', 'A'), stop('2026-12-01T10:00:00Z', 'A')]);
    const read = classifyGap(T('2026-09-01T00:00:00Z'), T('2026-09-02T00:00:00Z'), runs, NOW);
    expect(read.verdict).toBe('unknown');
    expect(read.detail).toContain('no record of what was running');
  });

  it('does not count a run with no measured end as covering anything', () => {
    // A start proves the process was up at one instant, not across a window.
    const runs = runsFrom([start('2026-12-01T09:00:00Z', 'A'), start('2026-12-03T09:00:00Z', 'B')]);
    const read = classifyGap(T('2026-12-01T10:00:00Z'), T('2026-12-01T11:00:00Z'), runs, NOW);
    expect(read.coveredMs).toBe(0);
  });

  it('never reports more coverage than the window is long', () => {
    // Two replicas overlap. Summing raw intervals would exceed the window and
    // make a partly covered window look fully covered.
    const runs: RuntimeRun[] = [
      { bootId: 'A', startedAt: T('2026-12-01T09:00:00Z'), ending: { kind: 'stopped-cleanly', at: T('2026-12-01T12:00:00Z') }, offForMsBefore: null, loops: {}, version: null, pid: null },
      { bootId: 'B', startedAt: T('2026-12-01T09:30:00Z'), ending: { kind: 'stopped-cleanly', at: T('2026-12-01T11:00:00Z') }, offForMsBefore: null, loops: {}, version: null, pid: null },
    ];
    const read = classifyGap(T('2026-12-01T09:00:00Z'), T('2026-12-01T12:00:00Z'), runs, NOW);
    expect(read.coveredMs).toBe(3 * 3_600_000);
    expect(read.coveredMs).toBeLessThanOrEqual(read.windowMs);
  });
});

describe('the heartbeat read that the whole mechanism rests on', () => {
  /**
   * Records every statement this service issues, in order, so the ONE
   * ordering property the design depends on can be asserted rather than
   * reasoned about.
   */
  function leaderHarness(existing: Array<{ renewedAt: Date | null }> = []) {
    const sql: string[] = [];
    /**
     * The read is made DELIBERATELY SLOW and every step is logged, because
     * the property under test is completion order, not issue order. A
     * snapshot that is issued first but never awaited still issues first —
     * so an assertion about issue order passes on the broken code, which was
     * the first version of this test.
     */
    const steps: string[] = [];
    const prisma = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const text = Array.from(strings).join('?');
        sql.push(text);
        if (/SELECT/i.test(text)) {
          steps.push('read-issued');
          await new Promise((resolve) => setTimeout(resolve, 10));
          steps.push('read-resolved');
          return existing;
        }
        steps.push('write-issued');
        return [{ expiresAt: new Date(Date.now() + 30_000) }];
      }),
      $executeRaw: vi.fn(async () => 0),
    } as unknown as PrismaService;
    const service = new LeaderElectionService(prisma);
    Object.defineProperty(service, 'logger', {
      value: { log: () => {}, warn: () => {}, error: () => {} },
      configurable: true,
    });
    return { service, sql, steps };
  }

  it('has FINISHED reading the heartbeat before it issues the first write', async () => {
    // The load-bearing order, and the whole mechanism rests on it:
    // `acquireOrRenew` sets `renewedAt = NOW()` on takeover, so a write that
    // reached the database first would destroy the previous run's last-seen
    // instant and every gap would then read as zero.
    //
    // Asserted on COMPLETION order. The first version of this test compared
    // issue order and passed even with the snapshot un-awaited, which is
    // exactly the regression it is here to catch.
    const h = leaderHarness([{ renewedAt: new Date('2026-12-03T15:31:40Z') }]);
    // Some job must be registered for any write to be issued at all; the
    // service no longer registers one of its own.
    h.service.register('matching-engine');
    await h.service.onModuleInit();
    await Promise.resolve();
    try {
      expect(h.steps.indexOf('read-resolved')).toBeGreaterThanOrEqual(0);
      expect(h.steps.indexOf('write-issued')).toBeGreaterThanOrEqual(0);
      expect(h.steps.indexOf('read-resolved')).toBeLessThan(h.steps.indexOf('write-issued'));
      // And the value actually reached the service.
      expect(h.service.previousRunLastSeenAt()?.toISOString()).toBe('2026-12-03T15:31:40.000Z');
    } finally {
      await h.service.onModuleDestroy();
    }
  });

  it('reads one dedicated row, not a maximum over the table', async () => {
    // `services/sentinel-py/app/core/lease.py` writes this table from another
    // process. A MAX would read ITS heartbeat whenever it outlived the API,
    // so an API down for days would report an off-interval of seconds.
    const h = leaderHarness();
    await h.service.onModuleInit();
    try {
      const select = h.sql.find((q) => /SELECT/i.test(q))!;
      expect(select).toMatch(/WHERE "name" =/);
      expect(select).not.toMatch(/MAX/i);
    } finally {
      await h.service.onModuleDestroy();
    }
  });

  it('writes no lease of its own when nothing is registered', async () => {
    // Building the container must take no lease. See the moved registration.
    const h = leaderHarness();
    await h.service.onModuleInit();
    await Promise.resolve();
    try {
      expect(h.sql.some((q) => /INSERT/i.test(q))).toBe(false);
    } finally {
      await h.service.onModuleDestroy();
    }
  });

  it('reports unknown rather than failing to boot when the read throws', async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => { throw new Error('database is gone'); }),
      $executeRaw: vi.fn(async () => 0),
    } as unknown as PrismaService;
    const service = new LeaderElectionService(prisma);
    Object.defineProperty(service, 'logger', {
      value: { log: () => {}, warn: () => {}, error: () => {} },
      configurable: true,
    });
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.previousRunLastSeenAt()).toBeNull();
    await service.onModuleDestroy();
  });
});

/** The writer half. */
function harness(over: { fails?: boolean; lastSeen?: Date | null } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    auditEvent: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        if (over.fails) throw new Error('database is gone');
        created.push(args.data);
        return {};
      }),
      findMany: vi.fn(async () => []),
    },
  } as unknown as PrismaService;
  const registered: string[] = [];
  const leader = {
    previousRunLastSeenAt: () => over.lastSeen ?? null,
    register: (job: string) => registered.push(job),
    isLeader: () => false,
  } as unknown as LeaderElectionService;

  const service = new RuntimeMarkerService(prisma, leader);
  Object.defineProperty(service, 'logger', {
    value: { log: () => {}, warn: () => {}, error: () => {} },
    configurable: true,
  });
  return { service, prisma, created, registered };
}

describe('RuntimeMarkerService', () => {
  it('records a start with no user, no ip and no user agent', () => {
    // A boot belongs to nobody in particular. The audit page renders what it
    // is given, so inventing an actor here would put a fiction on that screen.
    const h = harness();
    return h.service.recordStart(T('2026-12-04T09:00:00Z')).then(() => {
      expect(h.created).toHaveLength(1);
      expect(h.created[0]!.eventType).toBe(RUNTIME_STARTED);
      expect(h.created[0]!.userId).toBeUndefined();
      expect(h.created[0]!.ip).toBeUndefined();
      expect(h.created[0]!.userAgent).toBeUndefined();
    });
  });

  it('writes the loop flags as booleans, never the env values', async () => {
    // An env value can carry a secret; a boolean cannot.
    const h = harness();
    process.env.PAPER_EXECUTION_ENABLED = 'true';
    delete process.env.AUTONOMOUS_ENGINE_ENABLED;
    try {
      await h.service.recordStart();
      const loops = (h.created[0]!.metadata as { loops: Record<string, unknown> }).loops;
      expect(loops.paperExecution).toBe(true);
      expect(loops.autonomousEngine).toBe(false);
      // The two that are ON unless switched off must not read as off.
      expect(loops.feedHealthWatch).toBe(true);
      expect(loops.squareOffSweep).toBe(true);
      for (const value of Object.values(loops)) expect(typeof value).toBe('boolean');
    } finally {
      delete process.env.PAPER_EXECUTION_ENABLED;
    }
  });

  it('persists the previous run’s last-seen, so the trail does not depend on a row that gets overwritten', async () => {
    // `JobLease.renewedAt` is rewritten by this process's first tick. Reading
    // it once and storing it is what makes the history durable.
    const h = harness({ lastSeen: T('2026-12-03T15:31:40Z') });
    await h.service.recordStart();
    expect((h.created[0]!.metadata as { previousRunLastSeenAt: string }).previousRunLastSeenAt).toBe(
      '2026-12-03T15:31:40.000Z',
    );
  });

  it('does not throw when the database is unreachable', async () => {
    // This runs right after `listen()`. A failed audit row must never bring
    // down a process that is already serving traffic.
    const h = harness({ fails: true });
    await expect(h.service.recordStart()).resolves.toBeUndefined();
  });

  it('writes the stop marker paired to its own boot id', async () => {
    const h = harness();
    await h.service.recordStart(T('2026-12-04T09:00:00Z'));
    await h.service.onModuleDestroy();
    const stopRow = h.created.find((r) => r.eventType === RUNTIME_STOPPED)!;
    expect((stopRow.metadata as { bootId: string }).bootId).toBe(h.service.bootId);
    expect((stopRow.metadata as { startedAt: string }).startedAt).toBe('2026-12-04T09:00:00.000Z');
  });

  it('writes the stop marker once, however often shutdown is called', async () => {
    const h = harness();
    await h.service.onModuleDestroy();
    await h.service.onModuleDestroy();
    expect(h.created.filter((r) => r.eventType === RUNTIME_STOPPED)).toHaveLength(1);
  });

  it('records the run even though this process holds no lease', async () => {
    // Deliberately NOT leader-gated: a process's own lifecycle is a fact about
    // that process, and gating it would leave a follower's run with no trace
    // at all — the exact blindness this closes.
    const h = harness();
    await h.service.recordStart();
    expect(h.created).toHaveLength(1);
  });

  it('registers the liveness heartbeat only once the stack is really serving', async () => {
    // Registered from `recordStart`, which `main.ts` calls after `listen()`
    // resolves — NOT from a lifecycle hook. A `verify:*` script that builds
    // the container against the real database would otherwise renew the
    // heartbeat while the API was down, collapsing the off-interval this
    // whole feature exists to measure.
    const h = harness();
    expect(h.registered).toEqual([]);
    await h.service.recordStart();
    expect(h.registered).toEqual([RUNTIME_HEARTBEAT_JOB]);
  });

  it('gives every run a distinct boot id', () => {
    expect(harness().service.bootId).not.toBe(harness().service.bootId);
  });
});
