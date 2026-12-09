import { describe, expect, it } from 'vitest';
import { accountDailyPnl, markToMarketChangeToday, sessionOpenUnrealized, todaysWindowStart } from './daily-pnl';

/**
 * The arithmetic behind "Today's P&L" on the Portfolio overview.
 *
 * Asserted rather than eyeballed because the two failures this module was
 * written to stop both produced a plausible-looking wrong number on the
 * Portfolio tab while the Orders tab — one click away in the same workspace —
 * showed the correct P&L on the very same fills. See daily-pnl.ts's header.
 */

describe('accountDailyPnl — an intraday round trip must not vanish', () => {
  it("counts a position opened and closed today, which has no open row to be summed from", () => {
    // Bought 100 at 500, sold 100 at 512 the same afternoon: +1,200 realized,
    // position quantity back to 0. `PositionService.list()` filters
    // `quantity != 0`, so there is no row here at all — the realized P&L has
    // to arrive from the account's trades or Today's P&L reads 0.00 while the
    // order book shows +1,200.00.
    expect(accountDailyPnl(1200, [])).toBe(1200);
  });

  it('adds today\'s realized P&L to the open rows\' mark-to-market movement', () => {
    // One round trip closed for +1,200, and two positions still open whose
    // marks have moved +300 and -50 since the session open.
    expect(accountDailyPnl(1200, [300, -50])).toBe(1450);
  });

  it('is just the mark-to-market movement on a day with no closing fills', () => {
    expect(accountDailyPnl(0, [300, -50])).toBe(250);
  });

  it('is 0.00 on a day with neither a fill nor a mark change', () => {
    expect(accountDailyPnl(0, [])).toBe(0);
  });

  it('never counts one instrument twice because it is held under two product types', () => {
    // The MIS row and the NRML row on one symbol contribute their OWN mark
    // movement each (+300, +80) — but the realized 1,200 arrives once, from
    // the account's trades, not once per row. The old code asked each row for
    // today's realized P&L keyed by instrument alone and added both answers,
    // reporting 1,200 twice over.
    expect(accountDailyPnl(1200, [300, 80])).toBe(1580);
  });

  it('rounds the total to paisa', () => {
    expect(accountDailyPnl(0.005, [0.005])).toBe(0.01);
  });
});

describe('sessionOpenUnrealized — the baseline today is measured against', () => {
  it('is 0 for a position with no snapshot, so all of its P&L counts as today\'s', () => {
    // A position opened today has nothing carried in from a prior session.
    expect(sessionOpenUnrealized(null, null, 0)).toBe(0);
    expect(sessionOpenUnrealized(null, 120, 50)).toBe(0);
  });

  it('is the P&L a long carried in from yesterday', () => {
    // 100 long, opened at 500, marked at 520 when the session began: 2,000
    // was already earned before today and must not be reported again.
    expect(sessionOpenUnrealized(500, 520, 100)).toBe(2000);
  });

  it('is the P&L a short carried in, which is signed by a negative quantity', () => {
    // 100 short at 500, marked at 480 at the open: a 2,000 gain on a short.
    expect(sessionOpenUnrealized(500, 480, -100)).toBe(2000);
  });

  it('treats a snapshot with no mark as having carried nothing in', () => {
    expect(sessionOpenUnrealized(500, null, 100)).toBe(0);
  });
});

describe('markToMarketChangeToday', () => {
  it('reports only the movement since the session open, not the whole unrealized P&L', () => {
    // Carrying 2,000 in, now showing 2,300: today contributed 300.
    expect(markToMarketChangeToday(2300, 2000)).toBe(300);
  });

  it('is the whole unrealized P&L for a position opened today', () => {
    expect(markToMarketChangeToday(-450, 0)).toBe(-450);
  });

  it('is negative when a profitable carried-in position gave some back today', () => {
    expect(markToMarketChangeToday(1500, 2000)).toBe(-500);
  });

  it('rounds to paisa', () => {
    expect(markToMarketChangeToday(100.123, 0)).toBe(100.12);
  });
});

describe('todaysWindowStart — a wallet reset closes the old account\'s book', () => {
  const startOfDay = new Date('2026-12-09T18:30:00.000Z'); // 00:00 IST on the 10th

  it('measures from the IST day boundary when the account was never reset', () => {
    expect(todaysWindowStart(startOfDay, null).toISOString()).toBe(startOfDay.toISOString());
    expect(todaysWindowStart(startOfDay, undefined).toISOString()).toBe(startOfDay.toISOString());
  });

  it('measures from the reset when the account was reset part-way through today', () => {
    // Trades from before "Start over" belong to the account that was closed.
    const reset = new Date('2026-12-10T04:00:00.000Z');
    expect(todaysWindowStart(startOfDay, reset).toISOString()).toBe(reset.toISOString());
  });

  it('ignores a reset from a previous day', () => {
    const reset = new Date('2026-12-01T04:00:00.000Z');
    expect(todaysWindowStart(startOfDay, reset).toISOString()).toBe(startOfDay.toISOString());
  });
});
