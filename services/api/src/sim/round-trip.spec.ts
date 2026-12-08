import { describe, expect, it } from 'vitest';
import { summarizeFills, type FillLike } from './round-trip';
import { applyFill } from './order.service';

/**
 * What the order book shows beside each order: where the position was
 * entered, where it left, what went in and what came out.
 *
 * Every closing case is built through `applyFill` — the engine's own P&L
 * formula — rather than with a hand-written realizedPnl, so a change to that
 * formula fails these tests instead of quietly moving the numbers the Orders
 * screen prints.
 */

function close(existingQty: number, avg: number, side: 'BUY' | 'SELL', qty: number, price: number): FillLike {
  const { realizedPnlDelta } = applyFill(existingQty, avg, side, qty, price);
  return {
    side,
    quantity: qty,
    fillPrice: price,
    // Mirrors the fixed `executeFill`: a fill that reduced a position
    // records its P&L even when that P&L is zero.
    realizedPnl: Number(realizedPnlDelta.toFixed(2)),
    closedQuantity: Math.min(Math.abs(existingQty), qty),
  };
}

describe('summarizeFills — an order that opened a position', () => {
  it('reports its own fill as the entry, and the capital it deployed', () => {
    const s = summarizeFills([{ side: 'BUY', quantity: 130, fillPrice: 228.7, realizedPnl: null, closedQuantity: null }]);
    expect(s.entryPrice).toBe(228.7);
    expect(s.investedValue).toBe(29731);
    expect(s.direction).toBe('LONG');
    expect(s.openedQuantity).toBe(130);
    expect(s.closedQuantity).toBe(0);
  });

  it('leaves exit and P&L empty — an entry has not exited', () => {
    const s = summarizeFills([{ side: 'BUY', quantity: 10, fillPrice: 100, realizedPnl: null, closedQuantity: null }]);
    expect(s.exitPrice).toBeNull();
    expect(s.realizedPnl).toBeNull();
  });

  it('calls a SELL that opens a position SHORT, so its value is not read as cost', () => {
    const s = summarizeFills([{ side: 'SELL', quantity: 50, fillPrice: 80, realizedPnl: null, closedQuantity: null }]);
    expect(s.direction).toBe('SHORT');
    expect(s.entryPrice).toBe(80);
    expect(s.investedValue).toBe(4000);
  });

  it('averages several opening fills of one order by quantity', () => {
    const s = summarizeFills([
      { side: 'BUY', quantity: 10, fillPrice: 100, realizedPnl: null, closedQuantity: null },
      { side: 'BUY', quantity: 30, fillPrice: 120, realizedPnl: null, closedQuantity: null },
    ]);
    expect(s.entryPrice).toBe(115);
    expect(s.investedValue).toBe(4600);
    expect(s.openedQuantity).toBe(40);
  });
});

describe('summarizeFills — an order that closed a position', () => {
  it('recovers the entry it is closing against, and reports the round trip', () => {
    // The screenshot's NIFTY 25950 CE: 130 bought at 228.70, sold at 354.25.
    const s = summarizeFills([close(130, 228.7, 'SELL', 130, 354.25)]);
    expect(s.entryPrice).toBe(228.7);
    expect(s.exitPrice).toBe(354.25);
    expect(s.realizedPnl).toBe(16321.5);
    expect(s.investedValue).toBe(29731);
    expect(s.direction).toBe('LONG');
  });

  it('reports a loss as a loss', () => {
    const s = summarizeFills([close(10, 100, 'SELL', 10, 90)]);
    expect(s.realizedPnl).toBe(-100);
    expect(s.entryPrice).toBe(100);
  });

  it('reads a BUY that covers a short as a SHORT round trip', () => {
    const s = summarizeFills([close(-10, 100, 'BUY', 10, 90)]);
    expect(s.direction).toBe('SHORT');
    expect(s.entryPrice).toBe(100);
    expect(s.exitPrice).toBe(90);
    expect(s.realizedPnl).toBe(100);
  });

  it('closes only part of a position without claiming the rest', () => {
    const s = summarizeFills([close(10, 100, 'SELL', 4, 120)]);
    expect(s.closedQuantity).toBe(4);
    expect(s.investedValue).toBe(400);
    expect(s.realizedPnl).toBe(80);
  });
});

describe('summarizeFills — the awkward fills', () => {
  it('reports the closed leg of a close-and-flip, and carries the opened one', () => {
    // 10 long @ 100, sold 15 @ 120: 10 close (P&L 200), 5 open a short.
    const { realizedPnlDelta } = applyFill(10, 100, 'SELL', 15, 120);
    const s = summarizeFills([
      { side: 'SELL', quantity: 15, fillPrice: 120, realizedPnl: Number(realizedPnlDelta.toFixed(2)), closedQuantity: 10 },
    ]);
    expect(s.closedQuantity).toBe(10);
    expect(s.openedQuantity).toBe(5);
    expect(s.entryPrice).toBe(100);
    expect(s.exitPrice).toBe(120);
    expect(s.realizedPnl).toBe(200);
    // The cost basis released by the close — not the whole 15-lot fill.
    expect(s.investedValue).toBe(1000);
  });

  it('reads a break-even exit as an exit, not as a fresh short', () => {
    // A stop moved to cost: 10 long @ 100, sold 10 @ 100. P&L is exactly
    // zero, and `executeFill` still records it as a close — without that,
    // `realizedPnl` would be null and this row would read as an opening
    // SELL, printing "credit received" over a position being left.
    const s = summarizeFills([close(10, 100, 'SELL', 10, 100)]);
    expect(s.direction).toBe('LONG');
    expect(s.entryPrice).toBe(100);
    expect(s.exitPrice).toBe(100);
    expect(s.realizedPnl).toBe(0);
    expect(s.closedQuantity).toBe(10);
    expect(s.openedQuantity).toBe(0);
  });

  it('falls back to the fill quantity for rows that predate closedQuantity', () => {
    const s = summarizeFills([{ side: 'SELL', quantity: 10, fillPrice: 120, realizedPnl: 200, closedQuantity: null }]);
    expect(s.closedQuantity).toBe(10);
    expect(s.entryPrice).toBe(100);
  });

  it('weights the entry across several closing fills of one order', () => {
    const s = summarizeFills([close(10, 100, 'SELL', 4, 120), close(6, 100, 'SELL', 6, 130)]);
    expect(s.closedQuantity).toBe(10);
    expect(s.entryPrice).toBe(100);
    expect(s.exitPrice).toBe(126);
    expect(s.realizedPnl).toBe(260);
  });

  it('says nothing at all about an order that never filled', () => {
    const s = summarizeFills([]);
    expect(s).toEqual({
      entryPrice: null,
      exitPrice: null,
      investedValue: null,
      realizedPnl: null,
      closedQuantity: 0,
      openedQuantity: 0,
      direction: null,
    });
  });
});
