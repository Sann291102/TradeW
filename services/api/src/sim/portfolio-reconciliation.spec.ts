import { describe, expect, it, vi } from 'vitest';
import { OrderService } from './order.service';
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
}

function portfolioService(opts: {
  wallet: WalletLike;
  charges: number;
  positions?: PositionLike[];
  holdings?: HoldingLike[];
}) {
  const orders = {
    ensureWallet: vi.fn(async () => opts.wallet),
    lifetimeCharges: vi.fn(async () => opts.charges),
  };
  const positions = {
    list: vi.fn(async () => opts.positions ?? []),
    todaysRealizedPnlForAccount: vi.fn(async () => 0),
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
      holdings: [{ overallPnl: 500, currentValue: 10_500, investedValue: 10_000 }],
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
