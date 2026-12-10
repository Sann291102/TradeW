import { describe, expect, it, vi } from 'vitest';
import { PortfolioService } from './portfolio.service';
import { PositionService } from './position.service';

/**
 * The WIRING of Today's P&L, as opposed to its arithmetic (daily-pnl.spec.ts).
 *
 * These assertions are about which rows each query reads, because that is
 * where the defect lived: the arithmetic was fine and every number was
 * self-consistent — the account total was just assembled from position rows
 * that could not see all of the day's fills. A spec over the pure functions
 * alone passes against the broken services, so these drive the real
 * `PositionService` / `PortfolioService` against a stub Prisma and assert the
 * `where` clauses as well as the result.
 */

const TODAY = new Date();
const LAST_WEEK = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

/** A stub Prisma recording every query it is handed. */
function fakePrisma(opts: {
  /** Rows `position.findMany` returns, in call order. */
  positionRows?: unknown[][];
  /** What a `_sum: { realizedPnl }` aggregate returns, in call order. */
  tradeSums?: (number | null)[];
  /** What a `_sum: { charges }` aggregate returns, in call order. */
  tradeCharges?: (number | null)[];
  resetAt?: Date | null;
}) {
  const calls = { trade: [] as any[], position: [] as any[] };
  let positionCall = 0;
  let tradeCall = 0;
  let chargeCall = 0;
  const positionRows = opts.positionRows ?? [[]];
  const tradeSums = opts.tradeSums ?? [null];
  const tradeCharges = opts.tradeCharges ?? [null];

  return {
    calls,
    prisma: {
      paperWallet: { findUnique: vi.fn(async () => ({ resetAt: opts.resetAt ?? null })) },
      position: {
        findMany: vi.fn(async (arg: unknown) => {
          calls.position.push(arg);
          return positionRows[Math.min(positionCall++, positionRows.length - 1)];
        }),
      },
      trade: {
        // Branched on WHICH column the caller asked to sum, not on call
        // order. Today's realized P&L and today's charges are two separate
        // aggregates now; a shared counter would hand the charges query the
        // realized figure and silently make every assertion below about a
        // different number.
        aggregate: vi.fn(async (arg: any) => {
          calls.trade.push(arg);
          if (arg?._sum?.charges) {
            return { _sum: { charges: tradeCharges[Math.min(chargeCall++, tradeCharges.length - 1)] } };
          }
          return { _sum: { realizedPnl: tradeSums[Math.min(tradeCall++, tradeSums.length - 1)] } };
        }),
      },
    },
  };
}

function positionService(prisma: unknown) {
  // settleUser is the lazy-settlement hook `list()` calls first; it is not
  // what these assertions are about.
  const settlement = { settleUser: vi.fn(async () => undefined) };
  const marketPrice = { getPrice: vi.fn(async () => ({ ltp: 0 })) };
  return new PositionService(prisma as never, marketPrice as never, settlement as never);
}

/** A PortfolioService whose only real collaborator is PositionService. */
function portfolioService(positions: PositionService) {
  const orders = {
    ensureWallet: vi.fn(async () => ({ startingBalance: 1_000_000, cashBalance: 1_000_000, marginUsed: 0, realizedPnl: 0 })),
    // Overall P&L is net of charges (portfolio-reconciliation.spec.ts); these
    // assertions are about WHICH ROWS Today's P&L reads, so the lifetime
    // figure is 0. Today's charges are NOT stubbed here — they come from the
    // real `PositionService.todaysChargesForAccount` against `fakePrisma`,
    // which is the point: the window they are read over is under test.
    lifetimeCharges: vi.fn(async () => 0),
  };
  const holdings = { list: vi.fn(async () => []) };
  return new PortfolioService(orders as never, positions, holdings as never);
}

describe("todaysRealizedPnlForAccount — the account's trades, not the open rows'", () => {
  it('sums every closing fill today regardless of whether its position is still open', async () => {
    const { prisma, calls } = fakePrisma({ tradeSums: [3000] });
    await expect(positionService(prisma).todaysRealizedPnlForAccount('u1')).resolves.toBe(3000);

    // No instrumentId and no productType: that is the whole point. Keyed by
    // either, a position flattened today has no row to be found through.
    const where = calls.trade[0].where;
    expect(where).toEqual({ userId: 'u1', executedAt: { gte: expect.any(Date) }, realizedPnl: { not: null } });
    expect(where).not.toHaveProperty('instrumentId');
    expect(where).not.toHaveProperty('order');
  });

  it('is 0.00 rather than NaN on an account with no closing fill today', async () => {
    const { prisma } = fakePrisma({ tradeSums: [null] });
    await expect(positionService(prisma).todaysRealizedPnlForAccount('u1')).resolves.toBe(0);
  });

  it('measures from a wallet reset later in the day, as PerformanceService does', async () => {
    const resetAt = new Date();
    const { prisma, calls } = fakePrisma({ tradeSums: [0], resetAt });
    await positionService(prisma).todaysRealizedPnlForAccount('u1');
    expect(calls.trade[0].where.executedAt.gte).toEqual(resetAt);
  });
});

describe("todaysChargesForAccount — every fill today, not just the closing ones", () => {
  it('does not filter to closing trades: an opening fill is charged too', async () => {
    const { prisma, calls } = fakePrisma({ tradeCharges: [45.5] });
    await expect(positionService(prisma).todaysChargesForAccount('u1')).resolves.toBe(45.5);

    // The companion realized query DOES filter on `realizedPnl: { not: null }`
    // because only a closing fill realizes P&L. Copying that filter here would
    // drop the charge on every opening fill — the one case where a charge is
    // paid and nothing is realized at all — and Today's P&L would net less
    // than the day actually cost.
    const where = calls.trade[0].where;
    expect(where).toEqual({ userId: 'u1', executedAt: { gte: expect.any(Date) } });
    expect(where).not.toHaveProperty('realizedPnl');
  });

  it('is 0.00 rather than NaN on an account that has not traded today', async () => {
    const { prisma } = fakePrisma({ tradeCharges: [null] });
    await expect(positionService(prisma).todaysChargesForAccount('u1')).resolves.toBe(0);
  });

  it('measures from a wallet reset later in the day, as the realized sum does', async () => {
    const resetAt = new Date();
    const { prisma, calls } = fakePrisma({ tradeCharges: [0], resetAt });
    await positionService(prisma).todaysChargesForAccount('u1');
    expect(calls.trade[0].where.executedAt.gte).toEqual(resetAt);
  });

  it('rounds to paise', async () => {
    const { prisma } = fakePrisma({ tradeCharges: [12.3456] });
    await expect(positionService(prisma).todaysChargesForAccount('u1')).resolves.toBe(12.35);
  });
});

describe("PortfolioService.summary — Today's P&L", () => {
  it('counts a round trip opened and closed today, which leaves no open position row', async () => {
    // The reported case, and the common one: an agent's entry and exit land
    // on the same day, so `list()` returns nothing and the old code summed
    // an empty array to 0.00 while the order book showed the P&L.
    const { prisma } = fakePrisma({
      positionRows: [[], []], // no open rows, nothing flattened-with-a-baseline
      tradeSums: [1200],
    });
    const summary = await portfolioService(positionService(prisma)).summary('u1');
    expect(summary.dailyPnl).toBe(1200);
  });

  it('does not report a carried-in gain realized today as earned today', async () => {
    // 100 bought at 500 on an earlier day, marked 530 when this session
    // began, all 100 sold today at 530. The price never moved today, so
    // Today's P&L is 0.00 — the 3,000 was earned before today.
    const { prisma } = fakePrisma({
      positionRows: [
        [], // nothing open
        [{ sessionOpenAvgPrice: 500, sessionOpenMarketPrice: 530, sessionOpenQty: 100 }],
      ],
      tradeSums: [3000],
    });
    const summary = await portfolioService(positionService(prisma)).summary('u1');
    expect(summary.dailyPnl).toBe(0);
  });

  it('reports only today\'s move when a carried-in position is closed at a profit', async () => {
    // Same position, sold at 545 instead: 4,500 realized, 3,000 of it carried
    // in, so today contributed 1,500.
    const { prisma } = fakePrisma({
      positionRows: [[], [{ sessionOpenAvgPrice: 500, sessionOpenMarketPrice: 530, sessionOpenQty: 100 }]],
      tradeSums: [4500],
    });
    const summary = await portfolioService(positionService(prisma)).summary('u1');
    expect(summary.dailyPnl).toBe(1500);
  });

  it("subtracts the day's charges, so Today's P&L is what the day actually made", async () => {
    // An intraday round trip: 1,200 realized gross, 85.40 paid in brokerage
    // and statutory charges on the two fills. Cash moved by 1,114.60, so
    // that is what the tile beside it has to say.
    const { prisma } = fakePrisma({
      positionRows: [[], []],
      tradeSums: [1200],
      tradeCharges: [85.4],
    });
    const summary = await portfolioService(positionService(prisma)).summary('u1');
    expect(summary.dailyPnl).toBe(1114.6);
    expect(summary.todaysCharges).toBe(85.4);
  });

  it('reports a loss for a day whose only fill opened a position', async () => {
    // Nothing realized and no mark-to-market move, but the opening fill was
    // charged — so the day lost exactly its charges. Gross, this read 0.00
    // while the balance had fallen.
    const { prisma } = fakePrisma({ positionRows: [[], []], tradeSums: [null], tradeCharges: [30] });
    const summary = await portfolioService(positionService(prisma)).summary('u1');
    expect(summary.dailyPnl).toBe(-30);
  });

  it("reads today's realized P&L and today's charges over ONE window", async () => {
    // Two aggregates, two chances to disagree about where the day begins. A
    // charge netted against a fill the realized sum had not counted — or the
    // reverse — is exactly the drift this pair has to be immune to.
    const resetAt = new Date();
    const { prisma, calls } = fakePrisma({ positionRows: [[], []], tradeSums: [0], tradeCharges: [0], resetAt });
    await portfolioService(positionService(prisma)).summary('u1');

    const realized = calls.trade.find((c) => c._sum?.realizedPnl);
    const charges = calls.trade.find((c) => c._sum?.charges);
    expect(realized.where.executedAt.gte).toEqual(charges.where.executedAt.gte);
    expect(charges.where.executedAt.gte).toEqual(resetAt);
  });

  it('shares that window with no reset, too', async () => {
    const { prisma, calls } = fakePrisma({ positionRows: [[], []], tradeSums: [0], tradeCharges: [0] });
    await portfolioService(positionService(prisma)).summary('u1');

    const realized = calls.trade.find((c) => c._sum?.realizedPnl);
    const charges = calls.trade.find((c) => c._sum?.charges);
    expect(realized.where.executedAt.gte).toEqual(charges.where.executedAt.gte);
  });

  it('reads flattened rows by FLATTENED and today, so settlement and conversion are left out', async () => {
    const { prisma, calls } = fakePrisma({ positionRows: [[], []], tradeSums: [0] });
    await portfolioService(positionService(prisma)).summary('u1');

    const open = calls.position.find((c) => c.where.quantity?.not === 0);
    const flattened = calls.position.find((c) => c.where.quantity === 0);
    expect(open).toBeDefined();
    // A SETTLED row moved its exposure to a Holding with no trade to offset,
    // and a CONVERTED row handed it to the position it merged into. Taking
    // either one's baseline would invent a loss.
    expect(flattened.where).toMatchObject({
      userId: 'u1',
      quantity: 0,
      closeReason: 'FLATTENED',
      sessionAnchorAt: { gte: expect.any(Date) },
    });
  });
});

describe('the per-row figure is split by product type', () => {
  it("scopes a row's today's-realized P&L through its order's productType", async () => {
    // Keyed by instrument alone, an MIS row and an NRML row on one symbol
    // each returned the other's realized P&L and `summary` added both.
    // `Trade` has no productType column; its parent `Order` does.
    const { prisma, calls } = fakePrisma({
      positionRows: [
        [
          {
            id: 'p1',
            userId: 'u1',
            instrumentId: 'i1',
            productType: 'NRML',
            quantity: 10,
            avgPrice: 100,
            realizedPnl: 0,
            marginUsed: 0,
            sessionOpenQty: 0,
            sessionOpenAvgPrice: 100,
            sessionOpenMarketPrice: 100,
            sessionAnchorAt: TODAY,
            instrument: { symbol: 'X', displayName: 'X' },
          },
        ],
      ],
      tradeSums: [0],
    });
    await positionService(prisma).list('u1');
    expect(calls.trade[0].where).toMatchObject({ userId: 'u1', instrumentId: 'i1', order: { productType: 'NRML' } });
  });

  it('ignores a stale reset from a previous day when scoping the row', async () => {
    const { prisma, calls } = fakePrisma({
      positionRows: [
        [
          {
            id: 'p1',
            userId: 'u1',
            instrumentId: 'i1',
            productType: 'MIS',
            quantity: 10,
            avgPrice: 100,
            realizedPnl: 0,
            marginUsed: 0,
            sessionOpenQty: 0,
            sessionOpenAvgPrice: 100,
            sessionOpenMarketPrice: 100,
            sessionAnchorAt: TODAY,
            instrument: { symbol: 'X', displayName: 'X' },
          },
        ],
      ],
      tradeSums: [0],
      resetAt: LAST_WEEK,
    });
    await positionService(prisma).list('u1');
    expect(calls.trade[0].where.executedAt.gte).not.toEqual(LAST_WEEK);
  });
});
