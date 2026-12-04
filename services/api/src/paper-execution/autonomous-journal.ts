/**
 * The brain's real trades, in the shape the learning cycle already reads.
 *
 * ## The gap this closes
 *
 * `ExecutionLearningService` reads `ExecutionJournal` and `ExecutionIntent` —
 * **both Path A's, and both empty.** Every completed trade this platform has
 * is in `AutonomousTrade`, written by the other executor, so the learning
 * pipeline has been analysing nothing since it was built.
 *
 * `runDailyCycle` already iterates every `ExecutionProfile` with no agent
 * filter, so the brain's profiles are already in the loop and produce nothing.
 * This is therefore a **source swap**, not a new pipeline: the learning
 * algorithm, the out-of-sample holdout, the closed `IMPROVEMENT_KINDS` set and
 * the operator-only promotion rule are all untouched.
 *
 * ## Path A's definitions are CALLED, not copied
 *
 * `entrySlippage`, `giveBackPct` and `thesisCorrect` all have exact
 * definitions in `post-trade-analysis.ts` — a sign convention, a 0–1 scale,
 * and a deliberate null where "gave back none of nothing" would otherwise read
 * as perfect efficiency. Re-deriving them here would produce two definitions
 * of the same metric that drift, and a learning cycle comparing one path's
 * slippage against the other's would then be comparing different quantities.
 * So this calls `computeExcursions` and `analysePostTrade`.
 *
 * For those to agree, the R denominator has to match. The brain's position
 * manager computes R **per unit** — `move / initialRisk`, a price difference
 * over a price distance — while `computeExcursions` works in money,
 * `(mfePrice - entryPrice) * quantity / riskBudget`. Passing
 * `riskBudget = initialRisk * quantity` makes the quantity cancel, so the
 * recomputed `mfeR` is identical to the value the brain stored. A test pins
 * that equivalence; without it the two would silently differ by the lot size.
 *
 * ## `confidence` is the brain's quality score, and that is the EXECUTOR's own
 * ## decision
 *
 * `AutonomousTrade` carries no confidence column, and it would be easy to
 * conclude the brain has no confidence and that `CONFIDENCE_FLOOR_RAISE` must
 * therefore be unreachable for it. The executor says otherwise. In
 * `autonomous-execution.service.ts` the risk gate is fed
 * `confidence: candidate.quality`, with the comment *"The brain's own quality
 * score stands in for Sentinel's confidence. Both are 0-100 measures of how
 * much of the setup confirmed."* — and `evaluatePolicy`'s `confidence-floor`
 * check then refuses anything under `profile.minConfidence`.
 *
 * So the floor is a **live gate on Path B**, and mapping `quality` to
 * `confidence` here is consistency with the code that actually refuses trades.
 * Mapping it any other way would make the learning surface and the executor
 * disagree about what gates the brain.
 *
 * ## THREE populations, not two
 *
 * This is the part that matters most, because getting it wrong corrupts the
 * metrics in the direction of looking healthy.
 *
 *   1. **analysable** — closed, exit priced above zero, P&L recorded.
 *   2. **exit-not-priced** — closed, but the exit was never measured. These
 *      are the rows `quarantine-zero-exit-trades.ts` exists for, plus the ones
 *      the position manager now writes when it refuses to invent a price.
 *   3. **not-closed** — still open, pending, or the entry never filled. Not an
 *      unknown outcome; simply not an outcome yet.
 *
 * ### Why the predicate is the exit price and NOT a null P&L
 *
 * The obvious filter is "exclude rows with no `realizedPnl`", and it is
 * **wrong**. The fictitious exits that made this a problem were *booked*: the
 * exit was priced at zero, a full-premium loss was computed from it, and the
 * wallet carries it. Their `realizedPnl` is non-null and would sail through a
 * null check straight into the metrics, teaching the cycle that a setup loses
 * everything when in fact nobody knows what it did.
 *
 * So the predicate is the one `quarantine-zero-exit-trades.ts` already uses —
 * `exitPrice` null or at or below zero — with the null-P&L check kept as well,
 * because the post-guard rows have no P&L at all. Both populations are
 * excluded from the metrics and **counted**, so the exclusion is visible in
 * the report rather than silent. A known-unknown that is reported is useful;
 * one that is averaged in is corruption.
 */

import { analysePostTrade, computeExcursions } from './post-trade-analysis';
import type { JournalRecord } from './learning-cycle';

/** `AutonomousTrade` joined to its candidate, narrowed and already in numbers. */
export interface AutonomousTradeRead {
  id: string;
  positionStatus: string;
  plannedEntry: number;
  initialStop: number | null;
  initialTarget: number | null;
  /** Premium points per unit between entry and stop. The R denominator. */
  initialRisk: number;
  initialReward: number | null;
  actualFillPrice: number | null;
  filledQuantity: number | null;
  quantity: number;
  exitPrice: number | null;
  /**
   * `'long'` for every option trade, since a bearish read is a long PUT. A
   * non-long row can only come from a non-option plan.
   */
  direction: string;
  exitReason: string | null;
  realizedPnl: number | null;
  realizedR: number | null;
  mfePrice: number | null;
  maePrice: number | null;
  holdingSeconds: number | null;
  entryAt: Date | null;
  candidate: {
    setupId: string;
    setupName: string;
    setupVersion: string;
    regime: string | null;
    bias: string;
    /** 0–100. The brain's confidence, by the executor's own substitution. */
    quality: number;
  };
}

/**
 * The columns `classifyAutonomousTrade` actually reads.
 *
 * Narrower than `AutonomousTradeRead` on purpose. The classification rule is
 * the one thing in this file that MUST have a single implementation: a second
 * copy of "a zero exit price is not an outcome" is how `brain:report` came to
 * print an expectancy of -74.49R, which was two unmeasured rows and not a
 * fact about any strategy. Declaring only what the rule reads lets a caller
 * that holds a thinner row reuse it instead of reimplementing it — the report
 * has no need for `candidate`, excursion prices or holding time.
 *
 * `AutonomousTradeRead` satisfies this structurally, so the learning cycle is
 * unaffected.
 */
export type ClassifiableTrade = Pick<
  AutonomousTradeRead,
  | 'positionStatus'
  | 'direction'
  | 'exitPrice'
  | 'exitReason'
  | 'realizedPnl'
  | 'actualFillPrice'
  | 'filledQuantity'
>;

export type TradePopulation =
  /** Closed, exit priced above zero, P&L recorded. Safe to learn from. */
  | 'analysable'
  /** Closed, but nobody knows at what. Excluded and counted. */
  | 'exit-not-priced'
  /**
   * Open or pending. Not an outcome YET — it still might be one.
   *
   * Narrower than it used to be. This bucket also held rows that had
   * terminally FAILED with no fill, described as "never filled … not an
   * outcome yet", and that conflation is the bug `execution-failed` below
   * fixes.
   */
  | 'not-closed'
  /**
   * The order never happened: terminally FAILED with no fill recorded.
   *
   * SEPARATE FROM `not-closed`, and the distinction is the point. A pending
   * trade may still become an outcome; a rejected order never will. Holding
   * both in one bucket made "6 not yet closed" the only thing the cycle could
   * say about a day on which the brain held zero open positions and six dead
   * rows — a number an operator reads as "six trades running".
   *
   * It matters more than tidiness. On 2026-12-04 all six of the day's rows
   * failed at `tx.order.create()` on a column the database did not have, and
   * `gatherFacts` counts rows rather than fills, so those six spent the entire
   * `maxOrdersPerDay` budget and 62 later candidates were refused. Nothing in
   * the learning report could have said so.
   *
   * Excluded from the metrics exactly as before — an order that was never
   * placed is not evidence about a setup, and counting it as a loss would
   * teach the cycle to abandon a strategy because of a migration. The change
   * is that it is now counted and named as what it is.
   */
  | 'execution-failed'
  /**
   * Not a long position, and the excursion helpers are long-only. Excluded
   * and counted rather than run through them with inverted signs.
   */
  | 'not-long';

/**
 * A zero exit price that is a REAL, MEASURED outcome rather than a missing one.
 *
 * This distinction is the whole difficulty. Two kinds of row carry a zero exit
 * price and they are opposites:
 *
 *   · an option that **expired worthless** and was cash-settled at its real
 *     intrinsic value of zero. The money genuinely went; the wallet is down
 *     the full premium and the row says so correctly.
 *   · a close that priced the exit at zero because **the quote was absent**.
 *     Nothing was measured; the figure is fiction.
 *
 * `exitReason === 'EXPIRY'` separates them, because the settlement path is the
 * only one that reaches zero from a measurement:
 * `closeExpiredContract` books it only when the closing order filled at zero
 * **on an IOC order** — the validity that only `settleExpiredPosition` writes
 * — and records the reason as `EXPIRY`. Every other exit goes through
 * `placeOrder` with `validity: 'DAY'`.
 *
 * Excluding these would understate the brain's losses by exactly the trades
 * that went to zero, telling the cycle nobody knows what they did when in fact
 * it knows precisely: they lost everything. That is the same error as booking
 * a fictitious loss, pointing the other way, and it biases the metrics towards
 * looking healthy.
 */
function isMeasuredZeroExpiry(trade: ClassifiableTrade): boolean {
  return (
    trade.exitPrice === 0 &&
    trade.exitReason === 'EXPIRY' &&
    trade.realizedPnl != null &&
    Number.isFinite(trade.realizedPnl)
  );
}

/**
 * A row whose order never happened, as opposed to one still waiting.
 *
 * Deliberately requires BOTH a terminal failure status AND the absence of a
 * fill. A row marked FAILED that nevertheless carries a fill is a row where
 * money moved while the status says it did not: that is a bug, and sending it
 * down this path would hide a real position behind an "execution failure"
 * label.
 *
 * KNOWN LIMITATION. Such a row falls into `'not-closed'`, so the cycle report
 * calls it a trade that has not finished yet — which is wrong, and no better
 * than what this function exists to fix. It is left there on purpose rather
 * than guessed at: inventing a third verdict for a self-contradicting row is
 * how a fabricated outcome reaches a learning set. Nothing in the report
 * surfaces it; `scripts/trade-failure-forensics.ts` is what names it, as
 * INCONSISTENT. Giving it a bucket of its own is worth doing and is not done
 * here.
 *
 * `filledQuantity` AND `actualFillPrice` are both checked because either alone
 * is satisfiable without a trade: the quantity column is written before the
 * fill is known on some paths, and a price can be present with a zero
 * quantity.
 */
function isExecutionFailure(trade: ClassifiableTrade): boolean {
  if (trade.positionStatus !== 'FAILED') return false;
  const filled =
    trade.filledQuantity != null && trade.filledQuantity > 0 && trade.actualFillPrice != null;
  return !filled;
}

export function classifyAutonomousTrade(trade: ClassifiableTrade): TradePopulation {
  // Checked BEFORE the CLOSED gate, because a failed order is a terminal state
  // and must not be reported as "not yet closed".
  if (isExecutionFailure(trade)) return 'execution-failed';
 (fix(learning): report the expectancy that was measured, not the one booked)
  if (trade.positionStatus !== 'CLOSED') return 'not-closed';
  // The excursion helpers assume a long position. Every option trade is long
  // (a bearish read is a long PUT), so in practice this should never fire —
  // but running a short through them would invert every excursion silently,
  // so it is excluded and counted rather than trusted.
  if (trade.direction !== 'long') return 'not-long';
  // A worthless expiry is a measured outcome, not a missing one.
  if (isMeasuredZeroExpiry(trade)) return 'analysable';
  // Otherwise the quarantine script's predicate: `exitPrice` null or at or
  // below zero. A zero exit was BOOKED with a non-null P&L on real rows, so a
  // null-P&L check alone would let the fictitious ones through.
  if (trade.exitPrice == null || !Number.isFinite(trade.exitPrice) || trade.exitPrice <= 0) {
    return 'exit-not-priced';
  }
  // And the post-guard rows, which carry no P&L at all.
  if (trade.realizedPnl == null || !Number.isFinite(trade.realizedPnl)) return 'exit-not-priced';
  return 'analysable';
}

/**
 * Copied from `execution-lifecycle.service.ts`, where Path A derives it.
 *
 * `SCRATCH`, not `BREAKEVEN` — `learning-cycle` counts `WIN` and `LOSS` by
 * exact string, so a third spelling would silently count as neither.
 */
export function resultOf(realizedPnl: number): string {
  return realizedPnl > 0 ? 'WIN' : realizedPnl < 0 ? 'LOSS' : 'SCRATCH';
}

/** One analysable trade, in the cycle's own record shape. */
export function toAutonomousRecord(trade: AutonomousTradeRead): JournalRecord {
  const quantity = trade.filledQuantity ?? trade.quantity;
  const entryPrice = trade.actualFillPrice ?? trade.plannedEntry;
  const realizedPnl = trade.realizedPnl ?? 0;

  // `initialRisk * quantity` so this agrees with the brain's per-unit R. See
  // the note at the top of this file.
  const riskBudget = trade.initialRisk > 0 ? trade.initialRisk * quantity : null;

  const excursions = computeExcursions({
    entryPrice,
    quantity,
    mfePrice: trade.mfePrice,
    maePrice: trade.maePrice,
    riskBudget,
    realizedPnl,
  });

  const analysis = analysePostTrade({
    expected: {
      plannedEntryPrice: trade.plannedEntry,
      stopPrice: trade.initialStop,
      targetPrice: trade.initialTarget,
      riskBudget,
      rewardTarget: trade.initialReward == null ? null : trade.initialReward * quantity,
      confidence: trade.candidate.quality,
      strategyName: trade.candidate.setupName,
      regime: trade.candidate.regime,
      bias: trade.candidate.bias,
    },
    actual: {
      entryPrice,
      exitPrice: trade.exitPrice,
      quantity,
      realizedPnl,
      rMultiple: trade.realizedR,
      exitReason: trade.exitReason ?? 'UNKNOWN',
      holdingSeconds: trade.holdingSeconds,
      result: resultOf(realizedPnl),
      mfePrice: trade.mfePrice,
      maePrice: trade.maePrice,
    },
    excursions,
  });

  return {
    id: trade.id,
    strategyId: trade.candidate.setupId,
    strategyName: trade.candidate.setupName,
    strategyVersion: trade.candidate.setupVersion,
    regime: trade.candidate.regime,
    result: resultOf(realizedPnl),
    rMultiple: trade.realizedR,
    realizedPnl,
    exitReason: trade.exitReason ?? 'UNKNOWN',
    confidence: trade.candidate.quality,
    thesisCorrect: analysis.thesisCorrect,
    mfeR: excursions.mfeR,
    maeR: excursions.maeR,
    entrySlippage: analysis.difference.entrySlippage,
    giveBackPct: excursions.giveBackPct,
    holdingSeconds: trade.holdingSeconds,
  };
}

export interface AutonomousJournal {
  /** Only the analysable population, oldest first. */
  records: JournalRecord[];
  analysable: number;
  exitNotPriced: number;
  notClosed: number;
  notLong: number;
  /** Orders that never happened. Counted so the report can say so. */
  executionFailed: number;
  /**
   * One line for the cycle's report when anything was left out. Empty when
   * every row was analysable, so a clean session says nothing.
   */
  note: string;
}

/**
 * Split the brain's trades by population and map the usable ones.
 *
 * Rows are sorted by `entryAt` because `splitHoldout` takes the chronology
 * from the array order — an out-of-sample holdout built from an unordered
 * array is not out of sample.
 */
export function buildAutonomousJournal(trades: readonly AutonomousTradeRead[]): AutonomousJournal {
  const analysable: AutonomousTradeRead[] = [];
  let exitNotPriced = 0;
  let notClosed = 0;
  let notLong = 0;
  let executionFailed = 0;

  // A switch with a `never` default, not an `if/else` chain ending in `else`.
  // The bug this replaces: `execution-failed` was added to `TradePopulation`
  // and the `else` silently counted it as not-closed, so the compiler was
  // satisfied while the report was wrong. Now a new population that is not
  // given a branch fails the typecheck.
  for (const trade of trades) {
    const population = classifyAutonomousTrade(trade);
    switch (population) {
      case 'analysable':
        analysable.push(trade);
        break;
      case 'exit-not-priced':
        exitNotPriced += 1;
        break;
      case 'not-long':
        notLong += 1;
        break;
      case 'execution-failed':
        executionFailed += 1;
        break;
      case 'not-closed':
        notClosed += 1;
        break;
      default: {
        const unhandled: never = population;
        throw new Error(`unhandled trade population: ${String(unhandled)}`);
      }
    }
  }

  analysable.sort((a, b) => (a.entryAt?.getTime() ?? 0) - (b.entryAt?.getTime() ?? 0));

  const parts: string[] = [];
  if (exitNotPriced > 0) {
    parts.push(
      `${exitNotPriced} closed trade(s) EXCLUDED because the exit was never priced — nobody knows what ` +
        'they did, and averaging them in would teach this cycle an outcome that was never measured. ' +
        'Reconcile them against the order book (scripts/quarantine-zero-exit-trades.ts lists them).',
    );
  }
  if (notClosed > 0) {
    // Honest about its own edge: a FAILED row that carries a fill is counted
    // here too, and for that row "not yet closed" is wrong. See the note on
    // `isExecutionFailure`. The forensics script is what distinguishes them.
    parts.push(`${notClosed} trade(s) not yet closed — no outcome to learn from, which is not the same as an unknown one.`);
  }
  if (executionFailed > 0) {
    parts.push(
      `${executionFailed} order(s) EXCLUDED because they never reached the market — the OMS rejected them, ` +
        'so there is no fill, no exit and nothing the market decided. An order that did not happen is not ' +
        'evidence about the setup that proposed it, and counting it as a loss would train this cycle away ' +
        'from a strategy that has never traded. Diagnose with scripts/trade-failure-forensics.ts; the cause ' +
        'is recorded in the exitReason column, and it is an infrastructure fault, not a trading one.',
    );
  }
  if (notLong > 0) {
    parts.push(
      `${notLong} trade(s) EXCLUDED for not being long positions — the excursion helpers this reuses are ` +
        'long-only, and inverting them here would produce silently wrong figures. Every option trade is ' +
        'long, so this count should be zero; if it is not, a non-option plan has traded.',
    );
  }

  return {
    records: analysable.map(toAutonomousRecord),
    analysable: analysable.length,
    exitNotPriced,
    notClosed,
    notLong,
    executionFailed,
    note: parts.join(' '),
  };
}
