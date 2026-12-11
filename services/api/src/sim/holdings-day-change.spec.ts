import { describe, expect, it, vi } from 'vitest';
import { HoldingsService } from './holdings.service';

/**
 * WHERE a settled holding's day change gets its session-open mark.
 *
 * It used to come from the Postgres `Quote` table, and that was wrong twice
 * over — harmlessly while the figure only decorated one row of the Holdings
 * table, and not harmlessly at all now that `PortfolioService.summary` sums
 * it into the account's Today's P&L.
 *
 *  1. **Wrong feed.** `Quote` is written by a different process whose source
 *     DEFAULTS TO A SIMULATED RANDOM WALK — `MarketPriceService`'s docstring
 *     says so, and says that is exactly why the OMS prices from the live
 *     bridge instead. A holding's `ltp` came from the real feed and its
 *     baseline from a possibly invented one.
 *  2. **Wrong session.** `Quote.previousClose` is the exchange's raw field,
 *     with nothing to say which session the row's `ltp` belongs to. Before
 *     today's first tick — pre-open, a weekend, a holiday, a dead socket —
 *     `ltp` IS the last session's close, and measuring it against the close
 *     before that reports a whole previous session as today's move.
 *     `MarketPriceService.sessionOpenMarkOf` is the test for this, and
 *     `getPrice` has already applied it.
 *
 * There was also a plain bug on the unpriceable path: `toDto` falls back to
 * `ltp = avgCost`, so `(ltp - previousClose) * quantity` published the
 * holding's entire carried-in gain as today's move — the opposite of the 0
 * its own docstring promised.
 */
function holdingsService(opts: {
  rows: Array<{ quantity: number; avgCost: number; symbol?: string }>;
  /** What `getPrice` resolves to, or 'throws' for an unpriceable symbol. */
  price: { ltp: number; previousClose?: number | null } | 'throws';
}) {
  const quoteFindUnique = vi.fn(async () => ({ previousClose: 9_999 }));
  const prisma = {
    holding: {
      findMany: vi.fn(async () =>
        opts.rows.map((r, i) => ({
          id: `h${i}`,
          userId: 'u1',
          instrumentId: `i${i}`,
          quantity: r.quantity,
          avgCost: r.avgCost,
          realizedPnl: 0,
          instrument: { id: `i${i}`, symbol: r.symbol ?? 'TESTCO', displayName: r.symbol ?? 'TestCo' },
        })),
      ),
    },
    // Present and loaded with an absurd close, so a single remaining read of
    // it would show up as a wild number rather than passing unnoticed.
    quote: { findUnique: quoteFindUnique },
  };
  const marketPrice = {
    getPrice: vi.fn(async () => {
      if (opts.price === 'throws') throw new Error('no live quote for "TESTCO" right now');
      return {
        ltp: opts.price.ltp,
        bid: opts.price.ltp,
        ask: opts.price.ltp,
        marketOpen: true,
        previousClose: opts.price.previousClose ?? null,
      };
    }),
  };
  const settlement = { settleUser: vi.fn(async () => undefined) };
  return { quoteFindUnique, service: new HoldingsService(prisma as never, marketPrice as never, settlement as never) };
}

describe('HoldingsService.dayChange — the session-open mark comes from the live feed', () => {
  it("measures today's move against the feed's previous close", async () => {
    const { service } = holdingsService({
      rows: [{ quantity: 100, avgCost: 480 }],
      price: { ltp: 540, previousClose: 530 },
    });
    const [h] = await service.list('u1');

    // 100 x (540 - 530). NOT 100 x (540 - 480): the 60 a share carried in
    // from earlier sessions is not today's.
    expect(h.dayChange).toBe(1_000);
    expect(h.dayChangePct).toBe(1.89);
    expect(h.overallPnl).toBe(6_000);
  });

  it('never reads the Quote table', async () => {
    // The assertion that pins the source. Without it the two feeds agree
    // often enough in a test to hide which one was used.
    const { service, quoteFindUnique } = holdingsService({
      rows: [{ quantity: 100, avgCost: 480 }],
      price: { ltp: 540, previousClose: 530 },
    });
    await service.list('u1');
    expect(quoteFindUnique).not.toHaveBeenCalled();
  });

  it('is 0 when the feed will not vouch for a session-open mark', async () => {
    // `getPrice` returns a real `ltp` with `previousClose: null` whenever the
    // quoted session is not today — pre-open, a weekend, a dead socket. The
    // mark is good, the baseline is not, so there is no "today's move" to
    // report and 0 is the honest answer rather than the move since whenever
    // that `ltp` was struck.
    const { service } = holdingsService({
      rows: [{ quantity: 100, avgCost: 480 }],
      price: { ltp: 540, previousClose: null },
    });
    const [h] = await service.list('u1');

    expect(h.dayChange).toBe(0);
    expect(h.dayChangePct).toBe(0);
    expect(h.priceStatus).toBe('live'); // the PRICE is fine; the baseline isn't
    expect(h.overallPnl).toBe(6_000); // and lifetime P&L is unaffected
  });

  it('is 0 for an unpriceable holding, not its whole carried-in gain', async () => {
    // The old bug, in one case. Unpriceable means `ltp` falls back to
    // `avgCost` (480), and against a stored close of 530 the row used to
    // report 100 x (480 - 530) = -5,000 as today's move on a day nothing had
    // happened. Now the baseline is null on this path too, so it is 0.
    const { service } = holdingsService({
      rows: [{ quantity: 100, avgCost: 480 }],
      price: 'throws',
    });
    const [h] = await service.list('u1');

    expect(h.dayChange).toBe(0);
    expect(h.dayChangePct).toBe(0);
    expect(h.priceStatus).toBe('stale');
    expect(h.ltp).toBe(480);
  });

  it('reports a fall as a negative, and uses the quantity still held', async () => {
    // After selling 40 of 100 today the row carries 60, and only those 60
    // are still marked to market — the 40 sold are in the day's realized
    // P&L instead (with the carried-in caveat on PortfolioSummary.dailyPnl).
    const { service } = holdingsService({
      rows: [{ quantity: 60, avgCost: 480 }],
      price: { ltp: 520, previousClose: 530 },
    });
    const [h] = await service.list('u1');

    expect(h.dayChange).toBe(-600);
  });

  it('gives each holding its own figure', async () => {
    // Per row, so one symbol's baseline cannot leak into another's — the
    // same rule `PositionService.toDto` follows for a positions list.
    const { service } = holdingsService({
      rows: [
        { quantity: 10, avgCost: 100 },
        { quantity: 5, avgCost: 200 },
      ],
      price: { ltp: 110, previousClose: 105 },
    });
    const rows = await service.list('u1');

    expect(rows.map((r) => r.dayChange)).toEqual([50, 25]);
  });
});
