import { describe, expect, it, vi } from 'vitest';
import { combineSessionOpenBases, effectiveSessionOpenBasis } from './daily-pnl';
import { PositionService } from './position.service';

/**
 * The session-open basis a product-type conversion used to throw away.
 *
 * ## The defect
 *
 * `convert` moves a position's whole quantity from one product type to
 * another — no trade, no price, a relabelling of existing exposure. Neither
 * row it left behind accounted for what the position had carried into today's
 * session, and `Trade.realizedPnl` is measured against COST BASIS, so that
 * baseline is the only thing standing between lifetime P&L and today's:
 *
 *  · **the create path** stamped `sessionOpenQty: 0`, which reads as "this
 *    position opened the session flat". A position carried in at 500 and
 *    marked 545, converted today, reported its whole 4,500 as earned today.
 *  · **the merge path** left the target holding a snapshot of what IT alone
 *    had been holding, while its quantity and cost now included the source's.
 *
 * ## The fix
 *
 * One combined basis on the target row, signed-quantity-weighted, which is
 * exact rather than approximate because both rows are the same instrument and
 * share one previous close — `combineSessionOpenBases` has the algebra. The
 * `CONVERTED` exclusion in `flattenedTodayMtmChange` stays: the row the
 * exposure left is summed nowhere, so subtracting its baseline there as well
 * would remove it twice.
 *
 * ## Why these drive the real service
 *
 * The arithmetic suites (`daily-pnl.spec.ts`, `session-mark.spec.ts`) pass
 * against the broken `convert` — the arithmetic was never the broken part,
 * the stamp was. And a DTO assertion alone is not enough either: `toDto`
 * prefers a live `previousClose` over the stamped mark, so a wrong mark is
 * invisible through the DTO. These assert the four snapshot fields actually
 * written, as well as the figure the screen shows.
 */

const TODAY = new Date();
const LAST_WEEK = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

/* ------------------------------------------------------------------ *
 * The pure helpers.                                                  *
 * ------------------------------------------------------------------ */

describe('effectiveSessionOpenBasis — stamp or current, never a mixture', () => {
  it("reads the stamp for a row a fill touched today", () => {
    // Anchored today, so the snapshot is this session's: 40 at 480 is what
    // the row held before today's first fill, whatever it holds now.
    expect(effectiveSessionOpenBasis(100, 500, 40, 480, true)).toEqual({ quantity: 40, avgPrice: 480 });
  });

  it("reads the row's OWN quantity and cost when no fill touched it today", () => {
    // The stamp is from whatever day the row last traded and describes a
    // position that no longer exists. With no fill today, the row's current
    // 100 at 500 ARE its session-open values.
    expect(effectiveSessionOpenBasis(100, 500, 40, 480, false)).toEqual({ quantity: 100, avgPrice: 500 });
  });

  it('treats an anchored row with no stamped cost as having carried nothing in', () => {
    // Same rule as sessionOpenUnrealized: a snapshot with no cost cannot say
    // what was carried in, so none of the row's P&L is dated to an earlier
    // session.
    expect(effectiveSessionOpenBasis(100, 500, 40, null, true)).toEqual({ quantity: 0, avgPrice: 0 });
  });

  it('keeps a short basis negative', () => {
    expect(effectiveSessionOpenBasis(-100, 500, -40, 480, true)).toEqual({ quantity: -40, avgPrice: 480 });
  });
});

describe('combineSessionOpenBases — one pair standing in for two baselines', () => {
  /** What the combined pair claims, at a given mark. */
  const baseline = (b: { quantity: number; avgPrice: number }, mark: number) => (mark - b.avgPrice) * b.quantity;

  it('weights by quantity, not by row', () => {
    // 100 at 500 merging with 60 at 520. An unweighted (500+520)/2 = 510
    // would understate the baseline by 400 at a close of 530.
    const combined = combineSessionOpenBases({ quantity: 100, avgPrice: 500 }, { quantity: 60, avgPrice: 520 });
    expect(combined.quantity).toBe(160);
    expect(combined.avgPrice).toBeCloseTo(507.5, 10);
    expect(baseline(combined, 530)).toBeCloseTo(3600, 8);
  });

  it('is exact at EVERY mark, which is what lets one pair carry both', () => {
    // THE property the whole scheme rests on. The conversion cannot know
    // which mark the baseline will later be read against, so the pair has to
    // reproduce both baselines for all of them — it does, because the two
    // rows are one instrument and share one previous close.
    const a = { quantity: 100, avgPrice: 500 };
    const b = { quantity: 60, avgPrice: 520 };
    const combined = combineSessionOpenBases(a, b);
    for (const mark of [0, 1, 480, 507.5, 530, 545, 1_000_000]) {
      expect(baseline(combined, mark)).toBeCloseTo(baseline(a, mark) + baseline(b, mark), 6);
    }
  });

  it('keeps a short cost basis positive by weighting SIGNED quantities', () => {
    // -100 at 500 and -60 at 520: weighting by absolute size would give the
    // same average here, but the identity above needs the signs, and the
    // quantity must stay negative or the baseline changes direction.
    const combined = combineSessionOpenBases({ quantity: -100, avgPrice: 500 }, { quantity: -60, avgPrice: 520 });
    expect(combined.quantity).toBe(-160);
    expect(combined.avgPrice).toBeCloseTo(507.5, 10);
    expect(baseline(combined, 530)).toBeCloseTo(-3600, 8);
  });

  it('carries a lone basis across untouched when there is nothing to merge with', () => {
    expect(combineSessionOpenBases({ quantity: 100, avgPrice: 500 }, { quantity: 0, avgPrice: 0 })).toEqual({
      quantity: 100,
      avgPrice: 500,
    });
  });

  it('claims nothing when both rows opened the session flat', () => {
    expect(combineSessionOpenBases({ quantity: 0, avgPrice: 0 }, { quantity: 0, avgPrice: 0 })).toEqual({
      quantity: 0,
      avgPrice: 0,
    });
  });

  it('claims nothing — and loses a real figure — when the two bases are equal and opposite', () => {
    // The one case a (quantity, avgPrice) pair cannot represent: the true
    // baseline is 10 x (120 - 100) = 200, and a pair multiplied by a quantity
    // of zero can never produce it. Reachable only through a row that flipped
    // direction today converting into one that did not. Claiming 0 follows
    // the standing rule — contribute none of it rather than date an earlier
    // session's P&L to today — and is asserted so the limit is a decision
    // rather than a surprise.
    const combined = combineSessionOpenBases({ quantity: 10, avgPrice: 100 }, { quantity: -10, avgPrice: 120 });
    expect(combined).toEqual({ quantity: 0, avgPrice: 0 });
    expect(baseline(combined, 530)).toBe(0);
  });
});

/* ------------------------------------------------------------------ *
 * Wiring. The helpers above pass against the unfixed service, so     *
 * these drive the real PositionService.convert against a stub        *
 * Prisma that actually stores what it is told — a `create`/`update`  *
 * the DTO never reads back would only be testing the fixture.        *
 * ------------------------------------------------------------------ */

const INSTRUMENT = { id: 'i1', symbol: 'ACME', displayName: 'Acme Industries', type: 'EQUITY', lotSize: 1, strikePrice: null };

type Row = Record<string, any>;

/** A position row. 100 at 500 by default, stamped 40 at 480 — the stamp
 *  differs from the current state on purpose, so a basis read from the wrong
 *  one is a different number rather than the same one. */
function row(over: Row = {}): Row {
  return {
    id: 'src',
    userId: 'u1',
    instrumentId: 'i1',
    productType: 'MIS',
    quantity: 100,
    avgPrice: 500,
    realizedPnl: 0,
    marginUsed: 1000,
    settlesAt: null,
    closeReason: null,
    sessionOpenQty: 40,
    sessionOpenAvgPrice: 480,
    sessionOpenMarketPrice: 495,
    sessionAnchorAt: LAST_WEEK,
    ...over,
  };
}

type Price = { ltp: number; previousClose?: number | null };

function harness(opts: { rows: Row[]; prices: Price[] | 'unavailable'; instrumentMissing?: boolean }) {
  const rows = opts.rows.map((r) => ({ ...r }));
  const written = { creates: [] as Row[], updates: [] as { id: string; data: Row }[] };
  const findManyWheres: Row[] = [];
  let created = 0;

  const byWhere = (where: Row): Row | null => {
    if (where.id) return rows.find((r) => r.id === where.id) ?? null;
    const k = where.userId_instrumentId_productType;
    return rows.find((r) => r.userId === k.userId && r.instrumentId === k.instrumentId && r.productType === k.productType) ?? null;
  };
  const shaped = (r: Row | null, include?: Row) => (r == null ? null : include?.instrument ? { ...r, instrument: INSTRUMENT } : { ...r });
  const apply = (target: Row, data: Row) => {
    for (const [key, value] of Object.entries(data)) {
      const op = value && typeof value === 'object' && !(value instanceof Date) ? (value as Row) : null;
      if (op && 'increment' in op) target[key] = Number(target[key] ?? 0) + Number(op.increment);
      else if (op && 'decrement' in op) target[key] = Number(target[key] ?? 0) - Number(op.decrement);
      else target[key] = value;
    }
  };
  const matches = (r: Row, where: Row): boolean => {
    if (where.userId != null && r.userId !== where.userId) return false;
    if (where.quantity !== undefined) {
      if (typeof where.quantity === 'object' && where.quantity.not !== undefined) {
        if (r.quantity === where.quantity.not) return false;
      } else if (r.quantity !== where.quantity) return false;
    }
    if (where.closeReason !== undefined && r.closeReason !== where.closeReason) return false;
    if (where.sessionAnchorAt?.gte != null && !(r.sessionAnchorAt != null && r.sessionAnchorAt >= where.sessionAnchorAt.gte)) return false;
    return true;
  };

  const position = {
    findUnique: vi.fn(async (a: Row) => shaped(byWhere(a.where), a.include)),
    findUniqueOrThrow: vi.fn(async (a: Row) => {
      const found = byWhere(a.where);
      if (!found) throw new Error('position not found');
      return shaped(found, a.include);
    }),
    findMany: vi.fn(async (a: Row) => {
      findManyWheres.push(a.where);
      return rows.filter((r) => matches(r, a.where)).map((r) => shaped(r, a.include)!);
    }),
    create: vi.fn(async (a: Row) => {
      const fresh: Row = { id: `new${++created}`, settlesAt: null, closeReason: null, ...a.data };
      rows.push(fresh);
      written.creates.push(a.data);
      return shaped(fresh)!;
    }),
    update: vi.fn(async (a: Row) => {
      const found = byWhere(a.where);
      if (!found) throw new Error('position not found');
      apply(found, a.data);
      written.updates.push({ id: found.id, data: a.data });
      return shaped(found)!;
    }),
  };

  const prisma = {
    position,
    instrument: {
      findUniqueOrThrow: vi.fn(async () => {
        if (opts.instrumentMissing) throw new Error('instrument not found');
        return INSTRUMENT;
      }),
    },
    paperWallet: { findUnique: vi.fn(async () => ({ resetAt: null })), update: vi.fn(async () => ({})) },
    trade: { aggregate: vi.fn(async () => ({ _sum: { realizedPnl: 0 } })) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ position, paperWallet: prisma.paperWallet })),
  };

  let priceCall = 0;
  const getPrice = vi.fn(async () => {
    if (opts.prices === 'unavailable') throw new Error('bridge unavailable');
    return opts.prices[Math.min(priceCall++, opts.prices.length - 1)];
  });

  const service = new PositionService(
    prisma as never,
    { getPrice } as never,
    { settleUser: vi.fn(async () => undefined) } as never,
  );
  return { service, prisma, rows, written, findManyWheres, getPrice };
}

/** The figure Portfolio adds up: every mark-to-market contribution the
 *  position rows make to today, as `PortfolioService.summary` collects it. */
async function mtmTotal(service: PositionService): Promise<number> {
  const open = await service.list('u1');
  const changes = await service.todaysMarkToMarketChanges('u1', open);
  return Math.round(changes.reduce((a, c) => a + c, 0) * 100) / 100;
}

/** The snapshot `convert` wrote on the row the exposure landed on. */
function stampOf(written: { creates: Row[]; updates: { id: string; data: Row }[] }, id: string): Row {
  const update = written.updates.find((u) => u.id === id);
  return (update?.data ?? written.creates[0]) as Row;
}

/* ---- the four anchor combinations, merge path --------------------- *
 * Source MIS 100 @ 500, stamped 40 @ 480. Target NRML 60 @ 520,      *
 * stamped 25 @ 490. Yesterday's close 530, marked 545 — so the       *
 * merged 160 @ 507.5 carries 6,000 of unrealized P&L, and the only   *
 * question is how much of it is today's.                             *
 * ------------------------------------------------------------------ */

const SOURCE = row();
const TARGET = row({ id: 'tgt', productType: 'NRML', quantity: 60, avgPrice: 520, marginUsed: 600, sessionOpenQty: 25, sessionOpenAvgPrice: 490, sessionOpenMarketPrice: 505 });
const PRICE: Price = { ltp: 545, previousClose: 530 };

describe('PositionService.convert — the merged row carries BOTH session-open baselines', () => {
  async function convert(sourceAnchor: Date, targetAnchor: Date) {
    const h = harness({
      rows: [{ ...SOURCE, sessionAnchorAt: sourceAnchor }, { ...TARGET, sessionAnchorAt: targetAnchor }],
      prices: [PRICE],
    });
    const before = await mtmTotal(h.service);
    const dto = await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    return { ...h, before, dto, after: await mtmTotal(h.service) };
  }

  it('neither row traded today: the two rows\' own quantities and costs combine', async () => {
    // 100 @ 500 and 60 @ 520 against a 530 close — 3,000 + 600 carried in,
    // so 2,400 of the merged 6,000 is today's.
    const { dto, before, after, written } = await convert(LAST_WEEK, LAST_WEEK);
    expect(dto.unrealizedPnl).toBe(6000);
    expect(dto.mtmChangeToday).toBe(2400);
    expect(before).toBe(2400);
    expect(after).toBe(2400);

    const stamp = stampOf(written, 'tgt');
    expect(stamp.sessionOpenQty).toBe(160);
    expect(stamp.sessionOpenAvgPrice).toBeCloseTo(507.5, 10);
    expect(stamp.sessionOpenMarketPrice).toBe(530);
  });

  it('only the target traded today: its STAMP combines with the source\'s current state', async () => {
    // The target's snapshot (25 @ 490) is this session's; the source has not
    // traded, so its own 100 @ 500 is. 3,000 + 1,000 carried in → 2,000.
    const { dto, before, after, written } = await convert(LAST_WEEK, TODAY);
    expect(dto.mtmChangeToday).toBe(2000);
    expect(before).toBe(2000);
    expect(after).toBe(2000);

    const stamp = stampOf(written, 'tgt');
    expect(stamp.sessionOpenQty).toBe(125);
    expect(stamp.sessionOpenAvgPrice).toBeCloseTo(498, 10);
  });

  it('only the source traded today: its STAMP combines with the target\'s current state', async () => {
    // 40 @ 480 and 60 @ 520 → 2,000 + 600 carried in, so 3,400 is today's.
    const { dto, before, after, written } = await convert(TODAY, LAST_WEEK);
    expect(dto.mtmChangeToday).toBe(3400);
    expect(before).toBe(3400);
    expect(after).toBe(3400);

    const stamp = stampOf(written, 'tgt');
    expect(stamp.sessionOpenQty).toBe(100);
    expect(stamp.sessionOpenAvgPrice).toBeCloseTo(504, 10);
  });

  it('both rows traded today: both stamps combine', async () => {
    // 40 @ 480 and 25 @ 490 → 2,000 + 1,000 carried in, so 3,000 is today's.
    const { dto, before, after, written } = await convert(TODAY, TODAY);
    expect(dto.mtmChangeToday).toBe(3000);
    expect(before).toBe(3000);
    expect(after).toBe(3000);

    const stamp = stampOf(written, 'tgt');
    expect(stamp.sessionOpenQty).toBe(65);
    expect(stamp.sessionOpenAvgPrice).toBeCloseTo(31450 / 65, 10);
  });

  it('anchors the merged row to today, or the combined basis would be ignored', async () => {
    // `toDto` reads a stamp only when a fill touched the row today. Writing
    // the basis without moving the anchor would leave it unread, and the row
    // measured against its own post-merge quantity and cost instead.
    const { written } = await convert(TODAY, TODAY);
    const stamp = stampOf(written, 'tgt');
    expect(stamp.sessionAnchorAt).toBeInstanceOf(Date);
    expect(stamp.sessionAnchorAt.toDateString()).toBe(new Date().toDateString());
  });
});

describe('PositionService.convert — the create path', () => {
  it("carries the source's basis onto a target that did not exist", async () => {
    // What `sessionOpenQty: 0` used to claim here: the position opened the
    // session flat, so all 4,500 was today's. The 530 close says 3,000 of it
    // was carried in and only 1,500 is today's.
    const h = harness({ rows: [row()], prices: [PRICE] });
    const before = await mtmTotal(h.service);
    const dto = await h.service.convert('u1', 'i1', 'MIS', 'NRML');

    expect(dto.quantity).toBe(100);
    expect(dto.unrealizedPnl).toBe(4500);
    expect(dto.mtmChangeToday).toBe(1500);
    expect(before).toBe(1500);
    expect(await mtmTotal(h.service)).toBe(1500);

    expect(h.written.creates).toHaveLength(1);
    expect(h.written.creates[0].sessionOpenQty).toBe(100);
    expect(h.written.creates[0].sessionOpenAvgPrice).toBeCloseTo(500, 10);
    expect(h.written.creates[0].sessionOpenMarketPrice).toBe(530);
  });

  it("uses the source's STAMP when a fill touched it today", async () => {
    // 40 @ 480 carried in against the 530 close is 2,000 of the 4,500.
    const h = harness({ rows: [row({ sessionAnchorAt: TODAY })], prices: [PRICE] });
    const before = await mtmTotal(h.service);
    const dto = await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(dto.mtmChangeToday).toBe(2500);
    expect(before).toBe(2500);
    expect(h.written.creates[0].sessionOpenQty).toBe(40);
    expect(h.written.creates[0].sessionOpenAvgPrice).toBeCloseTo(480, 10);
  });
});

describe('PositionService.convert — the mark it measures against', () => {
  it("prefers yesterday's close over the current price", async () => {
    const h = harness({ rows: [row()], prices: [PRICE] });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(h.written.creates[0].sessionOpenMarketPrice).toBe(530);
  });

  it('falls back to the LTP, which makes the row contribute exactly 0', async () => {
    // The deliberate neutral fallback. With neither row traded today the
    // combined basis then equals the merged position's own unrealized P&L at
    // that mark, so nothing is claimed for today rather than all of it —
    // "we cannot say how much of this moved today, so we claim none of it".
    const h = harness({ rows: [{ ...SOURCE }, { ...TARGET }], prices: [{ ltp: 545, previousClose: null }] });
    const dto = await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    const stamp = stampOf(h.written, 'tgt');
    expect(stamp.sessionOpenQty).toBe(160);
    expect(stamp.sessionOpenMarketPrice).toBe(545);
    expect(dto.unrealizedPnl).toBe(6000);
    expect(dto.mtmChangeToday).toBe(0);
  });

  it('refuses a quote of 0 as a mark, and degrades instead', async () => {
    // The equity/index path passes `ltp` through from the quote with no
    // positivity test of its own, and `toDto` gets away with that because it
    // re-reads the feed every time. This does not: the mark it writes is the
    // row's session open for the rest of the day, and for good if a fill
    // flattens it. A mark of ₹0 would make the baseline `−openAvg · openQty`
    // and report the position's whole cost basis as a gain earned today.
    const h = harness({ rows: [row({ sessionAnchorAt: TODAY })], prices: [{ ltp: 0, previousClose: null }] });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(h.written.creates[0]).toMatchObject({ sessionOpenQty: 40, sessionOpenAvgPrice: 480, sessionOpenMarketPrice: 495 });
  });

  it('reads the mark BEFORE opening the transaction', async () => {
    // A bridge call inside a Postgres transaction holds a pooled connection
    // for as long as the bridge takes to answer.
    const h = harness({ rows: [row()], prices: [PRICE] });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(h.getPrice.mock.invocationCallOrder[0]).toBeLessThan(h.prisma.$transaction.mock.invocationCallOrder[0]);
  });

  it('keeps the close it captured even after the feed loses it', async () => {
    // The stamp earns its keep here: the conversion saw a 530 close, the
    // display call no longer has one, and the row still reports today's 2,400
    // instead of degrading to 0.
    const h = harness({
      rows: [{ ...SOURCE }, { ...TARGET }],
      prices: [{ ltp: 545, previousClose: 530 }, { ltp: 545, previousClose: null }],
    });
    const dto = await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(dto.mtmChangeToday).toBe(2400);
  });
});

describe('PositionService.convert — no price at all: degrade, never guess', () => {
  it("stamps the source's snapshot verbatim on the create path", async () => {
    // Correct whichever day the source's anchor is from: stamped today it is
    // the basis the source was itself using, and stamped earlier the stale
    // anchor sends `toDto` to the row's own quantity and cost — which on this
    // path are exactly the source's. Either way, strictly better than the
    // `sessionOpenQty: 0` it replaced.
    const h = harness({ rows: [row({ sessionAnchorAt: TODAY })], prices: 'unavailable' });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(h.written.creates[0]).toMatchObject({
      sessionOpenQty: 40,
      sessionOpenAvgPrice: 480,
      sessionOpenMarketPrice: 495,
      sessionAnchorAt: TODAY,
    });
  });

  it('carries a stale anchor across rather than inventing a fresh one', async () => {
    const h = harness({ rows: [row()], prices: 'unavailable' });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(h.written.creates[0].sessionAnchorAt).toBe(LAST_WEEK);
  });

  it("leaves the target's snapshot untouched on the merge path", async () => {
    // Status quo — the gap remains for this one case, which beats writing a
    // combined basis around a mark that had to be invented.
    const h = harness({ rows: [{ ...SOURCE }, { ...TARGET }], prices: 'unavailable' });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    const stamp = stampOf(h.written, 'tgt');
    expect(stamp).not.toHaveProperty('sessionOpenQty');
    expect(stamp).not.toHaveProperty('sessionOpenAvgPrice');
    expect(stamp).not.toHaveProperty('sessionOpenMarketPrice');
    expect(stamp).not.toHaveProperty('sessionAnchorAt');
    expect(h.rows.find((r) => r.id === 'tgt')).toMatchObject({ sessionOpenQty: 25, sessionOpenAvgPrice: 490, sessionAnchorAt: LAST_WEEK });
  });

  it('still converts, and still reports a missing instrument as a missing position', async () => {
    // A pricing failure must not change which exception `convert` throws.
    const h = harness({ rows: [row()], prices: [PRICE], instrumentMissing: true });
    await expect(h.service.convert('u1', 'i1', 'MIS', 'NRML')).resolves.toMatchObject({ quantity: 100 });
    await expect(h.service.convert('u1', 'i1', 'CNC', 'NRML')).rejects.toThrow(/No open position to convert/);
  });
});

describe('PositionService.convert — the row the exposure left', () => {
  it('is marked CONVERTED and holds no session-open quantity', async () => {
    // Its baseline is on the row it handed the exposure to. Leaving it here
    // would let a fill reopening this product type LATER TODAY subtract it a
    // second time — `executeFill` leaves a snapshot taken today alone, so the
    // stamp would survive the reopen.
    const h = harness({ rows: [{ ...SOURCE, sessionAnchorAt: TODAY }, { ...TARGET }], prices: [PRICE] });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    expect(h.rows.find((r) => r.id === 'src')).toMatchObject({ quantity: 0, marginUsed: 0, closeReason: 'CONVERTED', sessionOpenQty: 0 });
  });

  it('is never read by the removal term, which asks for FLATTENED only', async () => {
    // Structural, deliberately. Counting `CONVERTED` alongside `FLATTENED`
    // was the fix this suite's defect comment originally proposed, and it
    // double-subtracts: a stale-anchored target's baseline is recomputed from
    // its POST-merge quantity and has already absorbed the source's. With the
    // source's `sessionOpenQty` cleared the mistake is arithmetically inert,
    // so the `where` clause is what pins it — the same way
    // daily-pnl-wiring.spec.ts pins which rows that query may read.
    const h = harness({ rows: [{ ...SOURCE }, { ...TARGET }], prices: [PRICE] });
    await h.service.convert('u1', 'i1', 'MIS', 'NRML');
    await mtmTotal(h.service);
    const flattened = h.findManyWheres.find((w) => w.quantity === 0);
    expect(flattened).toMatchObject({ quantity: 0, closeReason: 'FLATTENED' });
    expect(h.rows.find((r) => r.id === 'src')!.closeReason).toBe('CONVERTED');
  });
});

describe('PositionService.convert — the refusal it already made', () => {
  it('still refuses an opposite-direction target, and writes nothing', async () => {
    const h = harness({
      rows: [row(), row({ id: 'tgt', productType: 'NRML', quantity: -60, avgPrice: 520 })],
      prices: [PRICE],
    });
    await expect(h.service.convert('u1', 'i1', 'MIS', 'NRML')).rejects.toThrow(/opposite-direction/);
    expect(h.written.updates).toHaveLength(0);
    expect(h.written.creates).toHaveLength(0);
  });

  it('still refuses a conversion to the same product type before reading anything', async () => {
    const h = harness({ rows: [row()], prices: [PRICE] });
    await expect(h.service.convert('u1', 'i1', 'MIS', 'MIS')).rejects.toThrow(/same/);
    expect(h.getPrice).not.toHaveBeenCalled();
  });
});
