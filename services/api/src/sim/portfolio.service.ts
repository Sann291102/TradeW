import { Injectable } from '@nestjs/common';
import { OrderService } from './order.service';
import { PositionService } from './position.service';
import { HoldingsService } from './holdings.service';
import { accountDailyPnl } from './daily-pnl';

export interface PortfolioSummary {
  startingBalance: number;
  availableBalance: number;
  marginUsed: number;
  /** Lifetime realized P&L across BOTH Positions and Holdings — one wallet
   *  ledger, credited by OrderService.executeFill and HoldingsService.sell
   *  alike (see their own comments). */
  realizedPnl: number;
  /** Positions' + Holdings' unrealized P&L combined — widened from
   *  positions-only now that Holdings exist. See positionsUnrealizedPnl /
   *  holdingsUnrealizedPnl for the split. */
  unrealizedPnl: number;
  /**
   * Today's P&L for the whole account, NET of today's charges: every closing
   * fill since the day began, plus the open positions' mark-to-market
   * movement since the session open, less what the day's fills cost in
   * brokerage and statutory charges.
   *
   * Net for the same reason `overallPnl` is (see its docstring): charges come
   * straight out of cash, so a gross figure here is not the amount the
   * account's net worth moved by today. It also made two numbers on the
   * Performance tab contradict each other — `overview.changeAmount` is
   * `netWorth - prevClose`, already net, while `overview.todaysPnl` is this
   * field; and `today()`'s opening value is `netWorth - dailyPnl`, which was
   * short by the day's charges and so quoted a `todaysReturnPct` measured
   * from the wrong base.
   *
   * Built account-wide, NOT by summing the open rows' own `dailyPnl` — that
   * dropped an intraday round trip (no open row survives it) and double-counted
   * a symbol held under two product types. See daily-pnl.ts. A row's own
   * `dailyPnl` also stays gross, so the rows will not sum to this; that is
   * deliberate and daily-pnl.ts says why.
   *
   * Settled Holdings contribute their `dayChange` here, alongside the open
   * positions' mark-to-market. They have to: `netWorth` carries
   * `holdingsValue`, so a holding that moved today shifted the account's
   * worth, and leaving it out put `netWorth - dailyPnl` — the opening value
   * `PerformanceService.today()` and `captureSnapshot` both derive — off by
   * that move. It also left the SETTLEMENT day with no mark-to-market at
   * all: the source Position is closed `SETTLED` and excluded from
   * `flattenedTodayMtmChange` (correctly — it realized nothing), while the
   * Holding it became was not summed anywhere.
   *
   * Still not every rupee, and the remaining gap is in the SALE: selling a
   * settled holding puts its whole multi-day gain into the day it was sold,
   * because `Trade.realizedPnl` is measured against cost basis and nothing
   * records what the holding was worth at this session's open. A position
   * has that (`executeFill` stamps `sessionOpenAvgPrice`/`MarketPrice`); a
   * holding has no such stamp, and `HoldingsService.sell` deletes the row
   * outright on a full sale. Closing it means stamping the carried-in P&L on
   * the Trade at sale time — a schema change, deliberately not made here.
   */
  dailyPnl: number;
  /** Open positions' current market value only — see currentValue for
   *  positions + holdings combined. */
  positionValue: number;
  /** Cash + blocked margin + positions' unrealized P&L + holdings' current
   *  market value — the account's total simulated equity right now. Holdings
   *  aren't in marginUsed (SettlementService releases it on transfer, see
   *  that service's docstring), so their current value has to be added
   *  directly or a settled position's value would vanish from this number
   *  the moment it settles. */
  netWorth: number;
  openPositionsCount: number;

  // ---- Added for the Portfolio Summary / Performance sections -----------
  positionsUnrealizedPnl: number;
  holdingsUnrealizedPnl: number;
  /** Current market value of settled holdings only. */
  holdingsValue: number;
  /** Cost basis of open positions (avgPrice x |qty|) + settled holdings
   *  (avgCost x qty) — capital actually deployed right now. */
  investedAmount: number;
  /** Mark-to-market value of everything held right now: positionValue +
   *  holdingsValue. */
  currentValue: number;
  /**
   * Brokerage + statutory charges paid since the last reset — the term that
   * makes the balance add up. `realizedPnl` is GROSS of it (see
   * `OrderService.lifetimeCharges` and PaperWallet.cashBalance's schema
   * comment), so the gap between gross P&L and the cash a flat account holds
   * is exactly this.
   *
   * Summed from the trades, independently of `overallPnl`, rather than taken
   * as the leftover of the identity above. That is the point: when the two
   * disagree the screen shows it, instead of relabelling a ledger drift as a
   * charge.
   */
  lifetimeCharges: number;
  /**
   * The slice of `lifetimeCharges` paid today — what `dailyPnl` has netted,
   * stated so it can be seen rather than inferred.
   *
   * Summed over the day's trades independently of `dailyPnl`, the same
   * reasoning as `lifetimeCharges`: the point of showing it is that a
   * disagreement becomes visible instead of being quietly absorbed.
   */
  todaysCharges: number;
  /**
   * Lifetime P&L across the whole account, NET of charges — defined as
   * `netWorth - startingBalance`: what the account is worth now, against the
   * capital it was granted.
   *
   * Net, not gross, because this is the number printed beside Available
   * Balance and the two have to reconcile. It used to be
   * `realizedPnl + unrealizedPnl`, which is gross — an account granted
   * 10,00,000 that had closed everything showed a P&L and a balance that
   * differed by the charges it had paid, a figure that appeared nowhere on
   * the page.
   *
   * Algebraically this IS `realized + unrealized - charges`. Cash never gets
   * a holding's cost back (`SettlementService` releases the blocked margin,
   * not the cash), so for any margin rate:
   *
   *     cash     = startingBalance + realizedPnl - charges
   *                  - marginUsed - holdingsCost
   *     netWorth = cash + marginUsed + positionsUnrealized + holdingsValue
   *     ⇒ netWorth - startingBalance
   *         = realizedPnl + positionsUnrealized
   *             + (holdingsValue - holdingsCost) - charges
   *         = realizedPnl + unrealizedPnl - lifetimeCharges
   *
   * Written the first way on purpose: that form holds BY CONSTRUCTION, so
   *
   *     netWorth === startingBalance + overallPnl
   *
   * — the subtraction a user does by eye between the two tiles — stays exact
   * even if `lifetimeCharges` or the wallet ledger ever drifts, instead of
   * inheriting the drift. Asserted in portfolio-reconciliation.spec.ts.
   *
   * It also puts this tile back in step with `PerformanceService.overview`,
   * whose `overallReturnPct` has always been computed from `netWorth` and so
   * was quoting a different return than the gross figure beside it implied.
   */
  overallPnl: number;
  /**
   * This paper engine has no margin/leverage facility separate from cash —
   * `computeMargin` blocks real rupee amounts straight out of cashBalance,
   * there is no line of credit beyond it. Reported as an alias of
   * availableBalance rather than inventing a multiplier that doesn't exist
   * anywhere else in the engine.
   */
  availableMargin: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The account-level rollup a portfolio screen needs — everything else
 * (OrderService, PositionService, HoldingsService) already computes the
 * pieces; this just assembles them. No new persistence: PaperWallet already
 * tracks cash/margin incrementally (see OrderService.executeFill), so this
 * is a read, not a recomputation from full trade history.
 */
@Injectable()
export class PortfolioService {
  constructor(
    private readonly orders: OrderService,
    private readonly positions: PositionService,
    private readonly holdings: HoldingsService,
  ) {}

  async summary(userId: string): Promise<PortfolioSummary> {
    const [wallet, openPositions, holdingRows, todaysRealizedPnl, todaysCharges, lifetimeCharges] = await Promise.all([
      this.orders.ensureWallet(userId),
      this.positions.list(userId),
      this.holdings.list(userId),
      this.positions.todaysRealizedPnlForAccount(userId),
      this.positions.todaysChargesForAccount(userId),
      this.orders.lifetimeCharges(userId),
    ]);
    // Positions AND settled holdings. Disjoint row sets — settlement moves
    // the exposure from one to the other inside a single transaction
    // (`SettlementService.settleUser`), so no quantity is ever in both — and
    // between them they cover everything `netWorth` marks to market.
    const markToMarketChanges = [
      ...(await this.positions.todaysMarkToMarketChanges(userId, openPositions)),
      ...holdingRows.map((h) => h.dayChange),
    ];

    const positionsUnrealizedPnl = round2(openPositions.reduce((a, p) => a + p.unrealizedPnl, 0));
    const holdingsUnrealizedPnl = round2(holdingRows.reduce((a, h) => a + h.overallPnl, 0));
    const unrealizedPnl = round2(positionsUnrealizedPnl + holdingsUnrealizedPnl);
    // Today's realized P&L comes from the account's trades; the rows supply
    // only the mark-to-market term. Summing the rows' own `dailyPnl` instead
    // put a number here that the order book — one click away in the same
    // workspace — contradicted on the very same fills: a position opened and
    // closed today leaves no open row to be summed from, and a symbol held as
    // both MIS and NRML contributed its realized P&L once per row.
    //
    // `todaysMarkToMarketChanges` includes the session-open baseline of
    // positions a fill flattened today, which is what keeps a carried-in
    // gain realized today from being reported as earned today. See
    // daily-pnl.ts for the algebra and the worked cases.
    //
    // A held Holding's own move today comes from its `dayChange`, above —
    // measured against the live feed's session-open mark, the same source
    // and the same session test the positions use, and 0 when the feed
    // cannot vouch for one.
    //
    // Known limitation, in the SALE rather than the holding: nothing records
    // what a holding was worth at this session's open, so selling one puts
    // its whole multi-day gain into the day it was sold. It is counted —
    // `HoldingsService.sell` writes a Trade and an Order, so the order book
    // shows that P&L and this number agrees with it — but the day it lands
    // on is the sale's, not the days the gain accrued over. Unlike a
    // position, whose baseline `executeFill` stamps on the row, a holding's
    // row is deleted outright on a full sale; the fix is to stamp the
    // carried-in P&L on the Trade, which needs a migration.
    //
    // Net of the day's charges, like `overallPnl` below: the order book shows
    // each fill's P&L gross with its charge in its own column, and this tile
    // is the account's — what the day actually added to its net worth. The
    // Performance tab's Today panel prints "Today's Charges" beside its P&L,
    // so the deduction is visible there too.
    const dailyPnl = accountDailyPnl(todaysRealizedPnl, markToMarketChanges, todaysCharges);
    const positionValue = round2(openPositions.reduce((a, p) => a + p.positionValue, 0));
    const holdingsValue = round2(holdingRows.reduce((a, h) => a + h.currentValue, 0));

    const positionsInvested = round2(openPositions.reduce((a, p) => a + p.avgPrice * Math.abs(p.quantity), 0));
    const holdingsInvested = round2(holdingRows.reduce((a, h) => a + h.investedValue, 0));
    const investedAmount = round2(positionsInvested + holdingsInvested);
    const currentValue = round2(positionValue + holdingsValue);

    const availableBalance = Number(wallet.cashBalance);
    const marginUsed = Number(wallet.marginUsed);
    const realizedPnl = Number(wallet.realizedPnl);

    const startingBalance = Number(wallet.startingBalance);
    const netWorth = round2(availableBalance + marginUsed + positionsUnrealizedPnl + holdingsValue);

    return {
      startingBalance,
      availableBalance,
      marginUsed,
      realizedPnl,
      unrealizedPnl,
      dailyPnl,
      positionValue,
      netWorth,
      openPositionsCount: openPositions.length,
      positionsUnrealizedPnl,
      holdingsUnrealizedPnl,
      holdingsValue,
      investedAmount,
      currentValue,
      lifetimeCharges,
      todaysCharges,
      // Net of charges, and stated against netWorth rather than as
      // `realized + unrealized - lifetimeCharges` so the identity
      // `startingBalance + overallPnl === netWorth` cannot drift. Equal to
      // that sum — see the field's docstring for the algebra.
      overallPnl: round2(netWorth - startingBalance),
      availableMargin: availableBalance,
    };
  }
}
