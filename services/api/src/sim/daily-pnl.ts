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
export function accountDailyPnl(todaysRealizedPnl: number, markToMarketChanges: number[]): number {
  return round2(markToMarketChanges.reduce((a, c) => a + c, todaysRealizedPnl));
}
