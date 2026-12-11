/**
 * When an open position must be closed by the platform rather than by its
 * owner. Pure and clock-free so every rule can be asserted without a database.
 *
 * ## The three situations this exists for
 *
 * 1. **Session end (MIS).** An intraday position is, by definition, not carried
 *    overnight. Before this, nothing enforced that for a person's own trades, so
 *    a MIS position survived the close at intraday margin (defect D-21).
 *
 * 2. **Expiry day.** An option expiring today stops trading at 15:30 and then
 *    has no market at all. It has to be closed while it still can be, which
 *    means before the close — whatever its product type. A NRML option is
 *    "carry overnight" by intent, but an expiring one has no overnight.
 *
 * 3. **Already expired.** Past the expiry the contract cannot be priced, so it
 *    can never be exited by an order (`MarketPriceService.getOptionPrice`
 *    throws), and the position and its margin would be stranded forever
 *    (defect D-22). It is cash-settled at intrinsic value instead.
 *
 *    Settlement needs the underlying's real price on the expiry day, and for a
 *    contract that expired long ago that bar may simply not be stored. The
 *    position then cannot be settled honestly at all, and `decideSettlementRetry`
 *    decides how often it is worth asking again — see its note, and the stuck
 *    `NIFTY:20260804:24250:CE` that made this necessary.
 *
 * Square-off uses a MARKET exit through the ordinary order path. Settlement is
 * not an order against a market; it is the exchange's own cash settlement, and
 * takes a price supplied from real data (see `intrinsicValue`).
 */

/** 15:15 IST — the broker-standard MIS auto square-off, and 15 minutes of
 *  margin of safety before the 15:30 close for the exit to fill. */
export const SESSION_SQUARE_OFF_MINUTE = 15 * 60 + 15;
/** 15:30 IST — the exchange close, and the moment an expiring option stops existing. */
export const SESSION_CLOSE_MINUTE = 15 * 60 + 30;
/** How long after the close an expiring contract is left alone before it is
 *  settled — the venue's own final prints and any exit already in flight land
 *  inside this window. */
export const SETTLEMENT_DELAY_MINUTES = 5;
/** A paper agent that manages its own position is given until here to flatten
 *  it on its own terms (its profile's `squareOffMinute`, usually 15:10) before
 *  the platform steps in as a backstop. */
export const AGENT_GRACE_MINUTE = 15 * 60 + 25;
/** A position carried over from a previous session is exited this soon after
 *  the open, once there is a live price to exit against. */
export const OPEN_CATCH_UP_MINUTE = 9 * 60 + 20;
/**
 * How long to wait before retrying the settlement of an option whose expiry is
 * already past and for which no real underlying price could be found.
 *
 * One hour, because of what the retry is actually waiting for. On a contract's
 * own expiry day the missing input arrives on its own — the session's last bar
 * is written, or the final tick lands — so retrying every tick is right. Once
 * that day is behind us nothing in the normal course of events will ever supply
 * it: the only thing that can change the answer is a human backfilling the
 * expiry session's bars. Asking every 30 seconds does not make that happen
 * sooner, and it cost a real session dearly — see `SETTLEMENT_BACKFILL_HINT`.
 */
export const SETTLEMENT_RETRY_BACKOFF_MS = 60 * 60_000;

/** What an operator has to do to unblock a settlement, named in the log so the
 *  person reading it does not have to find this file. */
export const SETTLEMENT_BACKFILL_HINT =
  'npm run backfill:candles -w @tradew/market-data-service -- --symbols <UNDERLYING> --timeframes 1d --days <enough to reach the expiry>';

export interface SweepClock {
  /** IST calendar day, `YYYY-MM-DD`. */
  dayKey: string;
  /** IST minute of the day, 0–1439. */
  minuteOfDay: number;
  /** Whether the exchange is open for business today (not a weekend or holiday). */
  tradingDay: boolean;
}

export interface SweepPosition {
  productType: 'MIS' | 'CNC' | 'NRML';
  quantity: number;
  instrumentType: string;
  /** Contract expiry as an IST calendar day `YYYY-MM-DD`, for derivatives. */
  expiryDayKey: string | null;
  /** IST calendar day of the position's last fill, `YYYY-MM-DD`. */
  lastActivityDayKey: string;
  /** True when a Sentinel agent currently manages this position itself. */
  managedByAgent: boolean;
}

export type SweepAction =
  | { kind: 'none'; reason: string }
  | { kind: 'square-off'; reason: 'session-end' | 'expiry-day' | 'carried-overnight' }
  | { kind: 'settle'; reason: 'expired' };

export function decideSweep(p: SweepPosition, clock: SweepClock): SweepAction {
  if (p.quantity === 0) return { kind: 'none', reason: 'flat' };

  const isOption = p.instrumentType === 'OPTION' && p.expiryDayKey != null;

  // ---- Expired or expiring ------------------------------------------------
  if (isOption) {
    if (p.expiryDayKey! < clock.dayKey) return { kind: 'settle', reason: 'expired' };
    if (p.expiryDayKey === clock.dayKey) {
      if (clock.minuteOfDay >= SESSION_CLOSE_MINUTE + SETTLEMENT_DELAY_MINUTES) {
        return { kind: 'settle', reason: 'expired' };
      }
      if (clock.minuteOfDay >= SESSION_SQUARE_OFF_MINUTE) {
        return defer({ kind: 'square-off', reason: 'expiry-day' }, p, clock);
      }
      return { kind: 'none', reason: 'expires today, not yet 15:15 IST' };
    }
  }

  // ---- Intraday ------------------------------------------------------------
  if (p.productType === 'MIS') {
    if (!clock.tradingDay) return { kind: 'none', reason: 'exchange closed today' };
    if (p.lastActivityDayKey < clock.dayKey && clock.minuteOfDay >= OPEN_CATCH_UP_MINUTE) {
      // Missed the previous session's square-off (process down, feed dead).
      // Closing at today's price is the honest correction; leaving it open
      // keeps intraday margin blocked on a position that should not exist.
      return { kind: 'square-off', reason: 'carried-overnight' };
    }
    if (clock.minuteOfDay >= SESSION_SQUARE_OFF_MINUTE) {
      return defer({ kind: 'square-off', reason: 'session-end' }, p, clock);
    }
  }

  return { kind: 'none', reason: 'nothing due' };
}

/** An agent-managed position is left to its agent until the grace minute. */
function defer(action: Extract<SweepAction, { kind: 'square-off' }>, p: SweepPosition, clock: SweepClock): SweepAction {
  if (p.managedByAgent && clock.minuteOfDay < AGENT_GRACE_MINUTE) {
    return { kind: 'none', reason: 'managed by an agent; platform backstop starts at 15:25 IST' };
  }
  return action;
}

export interface SettlementAttempt {
  /** Contract expiry as an IST calendar day `YYYY-MM-DD`. */
  expiryDayKey: string | null;
  /** When settling this position last failed for want of a real underlying
   *  price, as ms since the epoch; null when it has not been tried yet. */
  lastFailureAt: number | null;
}

export type SettlementRetry =
  | { kind: 'due' }
  | { kind: 'backing-off'; nextAttemptAt: number };

/**
 * Whether a settlement that has already failed is worth attempting again now.
 *
 * Pure, so the backoff is asserted without a clock or a database. The sweep
 * consults this BEFORE it claims an agent's position (`OPEN` -> `EXITING`):
 * a decision not to attempt must not flip the position's state, or the agent's
 * own manager sees it leave and re-enter `OPEN` twice a minute forever.
 *
 * Every call returns `due` while the contract still expires today or later —
 * the input it needs can arrive at any tick. The backoff applies only once the
 * expiry is behind us, where the answer cannot change without a backfill.
 */
export function decideSettlementRetry(
  attempt: SettlementAttempt,
  clock: { dayKey: string; nowMs: number },
): SettlementRetry {
  if (attempt.lastFailureAt == null) return { kind: 'due' };
  // Unknown or not-yet-past expiry: today's bar or final tick is still coming.
  if (attempt.expiryDayKey == null || attempt.expiryDayKey >= clock.dayKey) return { kind: 'due' };

  const nextAttemptAt = attempt.lastFailureAt + SETTLEMENT_RETRY_BACKOFF_MS;
  if (clock.nowMs >= nextAttemptAt) return { kind: 'due' };
  return { kind: 'backing-off', nextAttemptAt };
}

/**
 * Cash-settlement value of an option at expiry: what it is worth if exercised
 * against the underlying's settlement price. Never negative — the holder of an
 * option cannot owe more than the premium. Returns null when the contract's
 * details are incomplete, so the caller refuses rather than settling at zero.
 */
export function intrinsicValue(
  optionType: string | null,
  strike: number | null,
  underlyingPrice: number,
): number | null {
  if (strike == null || !Number.isFinite(strike) || !(underlyingPrice > 0)) return null;
  if (optionType === 'CE') return Math.max(0, underlyingPrice - strike);
  if (optionType === 'PE') return Math.max(0, strike - underlyingPrice);
  return null;
}
