import type { OrderSide } from '@prisma/client';

/**
 * Round-trip arithmetic shared by Trade History and the order book.
 *
 * Both screens answer the same question from the same rows — "what did this
 * cost to get into, what did it fetch on the way out, and what was the
 * difference" — so the formulas live here once rather than being re-derived
 * per screen and drifting apart.
 */

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Algebraically recovers a closing trade's entry price — no FIFO lot
 * simulation needed. Inverts `applyFill`'s own formula (order.service.ts):
 *
 *   realizedPnlDelta = closingQty * (fillPrice - entryPrice) * sign(existingQty)
 *
 * A closing trade's side is always opposite the position it closed: a SELL
 * closes a long (sign +1) => entryPrice = fillPrice - pnl/qty; a BUY closes a
 * short (sign -1) => entryPrice = fillPrice + pnl/qty. `qty` here must be the
 * CLOSING quantity (`Trade.closedQuantity`), not the full fill quantity — see
 * that column's schema comment for why they can differ on a flip fill.
 */
export function deriveEntryPrice(side: OrderSide, fillPrice: number, closedQuantity: number, realizedPnl: number): number {
  const signed = realizedPnl / closedQuantity;
  return side === 'SELL' ? fillPrice - signed : fillPrice + signed;
}

/** The fields of a `Trade` row this module reads. Decimals already numeric. */
export interface FillLike {
  side: OrderSide;
  quantity: number;
  fillPrice: number;
  /** Null when the fill only opened or added to a position. */
  realizedPnl: number | null;
  /** Null wherever `realizedPnl` is; falls back to `quantity` for rows that
   *  predate the column. */
  closedQuantity: number | null;
}

/**
 * What an order did to the book, in the terms a trader reads:
 * every field is null when the order's fills say nothing about it.
 */
export interface RoundTripSummary {
  /** Where the position this order touched was opened. On an opening order
   *  that is this order's own fill price; on a closing order it is the
   *  average price of the position being closed, recovered from its P&L. */
  entryPrice: number | null;
  /** This order's own fill price, and only when the order closed something.
   *  An entry has not exited yet, and guessing one would be a fabrication. */
  exitPrice: number | null;
  /** Entry price × the quantity this row accounts for: the capital deployed
   *  on a long entry, the cost basis released on a close, the credit taken in
   *  on a short entry. `direction` says which. */
  investedValue: number | null;
  /** Gross of charges, exactly as `Trade.realizedPnl` and Trade History
   *  report it — `charges` stays its own column so nothing is counted twice. */
  realizedPnl: number | null;
  /** Of the quantity filled, how much closed an existing position. */
  closedQuantity: number;
  /** …and how much opened or added to one. A flip fill does both. */
  openedQuantity: number;
  /** Which way the position this row speaks about was held. */
  direction: 'LONG' | 'SHORT' | null;
}

const EMPTY: RoundTripSummary = {
  entryPrice: null,
  exitPrice: null,
  investedValue: null,
  realizedPnl: null,
  closedQuantity: 0,
  openedQuantity: 0,
  direction: null,
};

/**
 * Folds an order's fills into one round-trip row.
 *
 * Why the fills and not the order: `Order.side` cannot tell an entry from an
 * exit (a SELL opens a short just as readily as it closes a long), and
 * `role` is only ever set on an agent's orders, so a manual exit would read
 * as an entry. `Trade.realizedPnl` is the engine's own record of which it
 * was — non-null exactly when the fill reduced a position — so that is what
 * is read here.
 *
 * A close-and-flip fill both closes and opens. The row then reports the
 * close, because that is the leg whose outcome is now known; the quantity it
 * opened is carried in `openedQuantity` and will report its own entry when it
 * is itself closed.
 */
export function summarizeFills(fills: FillLike[]): RoundTripSummary {
  if (fills.length === 0) return EMPTY;

  let closedQty = 0;
  let openedQty = 0;
  let pnl = 0;
  let exitValue = 0;
  let entryValueOnClose = 0;
  let openValue = 0;
  let closingSide: OrderSide | null = null;
  let openingSide: OrderSide | null = null;

  for (const f of fills) {
    const closing = f.realizedPnl != null;
    const cq = closing ? (f.closedQuantity ?? f.quantity) : 0;
    const oq = f.quantity - cq;

    if (closing && cq > 0) {
      closedQty += cq;
      pnl += f.realizedPnl as number;
      exitValue += f.fillPrice * cq;
      entryValueOnClose += deriveEntryPrice(f.side, f.fillPrice, cq, f.realizedPnl as number) * cq;
      closingSide = f.side;
    }
    if (oq > 0) {
      openedQty += oq;
      openValue += f.fillPrice * oq;
      openingSide = f.side;
    }
  }

  if (closedQty > 0) {
    const entryPrice = entryValueOnClose / closedQty;
    return {
      entryPrice: round2(entryPrice),
      exitPrice: round2(exitValue / closedQty),
      investedValue: round2(entryValueOnClose),
      realizedPnl: round2(pnl),
      closedQuantity: closedQty,
      openedQuantity: openedQty,
      // A SELL closes a long, a BUY closes a short — the same reading
      // Trade History takes of a closing trade's side.
      direction: closingSide === 'SELL' ? 'LONG' : 'SHORT',
    };
  }

  if (openedQty > 0) {
    return {
      ...EMPTY,
      entryPrice: round2(openValue / openedQty),
      investedValue: round2(openValue),
      openedQuantity: openedQty,
      direction: openingSide === 'BUY' ? 'LONG' : 'SHORT',
    };
  }

  return EMPTY;
}
