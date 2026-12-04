import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionSchedulerService } from './execution-scheduler.service';

/**
 * The trading-day calendar is stubbed to `true`.
 *
 * These tests are about WHEN the tick emits, not about which days the NSE is
 * open — `market-calendar.spec.ts` owns that, and pinning a real date here
 * would make this suite fail on a holiday for a reason unrelated to events.
 * It also keeps the suite hermetic: the calendar is re-exported from
 * `@tradew/market-data`, a workspace package that need not be built for this.
 */
vi.mock('../discipline/market-calendar', () => ({ isTradingDay: () => true }));
import { LearningEventService } from './learning-event.service';
import {
  LEARNING_CYCLE_FAILED,
  LEARNING_CYCLE_STARTED,
  LEARNING_CYCLE_SUCCEEDED,
  LEARNING_EVENT_TYPES,
  buildCycleFailedMetadata,
  buildCycleSucceededMetadata,
} from './learning-events';

/**
 * The learning cycle's audit trail.
 *
 * Two properties decide whether this is worth having, and both are asserted
 * here rather than trusted:
 *
 *  1. **An audit write can never break the cycle.** `learnTick` stamps
 *     `lastLearnedDate` only on success, so an escaping write error would make
 *     the cycle re-run every five minutes for the rest of the day.
 *  2. **A cycle that found nothing is distinguishable from a cycle that never
 *     ran.** That ambiguity is the entire reason these events exist, so a
 *     zero-candidate run must still produce a `succeeded` row carrying zeros.
 */

function fakePrisma(create = vi.fn().mockResolvedValue({})) {
  return { prisma: { auditEvent: { create } } as never, create };
}

describe('learning audit events', () => {
  describe('event names follow the AuditEvent convention', () => {
    it('is dotted lowercase, not SCREAMING_SNAKE', () => {
      // Every existing eventType in the column is dotted lowercase
      // (`runtime.startup`, `execution.profile.rebound`). A different shape
      // here would read as another system's event in the same column.
      for (const type of LEARNING_EVENT_TYPES) {
        expect(type).toMatch(/^[a-z][a-z0-9.-]*$/);
        expect(type.startsWith('execution.learning.cycle.')).toBe(true);
      }
    });

    it('names all three outcomes, so a crash is visible as a gap', () => {
      // started with no terminal event = the process died mid-cycle. That
      // inference only works if all three exist.
      expect(LEARNING_EVENT_TYPES).toEqual([
        LEARNING_CYCLE_STARTED,
        LEARNING_CYCLE_SUCCEEDED,
        LEARNING_CYCLE_FAILED,
      ]);
    });
  });

  describe('a write failure degrades observability and nothing else', () => {
    it('does not propagate when the audit insert throws', async () => {
      const create = vi.fn().mockRejectedValue(new Error('relation "AuditEvent" does not exist'));
      const { prisma } = fakePrisma(create);
      const svc = new LearningEventService(prisma);

      // If any of these rejected, `learnTick` would skip stamping
      // `lastLearnedDate` and retry the cycle every five minutes.
      await expect(svc.cycleStarted('2026-12-04')).resolves.toBeUndefined();
      await expect(
        svc.cycleSucceeded({
          sessionDate: '2026-12-04',
          profilesReviewed: 1,
          candidatesCreated: 0,
          validated: 0,
          rejected: 0,
          inconclusive: 0,
          durationMs: 5,
        }),
      ).resolves.toBeUndefined();
      await expect(
        svc.cycleFailed({ sessionDate: '2026-12-04', error: new Error('boom'), durationMs: 5 }),
      ).resolves.toBeUndefined();
    });
  });

  describe('what reaches the row', () => {
    it('writes the started event with the session date and no user', async () => {
      const { prisma, create } = fakePrisma();
      await new LearningEventService(prisma).cycleStarted('2026-12-04');

      expect(create).toHaveBeenCalledTimes(1);
      const data = create.mock.calls[0][0].data;
      expect(data.eventType).toBe(LEARNING_CYCLE_STARTED);
      expect(data.metadata).toEqual({ sessionDate: '2026-12-04' });
      // A scheduled job belongs to nobody in particular.
      expect(data.userId).toBeUndefined();
    });

    it('records a cycle that reviewed profiles and proposed nothing', () => {
      // THE case this whole mechanism exists for. Below the proposers' sample
      // floors — and a profile only ever reads its own symbol's trades — the
      // cycle correctly emits no candidate, and that must not be allowed to
      // look like a cycle that never ran.
      const metadata = buildCycleSucceededMetadata({
        sessionDate: '2026-12-04',
        profilesReviewed: 4,
        candidatesCreated: 0,
        validated: 0,
        rejected: 0,
        inconclusive: 0,
        durationMs: 812,
      });

      expect(metadata.profilesReviewed).toBe(4);
      expect(metadata.candidatesCreated).toBe(0);
      expect(metadata.durationMs).toBe(812);
      // "It ran, reviewed four profiles, and honestly found nothing."
      expect(metadata).toMatchObject({ validation: { validated: 0, rejected: 0, inconclusive: 0 } });
    });

    it('states that nothing was applied, because nothing ever is', () => {
      // Promotion is an operator act with no scheduled caller. `applied: 0` is
      // a property of the cycle rather than an outcome of one run, so it is
      // stated in the row instead of left for a reader to infer.
      const metadata = buildCycleSucceededMetadata({
        sessionDate: '2026-12-04',
        profilesReviewed: 2,
        candidatesCreated: 3,
        validated: 1,
        rejected: 1,
        inconclusive: 1,
        durationMs: 10,
      });
      expect(metadata.applied).toBe(0);
    });

    it('keeps the error message and drops the stack', () => {
      const err = new Error('journal read timed out');
      const metadata = buildCycleFailedMetadata({
        sessionDate: '2026-12-04',
        error: err,
        durationMs: 44,
      });

      expect(metadata).toEqual({
        sessionDate: '2026-12-04',
        error: 'journal read timed out',
        durationMs: 44,
      });
      // The admin page renders this column. A stack is how an internal path
      // ends up on a screen, and it is already in the service log.
      expect(JSON.stringify(metadata)).not.toContain('at ');
    });

    it('survives a thrown non-Error', () => {
      // `catch (err)` is `unknown`; a rejected string would otherwise write
      // `undefined` into the one field a reader needs.
      expect(
        buildCycleFailedMetadata({ sessionDate: '2026-12-04', error: 'socket hang up', durationMs: 1 }).error,
      ).toBe('socket hang up');
    });

    it('carries no symbol, account handle or P&L figure', () => {
      // An audit row is readable by anyone who can read the audit page. The
      // cycle's counts are safe there; its trade details are not.
      const succeeded = JSON.stringify(
        buildCycleSucceededMetadata({
          sessionDate: '2026-12-04',
          profilesReviewed: 1,
          candidatesCreated: 1,
          validated: 1,
          rejected: 0,
          inconclusive: 0,
          durationMs: 7,
        }),
      );
      for (const leak of ['pnl', 'symbol', 'account', 'realized', '₹']) {
        expect(succeeded.toLowerCase()).not.toContain(leak.toLowerCase());
      }
    });
  });
});

/**
 * The scheduler's half of the contract.
 *
 * The events above are only worth having if `learnTick` emits them at the
 * right moments, so these drive the real tick with fakes around it rather
 * than asserting the intent in prose.
 */
describe('learnTick emits at the right moments', () => {
  // 16:30 IST, past the 15:45 cutoff. The calendar is stubbed above, so this
  // only has to clear the minute-of-day guard.
  const AFTER_CLOSE = new Date('2026-12-01T11:00:00Z');

  function harness(opts: { isLeader?: boolean; throws?: boolean } = {}) {
    const calls: string[] = [];
    const events = {
      cycleStarted: vi.fn(async () => void calls.push('started')),
      cycleSucceeded: vi.fn(async () => void calls.push('succeeded')),
      cycleFailed: vi.fn(async () => void calls.push('failed')),
    };
    const learning = {
      runDailyCycle: vi.fn(async () => {
        if (opts.throws) throw new Error('journal read timed out');
        return { sessionDate: '2026-12-01', cycles: [{ candidates: 2 }, { candidates: 0 }] };
      }),
      validatePending: vi.fn(async () => ({ validated: 1, rejected: 0, inconclusive: 1 })),
    };
    const leader = { register: () => {}, isLeader: () => opts.isLeader !== false } as never;
    const service = new ExecutionSchedulerService(
      {} as never, {} as never, {} as never, leader, learning as never, events as never,
    );
    Object.defineProperty(service, 'logger', {
      value: { log: () => {}, warn: () => {}, error: () => {} },
      configurable: true,
    });
    return { service, events, learning, calls };
  }

  const tick = (h: { service: ExecutionSchedulerService }) =>
    (h.service as unknown as { learnTick(): Promise<void> }).learnTick();

  beforeEach(() => vi.useFakeTimers({ now: AFTER_CLOSE }));
  afterEach(() => vi.useRealTimers());

  it('emits nothing at all when this replica is not the leader', async () => {
    // The guard that matters most for row volume: every replica ticks, only
    // one holds the lease. Emitting before the lease check would multiply the
    // trail by the replica count and make it unreadable.
    const h = harness({ isLeader: false });
    await tick(h);
    expect(h.calls).toEqual([]);
    expect(h.learning.runDailyCycle).not.toHaveBeenCalled();
  });

  it('emits nothing on a tick that has already run today', async () => {
    // The learn timer fires every 5 minutes and the cycle runs once. ~288
    // "nothing happened" rows a day would bury the one that matters.
    const h = harness();
    await tick(h);
    expect(h.calls).toEqual(['started', 'succeeded']);

    h.calls.length = 0;
    await tick(h); // same day, lastLearnedDate now stamped
    expect(h.calls).toEqual([]);
  });

  it('emits started then succeeded, with the counts summed across profiles', async () => {
    const h = harness();
    await tick(h);

    expect(h.calls).toEqual(['started', 'succeeded']);
    expect(h.events.cycleSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({
        profilesReviewed: 2,
        candidatesCreated: 2, // 2 + 0, summed — not the profile count
        validated: 1,
        rejected: 0,
        inconclusive: 1,
      }),
    );
  });

  it('emits failed and leaves the day unstamped, so the next tick retries', async () => {
    // The property that makes a failure recoverable rather than a silent
    // skipped day — and the reason an audit write must never throw.
    const h = harness({ throws: true });
    await tick(h);
    expect(h.calls).toEqual(['started', 'failed']);

    h.calls.length = 0;
    await tick(h);
    expect(h.calls).toEqual(['started', 'failed']); // retried, not skipped
  });
});
