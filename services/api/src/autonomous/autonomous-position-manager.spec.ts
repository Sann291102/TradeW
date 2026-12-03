/**
 * Managing an open autonomous paper position.
 *
 * The two things that matter: the stop only ever ratchets forward, and the
 * manager may only execute the plan it was given. Both are asserted against
 * the REAL service with stubbed price and OMS, so the logic under test is the
 * logic that runs.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutonomousPositionManagerService } from './autonomous-position-manager.service';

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
  return { service, prisma, orders, updates, placed };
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
