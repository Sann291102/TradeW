/**
 * A structured trace for the daily learning cycle.
 *
 * ## Why this exists
 *
 * Before this, the learning job's entire observable trace was two log lines —
 * a `logger.log` on success and a `logger.error` on failure. When the job was
 * registered BELOW the `PAPER_EXECUTION_ENABLED` gate it produced **neither**,
 * on the one configuration that actually trades. And silence from a job that
 * never ran is indistinguishable from silence from a job with nothing to do.
 *
 * That ambiguity is the whole reason the question "are the agents learning?"
 * took an audit to answer rather than a query. These three events remove it:
 * a `started` with no matching `succeeded` or `failed` is a crash, a `started`
 * that never appears is a job that never fired, and a `succeeded` carrying
 * zero candidates is a cycle that ran and honestly found nothing.
 *
 * ## No migration
 *
 * `AuditEvent` already has a nullable `userId`, a free-form `eventType`, a
 * `Json` metadata column and an index on `[eventType, createdAt]`, so this
 * ships with no schema change — exactly the argument `RuntimeMarkerService`
 * records for the boot markers. A diagnostic whose own deployment can fail is
 * a diagnostic you cannot rely on precisely when you need it.
 *
 * ## Naming
 *
 * Dotted lowercase, because that is what every existing `eventType` is
 * (`runtime.startup`, `execution.profile.rebound`,
 * `execution.agent-paper-trading.granted`). A `LEARNING_JOB_STARTED` would
 * read as a different system's event in the same column.
 */

/** A learning cycle began — emitted only once every guard has passed. */
export const LEARNING_CYCLE_STARTED = 'execution.learning.cycle.started';

/** A learning cycle finished and wrote its review. */
export const LEARNING_CYCLE_SUCCEEDED = 'execution.learning.cycle.succeeded';

/** A learning cycle threw. The day is NOT stamped, so the next tick retries. */
export const LEARNING_CYCLE_FAILED = 'execution.learning.cycle.failed';

/** The three, for a reader that wants the whole family in one query. */
export const LEARNING_EVENT_TYPES: readonly string[] = [
  LEARNING_CYCLE_STARTED,
  LEARNING_CYCLE_SUCCEEDED,
  LEARNING_CYCLE_FAILED,
];

/**
 * What the scheduler knows when a cycle finishes.
 *
 * `profilesReviewed` and `candidatesCreated` are separate on purpose. A cycle
 * that reviewed four profiles and created no candidate is the EXPECTED result
 * on a small sample — every proposer in `learning-cycle.ts` is gated on an
 * accumulated-history floor, and a profile's journal is scoped to its own
 * symbol — and must not be mistaken for a cycle that did nothing.
 */
export interface CycleSucceededFacts {
  sessionDate: string;
  profilesReviewed: number;
  candidatesCreated: number;
  validated: number;
  rejected: number;
  inconclusive: number;
  durationMs: number;
}

/**
 * Pure, so the shape of what gets recorded is assertable without a database.
 *
 * Only counts and a date. No symbol, no account handle, no P&L figure: an
 * audit row is read by whoever can read the audit page, and a learning cycle's
 * numbers are not the place to widen that.
 */
export function buildCycleSucceededMetadata(facts: CycleSucceededFacts): Record<string, unknown> {
  return {
    sessionDate: facts.sessionDate,
    profilesReviewed: facts.profilesReviewed,
    candidatesCreated: facts.candidatesCreated,
    validation: {
      validated: facts.validated,
      rejected: facts.rejected,
      inconclusive: facts.inconclusive,
    },
    durationMs: facts.durationMs,
    // Stated in the row rather than inferred by the reader. Promotion is an
    // operator act with no scheduled caller, so "nothing was applied" is a
    // property of the cycle, not an outcome of this particular run.
    applied: 0,
  };
}

/**
 * The failure row.
 *
 * The message only — never the stack. A stack in a `Json` column that the
 * admin page renders is how an internal path ends up on a screen, and the
 * stack is already in the service log beside this.
 */
export function buildCycleFailedMetadata(args: {
  sessionDate: string;
  error: unknown;
  durationMs: number;
}): Record<string, unknown> {
  return {
    sessionDate: args.sessionDate,
    error: args.error instanceof Error ? args.error.message : String(args.error),
    durationMs: args.durationMs,
  };
}
