/**
 * Managing an open autonomous paper position.
 *
 * The two things that matter: the stop only ever ratchets forward, and the
 * manager may only execute the plan it was given. Both are asserted against
 * the REAL service with stubbed price and OMS, so the logic under test is the
 * logic that runs.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutonomousPositionManagerService, contractExpired } from './autonomous-position-manager.service';

const NOW = new Date('2026-09-10T05:00:00.000Z'); // 10:30 IST — NSE open

/** Entry 79, stop 69, target 109 — the brief's own worked example. */
const openTrade = (over: Record<string, unknown> = {}) => ({
  id: 'trade-1',
  symbol: 'NIFTY',
  tradedSymbol: 'NIFTY:20260915:23450:CE',
  direction: 'long',
  quantity: 65,
  filledQuantity: 65,
  lotSize: 65,
  plannedEntry: 79,
  actualFillPrice: 79,
  initialStop: 69,
  initialTarget: 109,
  firstRewardPrice: 89,
  currentStop: 69,
  highWaterPrice: 79,
  trailSteps: 0,
  trailActivated: false,
  positionStatus: 'OPEN',
  plannedRR: 3,
  entryAt: new Date(NOW.getTime() - 3_600_000),
  ...over,
});

function harness(over: Record<string, unknown> = {}) {
  const updates: Record<string, unknown>[] = [];
  const placed: Record<string, unknown>[] = [];

  const prisma = {
    autonomousTrade: {
      findMany: vi.fn(async () => (over.trades as unknown[]) ?? [openTrade()]),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        updates.push(args.data);
        return {};
      }),
    },
    executionProfile: {
      findFirst: vi.fn(async () => ({ accountUserId: 'u1', productType: 'NRML' })),
    },
    // What the ORDER BOOK holds, as opposed to what the trade row claims. The
    // default agrees with the row; the tests below are about when it does not.
    position: {
      findUnique: vi.fn(async () => ({ quantity: over.heldQty ?? 65 })),
    },
    // The LOCAL contract row. An expired contract is gone from the bridge but
    // its instrument row survives, which is why the expiry path reads here
    // rather than through `resolveInstrument`.
    instrument: {
      findUnique: vi.fn(async () => (over.noInstrumentRow ? null : { id: 'i1' })),
    },
    // The closing fill the OMS already recorded — a cash settlement, a 15:15
    // square-off or a manual exit. The expiry path reads its price from here
    // and never from a quote.
    order: {
      findFirst: vi.fn(async (_args: { where: Record<string, unknown>; orderBy: unknown; select: unknown }) =>
        over.closingOrder === null
          ? null
          : (over.closingOrder ?? { id: 'settle-1', avgFillPrice: 41.5, charges: 7, filledQuantity: 65 }),
      ),
    },
  };

  const orders = {
    placeOrder: vi.fn(async (userId: string, input: Record<string, unknown>) => {
      placed.push({ userId, ...input });
      return { id: 'exit-1', status: 'FILLED', avgFillPrice: over.exitFill ?? over.ltp ?? 100, charges: 10 };
    }),
  };

  const marketPrice = {
    resolveInstrument: vi.fn(async () => {
      if (over.unpriceable) throw new Error('no such instrument');
      return { id: 'i1', lotSize: 65 };
    }),
    getPrice: vi.fn(async () => ({
      ltp: (over.ltp as number) ?? 85,
      bid: 0,
      ask: 0,
      marketOpen: over.marketOpen !== false,
    })),
  };

  const service = new AutonomousPositionManagerService(prisma as never, orders as never, marketPrice as never);

  const errors: string[] = [];
  Object.defineProperty(service, 'logger', {
    value: { log: () => {}, warn: () => {}, error: (m: string) => errors.push(m) },
    configurable: true,
  });

  return { service, prisma, orders, marketPrice, updates, placed, errors };
}

beforeEach(() => vi.clearAllMocks());

describe('the ratchet, on the brief’s worked example', () => {
  it('does not trail below 1R', async () => {
    // 85 is 0.6R. The structural stop stands.
    const h = harness({ ltp: 85 });
    await h.service.manageAll(NOW);
    const stopWrites = h.updates.filter((u) => u.currentStop !== undefined);
    expect(stopWrites).toHaveLength(0);
  });

  it('moves the stop to 84 when price reaches 1R (89)', async () => {
    const h = harness({ ltp: 89 });
    const summary = await h.service.manageAll(NOW);
    expect(summary.trailed).toBe(1);
    expect(Number(h.updates[0].currentStop)).toBe(84);
    expect(h.updates[0].trailActivated).toBe(true);
  });

  it('moves to 94 at 2R and 104 at 3R', async () => {
    const at2R = harness({ trades: [openTrade({ currentStop: 84, highWaterPrice: 89, trailActivated: true })], ltp: 99 });
    await at2R.service.manageAll(NOW);
    expect(Number(at2R.updates[0].currentStop)).toBe(94);

    // 3R is also the TARGET here, so reaching it exits rather than trails —
    // which is correct: the plan's target takes precedence over the ratchet.
    const at3R = harness({ trades: [openTrade({ currentStop: 94, highWaterPrice: 99, trailActivated: true })], ltp: 109 });
    const summary = await at3R.service.manageAll(NOW);
    expect(summary.exited).toBe(1);
    expect(at3R.updates[0].exitReason).toBe('TARGET');
  });

  it('never moves the stop backwards on a pullback', async () => {
    const h = harness({
      trades: [openTrade({ currentStop: 94, highWaterPrice: 99, trailActivated: true })],
      ltp: 92, // back below the last step, but above the stop
    });
    await h.service.manageAll(NOW);
    const stopWrites = h.updates.filter((u) => u.currentStop !== undefined);
    expect(stopWrites).toHaveLength(0);
  });

  it('advances the high-water mark even when the stop does not move', async () => {
    // The mark is what the NEXT evaluation ratchets from.
    const h = harness({ trades: [openTrade({ highWaterPrice: 79 })], ltp: 85 });
    await h.service.manageAll(NOW);
    expect(Number(h.updates[0].highWaterPrice)).toBe(85);
    expect(h.updates[0].currentStop).toBeUndefined();
  });

  it('stamps lastManagedAt on EVERY pass, even one that changed nothing', async () => {
    // Writing only on a change made "managed, nothing to do" and "not managed
    // at all" indistinguishable — the same blindness that hid a frozen
    // scheduler for three hours.
    const h = harness({ trades: [openTrade({ highWaterPrice: 85 })], ltp: 85 });
    await h.service.manageAll(NOW);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].lastManagedAt).toEqual(NOW);
    expect(h.updates[0].currentStop).toBeUndefined();
  });
});

describe('exits', () => {
  it('exits at the stop and records it as STOP before trailing activates', async () => {
    const h = harness({ ltp: 68, exitFill: 68 });
    const summary = await h.service.manageAll(NOW);
    expect(summary.exited).toBe(1);
    expect(h.updates[0].exitReason).toBe('STOP');
    expect(h.updates[0].positionStatus).toBe('CLOSED');
  });

  it('records a trailing exit as TRAIL once the ratchet has moved', async () => {
    const h = harness({
      trades: [openTrade({ currentStop: 94, highWaterPrice: 99, trailActivated: true })],
      ltp: 93,
      exitFill: 93,
    });
    await h.service.manageAll(NOW);
    expect(h.updates[0].exitReason).toBe('TRAIL');
  });

  it('closes through the paper OMS with a SELL of the filled quantity', async () => {
    const h = harness({ ltp: 68, exitFill: 68 });
    await h.service.manageAll(NOW);
    expect(h.placed[0]).toMatchObject({
      symbol: 'NIFTY:20260915:23450:CE',
      side: 'SELL',
      quantity: 65,
    });
  });

  it('measures realised R from the ACTUAL fill, not the planned entry', async () => {
    // Filled at 82 rather than the planned 79 — the 3 points of slippage must
    // show up in R, not be folded away.
    const h = harness({
      trades: [openTrade({ actualFillPrice: 82, currentStop: 69 })],
      ltp: 69,
      exitFill: 69,
    });
    await h.service.manageAll(NOW);
    // risk = |82 − 69| = 13; move = 69 − 82 = −13 → −1R exactly.
    expect(Number(h.updates[0].realizedR)).toBeCloseTo(-1, 2);
  });

  it('squares off before the venue closes rather than holding overnight', async () => {
    // 15:20 IST — inside the square-off window before the 15:30 NSE close.
    const closing = new Date('2026-09-10T09:50:00.000Z');
    const h = harness({ ltp: 95, exitFill: 95 });
    const summary = await h.service.manageAll(closing);
    expect(summary.exited).toBe(1);
    expect(h.updates[0].exitReason).toBe('SQUARE_OFF');
  });
});

describe('it fails safe', () => {
  it('holds rather than exiting when the contract cannot be priced', async () => {
    // An exit at a made-up price is worse than a late one.
    const h = harness({ unpriceable: true });
    const summary = await h.service.manageAll(NOW);
    expect(summary.held).toBe(1);
    expect(summary.exited).toBe(0);
    expect(h.placed).toEqual([]);
  });

  it('holds when the venue reports closed mid-session rather than guessing', async () => {
    const h = harness({ ltp: 85, marketOpen: false });
    const summary = await h.service.manageAll(NOW);
    expect(summary.exited + summary.trailed).toBe(0);
  });

  it('keeps managing the other positions when one throws', async () => {
    const h = harness({ trades: [openTrade({ id: 'a' }), openTrade({ id: 'b' })], ltp: 89 });
    h.prisma.autonomousTrade.update.mockRejectedValueOnce(new Error('deadlock') as never);
    const summary = await h.service.manageAll(NOW);
    expect(summary.errors).toBe(1);
    expect(summary.evaluated).toBe(2);
  });
});

describe('restart recovery', () => {
  it('discovers open positions from the DATABASE, not from memory', async () => {
    // A process that comes up mid-session must find its positions on the first
    // tick — which is automatic when the query IS the discovery.
    const h = harness({ ltp: 89 });
    await h.service.manageAll(NOW);
    expect(h.prisma.autonomousTrade.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { positionStatus: 'OPEN' } }),
    );
  });

  it('resumes the ratchet from the persisted state, not from the entry', async () => {
    // The row already locked +1.5R. A restart must not reset that.
    const h = harness({
      trades: [openTrade({ currentStop: 94, highWaterPrice: 99, trailSteps: 2, trailActivated: true })],
      ltp: 109,
      exitFill: 109,
    });
    const summary = await h.service.manageAll(NOW);
    // Reaching the target exits; the point is that the stop was never reset to 69.
    expect(summary.exited).toBe(1);
    const reset = h.updates.find((u) => Number(u.currentStop) < 94);
    expect(reset).toBeUndefined();
  });
});

describe('it may only execute the plan', () => {
  it('holds no scanner, selector or level deriver', async () => {
    // §14/§15, structurally: an engine that can re-derive a setup mid-trade is
    // arguing with its earlier self, and the earlier self had a risk gate.
    const { readFileSync } = await import('node:fs');
    const body = readFileSync(`${__dirname}/autonomous-position-manager.service.ts`, 'utf8');

    // IMPORTS only. The file's own documentation names these precisely because
    // it explains why it must not use them, and matching prose would make the
    // test fail on the comment that states the rule.
    const imported = (body.match(/^import[\s\S]*?from\s+'[^']+';$/gm) ?? []).join(' ');
    expect(imported).not.toMatch(/SetupScannerService|ContractSelectorService|deriveLevels|scanForCandidates/);

    // And no runtime call to them either.
    const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/deriveLevels\(|scanForCandidates\(/);
  });
});


describe('an ABSENT price must never become an exit price', () => {
  /**
   * ── THE DEFECT ──────────────────────────────────────────────────────────
   *
   * Dhan encodes "no value in this packet" as 0.0, and `getPrice` surfaces
   * that as an ordinary `ltp: 0` rather than throwing. The only guard was a
   * try/catch around the read, so a zero reached every exit comparison — and
   * for a LONG, `0 <= currentStop` is true. The position was marked out at
   * zero and the entire premium booked as a loss.
   *
   * Two MCX positions closed exactly that way on 2026-09-10, at the same
   * instant, both with `exitPrice = 0` and `realizedPnl` equal to the negative
   * of the entry fill. The loss is still carried in the account's realised
   * P&L. It never happened.
   *
   * Nothing about this is venue-specific: any contract whose quote is briefly
   * absent could be marked out the same way.
   */

  it('holds rather than stopping out when the quote comes back as zero', async () => {
    const h = harness({ ltp: 0 });
    const summary = await h.service.manageAll(NOW);
    expect(summary.exited).toBe(0);
    expect(h.updates).toHaveLength(0);
  });

  it('does not place an exit order on an absent quote', async () => {
    const h = harness({ ltp: 0 });
    await h.service.manageAll(NOW);
    expect(h.placed ?? []).toHaveLength(0);
  });

  it('holds on a negative or non-finite quote too', async () => {
    for (const ltp of [-1, Number.NaN]) {
      const h = harness({ ltp });
      const summary = await h.service.manageAll(NOW);
      expect(summary.exited).toBe(0);
      expect(h.updates).toHaveLength(0);
    }
  });

  it('still exits normally on a real price at the stop', async () => {
    // The guard must not swallow a genuine stop-out: 83 is below the 84 stop.
    const h = harness({ trades: [openTrade({ currentStop: 84 })], ltp: 83 });
    const summary = await h.service.manageAll(NOW);
    expect(summary.exited).toBe(1);
  });
});

describe('an exit may never open a position', () => {
  /**
   * `OrderService` decides open-vs-close from the position it holds, and
   * `computeOrderIntent` calls a SELL against a flat book `open`. So an exit
   * for a position that is already gone is not a no-op: it is a NAKED SHORT
   * on an option, margined with SPAN, with unlimited risk.
   *
   * The owner squaring off by hand, on the same paper account the brain
   * trades, is enough to produce this. Nothing prevents it.
   */
  it('places no order when the account is already flat', async () => {
    const h = harness({ heldQty: 0, ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(h.placed).toHaveLength(0);
  });

  it('records the exit as unknown rather than inventing a price for it', async () => {
    // The position left the book somewhere we cannot see, at a price we never
    // observed. A null says "unknown", which is true. A number would say
    // something false, and it would land in the account's realised P&L.
    const h = harness({ heldQty: 0, ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].positionStatus).toBe('CLOSED');
    expect(h.updates[0].exitPrice).toBeNull();
    expect(h.updates[0].realizedPnl).toBeNull();
    expect(h.updates[0].realizedR).toBeNull();
  });

  it('closes the row rather than retrying a position that no longer exists', async () => {
    // Left OPEN, this decision would re-run on every manage pass forever.
    const h = harness({ heldQty: 0, ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(h.updates[0].positionStatus).toBe('CLOSED');
  });

  it('will not sell into a short book either', async () => {
    // A negative quantity must become zero sellable, not a buy-back size.
    const h = harness({ heldQty: -65, ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(h.placed).toHaveLength(0);
  });

  it('sells only what is actually held when the book has been reduced', async () => {
    // Long 1, SELL 2 does not leave zero. It leaves 1 SHORT.
    const h = harness({ heldQty: 30, ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(h.placed).toHaveLength(1);
    expect(h.placed[0].quantity).toBe(30);
  });

  it('computes P&L from the quantity it sold, not the one it recorded', async () => {
    // Entry 79, exit 110, 30 held of a recorded 65, charges 10.
    const h = harness({ heldQty: 30, ltp: 110, exitFill: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(Number(h.updates[0].realizedPnl)).toBe((110 - 79) * 30 - 10);
  });

  it('still sells the whole position when the book agrees with the row', async () => {
    const h = harness({ ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    expect(h.placed).toHaveLength(1);
    expect(h.placed[0].quantity).toBe(65);
  });

  it('reads the book for the account and contract it is exiting', async () => {
    // A lookup against the wrong instrument would report flat and silently
    // turn every exit into the unknown-price path.
    const h = harness({ ltp: 110, marketOpen: true });
    await h.service.manageAll(NOW);

    // On the OMS's own composite key, with the instrument id `manageOne`
    // resolved — NOT on the symbol string. `resolveInstrument` stores the
    // uppercased symbol and Prisma compares case-sensitively, so a string
    // match would read as flat and quietly stop closing anything.
    expect(h.prisma.position.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_instrumentId_productType: {
            userId: 'u1',
            instrumentId: 'i1',
            productType: 'NRML',
          },
        },
      }),
    );
  });
});

describe('contractExpired', () => {
  // `AutonomousTrade.expiry` is UTC midnight of the expiry DATE, while a
  // session close is IST wall-clock. Comparing instants is how a live contract
  // gets declared dead on the morning of its real expiry, so this compares
  // calendar days and nothing else.
  const expiry = new Date('2026-09-15T00:00:00.000Z');

  it('is false with no expiry recorded', () => {
    expect(contractExpired(null, NOW)).toBe(false);
    expect(contractExpired(undefined, NOW)).toBe(false);
  });

  it('is false before the expiry date', () => {
    expect(contractExpired(expiry, new Date('2026-09-10T05:00:00.000Z'))).toBe(false);
  });

  it('is false ON the expiry date, at every hour', () => {
    // The contract still trades today, and the venue square-off closes it.
    // 03:45Z is 09:15 IST (the open); 10:00Z is 15:30 IST (the close);
    // 18:30Z is midnight IST, which is already the NEXT IST day.
    expect(contractExpired(expiry, new Date('2026-09-15T03:45:00.000Z'))).toBe(false);
    expect(contractExpired(expiry, new Date('2026-09-15T10:00:00.000Z'))).toBe(false);
    expect(contractExpired(expiry, new Date('2026-09-15T18:25:00.000Z'))).toBe(false);
  });

  it('is true from the next IST day onward', () => {
    expect(contractExpired(expiry, new Date('2026-09-16T03:45:00.000Z'))).toBe(true);
    expect(contractExpired(expiry, new Date('2026-12-04T00:00:00.000Z'))).toBe(true);
  });

  it('turns true at IST midnight, not UTC midnight', () => {
    // 18:30Z on the 15th IS 00:00 IST on the 16th. A UTC-day comparison would
    // still read the 15th here and hold the row for another five and a half
    // hours.
    expect(contractExpired(expiry, new Date('2026-09-15T18:30:00.000Z'))).toBe(true);
  });
});

/**
 * An OPEN row whose contract has expired.
 *
 * This is not an exit decision — the contract no longer exists, so there is no
 * price to decide with. It is a reconciliation against what the OMS already
 * did, and since the per-symbol concurrency guard it is urgent: one stranded
 * row refuses every new candidate on its symbol, forever.
 */
describe('a row that outlived its contract', () => {
  const EXPIRED = { expiry: new Date('2026-09-05T00:00:00.000Z') };
  const expired = (over: Record<string, unknown> = {}) =>
    harness({ trades: [openTrade(EXPIRED)], ...over });

  it('never prices an expired contract — the chain is gone', async () => {
    const h = expired();
    await h.service.manageAll(NOW);

    // `resolveInstrument` reaches the live BRIDGE, which no longer lists the
    // contract, so the read throws and `manageOne` holds. Calling it at all is
    // what kept these rows OPEN on every tick for ever; the expiry path reads
    // the local instrument row instead.
    expect(h.marketPrice.resolveInstrument).not.toHaveBeenCalled();
    expect(h.marketPrice.getPrice).not.toHaveBeenCalled();
    expect(h.prisma.instrument.findUnique).toHaveBeenCalled();
  });

  it('places no order: there is nothing left to sell', async () => {
    const h = expired();
    await h.service.manageAll(NOW);

    expect(h.placed).toHaveLength(0);
  });

  it('closes the row from the OMS’s own settlement fill', async () => {
    const h = expired({ heldQty: 0 });
    const summary = await h.service.manageAll(NOW);

    expect(summary.exited).toBe(1);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].positionStatus).toBe('CLOSED');
    expect(Number(h.updates[0].exitPrice)).toBe(41.5);
    expect(h.updates[0].exitReason).toBe('EXPIRY');
    expect(h.updates[0].exitOrderId).toBe('settle-1');
  });

  it('computes P&L from that real fill, not from a quote', async () => {
    // Entry 79, settled 41.5, 65 held, charges 7.
    const h = expired({ heldQty: 0 });
    await h.service.manageAll(NOW);

    expect(Number(h.updates[0].realizedPnl)).toBe((41.5 - 79) * 65 - 7);
  });

  it('looks for the closing fill on the right side and after this entry', async () => {
    // A SELL closes a long. Without the entry bound, a previous round-trip on
    // the same contract could be mistaken for this trade's exit.
    const h = expired({ heldQty: 0 });
    await h.service.manageAll(NOW);

    const where = vi.mocked(h.prisma.order.findFirst).mock.calls[0]![0]!.where as Record<string, unknown>;
    expect(where.side).toBe('SELL');
    expect(where.status).toBe('FILLED');
    expect(where.instrumentId).toBe('i1');
    expect(where.placedAt).toEqual({ gte: openTrade().entryAt });
  });

  it('records an unknown exit when no closing fill exists', async () => {
    const h = expired({ heldQty: 0, closingOrder: null });
    await h.service.manageAll(NOW);

    expect(h.updates[0].positionStatus).toBe('CLOSED');
    expect(h.updates[0].exitPrice).toBeNull();
    expect(h.updates[0].realizedPnl).toBeNull();
    expect(h.updates[0].realizedR).toBeNull();
    expect(h.errors[0]).toContain('no FILLED closing order');
  });

  it('treats a zero fill price as unknown, never as a settlement at nothing', async () => {
    // The defect this file guards twice already, arriving by a third route: a
    // zero would book the entire premium as a loss.
    const h = expired({ heldQty: 0, closingOrder: { id: 'o', avgFillPrice: 0, charges: 0, filledQuantity: 65 } });
    await h.service.manageAll(NOW);

    expect(h.updates[0].exitPrice).toBeNull();
    expect(h.updates[0].realizedPnl).toBeNull();
  });

  it('closes the row even with no instrument row to reconcile against', async () => {
    // No instrument row means no position can exist against it, so nothing is
    // stranded — and the row must not go on blocking the symbol.
    const h = expired({ noInstrumentRow: true });
    await h.service.manageAll(NOW);

    expect(h.updates[0].positionStatus).toBe('CLOSED');
    expect(h.updates[0].exitPrice).toBeNull();
    expect(h.errors[0]).toContain('no instrument row');
  });

  it('LEAVES the row open while the account still holds the contract', async () => {
    // Deliberate. A position that exists must keep blocking new trades on its
    // symbol, and closing the row would strand the position and its margin.
    const h = expired({ heldQty: 65 });
    const summary = await h.service.manageAll(NOW);

    expect(summary.held).toBe(1);
    expect(summary.exited).toBe(0);
    expect(h.updates).toHaveLength(0);
    expect(h.errors[0]).toContain('still holds');
  });

  it('tells the operator which sweep should have settled it', async () => {
    const h = expired({ heldQty: 65 });
    await h.service.manageAll(NOW);

    expect(h.errors[0]).toContain('SquareOffService');
    expect(h.errors[0]).toContain('needs an operator');
  });

  it('leaves a live contract entirely alone', async () => {
    // The guard must not touch the ordinary path. 89 is 1R; the stop trails.
    const h = harness({ trades: [openTrade({ expiry: new Date('2026-09-15T00:00:00.000Z') })], ltp: 89 });
    const summary = await h.service.manageAll(NOW);

    expect(summary.trailed).toBe(1);
    expect(Number(h.updates[0].currentStop)).toBe(84);
  });
});
