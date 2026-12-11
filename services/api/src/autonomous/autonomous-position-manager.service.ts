import { withEdge } from '@tradew/ai-core';
import { omsLinkFailure } from '../connections/link-failure';
/**
 * Managing an open autonomous paper position — and nothing else.
 *
 * ## What it may do
 *
 * Advance the trailing stop, and close the position when the plan says to.
 * That is the whole mandate.
 *
 * ## What it may NOT do, and why that is enforced here
 *
 * It never re-runs entry logic, never re-derives a setup, never widens a stop,
 * never extends a target, never switches strategy. §14 and §15 exist because
 * an engine that keeps re-deciding an open trade is not managing it — it is
 * arguing with its earlier self, and the earlier self had the discipline of a
 * risk gate behind it.
 *
 * Structurally: this service has no `SetupScannerService`, no
 * `ContractSelectorService`, and no access to `deriveLevels`. The only plan it
 * can read is the one already written on the trade row.
 *
 * ## The stop only ever ratchets forward
 *
 * `updateTrailingStop` guarantees that in the maths; this service preserves it
 * across restarts by holding `currentStop` and `highWaterPrice` on the row
 * rather than in memory. A process that dies mid-trade comes back, reads the
 * row, and continues from exactly where it was — it cannot reset a ratchet
 * that had already locked in profit.
 *
 * ## The exit rules are the backtester's
 *
 * A bar spanning both the stop and the target is a STOP, and a gap through the
 * stop fills at the open. Restating them here rather than importing them would
 * create a second set of conclusions free to drift from the first, so the
 * ordering below deliberately mirrors `execution-simulator.ts`.
 */

import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DEFAULT_TRAILING, advanceHighWater, updateTrailingStop } from '@tradew/strategy-core';
import { isVenueOpen, tradableSpec, venueMinutesToClose } from '@tradew/market-data';
import { PrismaService } from '../prisma/prisma.service';
import { OrderService } from '../sim/order.service';
import { MarketPriceService } from '../sim/market-price.service';
import { istParts } from '../paper-execution/execution-identity';
import { parseOptionSymbol } from '../sim/market-price.service';
import { AUTONOMOUS_AGENT } from './autonomous-execution.service';

/** Minutes before the venue close at which an open position is squared off. */
export const SQUARE_OFF_MINUTES_BEFORE_CLOSE = 20;

export type AutonomousExitReason =
  | 'STOP'
  | 'TARGET'
  | 'TRAIL'
  | 'SQUARE_OFF'
  | 'MARKET_UNAVAILABLE'
  // The contract reached its expiry with this row still OPEN. Not an exit the
  // brain decided — it is the reconciliation of a row against a position the
  // platform's own square-off sweep had already settled. See
  // `closeExpiredContract`.
  | 'EXPIRY'
  // Closed on an operator's flatten instruction (`flattenAll`), not on a market
  // condition. Never produced by `manageOne`, so an operator flatten cannot be
  // confused with a stop or a target in the journal — the same rule Path A's
  // `KILL_SWITCH` follows.
  | 'KILL_SWITCH';

export interface AutonomousFlattenResult {
  requested: number;
  flattened: number;
  /** Positions left OPEN because they could not be priced — never closed at a guess. */
  held: number;
  errors: number;
  positions: { tradeId: string; tradedSymbol: string; outcome: 'flattened' | 'held' | 'error'; detail: string }[];
}

/**
 * The expiry DATE of a contract, as a `YYYY-MM-DD` string.
 *
 * ## The symbol is authoritative; the column is the fallback
 *
 * `tradedSymbol` is `UNDERLYING:YYYYMMDD:STRIKE:CE|PE`. The date is in the
 * contract's own identity, stated unambiguously and independent of any
 * writer's timezone — which is exactly why `SquareOffService` reads it in
 * preference to a stored timestamp.
 *
 * The stored column cannot be trusted for this on its own. `contract-selector`
 * writes `${iso}T10:00:00.000Z` (15:30 IST, the expiry-day close), so its UTC
 * date happens to equal the expiry date — but `verify-paper-execution.ts`
 * writes `${expiry}T00:00:00+05:30`, which is **18:30Z on the day BEFORE**.
 * A reader taking the UTC date off a value stored that way would see the wrong
 * day, and the consequence is not cosmetic: the gate below would fire on the
 * morning of a live contract's real expiry and strip the position of its stop,
 * its target and its trail for the whole session.
 *
 * So the symbol is parsed first and the column is used only when it will not
 * parse.
 */
export function contractExpiryDate(
  tradedSymbol: string | null | undefined,
  expiry: Date | null | undefined,
): string | null {
  const parsed = tradedSymbol == null ? null : parseOptionSymbol(tradedSymbol);
  if (parsed) return parsed.expiryIso;
  return expiry == null ? null : expiry.toISOString().slice(0, 10);
}

/**
 * Has this contract outlived its expiry?
 *
 * ## Why the comparison is between DATES and not instants
 *
 * A session close is an IST wall-clock time while the stored expiry is an
 * instant whose timezone depends on who wrote it (see `contractExpiryDate`).
 * Comparing them as instants invites the error `SquareOffService` warns about.
 *
 * So this asks a question no timezone can distort: is the IST calendar day
 * STRICTLY LATER than the expiry date? On expiry day itself the answer is no
 * and the ordinary management path runs, which is correct — the contract still
 * trades, and the venue square-off closes it. From the next day onward the
 * contract definitively does not exist, whatever the hour.
 */
export function contractExpired(
  trade: { tradedSymbol?: string | null; expiry?: Date | null },
  now: Date,
): boolean {
  const date = contractExpiryDate(trade.tradedSymbol, trade.expiry);
  if (date == null) return false;
  return istParts(now).dayKey > date;
}

export interface ManageSummary {
  evaluated: number;
  trailed: number;
  exited: number;
  held: number;
  errors: number;
  /** PENDING trades reconciled this pass (see `recoverPending`). */
  recovered?: number;
}

/**
 * How long a trade may sit PENDING before the sweeper reconciles it. A MARKET
 * order resolves in the same call that placed it, so a PENDING row older than
 * this is a claim whose process died, or whose order resolved later (a LIMIT
 * filled by the matching engine) without anything writing that back here.
 */
export const PENDING_RECOVERY_AFTER_MS = 2 * 60_000;

/** Order statuses that will never fill. */
const DEAD_ORDER_STATUSES = new Set(['CANCELLED', 'REJECTED', 'EXPIRED']);

@Injectable()
export class AutonomousPositionManagerService {
  private readonly logger = new Logger(AutonomousPositionManagerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrderService,
    private readonly marketPrice: MarketPriceService,
  ) {}

  /**
   * Advance every open autonomous position.
   *
   * Open positions are discovered from the DATABASE on every pass, not from
   * memory — which is what makes restart recovery automatic rather than a
   * separate code path that could rot. A process that comes up mid-session
   * finds its positions on the first tick.
   */
  async manageAll(now: Date = new Date()): Promise<ManageSummary> {
    return this.serialized(() => this.manageAllNow(now));
  }

  /**
   * One pass at a time, in this process. `manageAll` (the observer's tick) and
   * `flattenAll` (an operator request) both close positions through `close`,
   * which has no atomic claim of its own; running them one after the other
   * means a flatten that lands mid-pass waits for the pass, re-reads the rows,
   * and never sells a position the pass has just exited.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Close every OPEN autonomous position now, on an operator's instruction.
   *
   * The Path B half of the console's flatten: Path A's `PositionManagerService.
   * flatten` only ever saw `ExecutionPosition`. Each position goes through the
   * SAME `close` the manager uses — the same never-sell-what-is-not-held check,
   * the same OMS, the same realised-P&L arithmetic — stamped `KILL_SWITCH`.
   *
   * A position that cannot be priced is HELD and reported, not closed at a made-
   * up price; the manager keeps trying it on every tick. `profileId` limits the
   * flatten to that profile: an autonomous profile flattens its own symbol, any
   * other profile (a Sentinel one) has no autonomous positions to flatten.
   */
  async flattenAll(args: {
    operator: string;
    reason?: string | null;
    profileId?: string;
    now?: Date;
  }): Promise<AutonomousFlattenResult> {
    return this.serialized(async () => {
      const now = args.now ?? new Date();
      const empty: AutonomousFlattenResult = { requested: 0, flattened: 0, held: 0, errors: 0, positions: [] };
      let symbol: string | undefined;
      if (args.profileId) {
        const profile = await this.prisma.executionProfile.findUnique({
          where: { id: args.profileId },
          select: { agent: true, symbol: true },
        });
        if (!profile || profile.agent !== AUTONOMOUS_AGENT) return empty;
        symbol = profile.symbol;
      }
      const open = await this.prisma.autonomousTrade.findMany({
        where: { positionStatus: 'OPEN', ...(symbol ? { symbol } : {}) },
        orderBy: { entryAt: 'asc' },
      });
      const result: AutonomousFlattenResult = { ...empty, requested: open.length, positions: [] };
      if (open.length === 0) return result;

      const trimmed = args.reason?.trim();
      const detail =
        `Operator flatten by ${args.operator}` + (trimmed ? `: ${trimmed}` : '.') +
        ' Closed on instruction, not on a market condition.';
      this.logger.warn(`KILL SWITCH: flattening ${open.length} autonomous position(s) on ${args.operator}'s instruction.`);

      for (const trade of open) {
        try {
          const instrument = await this.marketPrice.resolveInstrument(trade.tradedSymbol);
          const price = await this.marketPrice.getPrice(instrument);
          if (!Number.isFinite(price.ltp) || price.ltp <= 0) {
            result.held += 1;
            result.positions.push({
              tradeId: trade.id,
              tradedSymbol: trade.tradedSymbol,
              outcome: 'held',
              detail: `No usable price (${price.ltp}); left OPEN and still managed rather than closed at a guess.`,
            });
            continue;
          }
          await this.close(trade, instrument.id, price.ltp, 'KILL_SWITCH', now, detail);
          result.flattened += 1;
          result.positions.push({ tradeId: trade.id, tradedSymbol: trade.tradedSymbol, outcome: 'flattened', detail: `Closed at ${price.ltp}.` });
        } catch (err) {
          result.errors += 1;
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`flatten ${trade.id} failed: ${message}`);
          result.positions.push({ tradeId: trade.id, tradedSymbol: trade.tradedSymbol, outcome: 'error', detail: message });
        }
      }
      return result;
    });
  }

  /**
   * Reconcile PENDING trades against the OMS. Never deletes a row.
   *
   * A PENDING `AutonomousTrade` was claimed but its outcome was never written:
   * the process died between the claim and the order, or between the order and
   * the update, or a resting order resolved later. Left alone, it blocks its
   * symbol forever (the per-symbol guard counts PENDING) and, if its order did
   * fill, leaves a real paper position nobody manages.
   *
   *   entry order FILLED                 → OPEN, with the real fill
   *   entry order CANCELLED/REJECTED/... → FAILED, with the order's reason
   *   entry order still resting          → left PENDING (it is still live)
   *   no order linked:
   *     an unlinked brain order for this contract after the claim → linked, then as above
   *     none                              → FAILED: no order was ever placed
   *
   * Every change writes an `AuditEvent` naming the trade, the old and new state
   * and the evidence, so a recovery is never silent.
   */
  async recoverPending(now: Date = new Date()): Promise<number> {
    const stale = await this.prisma.autonomousTrade.findMany({
      where: { positionStatus: 'PENDING', createdAt: { lt: new Date(now.getTime() - PENDING_RECOVERY_AFTER_MS) } },
      orderBy: { createdAt: 'asc' },
    });
    let recovered = 0;
    for (const trade of stale) {
      try {
        if (await this.recoverOne(trade, now)) recovered += 1;
      } catch (err) {
        this.logger.error(`PENDING recovery of ${trade.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return recovered;
  }

  private async recoverOne(
    trade: Prisma.AutonomousTradeGetPayload<Record<string, never>>,
    now: Date,
  ): Promise<boolean> {
    const profile = await this.prisma.executionProfile.findFirst({
      where: { agent: AUTONOMOUS_AGENT, symbol: trade.symbol },
      select: { accountUserId: true },
    });

    let orderId = trade.entryOrderId;
    let linkedNow = false;
    if (!orderId && profile && trade.instrumentId) {
      // The crash window between `placeOrder` returning and the trade update:
      // an order exists, placed by the brain on this contract after the claim,
      // that no trade points at.
      const candidates = await this.prisma.order.findMany({
        where: {
          userId: profile.accountUserId,
          instrumentId: trade.instrumentId,
          placedByAgent: AUTONOMOUS_AGENT,
          side: 'BUY',
          placedAt: { gte: trade.createdAt },
        },
        orderBy: { placedAt: 'asc' },
        select: { id: true },
      });
      for (const c of candidates) {
        const taken = await this.prisma.autonomousTrade.findFirst({ where: { entryOrderId: c.id }, select: { id: true } });
        if (!taken) {
          orderId = c.id;
          linkedNow = true;
          break;
        }
      }
    }

    const audit = (to: string, evidence: Record<string, unknown>) =>
      this.prisma.auditEvent.create({
        data: {
          userId: profile?.accountUserId ?? null,
          eventType: 'autonomous.pending-recovered',
          metadata: { tradeId: trade.id, tradedSymbol: trade.tradedSymbol, from: 'PENDING', to, ...evidence } as Prisma.InputJsonValue,
        },
      });

    if (!orderId && (!profile || !trade.instrumentId)) {
      // Without the account or the contract the orphan-order search above could
      // not run, so "no order" is unproven. Failing it would free the symbol for
      // a second entry while an unseen order may exist: left for an operator.
      this.logger.error(
        `PENDING ${trade.id} (${trade.tradedSymbol}) cannot be reconciled: ` +
          `${!profile ? 'no autonomous profile for ' + trade.symbol : 'no instrumentId on the trade'}. Left PENDING for an operator.`,
      );
      return false;
    }

    if (!orderId) {
      const reason = 'recovered: no entry order was ever placed for this claim (process stopped between claim and order).';
      await this.prisma.autonomousTrade.update({
        where: { id: trade.id },
        data: { orderStatus: 'FAILED', positionStatus: 'FAILED', exitReason: reason, lastManagedAt: now },
      });
      await audit('FAILED', { reason });
      this.logger.warn(`PENDING ${trade.id} (${trade.tradedSymbol}): ${reason}`);
      return true;
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, avgFillPrice: true, filledQuantity: true, placedAt: true, rejectReason: true },
    });
    if (!order) return false; // A dangling id is an inconsistency for a human, not a guess.

    if (order.status === 'FILLED') {
      await this.prisma.autonomousTrade.update({
        where: { id: trade.id },
        data: {
          entryOrderId: order.id,
          orderStatus: 'FILLED',
          actualFillPrice: order.avgFillPrice,
          filledQuantity: order.filledQuantity,
          entryAt: order.placedAt,
          positionStatus: 'OPEN',
          highWaterPrice: order.avgFillPrice,
          lastManagedAt: now,
        },
      });
      await audit('OPEN', { orderId: order.id, orderStatus: order.status, linkedNow });
      this.logger.warn(`PENDING ${trade.id} (${trade.tradedSymbol}): order ${order.id} is FILLED — now OPEN and managed.`);
      return true;
    }
    if (DEAD_ORDER_STATUSES.has(order.status)) {
      const reason = `recovered: entry order ${order.id} is ${order.status}${order.rejectReason ? ` (${order.rejectReason})` : ''}.`;
      await this.prisma.autonomousTrade.update({
        where: { id: trade.id },
        data: { entryOrderId: order.id, orderStatus: order.status, positionStatus: 'FAILED', exitReason: reason, lastManagedAt: now },
      });
      await audit('FAILED', { orderId: order.id, orderStatus: order.status, linkedNow });
      this.logger.warn(`PENDING ${trade.id} (${trade.tradedSymbol}): ${reason}`);
      return true;
    }
    // Still resting (PENDING/OPEN/TRIGGER_PENDING/PARTIALLY_FILLED): the order is
    // live, so the trade is genuinely pending. Record the link if we found it.
    if (linkedNow) {
      await this.prisma.autonomousTrade.update({ where: { id: trade.id }, data: { entryOrderId: order.id, orderStatus: order.status } });
      await audit('PENDING', { orderId: order.id, orderStatus: order.status, linkedNow });
      return true;
    }
    return false;
  }

  private async manageAllNow(now: Date): Promise<ManageSummary> {
    const recovered = await this.recoverPending(now);
    const open = await this.prisma.autonomousTrade.findMany({
      where: { positionStatus: 'OPEN' },
      orderBy: { entryAt: 'asc' },
    });

    const summary: ManageSummary = { evaluated: open.length, trailed: 0, exited: 0, held: 0, errors: 0, recovered };

    for (const trade of open) {
      try {
        const outcome = await this.manageOne(trade, now);
        if (outcome === 'exited') summary.exited += 1;
        else if (outcome === 'trailed') summary.trailed += 1;
        else summary.held += 1;
      } catch (err) {
        summary.errors += 1;
        this.logger.error(
          `manage ${trade.id} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return summary;
  }

  private async manageOne(
    trade: Prisma.AutonomousTradeGetPayload<Record<string, never>>,
    now: Date,
  ): Promise<'held' | 'trailed' | 'exited'> {
    // ---- Has this row outlived its contract? ------------------------------
    //
    // Checked FIRST, ahead of pricing, because pricing is exactly what fails:
    // the exchange drops an expired chain, so `getPrice` throws, `manageOne`
    // holds, and the row stays OPEN on every tick for the rest of time.
    //
    // ── WHY THAT IS NOW MUCH WORSE THAN A LEAKED SLOT ──────────────────────
    //
    // It used to cost one `maxOpenPositions` slot. Since the per-symbol
    // concurrency guard, an OPEN row refuses every new candidate on its symbol
    // (`symbol-already-open`), so one stranded row stops the brain trading
    // that index AT ALL — permanently, and with no trade to show for it.
    //
    // ── HOW A ROW GETS STRANDED ────────────────────────────────────────────
    //
    // The brain squares off `SQUARE_OFF_MINUTES_BEFORE_CLOSE` (20) minutes
    // before the venue close. `SquareOffService` sweeps the same account at
    // 15:15 IST and on expiry — it filters by nothing but the position, so the
    // brain's positions are in its scope too. So whenever the brain cannot
    // price the contract at 15:10 and correctly holds, the platform sweep
    // closes or cash-settles the position five minutes later and nothing
    // writes that back here. The position is gone; the row is not.
    if (contractExpired(trade, now)) {
      return this.closeExpiredContract(trade, now);
    }

    const spec = tradableSpec(trade.symbol);
    const venue = spec?.venue ?? 'NSE';

    // ---- Price the CONTRACT, not the underlying ---------------------------
    let ltp: number | null = null;
    let marketOpen = false;
    // Kept for the exit: `close` must look the position up by the SAME
    // instrument id the OMS keys it on, never by matching the symbol string.
    let instrumentId: string | null = null;
    try {
      const instrument = await this.marketPrice.resolveInstrument(trade.tradedSymbol);
      instrumentId = instrument.id;
      const price = await this.marketPrice.getPrice(instrument);
      ltp = price.ltp;
      marketOpen = price.marketOpen;
    } catch {
      // A position we cannot price is a position we cannot manage. Holding is
      // the safe direction — an exit at a made-up price is worse than a late
      // one, and the next tick will try again.
      this.logger.warn(`${trade.tradedSymbol}: unpriceable this tick — holding.`);
      return 'held';
    }
    // Set by the block above, which returns rather than falling through. This
    // narrows the type and states the invariant instead of assuming it.
    if (instrumentId == null) return 'held';

    // ---- A PRICE OF ZERO IS NOT A PRICE -----------------------------------
    //
    // ── THE DEFECT THIS EXISTS TO END ──────────────────────────────────────
    //
    // The guard above only catches a read that THREW. Dhan encodes "no value
    // in this packet" as 0.0, and `getPrice` can surface that as a perfectly
    // ordinary `ltp: 0` without failing — so a zero reached every comparison
    // below. For a long, `0 <= currentStop` is true, so an absent price read
    // as "the stop was hit": the position was marked out at zero and the whole
    // premium booked as a loss. Two MCX positions closed that way on
    // 2026-09-10, at the same instant, and the resulting loss is still carried
    // in the account's realised P&L. It never happened.
    //
    // This is NOT specific to one venue or one instrument. Any contract whose
    // quote is momentarily absent — a thin option leg, a venue between
    // sessions, a feed hiccup — could be marked out at zero the same way.
    //
    // Holding is the safe direction, which is exactly what the docstring above
    // already argued and what the code then failed to do: an exit at a
    // made-up price is worse than a late one, and the next tick tries again.
    if (!Number.isFinite(ltp) || Number(ltp) <= 0) {
      // Holding is right, but it is not always SAFE, and the difference must be
      // visible. Mid-session the next tick resolves it. Once the venue has shut,
      // nothing will: the square-off below is never reached, so the position
      // stays OPEN indefinitely. There is no honest way to price an exit for a
      // contract nobody is quoting — inventing one is the defect this guard
      // exists to prevent — so the position is kept and the operator told,
      // loudly, rather than closed at a number we made up.
      const closing = !isVenueOpen(venue, now);
      const message =
        `${trade.tradedSymbol}: quote came back as ${ltp}, which is an ABSENT price and not a ` +
        `collapse to zero — holding rather than marking the position out at nothing.`;
      if (closing) {
        this.logger.error(
          `${message} The ${venue} session is CLOSED, so this will not resolve on its own: the ` +
            `position stays OPEN and needs an operator. Not squaring off at a fabricated price.`,
        );
      } else {
        this.logger.warn(message);
      }
      return 'held';
    }

    const direction = trade.direction === 'long' ? 'long' : 'short';
    const entry = Number(trade.actualFillPrice ?? trade.plannedEntry);
    const initialRisk = Math.abs(entry - Number(trade.initialStop));
    const currentStop = Number(trade.currentStop);
    const target = Number(trade.initialTarget);

    // ---- Square-off before the venue closes -------------------------------
    const minutesToClose = venueMinutesToClose(venue, now);
    if (
      !isVenueOpen(venue, now) ||
      (minutesToClose !== null && minutesToClose <= SQUARE_OFF_MINUTES_BEFORE_CLOSE)
    ) {
      // Checked FIRST: a position the clock has already closed must not be
      // credited with a target the rest of the session happened to reach.
      await this.close(trade, instrumentId, ltp, 'SQUARE_OFF', now, `Venue ${venue} closing — squared off at ${ltp}.`);
      return 'exited';
    }
    if (!marketOpen) {
      return 'held';
    }

    // ---- Exits, in the backtester's pessimistic order ---------------------
    const hitStop = direction === 'long' ? ltp <= currentStop : ltp >= currentStop;
    if (hitStop) {
      const reason: AutonomousExitReason = trade.trailActivated ? 'TRAIL' : 'STOP';
      await this.close(trade, instrumentId, ltp, reason, now, `Price ${ltp} reached the ${reason.toLowerCase()} at ${currentStop}.`);
      return 'exited';
    }

    const hitTarget = direction === 'long' ? ltp >= target : ltp <= target;
    if (hitTarget) {
      await this.close(trade, instrumentId, ltp, 'TARGET', now, `Price ${ltp} reached the ${trade.plannedRR}R target at ${target}.`);
      return 'exited';
    }

    // ---- The ratchet ------------------------------------------------------
    const highWater = advanceHighWater(
      direction,
      Number(trade.highWaterPrice ?? entry),
      direction === 'long' ? ltp : Number(trade.highWaterPrice ?? entry),
      direction === 'short' ? ltp : Number(trade.highWaterPrice ?? entry),
    );

    const trail = updateTrailingStop({
      direction,
      entry,
      initialRisk,
      currentStop,
      highWaterPrice: highWater,
      config: DEFAULT_TRAILING,
    });

    if (!trail.moved) {
      // `lastManagedAt` is stamped on EVERY pass, including one that changed
      // nothing.
      //
      // Writing only on a change made "managed, nothing to do" and "not managed
      // at all" look identical in the table — and a silent management loop is
      // exactly the failure that let a frozen scheduler go unnoticed for three
      // hours in September. One small write a minute per open position is a
      // cheap price for being able to tell a live manager from a dead one.
      //
      // The high-water mark advances here too even when the stop does not: it
      // is what the NEXT evaluation ratchets from.
      await this.prisma.autonomousTrade.update({
        where: { id: trade.id },
        data: { highWaterPrice: new Prisma.Decimal(highWater), lastManagedAt: now },
      });
      return 'held';
    }

    await this.prisma.autonomousTrade.update({
      where: { id: trade.id },
      data: {
        currentStop: new Prisma.Decimal(trail.stop),
        highWaterPrice: new Prisma.Decimal(highWater),
        trailSteps: trail.stepsReached,
        trailActivated: true,
        lastManagedAt: now,
      },
    });
    this.logger.log(`TRAIL ${trade.tradedSymbol}: ${trail.reason}`);
    return 'trailed';
  }

  /**
   * Close the position through the same paper OMS that opened it, and record
   * the realised result measured from the ACTUAL fill.
   */
  private async close(
    trade: Prisma.AutonomousTradeGetPayload<Record<string, never>>,
    /** The OMS's own id for the contract — see the position lookup below. */
    instrumentId: string,
    ltp: number,
    reason: AutonomousExitReason,
    now: Date,
    detail: string,
  ): Promise<void> {
    // Belt and braces with the caller's guard. `close` computes realised P&L
    // from this number, so a non-positive one would write a fabricated loss
    // into the account. Refusing leaves the position OPEN and the next manage
    // tick decides again, which is the same "holding is safe" rule the entry
    // path applies — and far better than a permanent wrong number.
    if (!Number.isFinite(ltp) || ltp <= 0) {
      this.logger.error(
        `${trade.tradedSymbol}: refusing to close at ${ltp}. An absent price is not an exit ` +
          `price, and booking one would record a loss that did not happen.`,
      );
      return;
    }

    let exitPrice = ltp;
    let exitOrderId: string | null = null;
    let charges: number | null = null;
    // What we actually SELL, which is not always what we recorded buying. The
    // reconciliation below can lower it; the P&L is computed from this.
    let exitQty = trade.filledQuantity ?? trade.quantity;

    try {
      const profile = await this.prisma.executionProfile.findFirst({
        where: { agent: 'autonomous-brain', symbol: trade.symbol },
        select: { accountUserId: true, productType: true },
      });
      if (profile) {
        // ── Never sell what we do not hold ──────────────────────────────────
        //
        // The brain's entry is always a BUY, so its exit is always a SELL of a
        // long. But `OrderService` derives open-vs-close from the position IT
        // holds and never from the caller (`order.service.ts`), and
        // `computeOrderIntent` classifies a SELL against a flat book as
        // `open` — a NAKED SHORT, margined with SPAN. An oversized sell
        // reaches the same place by flipping: long 1, SELL 2 leaves 1 short.
        //
        // So if anything flattened the position without closing this row —
        // the owner squaring off by hand on the same paper account is the
        // easy way, and nothing stops it — then the exit below would not
        // close a trade. It would OPEN one, in the opposite direction, with
        // unlimited risk. Our own record of the quantity is not evidence of
        // what is still held, so read the book rather than trust the row.
        // Looked up on the SAME composite key `placeOrder` uses, with the id
        // `manageOne` already resolved. Matching on the symbol string instead
        // was a silent trap: `resolveInstrument` stores the UPPERCASED symbol
        // and Prisma compares strings case-sensitively, so any difference in
        // case would find no row, read as flat, and send every exit down the
        // unknown-price path while the real long stayed open.
        const held = await this.prisma.position.findUnique({
          where: {
            userId_instrumentId_productType: {
              userId: profile.accountUserId,
              instrumentId,
              productType: profile.productType,
            },
          },
          select: { quantity: true },
        });
        const heldQty = held?.quantity ?? 0;
        // A short or flat book affords no sale. `Math.max(0, ...)` makes both
        // cases zero rather than letting a negative become a buy-back size.
        const sellable = Math.min(exitQty, Math.max(0, heldQty));

        if (sellable <= 0) {
          this.logger.error(
            `${trade.tradedSymbol}: recorded OPEN for ${exitQty}, but the account holds ` +
              `${heldQty}. Something outside the brain closed this position. Placing NO exit ` +
              `order — a SELL against a flat book opens a naked short rather than closing ` +
              `anything. Recording the exit with an unknown price and P&L: this row needs ` +
              `reconciliation against the order book.`,
          );
          await this.recordUnknownExit(trade, reason, now);
          return;
        }

        if (sellable < exitQty) {
          this.logger.error(
            `${trade.tradedSymbol}: recorded OPEN for ${exitQty}, but the account holds ` +
              `${heldQty}. Selling ${sellable} — the quantity that actually exists. The P&L ` +
              `recorded below is for that quantity, not the recorded one.`,
          );
          exitQty = sellable;
        }

        // A long option is closed by SELLing it — the same ticket a human
        // would use, through the same OMS.
        const order = await withEdge('api.autonomous-position-manager->api.paper-oms', () => this.orders.placeOrder(profile.accountUserId, {
          symbol: trade.tradedSymbol,
          side: 'SELL',
          quantity: exitQty,
          type: 'MARKET',
          productType: profile.productType,
          // The exit is as much the agent's act as the entry; attributing only
          // entries under-reports what an agent did by half.
          placedByAgent: AUTONOMOUS_AGENT,
        }), { isLinkFailure: omsLinkFailure });
        exitOrderId = order.id;
        // Only a POSITIVE fill price may replace the quote we decided on. A
        // zero here is the OMS saying it could not price the fill, and taking
        // it would book the entire premium as a loss — the same defect as the
        // guard at the top of `manageOne`, arriving by the other route.
        if (order.avgFillPrice != null) {
          const filled = Number(order.avgFillPrice);
          if (Number.isFinite(filled) && filled > 0) {
            exitPrice = filled;
          } else {
            this.logger.warn(
              `${trade.tradedSymbol}: exit order ${order.id} reported a fill price of ` +
                `${order.avgFillPrice}, which is absent rather than zero — keeping the decided ` +
                `price ${exitPrice} for the exit record.`,
            );
          }
        }
        charges = order.charges == null ? null : Number(order.charges);
      }
    } catch (err) {
      // The position is closed in OUR book regardless: leaving it OPEN after
      // deciding to exit would keep trailing a trade the plan has ended.
      this.logger.error(
        `exit order for ${trade.tradedSymbol} failed (${err instanceof Error ? err.message : String(err)}) — recording the exit anyway.`,
      );
    }

    await this.finalizeClose(trade, { exitPrice, exitQty, charges, exitOrderId, reason, now, detail });
  }

  /**
   * Write the realised result, from numbers that were MEASURED.
   *
   * Extracted so there is exactly one place that computes realised P&L. Both
   * callers — the ordinary exit and the expiry reconciliation — arrive here
   * with a real fill price and a real quantity, and neither may compute the
   * money a second way. Two copies of this arithmetic is two things that can
   * disagree about what an account is worth.
   */
  private async finalizeClose(
    trade: Prisma.AutonomousTradeGetPayload<Record<string, never>>,
    opts: {
      exitPrice: number;
      exitQty: number;
      charges: number | null;
      exitOrderId: string | null;
      reason: AutonomousExitReason;
      now: Date;
      detail: string;
    },
  ): Promise<void> {
    const { exitPrice, exitQty, charges, exitOrderId, reason, now, detail } = opts;
    const entry = Number(trade.actualFillPrice ?? trade.plannedEntry);
    const initialRisk = Math.abs(entry - Number(trade.initialStop));

    const move = trade.direction === 'long' ? exitPrice - entry : entry - exitPrice;
    const realizedPnl = Math.round(move * exitQty * 100) / 100 - (charges ?? 0);
    // Measured from the ACTUAL fill, never the planned entry — that gap is the
    // slippage, and folding it away would flatter every result.
    const realizedR = initialRisk > 0 ? Math.round((move / initialRisk) * 1000) / 1000 : null;

    const mfePrice = Number(trade.highWaterPrice ?? entry);
    const mfeMove = trade.direction === 'long' ? mfePrice - entry : entry - mfePrice;

    await this.prisma.autonomousTrade.update({
      where: { id: trade.id },
      data: {
        positionStatus: 'CLOSED',
        exitOrderId,
        exitPrice: new Prisma.Decimal(exitPrice),
        exitAt: now,
        exitReason: reason,
        realizedPnl: new Prisma.Decimal(realizedPnl),
        charges: charges == null ? null : new Prisma.Decimal(charges),
        realizedR: realizedR == null ? null : new Prisma.Decimal(realizedR),
        mfePrice: new Prisma.Decimal(mfePrice),
        mfeR: initialRisk > 0 ? new Prisma.Decimal(Math.round((mfeMove / initialRisk) * 1000) / 1000) : null,
        holdingSeconds: trade.entryAt ? Math.round((now.getTime() - trade.entryAt.getTime()) / 1000) : null,
        lastManagedAt: now,
      },
    });

    this.logger.log(
      `PAPER EXIT ${trade.tradedSymbol} @ ${exitPrice} (${reason}) — ${realizedR ?? '—'}R, P&L ${realizedPnl}. ${detail}`,
    );
  }

  /**
   * Reconcile a row whose contract has expired against what the OMS actually
   * did with the position.
   *
   * ## This is NOT an exit decision, and it invents nothing
   *
   * By the time this runs the contract does not exist: the exchange has
   * dropped the chain and cash-settled the option. There is no price to
   * decide with and no order to place. The only honest question is what
   * ALREADY happened to the position, and the OMS has the answer — either
   * `SquareOffService` cash-settled it at real intrinsic value through
   * `OrderService.settleExpiredPosition`, or it was squared off at 15:15, or
   * the owner closed it by hand. All three leave a FILLED closing order with
   * a real average fill price, and that is the number used here.
   *
   * Nothing is derived from a quote, a model or a guess. Where no closing
   * order can be found, the figures are written NULL rather than invented —
   * the same choice the already-flat path makes.
   *
   * ## When it refuses to close the row
   *
   * If the account still HOLDS the contract, the row is left OPEN. That looks
   * like the wrong answer, because an OPEN row is what blocks the symbol, but
   * it is the right one: a position that genuinely exists should block another
   * on the same symbol, and closing the row would strand the position and the
   * margin it blocks with nothing left pointing at them. The operator is told
   * instead — loudly, and naming the sweep that is supposed to have settled it.
   *
   * Returns `'exited'` when the row was reconciled, `'held'` when it was not.
   */
  /**
   * Expired trades already reported as still held, by trade id. See the
   * `still holds` branch below.
   */
  private readonly loggedStuckExpiries = new Set<string>();

  private async closeExpiredContract(
    trade: Prisma.AutonomousTradeGetPayload<Record<string, never>>,
    now: Date,
  ): Promise<'held' | 'exited'> {
    const expiredOn = contractExpiryDate(trade.tradedSymbol, trade.expiry) ?? 'an unknown date';

    // The LOCAL instrument row, never `resolveInstrument` — that reaches the
    // live bridge, and the bridge is precisely what no longer lists this
    // contract. The row exists because the entry created it, and it carries
    // the UPPERCASED symbol (`MarketPriceService.resolveInstrument`), which
    // Prisma compares case-sensitively.
    const instrument = await this.prisma.instrument.findUnique({
      where: { symbol: trade.tradedSymbol.toUpperCase() },
      select: { id: true },
    });
    const profile = await this.prisma.executionProfile.findFirst({
      where: { agent: AUTONOMOUS_AGENT, symbol: trade.symbol },
      select: { accountUserId: true, productType: true },
    });

    if (instrument == null || profile == null) {
      // No instrument row means no position can exist against it, so there is
      // nothing stranded — but there is also nothing to read a price from.
      this.logger.error(
        `${trade.tradedSymbol}: contract expired on ${expiredOn} and this row was still OPEN, but ` +
          `${instrument == null ? 'no instrument row' : 'no execution profile'} could be found to ` +
          'reconcile it against. Closing with an unknown price and P&L rather than leaving it to ' +
          'block every new trade on ' + trade.symbol + ' forever.',
      );
      await this.recordUnknownExit(trade, 'EXPIRY', now);
      return 'exited';
    }

    const held = await this.prisma.position.findUnique({
      where: {
        userId_instrumentId_productType: {
          userId: profile.accountUserId,
          instrumentId: instrument.id,
          productType: profile.productType,
        },
      },
      select: { quantity: true },
    });

    if ((held?.quantity ?? 0) !== 0) {
      // Once per trade per process. This condition is true on every pass for
      // as long as it lasts, and at the observe cadence that is a log line
      // repeated indefinitely for one unresolved position.
      if (this.loggedStuckExpiries.has(trade.id)) return 'held';
      this.loggedStuckExpiries.add(trade.id);
      this.logger.error(
        `${trade.tradedSymbol}: contract expired on ${expiredOn} but the account still holds ` +
          `${held?.quantity}. SquareOffService should have cash-settled this at intrinsic value; it ` +
          'has not. Leaving the row OPEN deliberately — a position that exists must keep blocking ' +
          `new trades on ${trade.symbol}, and closing the row would strand the position and its ` +
          'margin. This needs an operator.',
      );
      return 'held';
    }

    // ---- The real closing fill -------------------------------------------
    //
    // The brain's entry is always a BUY, so its exit is always a SELL — the
    // same thing `close()` hard-codes. `direction` is NOT used to derive this:
    // for every option trade it is written as `'long'` regardless of the index
    // view (a bearish read is a long PUT, `autonomous-execution.service.ts`),
    // so deriving a side from it would be a second, weaker statement of a fact
    // the entry path already fixes.
    //
    // The entry order is excluded BY ID rather than only by time. `placedAt`
    // ordering alone would leave the entry eligible whenever it shares the
    // side, and booking an entry price as an exit price would report a trade
    // that closed exactly where it opened — a zero-P&L fiction, in the ledger,
    // on the money path.
    const closing = await this.prisma.order.findFirst({
      where: {
        userId: profile.accountUserId,
        instrumentId: instrument.id,
        status: 'FILLED',
        side: 'SELL',
        ...(trade.entryOrderId ? { id: { not: trade.entryOrderId } } : {}),
        ...(trade.entryAt ? { placedAt: { gte: trade.entryAt } } : {}),
      },
      orderBy: { placedAt: 'desc' },
      // `validity` and `placedAt` are selected for the two decisions below:
      // whether a zero is a measured settlement, and when the exit happened.
      select: {
        id: true, avgFillPrice: true, charges: true, filledQuantity: true,
        validity: true, placedAt: true,
      },
    });

    const filled = closing?.avgFillPrice == null ? null : Number(closing.avgFillPrice);

    // ---- When a ZERO is a real number ------------------------------------
    //
    // Everywhere else in this file a zero price is the feed saying it had no
    // price, and booking it would record a loss that did not happen. Here the
    // provenance is different, and the difference decides the answer.
    //
    // `OrderService.settleExpiredPosition` is the ONLY path that can fill an
    // expired contract — the chain is gone, so no market order can. It
    // validates `settlementPrice >= 0 && isFinite`, and `SquareOffService.settle`
    // calls it only when a real underlying close produced an intrinsic value;
    // with no real spot it refuses and leaves the position open. So a zero that
    // arrives this way was MEASURED: the option expired worthless.
    //
    // It is identified by `validity: 'IOC'`, which only that path sets —
    // `exitPosition` and the brain's own `close()` both go through `placeOrder`
    // and get `DAY`.
    //
    // Recording such a row as unknown is not the cautious choice, it is a
    // WRONG one: `executeFill` has already moved the money, so the wallet is
    // down the full premium while the trade row says "we don't know". That
    // understates the brain's losses by exactly the trades that went to zero,
    // which is the GOLD defect's error in the opposite direction.
    const measuredZero = filled === 0 && closing?.validity === 'IOC';

    if (closing == null || filled == null || !Number.isFinite(filled) || (filled <= 0 && !measuredZero)) {
      this.logger.error(
        `${trade.tradedSymbol}: contract expired on ${expiredOn}, the account is flat, and no ` +
          `closing fill with a usable price was found (${closing == null ? 'no FILLED closing order' : `fill price ${closing.avgFillPrice} on a ${closing.validity} order`}). ` +
          'Closing with an unknown price and P&L — this row needs reconciliation against the order book.',
      );
      await this.recordUnknownExit(trade, 'EXPIRY', now);
      return 'exited';
    }

    // What was SOLD, not what was recorded as bought. The settlement order
    // closes whatever the account actually held, which the earlier naked-short
    // guard may already have reduced.
    const exitQty = closing.filledQuantity > 0 ? closing.filledQuantity : (trade.filledQuantity ?? trade.quantity);
    // The exit happened when the ORDER filled, not when this reconciliation
    // noticed. A machine switched off over a long weekend would otherwise
    // stamp a Monday exit on a Thursday settlement and inflate
    // `holdingSeconds` by the downtime — a number the learning cycle reads.
    const exitAt = closing.placedAt ?? now;
    await this.finalizeClose(trade, {
      exitPrice: filled,
      exitQty,
      charges: closing.charges == null ? null : Number(closing.charges),
      exitOrderId: closing.id,
      reason: 'EXPIRY',
      now: exitAt,
      detail:
        `Contract expired on ${expiredOn}; reconciled from ${measuredZero ? 'a cash settlement at intrinsic zero' : 'the order book'}.`,
    });
    return 'exited';
  }

  /**
   * Close a row whose position is already gone from the account, without
   * inventing the numbers.
   *
   * There is no honest exit price here: the position left the book somewhere
   * we cannot see, at a price we never observed. So the figures are written
   * NULL, which states that they are unknown — true — rather than stating
   * something false. This is the same choice `quarantine-zero-exit-trades.ts`
   * makes about the rows the old zero-price defect left behind, and downstream
   * aggregates already tolerate it.
   *
   * The row is CLOSED rather than left OPEN deliberately. Leaving it open
   * would re-run this decision on every manage pass, for a position that no
   * longer exists, forever.
   */
  private async recordUnknownExit(
    trade: Prisma.AutonomousTradeGetPayload<Record<string, never>>,
    reason: AutonomousExitReason,
    now: Date,
  ): Promise<void> {
    await this.prisma.autonomousTrade.update({
      where: { id: trade.id },
      data: {
        positionStatus: 'CLOSED',
        exitOrderId: null,
        exitPrice: null,
        exitAt: now,
        exitReason: reason,
        realizedPnl: null,
        realizedR: null,
        charges: null,
        holdingSeconds: trade.entryAt ? Math.round((now.getTime() - trade.entryAt.getTime()) / 1000) : null,
        lastManagedAt: now,
      },
    });
  }
}
