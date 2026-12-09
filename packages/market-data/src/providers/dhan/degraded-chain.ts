/**
 * May a retained option chain be served when the expiry list could not be read?
 *
 * ── THE DEFECT THIS EXISTS TO CLOSE ────────────────────────────────────────
 *
 * The bridge's `/optionchain` route resolves the expiry BEFORE it looks at its
 * chain cache, and that resolution goes through `UpstreamGuard`. The guard
 * consults the breaker first, so while the breaker is open the resolution
 * throws — and the route's outer catch returned `{ strikes: [] }` without ever
 * consulting `lastGoodChain`.
 *
 * Every other failure path on that route already falls back to the retained
 * chain. This one did not, so a shed call for FIVE-MINUTE REFERENCE DATA
 * blanked a chain the bridge was holding and could serve. Observed on
 * 2026-12-08: a NIFTY 26050 CE paper order rejected with "No live price for
 * NIFTY 08 DEC 26050 CALL right now" while `/status` reported
 * `expiries.breakerRejections: 19`, the credential never invalidated, and the
 * chain itself cached and healthy. The chart went on showing ₹94.45 because
 * `useOptionQuote` retains its last value; only the order path noticed.
 *
 * Note which call was shed and which was not: the breaker gates the guarded
 * expiry-list read, but `fetchOptionChain` reaches Dhan through `queueDhanCall`
 * and is NOT guarded. The chain was obtainable throughout. Only the lookup
 * telling us the contract is still listed had been refused.
 *
 * ── WHY THIS IS A SEPARATE, PURE MODULE ────────────────────────────────────
 *
 * Serving retained data is exactly the stale-data failure the expiry resolver
 * was written to make impossible, so the conditions under which it is allowed
 * must be stated once, in one place, and be directly testable. The breaker
 * cannot be opened on demand against a running bridge, so a decision buried in
 * a route callback is a decision nothing ever exercises.
 *
 * ── THE THREE CONDITIONS, AND WHY EACH IS LOAD-BEARING ─────────────────────
 *
 * 1. THE REQUESTED EXPIRY MUST STILL BE LIVE TODAY. Checked against the IST
 *    trading date, never UTC — `liveExpiries` keeps a contract through its own
 *    expiry day, and between 00:00 and 05:30 IST the UTC date is yesterday.
 *    This is a local calendar fact, so it costs no upstream call and cannot
 *    itself be shed.
 *
 * 2. THE RETAINED CHAIN MUST BE RECENT. Without a cap, a dead credential would
 *    let the route resolve from memory and serve the same chain for hours,
 *    and `getOptionPrice` has no freshness check of its own — it would fill
 *    paper orders at that price. The cap is what keeps this a bridge over a
 *    few seconds of shed calls rather than an open-ended stale-price licence.
 *
 * 3. THE REQUESTED EXPIRY IS SERVED, NEVER A SUBSTITUTE. The caller keys the
 *    retained chain on the expiry that was ASKED FOR, so a series that has
 *    rolled since simply misses and is not served. Auto-rolling requires the
 *    exchange's current list; without it there is nothing to roll onto, and
 *    inventing one here is the 2026-08-19 "dropdown said 25 Aug, panel said
 *    18 Aug" bug rebuilt from the other end.
 *
 * A refusal is not a failure of this module — it is the answer. The caller
 * reports the upstream fault instead, which is what the client needs to hear.
 */

/**
 * How stale a retained chain may be and still price an order.
 *
 * The breaker's own cooldown is 15s, doubling to 60s (`MAX_COOLDOWN_MS`), and
 * the option-chain queue sheds rather than waits past its own ceiling. So the
 * window this covers is seconds, and a minute is already generous for it. It
 * is deliberately NOT the expiry guard's 5-minute TTL: that number bounds how
 * often a LIST OF DATES is re-read, which has nothing to say about how old a
 * PRICE may be when a trade fills against it.
 */
export const DEGRADED_CHAIN_MAX_AGE_MS = 60_000;

export type DegradedChainRefusal =
  /** The expiry asked for is malformed, or its day has passed in IST. */
  | 'expiry-not-live'
  /** Nothing retained for this symbol and expiry — never fetched, or evicted. */
  | 'no-retained-chain'
  /** Retained, but too old to price an order against. */
  | 'retained-chain-too-old';

export type DegradedChainDecision =
  | { serve: true; ageMs: number }
  | { serve: false; reason: DegradedChainRefusal };

export interface DegradedChainInput {
  /**
   * The requested expiry as canonical ISO `YYYY-MM-DD`, or null if it did not
   * normalise.
   *
   * Normalisation is the caller's job, through `normaliseExpiry` in
   * `@tradew/types` — deliberately not repeated here. That module is the one
   * place allowed to decide what a valid expiry is, and a second opinion about
   * it is the exact failure it was written to prevent. (It is also type-only
   * from this package: nothing in `packages/market-data/src` imports it as a
   * runtime value, and the caller that needs it already does.)
   */
  expiry: string | null;
  /** The IST trading date to judge against — see `tradingDateIso`. */
  tradingDate: string;
  /** When the retained chain was stored, or null if there is none. */
  retainedAt: number | null;
  now: number;
  maxAgeMs?: number;
}

/**
 * The decision. `serve: true` means the caller may answer from its retained
 * chain for the REQUESTED expiry; anything else means report the fault.
 */
export function decideDegradedChain(input: DegradedChainInput): DegradedChainDecision {
  const { expiry, tradingDate, retainedAt, now, maxAgeMs = DEGRADED_CHAIN_MAX_AGE_MS } = input;

  // ISO dates are lexicographically ordered, so `>=` IS the calendar
  // comparison — the same rule `liveExpiries` applies, and for the same
  // reason: a contract trades through its own expiry day.
  if (expiry === null || expiry < tradingDate) return { serve: false, reason: 'expiry-not-live' };

  if (retainedAt === null) return { serve: false, reason: 'no-retained-chain' };

  const ageMs = now - retainedAt;
  // A clock that has gone backwards makes `ageMs` negative. Treat that as
  // fresh rather than as a reason to refuse: the alternative is an outage
  // triggered by an NTP step.
  if (ageMs > maxAgeMs) return { serve: false, reason: 'retained-chain-too-old' };

  return { serve: true, ageMs: Math.max(0, ageMs) };
}

/** One line for the log, so a degraded answer is never silent. */
export function describeDegradedChain(symbol: string, expiry: string, decision: DegradedChainDecision): string {
  return [
    'DegradedChain',
    `symbol=${symbol}`,
    `expiry=${expiry}`,
    decision.serve ? `served=true ageMs=${decision.ageMs}` : `served=false reason=${decision.reason}`,
  ].join(' ');
}
