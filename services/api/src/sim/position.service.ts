import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Position, Prisma, ProductType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MarketPriceService } from './market-price.service';
import { SettlementService } from './settlement.service';
import { computeMargin } from './order.service';
import { istDayKey, startOfIstDay } from './ist-time.util';
import {
  anchoredSessionOpenUnrealized,
  carriedSessionOpenUnrealized,
  combineSessionOpenBases,
  effectiveSessionOpenBasis,
  markToMarketChangeToday,
  SessionOpenBasis,
  todaysWindowStart,
} from './daily-pnl';

type PositionWithInstrument = Prisma.PositionGetPayload<{ include: { instrument: true } }>;

export interface PositionDto {
  id: string;
  instrumentId: string;
  symbol: string;
  displayName: string;
  productType: string;
  quantity: number;
  avgPrice: number;
  currentPrice: number;
  unrealizedPnl: number;
  realizedPnl: number;
  dailyPnl: number;
  /**
   * How far THIS position's mark has moved since the session-open snapshot —
   * `dailyPnl` without the realized term.
   *
   * `PortfolioService.summary` sums this, not `dailyPnl`, to build the
   * account's Today's P&L: it adds today's realized P&L once, account-wide,
   * because a position flattened today has no row here to be summed from and
   * a symbol held under two product types would otherwise contribute the same
   * realized P&L twice. See daily-pnl.ts.
   */
  mtmChangeToday: number;
  /** Mark-to-market — the open position's P&L at the current price. Same
   *  number as unrealizedPnl; kept as a separate field because "MTM" is the
   *  term traders expect on a positions screen. */
  mtm: number;
  positionValue: number;
  marginUsed: number;
  positionStatus: 'OPEN' | 'CLOSED';
  /** 'stale' when the live bridge couldn't price this symbol just now — the
   *  row still renders (using avgPrice as a placeholder) rather than
   *  disappearing or erroring the whole list. */
  priceStatus: 'live' | 'stale';
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Has a fill touched this row today? — the test that decides whether its
 * stamped session-open snapshot describes the position it is sitting on.
 *
 * The same test `OrderService.executeFill` applies when deciding whether to
 * re-stamp, which is what makes the stamp readable at all: if it was taken
 * today it is this session's, and if it was not, the row has not traded since
 * and its own quantity and cost ARE its session-open ones.
 */
function isAnchoredToday(sessionAnchorAt: Date | null, dayKey: string): boolean {
  return sessionAnchorAt != null && istDayKey(sessionAnchorAt) === dayKey;
}

/**
 * Weighted-average merge of a source position into an optional existing
 * target — same reasoning as SettlementService.mergeHoldingLot, but signed
 * (a position can be short) so a same-direction merge averages correctly
 * while an opposite-direction target is flagged rather than netted (see
 * PositionService.convert's docstring on why netting is refused, not
 * computed). `targetQty: 0` means "no existing target position".
 *
 * Exported for position-convert.spec.ts only — pure, no database.
 */
export function mergePositionForConversion(
  sourceQty: number,
  sourceAvgPrice: number,
  targetQty: number,
  targetAvgPrice: number,
): { quantity: number; avgPrice: number; conflict: boolean } {
  if (targetQty === 0) return { quantity: sourceQty, avgPrice: sourceAvgPrice, conflict: false };
  if (Math.sign(targetQty) !== Math.sign(sourceQty)) return { quantity: targetQty, avgPrice: targetAvgPrice, conflict: true };
  const quantity = targetQty + sourceQty;
  const avgPrice = (Math.abs(targetQty) * targetAvgPrice + Math.abs(sourceQty) * sourceAvgPrice) / Math.abs(quantity);
  return { quantity, avgPrice, conflict: false };
}

/** A position row's effective session-open basis — the Decimal/null unwrapping
 *  `effectiveSessionOpenBasis` is kept free of, in one place so the two rows a
 *  conversion combines can never be read differently. */
function basisOf(p: Position, dayKey: string): SessionOpenBasis {
  return effectiveSessionOpenBasis(
    p.quantity,
    Number(p.avgPrice),
    p.sessionOpenQty,
    p.sessionOpenAvgPrice == null ? null : Number(p.sessionOpenAvgPrice),
    isAnchoredToday(p.sessionAnchorAt, dayKey),
  );
}

/**
 * Reads paper positions and computes their P&L. Extends the original
 * `sim.service.ts#positions()` (archived — see archive/README.md) with the
 * fuller breakdown a real positions screen needs: realized vs. unrealized
 * vs. daily P&L, MTM, position value, margin used, and closed-position
 * history, instead of just a single blended `pnl` number.
 */
@Injectable()
export class PositionService {
  private readonly logger = new Logger(PositionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly marketPrice: MarketPriceService,
    private readonly settlement: SettlementService,
  ) {}

  async list(userId: string): Promise<PositionDto[]> {
    // Lazy settlement, same reasoning as HoldingsService.list — a user's own
    // view must never lag the periodic sweep between its ticks.
    await this.settlement.settleUser(userId);

    const positions = await this.prisma.position.findMany({
      where: { userId, quantity: { not: 0 } },
      include: { instrument: true },
      orderBy: { updatedAt: 'desc' },
    });
    const resetAt = await this.walletResetAt(userId);
    return Promise.all(positions.map((p) => this.toDto(p, resetAt)));
  }

  /** Flattened-to-zero positions — kept (never deleted) as history rather
   *  than dropped once quantity returns to 0. */
  async closed(userId: string): Promise<PositionDto[]> {
    const positions = await this.prisma.position.findMany({
      where: { userId, quantity: 0 },
      include: { instrument: true },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    const resetAt = await this.walletResetAt(userId);
    return Promise.all(positions.map((p) => this.toDto(p, resetAt)));
  }

  /**
   * Today's realized P&L across the WHOLE account — every closing fill since
   * the day began (or since a reset later in the day), whether or not the
   * position it closed is still open.
   *
   * This is the number `PortfolioService.summary` adds to the open rows'
   * mark-to-market movement. Asking it of the account rather than of the open
   * positions is the whole point: an intraday round trip leaves no open row,
   * so gathering it per row dropped it from Today's P&L while the order book
   * went on showing it. Same window and same rows as
   * `PerformanceService.dayTradeAggregate`, so the two screens agree.
   */
  async todaysRealizedPnlForAccount(userId: string): Promise<number> {
    const from = todaysWindowStart(startOfIstDay(), await this.walletResetAt(userId));
    const agg = await this.prisma.trade.aggregate({
      where: { userId, executedAt: { gte: from }, realizedPnl: { not: null } },
      _sum: { realizedPnl: true },
    });
    return round2(Number(agg._sum.realizedPnl ?? 0));
  }

  /**
   * Brokerage + statutory charges the account has paid today — the term that
   * turns the realized figure above into what actually moved its net worth.
   *
   * Lives here, beside `todaysRealizedPnlForAccount`, precisely so the two
   * share one window: `todaysWindowStart(startOfIstDay(), resetAt)`. Asked of
   * a different service with its own idea of where the day begins, the pair
   * could straddle the boundary and Today's P&L would net a charge against a
   * fill it had not counted.
   *
   * EVERY fill, with no `realizedPnl: { not: null }` filter — an opening fill
   * is charged too, and `executeFill` takes that charge out of cash the same
   * way. Filtering to closing trades as the realized sum does would undercount
   * the charges on any day that opened a position, which is the one case where
   * a charge is paid and no P&L is realized at all. Same rule as
   * `OrderService.lifetimeCharges`.
   */
  async todaysChargesForAccount(userId: string): Promise<number> {
    const from = todaysWindowStart(startOfIstDay(), await this.walletResetAt(userId));
    const agg = await this.prisma.trade.aggregate({
      where: { userId, executedAt: { gte: from } },
      _sum: { charges: true },
    });
    return round2(Number(agg._sum.charges ?? 0));
  }

  /**
   * The mark-to-market contribution of positions that were open when today's
   * session began and have since been flattened by a fill: nothing held now,
   * less whatever unrealized P&L they carried in.
   *
   * Without this term, closing a position carried in from a previous day
   * reports that whole carried-in gain as earned today —
   * `Trade.realizedPnl` is measured against cost basis, so it is lifetime
   * P&L, and the session-open baseline on the position row is the only thing
   * that converts it into today's. `accountDailyPnl` has the algebra.
   *
   * `FLATTENED` only, deliberately: a `SETTLED` row moved its exposure to a
   * Holding without a trade (so there is no realized P&L to offset) and a
   * `CONVERTED` row handed it to the position it merged into. A wallet reset
   * also writes `FLATTENED`, but its rows are excluded by the window — the
   * reset moves the window's start past their anchor.
   */
  private async flattenedTodayMtmChange(userId: string, resetAt: Date | null): Promise<number> {
    const rows = await this.prisma.position.findMany({
      where: {
        userId,
        quantity: 0,
        closeReason: 'FLATTENED',
        sessionAnchorAt: { gte: todaysWindowStart(startOfIstDay(), resetAt) },
      },
      select: { sessionOpenAvgPrice: true, sessionOpenMarketPrice: true, sessionOpenQty: true },
    });
    // The stamp, with no live re-mark — the same function `toDto` runs, so a
    // row listed by `closed()` and the account total can never disagree about
    // it. Deliberately NOT re-marked from the feed: a closed position's
    // contribution to today is settled history, and looking its previous
    // close up again would let an instrument the feed has since dropped (a
    // shed expired chain) silently change a figure that is already final.
    // `executeFill` stamps the real session-open mark at the moment of the
    // fill for exactly this reason.
    return rows.reduce(
      (total, r) =>
        total +
        markToMarketChangeToday(
          0,
          anchoredSessionOpenUnrealized(
            r.sessionOpenAvgPrice == null ? null : Number(r.sessionOpenAvgPrice),
            r.sessionOpenMarketPrice == null ? null : Number(r.sessionOpenMarketPrice),
            r.sessionOpenQty,
            null,
          ),
        ),
      0,
    );
  }

  /** Every mark-to-market contribution today's P&L takes from position rows:
   *  the open ones' movement, and the session-open baseline of any that a
   *  fill flattened today. `PortfolioService.summary` adds today's realized
   *  P&L to these. */
  async todaysMarkToMarketChanges(userId: string, openPositions: PositionDto[]): Promise<number[]> {
    const resetAt = await this.walletResetAt(userId);
    return [...openPositions.map((p) => p.mtmChangeToday), await this.flattenedTodayMtmChange(userId, resetAt)];
  }

  /** When this account was last reset to its starting balance, if ever —
   *  trades before it describe the account that was closed. */
  private async walletResetAt(userId: string): Promise<Date | null> {
    const wallet = await this.prisma.paperWallet.findUnique({ where: { userId }, select: { resetAt: true } });
    return wallet?.resetAt ?? null;
  }

  private async toDto(p: PositionWithInstrument, resetAt: Date | null): Promise<PositionDto> {
    const avgPrice = Number(p.avgPrice);
    let ltp = avgPrice;
    let previousClose: number | null = null;
    let priceStatus: PositionDto['priceStatus'] = 'stale';
    if (p.quantity !== 0) {
      try {
        const price = await this.marketPrice.getPrice(p.instrument);
        ltp = price.ltp;
        previousClose = price.previousClose ?? null;
        priceStatus = 'live';
      } catch (err) {
        // Never let one unpriceable symbol break the whole positions list —
        // fall back to avgPrice (unrealizedPnl reads as 0 for that row,
        // clearly stale via priceStatus, not silently wrong).
        this.logger.warn(`toDto(${p.instrument.symbol}): live price unavailable, using avgPrice — ${(err as Error).message}`);
      }
    }

    const unrealizedPnl = round2((ltp - avgPrice) * p.quantity);
    const realizedPnl = Number(p.realizedPnl);
    const todaysRealized = await this.todaysRealizedPnl(p.userId, p.instrumentId, p.productType, resetAt);

    // Daily P&L = today's realized + the CHANGE in unrealized P&L since the
    // session open — isolates today's contribution from P&L carried in from
    // prior sessions. Which baseline that is depends on whether a fill has
    // touched this row today: the stamped snapshot if one has, and otherwise
    // the row's own quantity and cost against yesterday's close, because a
    // row no fill has touched today is still holding exactly what it opened
    // the session with. Reading the stamp in that second case was a defect of
    // its own — see carriedSessionOpenUnrealized.
    const anchoredToday = isAnchoredToday(p.sessionAnchorAt, istDayKey(new Date()));
    const mtmChangeToday = markToMarketChangeToday(
      unrealizedPnl,
      anchoredToday
        ? anchoredSessionOpenUnrealized(
            p.sessionOpenAvgPrice == null ? null : Number(p.sessionOpenAvgPrice),
            p.sessionOpenMarketPrice == null ? null : Number(p.sessionOpenMarketPrice),
            p.sessionOpenQty,
            previousClose,
          )
        : carriedSessionOpenUnrealized(avgPrice, p.quantity, ltp, previousClose),
    );
    const dailyPnl = round2(todaysRealized + mtmChangeToday);

    return {
      id: p.id,
      instrumentId: p.instrumentId,
      symbol: p.instrument.symbol,
      displayName: p.instrument.displayName,
      productType: p.productType,
      quantity: p.quantity,
      avgPrice,
      currentPrice: ltp,
      unrealizedPnl,
      realizedPnl,
      dailyPnl,
      mtmChangeToday,
      mtm: unrealizedPnl,
      positionValue: round2(Math.abs(p.quantity) * ltp),
      marginUsed: Number(p.marginUsed),
      positionStatus: p.quantity === 0 ? 'CLOSED' : 'OPEN',
      priceStatus,
    };
  }

  /**
   * Position Management's "Convert product type" — moves a position's whole
   * quantity from `from` to `to` for the same instrument. No trade, no
   * price: this is a relabeling of existing exposure, not a fill. If `to`
   * already holds a same-direction position, the two merge (weighted-average
   * cost, like Holding settlement); an opposite-direction target is refused
   * rather than silently netted — netting through zero is exactly what a
   * real closing trade does, and reimplementing that here would blur "closed
   * by conversion" into "closed by trade" for no benefit a paper platform's
   * Position Management dialog actually needs.
   */
  async convert(userId: string, instrumentId: string, from: ProductType, to: ProductType): Promise<PositionDto> {
    if (from === to) throw new BadRequestException('Source and target product type are the same');

    // Resolved BEFORE the transaction opens, deliberately: `getPrice` reaches
    // the live Dhan bridge over HTTP, and holding a Postgres transaction open
    // across a network call to a service that can hang is how a conversion
    // dialog takes a connection out of the pool for a bridge's timeout.
    const sessionMark = await this.conversionSessionMark(instrumentId);

    return this.prisma.$transaction(async (tx) => {
      const source = await tx.position.findUnique({
        where: { userId_instrumentId_productType: { userId, instrumentId, productType: from } },
        include: { instrument: true },
      });
      if (!source || source.quantity === 0) throw new NotFoundException('No open position to convert');

      const target = await tx.position.findUnique({
        where: { userId_instrumentId_productType: { userId, instrumentId, productType: to } },
      });
      const merged = this.mergeForConversion(source, target);
      if (merged.conflict) {
        throw new BadRequestException(`Cannot convert into an existing opposite-direction ${to} position — square that off first`);
      }

      const newMargin = computeMargin(
        source.instrument,
        merged.quantity >= 0 ? 'BUY' : 'SELL',
        to,
        Math.abs(merged.avgPrice),
        Math.abs(merged.quantity),
      );
      const releasedMargin = Number(source.marginUsed) + (target ? Number(target.marginUsed) : 0);

      // ---- The session-open basis the conversion has to carry across ------
      //
      // A conversion moves exposure between two rows without a trade, so the
      // carried-in unrealized P&L it moves has to move with it: whatever each
      // row was holding when today's session began is the baseline that keeps
      // `Trade.realizedPnl` — measured against COST BASIS, hence lifetime —
      // from being reported as earned today. The row left at quantity 0 is
      // summed nowhere (`list()` wants quantity != 0, and
      // `flattenedTodayMtmChange` wants `FLATTENED`), so the row the exposure
      // landed on has to carry BOTH baselines or the difference is credited
      // to today.
      //
      // One `(quantity, avgPrice)` pair carries both exactly, because the two
      // rows are the same instrument and therefore share one previous close —
      // `combineSessionOpenBases` has the algebra. So the target is stamped
      // with the combined basis and the `CONVERTED` exclusion in
      // `flattenedTodayMtmChange` stays as it is: subtracting the source row's
      // baseline there as well would remove it twice, since a stale-anchored
      // target's baseline is recomputed from its POST-merge quantity and has
      // already absorbed it.
      const dayKey = istDayKey(new Date());
      const sourceBasis = basisOf(source, dayKey);
      const targetBasis = target ? basisOf(target, dayKey) : { quantity: 0, avgPrice: 0 };
      const combinedBasis = combineSessionOpenBases(sourceBasis, targetBasis);
      // `previousClose ?? ltp`, and `ltp` is the neutral fallback rather than
      // a guess: with neither row traded today the combined basis then equals
      // the merged row's unrealized P&L at that very mark, so the row
      // contributes exactly 0 to today instead of claiming all of it. Same
      // rule as `carriedSessionOpenUnrealized`. (The stamp is only ever read
      // when the feed has no close at display time either — `toDto` prefers a
      // real `previousClose` over it.)
      const sessionBasisStamp =
        sessionMark == null
          ? null
          : {
              sessionOpenQty: combinedBasis.quantity,
              sessionOpenAvgPrice: combinedBasis.avgPrice,
              sessionOpenMarketPrice: sessionMark,
              sessionAnchorAt: new Date(),
            };

      let resultId: string;
      if (target) {
        const updated = await tx.position.update({
          where: { id: target.id },
          data: {
            quantity: merged.quantity,
            avgPrice: merged.avgPrice,
            marginUsed: newMargin,
            realizedPnl: { increment: source.realizedPnl },
            // No mark, no stamp: the target keeps its own snapshot and the
            // source's baseline is lost, which is the behaviour this method
            // had before the stamp existed. Degrading to the status quo beats
            // writing a combined basis around a mark we had to invent — see
            // `conversionSessionMark`'s warning.
            ...(sessionBasisStamp ?? {}),
          },
        });
        resultId = updated.id;
      } else {
        const created = await tx.position.create({
          data: {
            userId,
            instrumentId,
            productType: to,
            quantity: merged.quantity,
            avgPrice: merged.avgPrice,
            realizedPnl: source.realizedPnl,
            marginUsed: newMargin,
            // The combined basis — which here is just the source's, there
            // being no target to combine it with. `sessionOpenQty: 0` used to
            // stand in for it, and that reads as "this position opened the
            // session flat", so every rupee the source had carried in was
            // reported as earned today.
            //
            // With no mark, the source's own four snapshot fields verbatim:
            // correct whichever day its anchor is from. Stamped today, they
            // are the basis the source itself was using; stamped earlier, the
            // stale anchor sends `toDto` to `carriedSessionOpenUnrealized`,
            // which reads this row's own quantity and cost — and on this path
            // those are exactly the source's.
            ...(sessionBasisStamp ?? {
              sessionOpenQty: source.sessionOpenQty,
              sessionOpenAvgPrice: source.sessionOpenAvgPrice,
              sessionOpenMarketPrice: source.sessionOpenMarketPrice,
              sessionAnchorAt: source.sessionAnchorAt,
            }),
            // Deliberately NOT carried over from source: converting into CNC
            // doesn't restart or preserve a T+1 cohort — see convert()'s own
            // docstring on why this is a relabeling, not a new acquisition.
            // A CNC target's settlesAt stays null; the shares this row
            // represents already settled (or are still mid-cohort) under
            // their ORIGINAL productType's history, which conversion doesn't
            // rewrite. Known simplification: a same-day CNC position
            // converted before it settles loses its pending settlesAt and
            // won't reach Holding until traded again — rare enough on a
            // paper platform not to warrant carrying settlement state across
            // a product-type relabel.
          },
        });
        resultId = created.id;
      }

      // The emptied source. `closeReason: 'CONVERTED'` is what keeps it out
      // of `flattenedTodayMtmChange`, and that is now true rather than
      // aspirational: its baseline is on the row above, so subtracting it
      // here as well would remove it twice.
      //
      // `sessionOpenQty: 0` because it no longer holds what that snapshot
      // describes — it handed it over. The row itself is summed nowhere while
      // it sits at quantity 0, so this matters for exactly one case: a fill
      // reopening this product type LATER TODAY. `executeFill` leaves a
      // snapshot taken today alone, so without this the reopened row would go
      // on subtracting a baseline for exposure the target is already
      // subtracting — the same double count, arriving a few minutes late.
      // (A stale anchor would have been re-stamped from quantity 0 anyway;
      // this makes the two cases agree.)
      await tx.position.update({
        where: { id: source.id },
        data: { quantity: 0, marginUsed: 0, settlesAt: null, closeReason: 'CONVERTED', sessionOpenQty: 0 },
      });

      const marginDelta = newMargin - releasedMargin;
      if (marginDelta !== 0) {
        await tx.paperWallet.update({
          where: { userId },
          data: { marginUsed: { increment: marginDelta }, cashBalance: { decrement: marginDelta } },
        });
      }

      const final = await tx.position.findUniqueOrThrow({ where: { id: resultId }, include: { instrument: true } });
      return this.toDto(final, await this.walletResetAt(userId));
    });
  }

  /**
   * The mark a conversion's combined session-open basis is expressed against:
   * yesterday's close, or the current price when the feed has no close.
   *
   * `convert` takes an instrument id, so the instrument row is read here
   * rather than off the position — the position is read inside the
   * transaction, and this has to resolve before it opens. Both the lookup and
   * the quote are inside the same `try`, so a pricing failure can never
   * change which exception `convert` throws: a missing instrument still
   * surfaces as "no open position to convert" from inside the transaction,
   * where it always did.
   *
   * `null` means the basis cannot be expressed, and both call sites degrade
   * instead of guessing — warned about rather than silent, the same way
   * `toDto` reports a row it could not price.
   */
  private async conversionSessionMark(instrumentId: string): Promise<number | null> {
    try {
      const instrument = await this.prisma.instrument.findUniqueOrThrow({ where: { id: instrumentId } });
      const price = await this.marketPrice.getPrice(instrument);
      const mark = price.previousClose ?? price.ltp;
      // `previousClose` is already guaranteed positive (`sessionOpenMarkOf`
      // treats the bridge's absent close of 0 as absent), but `ltp` is passed
      // straight through from the quote on the equity/index path, so a tick
      // carrying 0 would arrive here as a price. `toDto` survives one of
      // those because it re-reads the feed every time; this does not — the
      // mark it writes is the row's session open for the rest of the day, and
      // for good if a fill flattens the row, since `flattenedTodayMtmChange`
      // reads the stamp with no re-mark. A mark of ₹0 would make the baseline
      // `−openAvg · openQty` and hand the position's entire cost basis to
      // today as a gain, which is the exact failure this module exists to
      // prevent. So: not a price, no stamp.
      return Number.isFinite(mark) && mark > 0 ? mark : null;
    } catch (err) {
      this.logger.warn(
        `convert(${instrumentId}): no session mark available, the converted position's session-open basis is degraded — ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** Margin impact of a proposed conversion, without performing it — what
   *  Position Management's confirm dialog shows before the user commits. */
  async previewConvert(
    userId: string,
    instrumentId: string,
    from: ProductType,
    to: ProductType,
  ): Promise<{ currentMargin: number; projectedMargin: number; marginDelta: number }> {
    const source = await this.prisma.position.findUnique({
      where: { userId_instrumentId_productType: { userId, instrumentId, productType: from } },
      include: { instrument: true },
    });
    if (!source || source.quantity === 0) throw new NotFoundException('No open position to convert');
    const target = await this.prisma.position.findUnique({
      where: { userId_instrumentId_productType: { userId, instrumentId, productType: to } },
    });

    const merged = this.mergeForConversion(source, target);
    if (merged.conflict) {
      throw new BadRequestException(`Cannot convert into an existing opposite-direction ${to} position — square that off first`);
    }

    const projectedMargin = round2(
      computeMargin(source.instrument, merged.quantity >= 0 ? 'BUY' : 'SELL', to, Math.abs(merged.avgPrice), Math.abs(merged.quantity)),
    );
    const currentMargin = round2(Number(source.marginUsed) + (target ? Number(target.marginUsed) : 0));
    return { currentMargin, projectedMargin, marginDelta: round2(projectedMargin - currentMargin) };
  }

  private mergeForConversion(source: Position, target: Position | null): { quantity: number; avgPrice: number; conflict: boolean } {
    return mergePositionForConversion(
      source.quantity,
      Number(source.avgPrice),
      target?.quantity ?? 0,
      target ? Number(target.avgPrice) : 0,
    );
  }

  /**
   * Sum of Trade.realizedPnl for THIS position today (IST) — its instrument
   * and its product type both.
   *
   * `Trade` has no productType column of its own, but its parent `Order`
   * does, so the split is a relation filter rather than the schema migration
   * an earlier comment here assumed it needed. Scoping by instrument alone
   * was not a harmless simplification: a symbol held as both MIS and NRML
   * gave each row the other's realized P&L, and `PortfolioService.summary`
   * added both rows, reporting the same closing fills twice in Today's P&L.
   *
   * Clamped to a wallet reset later in the day for the same reason
   * `PerformanceService.dayTradeAggregate` is: trades from before "Start
   * over" belong to the account that was closed.
   */
  private async todaysRealizedPnl(
    userId: string,
    instrumentId: string,
    productType: ProductType,
    resetAt: Date | null,
  ): Promise<number> {
    const agg = await this.prisma.trade.aggregate({
      where: {
        userId,
        instrumentId,
        order: { productType },
        executedAt: { gte: todaysWindowStart(startOfIstDay(), resetAt) },
        realizedPnl: { not: null },
      },
      _sum: { realizedPnl: true },
    });
    return Number(agg._sum.realizedPnl ?? 0);
  }
}
