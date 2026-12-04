/**
 * Which executed trades a report may average, and the arithmetic over them.
 *
 * ## Why this is not inside brain-report.ts
 *
 * Because that is where it was, and it was wrong there. `brain:report`
 * computed every executed-trade figure from `positionStatus === 'CLOSED'`,
 * while the learning cycle computed its own from `classifyAutonomousTrade`,
 * which excludes a closed row whose exit was never priced. Two components
 * disagreed about what an outcome is, and the one a human reads was the wrong
 * one.
 *
 * Two unmeasured rows were enough to make that report print an expectancy of
 * -74.49R over a population whose measured expectancy was +0.05R; to show one
 * strategy at -55.43R over seven trades of which six were near flat; to give a
 * verdict at all to a strategy whose only trade never really happened; and to
 * overstate mean entry slippage by a factor of seven.
 *
 * A script cannot be unit-tested while it is a script. The rule and the
 * arithmetic live here so that a test can assert the property that matters —
 * **an unmeasured row changes no reported figure** — over the same code the
 * report runs, rather than over a copy of it.
 *
 * ## It excludes, it does not delete
 *
 * Nothing here mutates, and no caller should take an exclusion as licence to
 * clean a row away. The excluded rows are the evidence that something went
 * wrong; `scripts/quarantine-zero-exit-trades.ts` is what reconciles them.
 * `unmeasured` carries each row WITH its population so a caller can name them,
 * because an exclusion whose members are invisible cannot be checked.
 */

import { classifyAutonomousTrade, type ClassifiableTrade, type TradePopulation } from './autonomous-journal';

/** A row with an outcome the market decided, and one the report can average. */
export interface ExcludedTrade<T> {
  trade: T;
  /** Why it is out. Printed, so a reader can disagree with it. */
  population: TradePopulation;
}

export interface ReportPopulations<T> {
  open: T[];
  /**
   * Closed AND analysable. Every aggregate a report prints must come from
   * this list and from no other.
   */
  measured: T[];
  /** Closed, but excluded — with the reason, for naming them. */
  unmeasured: ExcludedTrade<T>[];
  /**
   * Neither open nor closed. A rejected order reaches no state at all, so
   * these are not positions that are running, and a report that folds them
   * into a total without saying so loses rows. On 2026-12-04 there were six,
   * and nothing in the system named them.
   */
  neither: T[];
}

/**
 * Split executed trades into the populations a report must keep apart.
 *
 * `open` and `neither` are taken from `positionStatus` because that is what
 * they are; `measured` and `unmeasured` are decided by the learning cycle's
 * own classifier, never by a status string, so the two can never drift again.
 */
export function splitForReport<T extends ClassifiableTrade>(trades: readonly T[]): ReportPopulations<T> {
  const open: T[] = [];
  const measured: T[] = [];
  const unmeasured: ExcludedTrade<T>[] = [];
  const neither: T[] = [];

  for (const trade of trades) {
    if (trade.positionStatus === 'OPEN') {
      open.push(trade);
      continue;
    }
    if (trade.positionStatus !== 'CLOSED') {
      neither.push(trade);
      continue;
    }
    const population = classifyAutonomousTrade(trade);
    if (population === 'analysable') measured.push(trade);
    else unmeasured.push({ trade, population });
  }

  return { open, measured, unmeasured, neither };
}

export interface ExecutedSummary {
  /** How many trades the figures below are computed from. */
  n: number;
  wins: number;
  /** Mean R. The number a reader takes as "is this working". */
  expectancy: number;
  median: number;
  /** Gross win over gross loss. `null` when nothing lost, since x/0 is not ∞. */
  profitFactor: number | null;
}

/**
 * The executed-trade arithmetic, over whatever list it is handed.
 *
 * Takes R multiples rather than rows so that the caller's choice of
 * population is explicit at the call site: `summariseExecuted(split.measured)`
 * reads as a decision, where `summariseExecuted(closed)` would read as an
 * oversight — which is how the defect this replaces looked in review.
 */
export function summariseExecuted(rMultiples: readonly number[]): ExecutedSummary | null {
  if (rMultiples.length === 0) return null;

  const rs = [...rMultiples];
  const sorted = [...rs].sort((a, b) => a - b);
  const grossWin = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(rs.filter((r) => r < 0).reduce((a, b) => a + b, 0));

  return {
    n: rs.length,
    wins: rs.filter((r) => r > 0).length,
    expectancy: rs.reduce((a, b) => a + b, 0) / rs.length,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    // Not Infinity, and not 0. A run with no losses has no ratio to report,
    // and printing 0.00 for it — which is what the old inline expression did
    // when grossLoss was 0 — says the opposite of the truth.
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
  };
}
