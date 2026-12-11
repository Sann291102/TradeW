/**
 * "Today's P&L", in one place, for the whole account and for one position row.
 *
 * ## The bug this module exists to prevent
 *
 * `PortfolioService.summary` used to build the account's daily P&L by summing
 * `PositionDto.dailyPnl` over `PositionService.list()`, and each row's
 * `dailyPnl` carried today's realized P&L for its INSTRUMENT. Two things
 * followed, and both put a different number on Portfolio than the one the
 * order book was showing for the very same fills:
 *
 *  1. **An intraday round trip vanished.** `list()` selects `quantity != 0`,
 *     so a position opened and closed on the same day has no row at all —
 *     and its realized P&L, sitting in the wallet and printed on its own
 *     order in the book, contributed nothing to Today's P&L. That is the
 *     common case, not an edge one: an autonomous agent's entry and exit are
 *     usually hours apart on the same day.
 *
 *  2. **A position held under two product types counted twice.** Today's
 *     realized P&L was keyed by `(userId, instrumentId)` with no product
 *     type, so an MIS row and an NRML row on one symbol each returned the
 *     same sum and `summary` added both. Worse than a clean miss: whether a
 *     flattened position's P&L was counted at all depended on whether some
 *     unrelated row on the same symbol happened to still be open.
 *
 * The fix is to stop deriving an account total from rows that cannot see all
 * the fills. Today's realized P&L is a question about the account's trades,
 * so it is asked once, of the trades (`accountDailyPnl`'s first argument).
 * What the open rows legitimately contribute is only the part no trade row
 * knows: how far their mark has moved since the session-open snapshot.
 *
 *   account daily P&L = today's realized P&L (all fills, account-wide)
 *                     + Σ over open positions of (mark-to-market change today)
 *                     - today's charges (all fills, account-wide)
 *
 * The charges term is there for the same reason `overallPnl` carries the
 * lifetime one: the figure is printed beside a balance that has already had
 * them taken out, so a gross P&L and the cash the account holds disagree by a
 * number shown nowhere. See `PortfolioSummary.overallPnl`.
 *
 * Pure and dependency-free so the arithmetic can be asserted without a
 * database, the same reasoning as `round-trip.ts` and `order-fill.spec.ts`.
 */

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The start of the window "today's realized P&L" is measured over.
 *
 * Normally the IST day boundary — but a wallet reset rewrites the account's
 * money, so trades from before it belong to the account that was closed, not
 * to today's figure. `PerformanceService.dayTradeAggregate` already clamps
 * this way; doing it here too is what lets Portfolio and Performance report
 * the same number for the same day instead of disagreeing after a reset.
 */
export function todaysWindowStart(startOfDay: Date, walletResetAt: Date | null | undefined): Date {
  return walletResetAt && walletResetAt > startOfDay ? walletResetAt : startOfDay;
}

/**
 * The unrealized P&L a position was already carrying at this session's open —
 * the baseline today's mark-to-market change is measured against, so P&L
 * carried in from previous sessions is not reported as earned today.
 *
 * Zero when the position has no snapshot (it was opened today, so all of its
 * unrealized P&L is today's). `sessionOpenMarketPrice` falls back to
 * `sessionOpenAvgPrice` — a snapshot taken with no mark means the position
 * opened at its own cost, i.e. carried nothing in.
 */
export function sessionOpenUnrealized(
  sessionOpenAvgPrice: number | null | undefined,
  sessionOpenMarketPrice: number | null | undefined,
  sessionOpenQty: number,
): number {
  if (sessionOpenAvgPrice == null) return 0;
  return ((sessionOpenMarketPrice ?? sessionOpenAvgPrice) - sessionOpenAvgPrice) * sessionOpenQty;
}

/**
 * The session-open baseline for a row a fill TOUCHED today.
 *
 * `sessionOpenQty`/`sessionOpenAvgPrice` are the row's state just before that
 * first fill, stamped by `executeFill`, and they are the right ones: no later
 * fill can change what the position held when the session began. The stamped
 * MARK is only a fallback — prefer the real previous close whenever the feed
 * can vouch for one (`LivePrice.previousClose`), because the stamp is the
 * price of that first fill, not a session-open price.
 *
 * What the difference is worth: a position of 100 carried in at an average of
 * ₹500, with yesterday's close at ₹530, sold today in one fill at ₹540.
 * Against the real close the baseline is ₹3,000 and Today's P&L is ₹1,000 —
 * today's ₹10 move. Against the fill price the baseline is ₹4,000 and Today's
 * P&L is ₹0, which is the figure that disagreed with the order book. Without
 * any baseline it is ₹4,000: five earlier sessions' gains, dated today.
 *
 * Zero when the row opened today (`sessionOpenQty === 0`) — then every rupee
 * of its P&L is today's and there is nothing to subtract, whatever the mark.
 */
export function anchoredSessionOpenUnrealized(
  sessionOpenAvgPrice: number | null | undefined,
  sessionOpenMarketPrice: number | null | undefined,
  sessionOpenQty: number,
  previousClose: number | null | undefined,
): number {
  if (sessionOpenQty === 0) return 0;
  return sessionOpenUnrealized(sessionOpenAvgPrice, previousClose ?? sessionOpenMarketPrice, sessionOpenQty);
}

/**
 * The session-open baseline for an open row with NO fill today — `sessionAnchorAt`
 * is from an earlier day, or missing.
 *
 * No fill today means the row's quantity and average cost are still exactly
 * the ones it began the session with, so they ARE the snapshot and the
 * stamped one must be ignored: that was taken on whatever day the position
 * last traded, and measuring against it reports days of movement as today's.
 * That was a real defect — a position carried in untouched showed its whole
 * move since its last fill, however many sessions back, as Today's P&L.
 *
 * Falls back to `ltp`, the mark its unrealized P&L was just computed at, when
 * no previous close can be had. That makes today's contribution exactly zero,
 * which is the honest answer: with no close to compare against there is no
 * way to tell how much of this position's P&L belongs to today, and claiming
 * none of it beats claiming all of it. Same rule as `HoldingsService`'s
 * `dayChange`, which reports 0 rather than guessing.
 */
export function carriedSessionOpenUnrealized(
  avgPrice: number,
  quantity: number,
  ltp: number,
  previousClose: number | null | undefined,
): number {
  return sessionOpenUnrealized(avgPrice, previousClose ?? ltp, quantity);
}

/**
 * How far one open position's mark has moved today: its unrealized P&L now,
 * less whatever it was carrying at the session open.
 *
 * This is the ONLY part of today's P&L that a position row knows and the
 * trade rows do not, which is exactly why it is the only part `summary`
 * takes from the rows.
 */
export function markToMarketChangeToday(unrealizedPnl: number, openUnrealized: number): number {
  return round2(unrealizedPnl - openUnrealized);
}

/**
 * The account's P&L for today: every fill's realized P&L, plus the
 * mark-to-market movement of every position that was open when the session
 * began or is open now.
 *
 * `todaysRealizedPnl` must be account-wide — summed over the account's trades
 * for the day, NOT gathered per open position — or a position flattened today
 * drops out of the total while its order still shows the P&L in the book.
 *
 * `todaysCharges` is subtracted, so the result is NET: what the account
 * actually made today, which is what moved its net worth. Account-wide and
 * over EVERY fill, opening ones included — they are charged too. It is a
 * separate argument rather than folded into `todaysRealizedPnl` because the
 * realized term counts closing fills only; see
 * `PositionService.todaysChargesForAccount`.
 *
 * Note what this makes deliberately unequal: Σ of the open rows' own
 * `PositionDto.dailyPnl` no longer reaches this total, and must not be used
 * as a substitute (that is the defect above). A row's `dailyPnl` stays GROSS
 * — a charge is paid per fill on the account, and apportioning it across rows
 * would invent a per-row figure the trade history could not corroborate.
 *
 * ## Why a flattened position still has to be in `markToMarketChanges`
 *
 * `Trade.realizedPnl` is measured against COST BASIS, so it is lifetime P&L,
 * not today's. The session-open baseline is what converts it: closing `q` of a
 * session-open `Q` at `fill`, with the rest marked at `mark`, gives
 *
 *     q(fill − cost) + (Q−q)(mark − cost) − Q(openMark − cost)
 *   = q(fill − openMark) + (Q−q)(mark − openMark)
 *
 * — the right answer, and the cost terms cancel only because the baseline
 * covers the WHOLE session-open quantity. That baseline lives on the position
 * row. Drop the row when `q = Q` and the total becomes `Q(fill − cost)`:
 * P&L earned on earlier days, reported as today's. So a position flattened
 * today contributes `0 − sessionOpenUnrealized`, and an intraday round trip
 * contributes nothing (it was flat at the session open, so its baseline is 0)
 * and its realized P&L stands in full. Both cases are in the spec.
 */
export function accountDailyPnl(
  todaysRealizedPnl: number,
  markToMarketChanges: number[],
  todaysCharges = 0,
): number {
  // One round2 over the whole sum, not per term: rounding the charges off on
  // their own and subtracting could move the total by a paise the ledger
  // never saw.
  return round2(markToMarketChanges.reduce((a, c) => a + c, todaysRealizedPnl - todaysCharges));
}

/**
 * A position's effective session-open basis: the quantity and average cost
 * whose carried-in unrealized P&L is this row's baseline for today.
 *
 * It is the stamped snapshot for a row a fill touched today and the row's own
 * CURRENT quantity and cost otherwise — the same choice `anchoredSessionOpenUnrealized`
 * and `carriedSessionOpenUnrealized` already encode, pulled out as data so a
 * caller that has to combine two rows' baselines can reason about them before
 * either one is priced. `anchoredToday` is passed in rather than derived here
 * so this module stays free of the IST clock, the same reason it takes prices
 * rather than reading them.
 *
 * An anchored row with no `sessionOpenAvgPrice` has basis quantity 0, matching
 * `sessionOpenUnrealized`: a snapshot with no cost cannot say what was carried
 * in, and 0 claims none of the row's P&L for an earlier session.
 */
export interface SessionOpenBasis {
  quantity: number;
  avgPrice: number;
}

export function effectiveSessionOpenBasis(
  quantity: number,
  avgPrice: number,
  sessionOpenQty: number,
  sessionOpenAvgPrice: number | null | undefined,
  anchoredToday: boolean,
): SessionOpenBasis {
  if (!anchoredToday) return { quantity, avgPrice };
  if (sessionOpenAvgPrice == null) return { quantity: 0, avgPrice: 0 };
  return { quantity: sessionOpenQty, avgPrice: sessionOpenAvgPrice };
}

/**
 * Two rows' session-open bases as ONE basis — what a product-type conversion
 * has to leave on the row it merged into, since the row it emptied is no
 * longer summed anywhere.
 *
 * The quantity-weighted average is exact here, not an approximation, and that
 * is the whole reason a single `(quantity, avgPrice)` pair can stand in for
 * two baselines. For any mark `m`:
 *
 *     (m − openAvg) · openQty
 *   = m·(qA + qB) − (qA·avgA + qB·avgB)
 *   = (m − avgA)·qA + (m − avgB)·qB
 *
 * — the two baselines, summed, for EVERY m. It holds only because both rows
 * are the same instrument and so share one previous close; two instruments
 * would each need their own mark and no single pair could carry both.
 *
 * The weighting is signed, not by absolute size: a short's basis quantity is
 * negative and the identity above needs it to stay that way. (For two
 * same-direction rows that agrees with `mergePositionForConversion`'s
 * absolute-value weighting, which is averaging a cost rather than a baseline.)
 *
 * `openQty === 0` yields a baseline of 0. Usually that is exactly right —
 * both rows opened the session flat, so neither carried anything in. It is a
 * genuine loss only in the one case where the bases are equal and opposite
 * (a row that flipped direction today converting into a row that did not),
 * whose true baseline is `qA · (avgB − avgA)`: a figure no `(quantity, avgPrice)`
 * pair can represent at all, since the pair is multiplied by a quantity of
 * zero. Claiming none of it follows this module's standing rule — where the
 * baseline cannot be had, contribute 0 rather than date an earlier session's
 * P&L to today.
 */
export function combineSessionOpenBases(a: SessionOpenBasis, b: SessionOpenBasis): SessionOpenBasis {
  const quantity = a.quantity + b.quantity;
  if (quantity === 0) return { quantity: 0, avgPrice: 0 };
  return { quantity, avgPrice: (a.quantity * a.avgPrice + b.quantity * b.avgPrice) / quantity };
}
