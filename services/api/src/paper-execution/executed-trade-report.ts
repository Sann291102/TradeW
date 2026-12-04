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
 * -74.49R over a population measuring +0.02R; to show one strategy at -55.43R
 * over seven trades of which six were near flat; and to give a verdict at all
 * to a strategy whose only trade never really happened.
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

/**
 * Why a row is out, in the report's own words.
 *
 * One sentence per population, because they are NOT the same fact and saying
 * "its outcome was never measured" about all of them is its own small lie: a
 * `not-long` row has a perfectly good measured outcome and is excluded for a
 * reason that belongs to the learning cycle's maths, not to the market.
 */
export function exclusionReason(population: TradePopulation): string {
  switch (population) {
    case 'exit-not-priced':
      return 'the exit was never priced, so nobody knows what it did';
    case 'not-long':
      return 'not a long position — the excursion helpers it would feed are long-only';
    case 'not-closed':
      return 'not closed, so there is no outcome yet';
    case 'analysable':
      // Reachable only if a caller asks for the reason a measured row was
      // excluded, which would be a bug in the caller rather than here.
      return 'not excluded';
    default:
      return `excluded as ${String(population)}`;
  }
}

/**
 * Setup ids that are NOT strategies — the FALLBACK, for rows written before
 * `AutonomousTrade.origin` existed.
 *
 * `verify-trade-lifecycle.ts` drives the real executor with a synthetic
 * candidate to prove the lifecycle works, so the rows it leaves behind are
 * written by production code and were indistinguishable from trades the brain
 * decided on. They carry genuine fills and priced exits, so they are correctly
 * "measured" — the classifier is right to keep them — but they are not
 * evidence about any strategy, and at the current sample size one of them
 * moves the headline from +0.02R to +0.05R.
 *
 * Matching a setup NAME is a poor way to know that, which is why `origin` now
 * records it as data: see `isDecisionByAgent` below. This list remains ONLY
 * for rows that predate the column, whose origin is genuinely null. Do not add
 * to it — set `origin` at the call site instead.
 *
 * Nothing here filters rows out. Dropping rows on a name is how a dataset
 * quietly becomes the one you wanted; the report names them and prints both
 * figures so a reader can decide. Whether a verification script should write
 * into the live learning dataset at all is a separate question, and the
 * owner's.
 */
export const LEGACY_NON_STRATEGY_SETUP_IDS: readonly string[] = ['lifecycle-proof'];

/** A row's recorded provenance, plus the setup id for the legacy fallback. */
export interface TradeProvenance {
  /** `AutonomousTrade.origin`. Null on a row written before it existed. */
  origin: string | null;
  setupId: string;
}

/**
 * Was this trade a decision an AGENT made?
 *
 * Prefers the recorded `origin`, because that is the answer rather than a
 * guess at it. Falls back to the setup-name list only where `origin` is null —
 * a row written before the column existed — and the report says when it has
 * had to do that, so a reader knows which rows were identified and which were
 * inferred.
 */
export function isDecisionByAgent(trade: TradeProvenance): boolean {
  if (trade.origin != null) return trade.origin === 'agent';
  return !LEGACY_NON_STRATEGY_SETUP_IDS.includes(trade.setupId);
}

/** Rows whose provenance was inferred from a name rather than read. */
export function countsAsInferred(trade: TradeProvenance): boolean {
  return trade.origin == null;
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
    // `null`, not Infinity and not 0: a run with no losses has no ratio to
    // report. The caller used to re-derive the `grossLoss > 0` condition to
    // decide whether to print a dash, which is a second place for the same
    // rule to live; returning null moves that decision here. The printed
    // output is unchanged.
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
  };
}
