import type { PositionDto } from '../oms';

/** Same rounding the API applies (services/api/src/sim/position.service.ts), so
 *  a client re-mark and a server poll of the same price agree to the paisa
 *  rather than flickering between 2600 and 2600.0000000001. */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Re-price one position against a live last-traded price.
 *
 * ── WHAT IS AND IS NOT RE-DERIVED ─────────────────────────────────────────
 *
 * The server stays the authority for everything that is a FACT about the
 * account: quantity, average price, realized P&L, margin used, product type.
 * None of those can change without a fill, and a fill arrives through
 * `/sim/positions` like it always did.
 *
 * Only the mark moves here — the price, and the three figures that are
 * nothing but arithmetic on it:
 *
 *   unrealizedPnl = (ltp - avgPrice) * quantity     (signed: short qty < 0)
 *   mtm           = unrealizedPnl                   (as the API defines it)
 *   positionValue = |quantity| * ltp
 *
 * `dailyPnl` is SHIFTED rather than recomputed. The API builds it as
 * `todaysRealized + (unrealized - sessionOpenUnrealized)`, and this client has
 * neither of the outer two terms — but both are constant between polls, so
 * moving the mark moves dailyPnl by exactly the change in unrealized P&L.
 * Recomputing it from scratch here would require inventing the session-open
 * snapshot, which is how a display fix turns into a wrong number.
 *
 * ── WHY IT REFUSES RATHER THAN GUESSES ────────────────────────────────────
 *
 * A null, zero, negative or non-finite price is not a price. The position is
 * returned untouched, still carrying the server's last mark and its own
 * `priceStatus`, because a row that blanks or snaps to zero mid-session is
 * worse than one that is five seconds old. Zero in particular is a real value
 * the feed emits for an unpriced leg, and filling a paper P&L from it would
 * read as a 100% loss on a live position.
 */
export function remarkPosition(position: PositionDto, ltp: number | null | undefined): PositionDto {
  if (ltp == null || !Number.isFinite(ltp) || ltp <= 0) return position;
  // Identical price: return the SAME object, not an equal one. These rows are
  // rendered from a mapped array on a 1s cadence; a fresh object every tick
  // would re-render every position in the blotter for no visible change.
  if (ltp === position.currentPrice) return position;

  const unrealizedPnl = round2((ltp - position.avgPrice) * position.quantity);
  return {
    ...position,
    currentPrice: ltp,
    unrealizedPnl,
    mtm: unrealizedPnl,
    positionValue: round2(Math.abs(position.quantity) * ltp),
    dailyPnl: round2(position.dailyPnl + (unrealizedPnl - position.unrealizedPnl)),
    // Shifted by the same delta, for the same reason: it is `dailyPnl`'s
    // mark-to-market term, and the portfolio summary adds up THIS field. Left
    // behind, a live re-mark would move the row's Today's P&L while the
    // account total stayed on the server's last poll.
    mtmChangeToday: round2(position.mtmChangeToday + (unrealizedPnl - position.unrealizedPnl)),
    // The server marks a row 'stale' when IT could not price the instrument.
    // A live client tick is exactly the thing that claim is about, so leaving
    // the badge up would keep warning about a price that just arrived.
    priceStatus: 'live',
  };
}
