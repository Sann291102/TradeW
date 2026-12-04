import { describe, expect, it, vi } from 'vitest';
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
      // THE case this whole mechanism exists for. With fewer than 8 trades in
      // any one strategy/regime bucket the proposer correctly emits nothing —
      // and that must not look like a cycle that never ran.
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
