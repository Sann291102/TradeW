import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CHARGES_RATE } from './order.service';
import { MarketPriceService } from './market-price.service';
import { SettlementService } from './settlement.service';

type HoldingWithInstrument = Prisma.HoldingGetPayload<{ include: { instrument: true } }>;

export interface HoldingDto {
  id: string;
  instrumentId: string;
  symbol: string;
  displayName: string;
  quantity: number;
  avgCost: number;
  ltp: number;
  currentValue: number;
  investedValue: number;
  overallPnl: number;
  overallPnlPct: number;
  /**
   * (ltp - previousClose) * quantity — this holding's contribution to
   * Today's P&L, and summed into the account's by `PortfolioService.summary`.
   *
   * 0 whenever the live feed cannot vouch for a session-open mark: the
   * instrument is unpriceable right now (priceStatus 'stale'), or no valid
   * tick has arrived today so `ltp` is itself a previous session's close and
   * there is no move to measure (`MarketPriceService.sessionOpenMarkOf`).
   * Reporting 0 rather than guessing is the same rule `PositionService` and
   * `daily-pnl.ts` follow — claiming none of a multi-day move for today beats
   * claiming all of it.
   */
  dayChange: number;
  dayChangePct: number;
  priceStatus: 'live' | 'stale';
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Settled CNC equity — the T+1 destination `SettlementService` transfers
 * matured Positions into (see that service's docstring for the lifecycle).
 * This service only ever reads/reduces Holding rows; it never creates one —
 * that happens exclusively via settlement.
 */
@Injectable()
export class HoldingsService {
  private readonly logger = new Logger(HoldingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly marketPrice: MarketPriceService,
    private readonly settlement: SettlementService,
  ) {}

  async list(userId: string): Promise<HoldingDto[]> {
    // Lazy settlement: a user's own view must never be stale between the
    // periodic sweep's ticks (see SettlementService's docstring).
    await this.settlement.settleUser(userId);

    const holdings = await this.prisma.holding.findMany({
      where: { userId, quantity: { gt: 0 } },
      include: { instrument: true },
      orderBy: { updatedAt: 'desc' },
    });
    return Promise.all(holdings.map((h) => this.toDto(h)));
  }

  private async toDto(h: HoldingWithInstrument): Promise<HoldingDto> {
    const avgCost = Number(h.avgCost);
    let ltp = avgCost;
    // The close to measure today's move against, from the SAME call that
    // supplies the mark — exactly as `PositionService.toDto` reads it, and
    // deliberately not from the Postgres `Quote` table this used to query.
    //
    // Two reasons that table was the wrong source, both stated by the
    // services it straddles. It is written by a different process whose feed
    // DEFAULTS TO A SIMULATED RANDOM WALK (see MarketPriceService's
    // docstring, which is why the OMS prices from the live bridge instead),
    // so a holding's day change could be measured against a made-up close
    // while its `ltp` came from the real one. And it carries the exchange's
    // raw `previousClose` with nothing to say which session the mark belongs
    // to; `MarketPriceService.sessionOpenMarkOf` returns one only while
    // today's own session is the quoted one, so a pre-open or weekend read
    // cannot report the last session's whole move as today's.
    //
    // This figure now feeds the account's Today's P&L, not just this row, so
    // "approximately right" stopped being good enough.
    let previousClose: number | null = null;
    let priceStatus: HoldingDto['priceStatus'] = 'stale';
    try {
      const price = await this.marketPrice.getPrice(h.instrument);
      ltp = price.ltp;
      previousClose = price.previousClose ?? null;
      priceStatus = 'live';
    } catch (err) {
      this.logger.warn(`toDto(${h.instrument.symbol}): live price unavailable, using avgCost — ${(err as Error).message}`);
    }

    const investedValue = round2(avgCost * h.quantity);
    const currentValue = round2(ltp * h.quantity);
    const overallPnl = round2(currentValue - investedValue);

    // Degrades to 0, never to a figure built from `avgCost`. On the stale
    // path `ltp` IS `avgCost`, so the old code's `(ltp - previousClose) * qty`
    // quietly published the holding's whole carried-in gain as today's move
    // — and with `previousClose` now null on that same path, the guard below
    // is what the field's docstring always claimed it was.
    const dayChange = previousClose != null ? round2((ltp - previousClose) * h.quantity) : 0;

    return {
      id: h.id,
      instrumentId: h.instrumentId,
      symbol: h.instrument.symbol,
      displayName: h.instrument.displayName,
      quantity: h.quantity,
      avgCost,
      ltp,
      currentValue,
      investedValue,
      overallPnl,
      overallPnlPct: investedValue !== 0 ? round2((overallPnl / investedValue) * 100) : 0,
      dayChange,
      dayChangePct: previousClose ? round2(((ltp - previousClose) / previousClose) * 100) : 0,
      priceStatus,
    };
  }

  /**
   * Sells up to `quantity` of a settled holding at the live price — a real
   * broker order (creates Order + Trade rows so Orders/Trade History show it
   * too), not a silent state mutation. Realizes P&L against the holding's
   * `avgCost`; `avgCost` itself never changes on a sell, only `quantity`
   * does (mirrors how Position.avgPrice is untouched by a partial close).
   */
  async sell(userId: string, instrumentId: string, quantity: number): Promise<HoldingDto | null> {
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new BadRequestException('Quantity must be a positive integer');
    }

    const holding = await this.prisma.holding.findUnique({
      where: { userId_instrumentId: { userId, instrumentId } },
      include: { instrument: true },
    });
    if (!holding || holding.quantity === 0) throw new NotFoundException('No settled holding to sell');
    if (quantity > holding.quantity) {
      throw new BadRequestException(`Cannot sell ${quantity} — only ${holding.quantity} settled`);
    }

    const price = await this.marketPrice.getPrice(holding.instrument);
    const fillPrice = price.bid;
    const gross = round2(fillPrice * quantity);
    const charges = round2(gross * CHARGES_RATE);
    const realizedPnl = round2((fillPrice - Number(holding.avgCost)) * quantity);

    await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          userId,
          instrumentId,
          side: 'SELL',
          type: 'MARKET',
          validity: 'DAY',
          productType: 'CNC',
          status: 'FILLED',
          quantity,
          filledQuantity: quantity,
          avgFillPrice: fillPrice,
          charges,
        },
      });
      await tx.trade.create({
        // closedQuantity always equals quantity here — a holdings sale can
        // never flip through zero into a short (sell() already rejects
        // quantity > holding.quantity above), so there's no opening leg to
        // exclude the way a Position fill's flip case has (see
        // Trade.closedQuantity's schema comment).
        data: { orderId: order.id, userId, instrumentId, side: 'SELL', quantity, fillPrice, charges, realizedPnl, closedQuantity: quantity },
      });

      const newQuantity = holding.quantity - quantity;
      if (newQuantity === 0) {
        await tx.holding.delete({ where: { id: holding.id } });
      } else {
        await tx.holding.update({
          where: { id: holding.id },
          data: { quantity: newQuantity, realizedPnl: { increment: realizedPnl } },
        });
      }

      // No margin to release (a settled holding was never margined — see
      // SettlementService.settleUser) — just proceeds minus charges, same
      // wallet ledger a Position close credits.
      await tx.paperWallet.update({
        where: { userId },
        data: { cashBalance: { increment: gross - charges }, realizedPnl: { increment: realizedPnl } },
      });
    });

    const remaining = await this.prisma.holding.findUnique({ where: { id: holding.id }, include: { instrument: true } });
    return remaining ? this.toDto(remaining) : null;
  }
}
