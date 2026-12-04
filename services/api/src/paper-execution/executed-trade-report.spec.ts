/**
 * The property this file exists for: **an unmeasured row changes no reported
 * figure.**
 *
 * `brain:report` printed an expectancy of -74.49R over a population whose
 * measured expectancy was +0.05R, because two closed rows carried an exit
 * price of 0 with a full-loss P&L booked against it and the report averaged
 * them in. The owner read that number and believed the agents were losing
 * catastrophically. They were roughly break-even.
 *
 * So the assertions below are mostly RELATIONSHIPS rather than literals: add a
 * fictitious row to the input and the summary must be byte-identical. A test
 * pinned to -74.49 or to +0.05 would pass while the next fictitious row
 * silently moved both.
 */

import { describe, expect, it } from 'vitest';
import {
  countsAsInferred,
  exclusionReason,
  isDecisionByAgent,
  splitForReport,
  summariseExecuted,
} from './executed-trade-report';
import type { ClassifiableTrade } from './autonomous-journal';

/** A closed, long, properly-priced trade — the only kind that may be averaged. */
const measured = (over: Partial<ClassifiableTrade> = {}): ClassifiableTrade => ({
  positionStatus: 'CLOSED',
  direction: 'long',
  exitPrice: 120,
  exitReason: 'TARGET',
  realizedPnl: 1_000,
  actualFillPrice: 100,
  filledQuantity: 50,
  ...over,
});

/**
 * The shape of the rows that caused this. Both real GOLD rows looked like
 * this: closed, exit booked at zero, the entire fill price taken as the loss,
 * and an exit reason of STOP rather than EXPIRY — so nothing marks them as a
 * genuine total loss.
 */
const fictitious = (): ClassifiableTrade =>
  // The P&L is illustrative — what matters is that it equals the whole
  // position's cost, which is the signature of the defect: a loss computed
  // from an exit price of zero rather than from anything observed.
  measured({ exitPrice: 0, exitReason: 'STOP', realizedPnl: -100_000 });

const summarise = (trades: readonly ClassifiableTrade[], rs: readonly number[]) => {
  const split = splitForReport(trades.map((t, i) => ({ ...t, r: rs[i] ?? 0 })));
  return summariseExecuted(split.measured.map((t) => t.r));
};

describe('an unmeasured row changes no reported figure', () => {
  it('produces the SAME summary whether or not fictitious rows are present', () => {
    const real = [measured(), measured(), measured()];
    const realR = [1.2, -0.4, 0.3];

    const without = summarise(real, realR);
    const withFiction = summarise(
      [real[0], fictitious(), real[1], fictitious(), real[2]],
      [realR[0], -579.65, realR[1], -389.25, realR[2]],
    );

    // Not "close to" — identical. Any difference means a fictitious row
    // reached an aggregate.
    expect(withFiction).toEqual(without);
    expect(withFiction?.n).toBe(3);
  });

  it('keeps the expectancy on the correct side of zero, which is the whole point', () => {
    // The real failure in one assertion: three near-flat trades and two
    // fictitious total losses. Unfiltered, the mean is about -322R and the
    // report says catastrophe. Filtered, it is positive.
    const out = summarise(
      [measured(), fictitious(), measured(), fictitious(), measured()],
      [1.2, -579.65, -0.4, -389.25, 0.3],
    );
    expect(out).not.toBeNull();
    expect(out!.expectancy).toBeGreaterThan(0);
    expect(out!.n).toBe(3);
  });

  it('does not let a fictitious row create a verdict for a strategy that never traded', () => {
    // `agent-opening-range-expansion` was shown at -579.65R on the strength of
    // one row whose trade never really happened. With it excluded, the
    // strategy has NO measured trades, and `summariseExecuted` must return
    // null rather than a figure — there is nothing to report, which is a
    // different statement from a bad result.
    const split = splitForReport([fictitious()]);
    expect(split.measured).toEqual([]);
    expect(split.unmeasured).toHaveLength(1);
    expect(summariseExecuted(split.measured.map(() => -579.65))).toBeNull();
  });
});

describe('what counts as measured', () => {
  it('EXCLUDES a zero exit booked against a stop', () => {
    const split = splitForReport([fictitious()]);
    expect(split.unmeasured[0]?.population).toBe('exit-not-priced');
  });

  it('KEEPS a worthless expiry, because that is a real measured total loss', () => {
    // The delicate half. An option that expired worthless genuinely exited at
    // zero and the loss genuinely happened. Excluding it would hide real
    // losses and flatter every strategy that holds to expiry — the opposite
    // error, and a more dangerous one.
    const split = splitForReport([
      measured({ exitPrice: 0, exitReason: 'EXPIRY', realizedPnl: -5_000 }),
    ]);
    expect(split.measured).toHaveLength(1);
    expect(split.unmeasured).toEqual([]);
  });

  it('EXCLUDES a closed row with no P&L recorded at all', () => {
    const split = splitForReport([measured({ realizedPnl: null })]);
    expect(split.unmeasured[0]?.population).toBe('exit-not-priced');
  });

  it('EXCLUDES a non-long row, and says so rather than averaging it', () => {
    // There is one of these in the real data: NIFTY…PE, closed, exit 97.9,
    // direction not long. It is excluded because the excursion helpers the
    // learning cycle reuses are long-only, so its figures would be inverted.
    const split = splitForReport([measured({ direction: 'short' })]);
    expect(split.unmeasured[0]?.population).toBe('not-long');
  });

  it('carries the reason with each excluded row, so they can be named', () => {
    // An exclusion whose members are invisible cannot be checked, and the
    // report prints this list for exactly that reason.
    const split = splitForReport([fictitious(), measured({ direction: 'short' })]);
    expect(split.unmeasured.map((u) => u.population)).toEqual(['exit-not-priced', 'not-long']);
  });
});

describe('the populations a report must keep apart', () => {
  it('separates rows that are in NEITHER state from closed and open ones', () => {
    // Six such rows existed on 2026-12-04 — rejected orders, which reach no
    // state at all. The old report folded them into a total and named
    // neither, so 19 trades appeared as "0 open, 13 closed" and six vanished.
    const split = splitForReport([
      measured(),
      measured({ positionStatus: 'OPEN' }),
      measured({ positionStatus: 'FAILED' }),
      measured({ positionStatus: 'PENDING' }),
    ]);
    expect(split.measured).toHaveLength(1);
    expect(split.open).toHaveLength(1);
    expect(split.neither).toHaveLength(2);
    expect(split.unmeasured).toEqual([]);
  });

  it('accounts for every row exactly once', () => {
    // The invariant that makes the printed total trustworthy. Nothing may be
    // dropped and nothing double-counted.
    const rows = [
      measured(),
      measured({ positionStatus: 'OPEN' }),
      fictitious(),
      measured({ positionStatus: 'FAILED' }),
      measured({ direction: 'short' }),
      measured({ exitPrice: 0, exitReason: 'EXPIRY', realizedPnl: -1 }),
    ];
    const s = splitForReport(rows);
    expect(s.open.length + s.measured.length + s.unmeasured.length + s.neither.length).toBe(rows.length);
  });

  it('is empty and silent for a brain that has never executed anything', () => {
    const split = splitForReport([]);
    expect(split).toEqual({ open: [], measured: [], unmeasured: [], neither: [] });
    expect(summariseExecuted([])).toBeNull();
  });
});

describe('why a row was excluded', () => {
  it('does NOT claim a not-long row was never measured, because it was', () => {
    // The row this guards against is real: a lifecycle-proof PUT, closed at
    // 97.9 with a recorded P&L, direction 'short'. Its outcome is perfectly
    // well known. It is excluded because the excursion helpers the learning
    // cycle reuses are long-only — a fact about the arithmetic, not about the
    // market — and reporting it as unmeasured would be its own small lie.
    expect(exclusionReason('not-long')).not.toContain('never');
    expect(exclusionReason('not-long')).toContain('long-only');
  });

  it('says an unpriced exit is unknown, because that one really is', () => {
    expect(exclusionReason('exit-not-priced')).toContain('never priced');
  });

  it('gives every population its own sentence', () => {
    const populations = ['exit-not-priced', 'not-long', 'not-closed'] as const;
    const reasons = populations.map(exclusionReason);
    expect(new Set(reasons).size).toBe(populations.length);
    for (const r of reasons) expect(r.length).toBeGreaterThan(0);
  });
});

describe('whose decision a trade was', () => {
  it('READS the recorded origin rather than guessing at it', () => {
    expect(isDecisionByAgent({ origin: 'agent', setupId: 'anything-at-all' })).toBe(true);
    expect(isDecisionByAgent({ origin: 'verification', setupId: 'agent-trend-momentum' })).toBe(false);
    expect(isDecisionByAgent({ origin: 'backfill', setupId: 'agent-trend-momentum' })).toBe(false);
  });

  it('lets the recorded origin OVERRULE the legacy name list', () => {
    // The point of recording it. A row explicitly marked 'agent' is an agent
    // decision even if its setup happens to be named like a fixture, and a row
    // marked 'verification' is not one however ordinary its setup looks.
    expect(isDecisionByAgent({ origin: 'agent', setupId: 'lifecycle-proof' })).toBe(true);
  });

  it('falls back to the name list ONLY when no origin was recorded', () => {
    expect(isDecisionByAgent({ origin: null, setupId: 'lifecycle-proof' })).toBe(false);
    expect(isDecisionByAgent({ origin: null, setupId: 'agent-trend-momentum' })).toBe(true);
  });

  it('flags a row whose provenance had to be inferred, so the report can say so', () => {
    // Inferring from a setup name is weaker evidence than reading a column,
    // and a reader is entitled to know which of the two they are looking at.
    expect(countsAsInferred({ origin: null, setupId: 'lifecycle-proof' })).toBe(true);
    expect(countsAsInferred({ origin: 'verification', setupId: 'lifecycle-proof' })).toBe(false);
  });

  it('treats an unrecognised origin as not an agent decision', () => {
    // Fail closed. An origin nobody here knows how to read must not be
    // silently counted as a strategy result.
    expect(isDecisionByAgent({ origin: 'something-new', setupId: 'agent-trend-momentum' })).toBe(false);
  });
});

describe('summariseExecuted', () => {
  it('has no profit factor to report when nothing lost', () => {
    // Not a behaviour change: the caller already printed a dash for this by
    // re-deriving `grossLoss > 0` itself. The null moves that decision into
    // the function so the rule has one home. Printed output is unchanged.
    expect(summariseExecuted([1, 2, 3])?.profitFactor).toBeNull();
  });

  it('computes a profit factor from the gross win over the gross loss', () => {
    expect(summariseExecuted([2, -1])?.profitFactor).toBeCloseTo(2, 10);
  });

  it('counts a scratch trade as neither a win nor a loss', () => {
    const out = summariseExecuted([1, 0, -1]);
    expect(out?.wins).toBe(1);
    expect(out?.n).toBe(3);
    expect(out?.profitFactor).toBeCloseTo(1, 10);
  });

  it('takes the median from the sorted values, not from the input order', () => {
    expect(summariseExecuted([5, -5, 1])?.median).toBe(1);
    expect(summariseExecuted([1, 5, -5])?.median).toBe(1);
  });
});
