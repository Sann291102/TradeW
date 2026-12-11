import { describe, expect, it, vi } from 'vitest';
import { istDateKey, istMidnightUtc } from '../discipline/market-calendar';
import { round2 } from './daily-pnl';
import { OrderService } from './order.service';
import { PerformanceService } from './performance.service';
import { PortfolioService } from './portfolio.service';

/**
 * The Portfolio Summary has to add up against itself.
 *
 * ## The defect these assertions exist to prevent
 *
 * `overallPnl` was `realizedPnl + unrealizedPnl`, and `PaperWallet.realizedPnl`
 * is GROSS of charges — `executeFill` increments it by the raw
 * `realizedPnlDelta` while taking the charges out of `cashBalance` in the same
 * update, and `HoldingsService.sell` does the same. The schema says so on the
 * column itself:
 *
 *     cashBalance = startingBalance + realizedPnl - marginUsed - lifetime charges
 *
 * So the two biggest tiles on the screen contradicted each other: an account
 * granted the full starting balance and since gone flat showed an Overall P&L
 * that did not match the cash it was holding, short by the charges it had
 * paid — a figure printed nowhere on the page. The Performance screen
 * disagreed too, because `PerformanceService.overview` has always derived
 * `overallReturnPct` from `netWorth`, i.e. net of charges, and so quoted a
 * different return than the P&L beside it implied.
 *
 * The invariant below is the fix, stated once: whatever the account holds,
 *
 *     netWorth === startingBalance + overallPnl
 *
 * Asserted against the service rather than over a pure helper, because the
 * arithmetic was never wrong — the wiring was, exactly as in
 * daily-pnl-wiring.spec.ts. Figures throughout are invented, not copied from
 * any account: it is the relationships that are under test.
 */

interface WalletLike {
  startingBalance: number;
  cashBalance: number;
  marginUsed: number;
  realizedPnl: number;
}
interface PositionLike {
  unrealizedPnl: number;
  positionValue: number;
  avgPrice: number;
  quantity: number;
}
interface HoldingLike {
  overallPnl: number;
  currentValue: number;
  investedValue: number;
  /** Required, not optional: a stub that omitted it made `dailyPnl` NaN and
   *  every case here still passed, because none of them asserted `dailyPnl`.
   *  Both are fixed — the field is mandatory and the holdings case below
   *  asserts the figure. */
  dayChange: number;
}

function portfolioService(opts: {
  wallet: WalletLike;
  charges: number;
  positions?: PositionLike[];
  holdings?: HoldingLike[];
  todaysRealizedPnl?: number;
  todaysCharges?: number;
}) {
  const orders = {
    ensureWallet: vi.fn(async () => opts.wallet),
    lifetimeCharges: vi.fn(async () => opts.charges),
  };
  const positions = {
    list: vi.fn(async () => opts.positions ?? []),
    todaysRealizedPnlForAccount: vi.fn(async () => opts.todaysRealizedPnl ?? 0),
    todaysChargesForAccount: vi.fn(async () => opts.todaysCharges ?? 0),
    todaysMarkToMarketChanges: vi.fn(async () => []),
  };
  const holdings = { list: vi.fn(async () => opts.holdings ?? []) };
  return new PortfolioService(orders as never, positions as never, holdings as never);
}

describe('PortfolioService.summary — Overall P&L against Available Balance', () => {
  it('counts the charges a flat account paid, not just what its trades realized', async () => {
    // 10,00,000 granted, everything closed, 9,81,420.75 in cash. The trades
    // realized -18,400.00; 179.25 of charges left the same wallet and the
    // gross figure claimed none of it. The account is down 18,579.25.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 981_420.75, marginUsed: 0, realizedPnl: -18_400 },
      charges: 179.25,
    }).summary('u1');

    expect(summary.overallPnl).toBe(-18_579.25);
    expect(summary.lifetimeCharges).toBe(179.25);
    // The subtraction a user does by eye between the two tiles.
    expect(summary.startingBalance + summary.overallPnl).toBeCloseTo(summary.availableBalance, 2);
  });

  it('leaves the wallet column gross, so the two can be told apart', async () => {
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 981_420.75, marginUsed: 0, realizedPnl: -18_400 },
      charges: 179.25,
    }).summary('u1');

    expect(summary.realizedPnl).toBe(-18_400);
    expect(summary.realizedPnl + summary.unrealizedPnl - summary.lifetimeCharges).toBeCloseTo(summary.overallPnl, 2);
  });

  it('holds the identity with open positions and settled holdings too', async () => {
    // 100 @ 500 open and marked 520 — CNC, so `computeMargin` blocked the
    // full 50,000, which is still out of cash and in marginUsed (15.00
    // charged). 50 @ 200 settled into a holding and marked 210: its 10,000
    // left cash on the buy and SettlementService released the margin without
    // crediting it back (3.00 charged). Plus a closed round trip that
    // realized 1,500 for 20.00 of charges.
    const summary = await portfolioService({
      wallet: {
        startingBalance: 1_000_000,
        cashBalance: 941_462, // 1,000,000 - 50,000 - 10,000 + 1,500 - 38
        marginUsed: 50_000,
        realizedPnl: 1_500,
      },
      charges: 38,
      positions: [{ unrealizedPnl: 2_000, positionValue: 52_000, avgPrice: 500, quantity: 100 }],
      holdings: [{ overallPnl: 500, currentValue: 10_500, investedValue: 10_000, dayChange: 0 }],
    }).summary('u1');

    expect(summary.overallPnl).toBe(3_962); // 1,500 + 2,500 - 38
    expect(summary.netWorth).toBe(1_003_962);
    expect(summary.startingBalance + summary.overallPnl).toBeCloseTo(summary.netWorth, 2);
  });

  it('keeps the balance exact even when the charges figure disagrees with the ledger', async () => {
    // Why `overallPnl` is netWorth - startingBalance and not
    // `realized + unrealized - lifetimeCharges`: here the charges sum is
    // wrong (500.00 against a wallet that is only 179.25 light). The tile
    // beside Available Balance still reconciles with it to the paisa, and
    // the disagreement stays visible in `lifetimeCharges` instead of being
    // absorbed into the P&L.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 981_420.75, marginUsed: 0, realizedPnl: -18_400 },
      charges: 500,
    }).summary('u1');

    expect(summary.startingBalance + summary.overallPnl).toBeCloseTo(summary.availableBalance, 2);
    expect(summary.overallPnl).toBe(-18_579.25);
    expect(summary.lifetimeCharges).toBe(500); // reported as read, not reconciled away
  });

  it('is exactly realized + unrealized on an account that has never been charged', async () => {
    // No regression for the only case the old formula got right.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 1_000_000, marginUsed: 0, realizedPnl: 0 },
      charges: 0,
    }).summary('u1');

    expect(summary.overallPnl).toBe(0);
    expect(summary.lifetimeCharges).toBe(0);
    expect(summary.netWorth).toBe(summary.startingBalance);
  });
});

describe("PortfolioService.summary — Today's P&L against the day's charges", () => {
  it('equals Overall P&L on an account whose whole history is today', async () => {
    // The strongest case there is: nothing was carried in, so the day IS the
    // account's lifetime and the two P&L tiles have to print the same number.
    // Gross, Today's P&L read -18,400.00 beside an Overall P&L of -18,579.25
    // on an account that had traded for one day — the same contradiction, one
    // tile over.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 981_420.75, marginUsed: 0, realizedPnl: -18_400 },
      charges: 179.25,
      todaysRealizedPnl: -18_400,
      todaysCharges: 179.25,
    }).summary('u1');

    expect(summary.dailyPnl).toBe(-18_579.25);
    expect(summary.dailyPnl).toBe(summary.overallPnl);
    expect(summary.todaysCharges).toBe(179.25);
    // And it still reconciles against the cash, by the same subtraction.
    expect(summary.startingBalance + summary.dailyPnl).toBeCloseTo(summary.availableBalance, 2);
  });

  it("reports today's loss as its charges when the day realized nothing", async () => {
    // A day that only opened a position: no P&L realized, no mark-to-market
    // move, and 30.00 gone from cash. The honest answer is -30.00, not 0.00.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 999_970, marginUsed: 0, realizedPnl: 0 },
      charges: 30,
      todaysRealizedPnl: 0,
      todaysCharges: 30,
    }).summary('u1');

    expect(summary.dailyPnl).toBe(-30);
  });

  it("nets only the DAY's charges, not the account's lifetime of them", async () => {
    // The distinction the two queries exist for: 2,500.00 paid over the
    // account's life, 40.00 of it today. Today's P&L must bite 40.00 —
    // netting the lifetime figure would re-charge every earlier day to today.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 1_007_500, marginUsed: 0, realizedPnl: 10_000 },
      charges: 2_500,
      todaysRealizedPnl: 1_000,
      todaysCharges: 40,
    }).summary('u1');

    expect(summary.dailyPnl).toBe(960);
    expect(summary.overallPnl).toBe(7_500); // lifetime still nets the lifetime figure
    expect(summary.todaysCharges).toBe(40);
    expect(summary.lifetimeCharges).toBe(2_500);
  });

  it("counts a settled holding's move today, which no position row carries", async () => {
    // The gap: `netWorth` carries `holdingsValue`, so a holding that moved
    // today moved the account's worth — but the mark-to-market term came
    // from open POSITIONS only, and a holding is not one. The account below
    // has no positions and traded nothing today, so Today's P&L is exactly
    // the two holdings' day change and nothing else: 1,250 - 300.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 900_000, marginUsed: 0, realizedPnl: 0 },
      charges: 0,
      holdings: [
        { overallPnl: 4_000, currentValue: 54_000, investedValue: 50_000, dayChange: 1_250 },
        { overallPnl: -900, currentValue: 49_100, investedValue: 50_000, dayChange: -300 },
      ],
    }).summary('u1');

    expect(summary.dailyPnl).toBe(950);
  });

  it('contributes 0 for a holding the feed cannot price, rather than a guess', async () => {
    // `HoldingsService.toDto` reports `dayChange: 0` when the live feed has
    // no session-open mark it can vouch for. That zero has to pass straight
    // through: substituting anything for it would date a multi-day move to
    // today, which is the whole reason the service refuses to guess.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 900_000, marginUsed: 0, realizedPnl: 0 },
      charges: 0,
      holdings: [
        { overallPnl: 12_000, currentValue: 62_000, investedValue: 50_000, dayChange: 0 },
        { overallPnl: 500, currentValue: 50_500, investedValue: 50_000, dayChange: 410 },
      ],
    }).summary('u1');

    expect(summary.dailyPnl).toBe(410);
  });

  it("adds the holdings' move to the positions' and to today's realized P&L", async () => {
    // All three terms at once, net of the day's charges: 1,500 realized,
    // 1,250 from a holding, 0 from the open position (no mark-to-market stub
    // here), less 38.00.
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 941_462, marginUsed: 50_000, realizedPnl: 1_500 },
      charges: 38,
      todaysRealizedPnl: 1_500,
      todaysCharges: 38,
      positions: [{ unrealizedPnl: 2_000, positionValue: 52_000, avgPrice: 500, quantity: 100 }],
      holdings: [{ overallPnl: 500, currentValue: 10_500, investedValue: 10_000, dayChange: 1_250 }],
    }).summary('u1');

    expect(summary.dailyPnl).toBe(2_712);
  });

  it("leaves Today's P&L at 0.00 on an account that has not traded today", async () => {
    const summary = await portfolioService({
      wallet: { startingBalance: 1_000_000, cashBalance: 981_420.75, marginUsed: 0, realizedPnl: -18_400 },
      charges: 179.25,
    }).summary('u1');

    expect(summary.dailyPnl).toBe(0);
    expect(summary.todaysCharges).toBe(0);
  });
});

/**
 * The WIRING of `lifetimeCharges` — WHICH trades it sums, which is the part a
 * stub in the suite above can never catch (same reasoning as
 * daily-pnl-wiring.spec.ts). Charged to the wrong window it would quietly
 * carry a closed account's costs into a fresh one.
 */
function orderService(opts: { resetAt?: Date | null; sum?: number | null }) {
  const calls: any[] = [];
  const prisma = {
    paperWallet: { findUnique: vi.fn(async () => ({ resetAt: opts.resetAt ?? null })) },
    trade: {
      aggregate: vi.fn(async (arg: unknown) => {
        calls.push(arg);
        return { _sum: { charges: opts.sum === undefined ? 0 : opts.sum } };
      }),
    },
  };
  return { calls, service: new OrderService(prisma as never, {} as never, {} as never) };
}

describe('OrderService.lifetimeCharges', () => {
  it('sums every trade on the account when the wallet has never been reset', async () => {
    const { calls, service } = orderService({ resetAt: null, sum: 318.4 });
    await expect(service.lifetimeCharges('u1')).resolves.toBe(318.4);

    // No date filter at all, and no `realizedPnl: { not: null }`: an OPENING
    // fill is charged too, so filtering to closing trades the way
    // `todaysRealizedPnlForAccount` does would undercount every charge paid
    // on the way in.
    expect(calls[0].where).toEqual({ userId: 'u1' });
    expect(calls[0]._sum).toEqual({ charges: true });
  });

  it('counts only from the reset, so a closed account\'s costs do not follow the new one', async () => {
    const resetAt = new Date('2026-12-01T03:45:00.000Z');
    const { calls, service } = orderService({ resetAt, sum: 12.5 });
    await expect(service.lifetimeCharges('u1')).resolves.toBe(12.5);
    expect(calls[0].where).toEqual({ userId: 'u1', executedAt: { gte: resetAt } });
  });

  it('is 0.00 rather than NaN on an account that has never traded', async () => {
    const { service } = orderService({ resetAt: null, sum: null });
    await expect(service.lifetimeCharges('u1')).resolves.toBe(0);
  });

  it('rounds to paise, so a Decimal sum cannot leak a float tail into the tile', async () => {
    const { service } = orderService({ resetAt: null, sum: 318.39999999999998 });
    await expect(service.lifetimeCharges('u1')).resolves.toBe(318.4);
  });
});

/**
 * The Performance tab's daily P&L bars against the Diary table beneath them.
 *
 * Same defect, a screen over: `DailyPnlBar.netPnl` was `realized + unrealized`
 * while the Diary row for that very date already moved net —
 * `derivedDay`'s `closingValue - openingValue` is `realizedPnl - charges` —
 * so the chart and the table under it printed different numbers for the same
 * day. Driven through the real service against an in-memory Trade table, so
 * the day windows are exercised rather than stubbed over.
 */
interface TradeRow {
  userId: string;
  executedAt: Date;
  realizedPnl: number | null;
  charges: number;
  instrument: { symbol: string };
}

/** Enough of a Prisma `where` to answer the queries `derivedDay`,
 *  `dayTradeAggregate` and `dayMovers` actually send — equality on userId, a
 *  half-open executedAt window, and `realizedPnl: { not: null }`. Filtering
 *  for real rather than replaying by call order is the point: it is the
 *  windows that are under test. */
function matchesWhere(row: TradeRow, where: any): boolean {
  if (where.userId && row.userId !== where.userId) return false;
  const at = where.executedAt;
  if (at?.gte && row.executedAt < at.gte) return false;
  if (at?.lt && row.executedAt >= at.lt) return false;
  if (where.realizedPnl?.not === null && row.realizedPnl == null) return false;
  return true;
}

function performanceService(rows: TradeRow[], startingBalance: number) {
  const sorted = [...rows].sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime());
  const prisma = {
    paperWallet: { findUnique: vi.fn(async () => ({ startingBalance, resetAt: null })) },
    // Every day is DERIVED: no snapshot rows, which is also the only kind of
    // day whose netPnl is exactly its net-worth change (a snapshot stores the
    // whole open stock of unrealized P&L, not the day's move — see
    // DailyPnlBar.netPnl).
    portfolioSnapshot: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    trade: {
      findMany: vi.fn(async (arg: any) => sorted.filter((r) => matchesWhere(r, arg.where))),
      findFirst: vi.fn(async (arg: any) => sorted.find((r) => matchesWhere(r, arg.where)) ?? null),
    },
  };
  // `portfolio` and `leader` are only reached by the sweep and by today()'s
  // live read, neither of which these assertions touch; the constructor just
  // assigns, so no timer is started.
  return new PerformanceService(prisma as never, {} as never, {} as never);
}

describe('PerformanceService.dailyPnl — the bars against the Diary', () => {
  // One closing fill a day for the last ten days, so whichever of them are
  // trading days, every bar in a 1W window has charges to net. Synthetic
  // figures.
  const rows: TradeRow[] = Array.from({ length: 10 }, (_, i) => {
    const key = istDateKey(new Date(Date.now() - i * 24 * 60 * 60 * 1000));
    return {
      userId: 'u1',
      // Noon IST, well clear of either edge of the day window.
      executedAt: new Date(istMidnightUtc(key).getTime() + 12 * 60 * 60 * 1000),
      realizedPnl: 100 * (i + 1),
      charges: 5 + i,
      instrument: { symbol: 'TESTSYM' },
    };
  });

  it("nets each day's charges, so a bar matches the Diary row for that date", async () => {
    const perf = performanceService(rows, 1_000_000);
    const bars = await perf.dailyPnl('u1', '1W');
    const { rows: diary } = await perf.diary('u1', 1, 50);

    // No week of NSE trading days is empty — without this the loop below
    // could pass by iterating over nothing.
    expect(bars.length).toBeGreaterThan(0);

    for (const bar of bars) {
      const row = diary.find((d) => d.dateKey === bar.dateKey);
      expect(row, `no diary row for ${bar.dateKey}`).toBeDefined();
      // The contradiction this fixes: the chart's bar and the table's own
      // opening/closing values, for one date.
      expect(bar.netPnl).toBeCloseTo(round2(row!.closingValue - row!.openingValue), 2);
      expect(bar.netPnl).toBeCloseTo(round2(bar.realizedPnl + bar.unrealizedPnl - bar.charges), 2);
      // And the charges really bit: a gross bar would have passed the second
      // assertion above with charges of 0.
      expect(bar.charges).toBeGreaterThan(0);
      expect(bar.netPnl).toBeLessThan(bar.realizedPnl);
    }
  });

  it('reports the day\'s charges on the bar, matching the Diary row', async () => {
    const perf = performanceService(rows, 1_000_000);
    const bars = await perf.dailyPnl('u1', '1W');
    const { rows: diary } = await perf.diary('u1', 1, 50);

    for (const bar of bars) {
      expect(bar.charges).toBe(diary.find((d) => d.dateKey === bar.dateKey)!.charges);
    }
  });

  it('leaves realizedPnl gross on the bar, so the deduction can be seen', async () => {
    // Same rule as the Portfolio tiles: the net figure is the one that moved
    // the account, and the gross one plus the charge is what the trade
    // history shows.
    const perf = performanceService(rows, 1_000_000);
    const bars = await perf.dailyPnl('u1', '1W');

    for (const bar of bars) {
      expect(bar.realizedPnl).toBe(round2(bar.netPnl + bar.charges - bar.unrealizedPnl));
    }
  });

  it('is 0.00 on a bar for a day with no trades at all', async () => {
    // A trade ten days back puts the window's earliest day well before the
    // 1W range, so every day in it is a real bar with nothing in it.
    const old = rows.slice(-1);
    const perf = performanceService(old, 1_000_000);
    const bars = await perf.dailyPnl('u1', '1W');

    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) {
      expect(bar.charges).toBe(0);
      expect(bar.netPnl).toBe(0);
    }
  });
});
