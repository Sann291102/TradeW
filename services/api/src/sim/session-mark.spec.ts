import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accountDailyPnl,
  anchoredSessionOpenUnrealized,
  carriedSessionOpenUnrealized,
  markToMarketChangeToday,
} from './daily-pnl';
import { MarketPriceService, sessionOpenMarkOf } from './market-price.service';
import { OrderService } from './order.service';
import { PositionService } from './position.service';
import { istDayKey } from './ist-time.util';

/**
 * The session-open MARK: what "Today's P&L" measures today's move against.
 *
 * ## The defect
 *
 * `executeFill` stamped `sessionOpenMarketPrice: fillPrice` — the price of
 * the first fill of the day, which is not a session-open price. For a
 * position carried in from an earlier day and closed by a single fill today,
 * the baseline then cancelled that fill's realized P&L exactly, so Portfolio
 * showed ₹0.00 for a trade the order book showed in full. The two screens
 * disagreed about one fill.
 *
 * And a row NO fill touched today was measured against a snapshot from
 * whatever day it last traded, so an untouched carried-in position reported
 * days of movement as today's.
 *
 * ## The fix
 *
 * Yesterday's close, from the same feed that marks the position — the
 * exchange's own `previousClose`, which is what Indian brokers compute a
 * day's P&L against and what `HoldingsService.dayChange` already uses. Not a
 * 09:15 stamp: the API being down at the open would leave every row wrong
 * for the rest of the day, and a mark taken at 09:15 would also drop the
 * overnight gap out of every day's figure, so the days would stop summing to
 * lifetime P&L.
 *
 * Where no close can be had, every fallback is chosen to make the row
 * contribute exactly 0 to today — "we cannot say how much of this moved
 * today, so we claim none of it", the same rule `HoldingsService` follows.
 * Those cases are asserted here too: a conservative 0 is the behaviour being
 * preserved, not an accident.
 */

const TODAY = new Date();
const LAST_WEEK = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

describe('sessionOpenMarkOf — only a close that belongs to today', () => {
  it("takes the exchange's previous close while the quote is from today's session", () => {
    expect(sessionOpenMarkOf('2026-12-09', 530, '2026-12-09')).toBe(530);
  });

  it('refuses a close from a quote that has not ticked today', () => {
    // THE case this guard exists for. `mergeObservation` rolls a session only
    // when a VALID price arrives in a later trading day, so before today's
    // first tick — pre-open, a weekend, a holiday, a dead socket — `ltp` is
    // still the last session's close and `previousClose` is the close BEFORE
    // that. Measuring against it would report the last session's whole move
    // as today's, next to a realized figure of 0.
    expect(sessionOpenMarkOf('2026-12-08', 530, '2026-12-09')).toBeNull();
  });

  it('refuses a cold-start quote that has never seen a session', () => {
    expect(sessionOpenMarkOf(null, 530, '2026-12-09')).toBeNull();
  });

  it('treats a missing or zero close as absent, never as a price', () => {
    // The bridge builds an option leg's close as `previous_close_price ?? 0`,
    // so 0 is its absent value and must not become a mark of ₹0.
    expect(sessionOpenMarkOf('2026-12-09', null, '2026-12-09')).toBeNull();
    expect(sessionOpenMarkOf('2026-12-09', 0, '2026-12-09')).toBeNull();
  });
});

describe('anchoredSessionOpenUnrealized — a row a fill touched today', () => {
  it("measures from yesterday's close, not from the first fill's price", () => {
    // 100 carried in at an average of 500; yesterday's close 530; the first
    // fill today happened at 540 and stamped itself as the mark.
    expect(anchoredSessionOpenUnrealized(500, 540, 100, 530)).toBe(3000);
  });

  it('falls back to the stamped fill price when the feed had no close', () => {
    // Neutral by construction: the baseline then cancels that fill's realized
    // P&L rather than dating earlier sessions' P&L to today.
    expect(anchoredSessionOpenUnrealized(500, 540, 100, null)).toBe(4000);
  });

  it('is 0 for a position opened today, whatever the close was', () => {
    // Nothing was carried in, so every rupee of its P&L is today's.
    expect(anchoredSessionOpenUnrealized(500, 500, 0, 530)).toBe(0);
  });

  it('carries the right sign for a short carried in overnight', () => {
    // 50 short at 500, yesterday's close 480: a 1,000 gain carried in.
    expect(anchoredSessionOpenUnrealized(500, 470, -50, 480)).toBe(1000);
  });
});

describe('carriedSessionOpenUnrealized — a row no fill touched today', () => {
  it("ignores the stale snapshot and measures from yesterday's close", () => {
    // 100 at an average of 500, now 545, yesterday's close 530. Today's move
    // is 1,500 — whatever day the stamp on the row came from.
    const openUnrealized = carriedSessionOpenUnrealized(500, 100, 545, 530);
    expect(openUnrealized).toBe(3000);
    expect(markToMarketChangeToday(round((545 - 500) * 100), openUnrealized)).toBe(1500);
  });

  it('contributes exactly 0 when no close can be had', () => {
    // Not "report the multi-day move": with nothing to compare against, the
    // honest answer is that today's share is unknown, so none is claimed.
    const openUnrealized = carriedSessionOpenUnrealized(500, 100, 545, null);
    expect(markToMarketChangeToday(round((545 - 500) * 100), openUnrealized)).toBe(0);
  });

  it('carries the right sign for a short held through the close', () => {
    // 50 short at 500, yesterday's close 480, now 470: today's move is +500.
    const openUnrealized = carriedSessionOpenUnrealized(500, -50, 470, 480);
    expect(markToMarketChangeToday(round((470 - 500) * -50), openUnrealized)).toBe(500);
  });
});

describe("the case the two screens disagreed about, end to end", () => {
  it("reports only today's move when today's only fill closes a carried-in position", () => {
    // 100 bought at 500 last week, yesterday's close 530, all 100 sold today
    // at 540 in the session's first fill. The order book shows 4,000
    // realized; 3,000 of it was earned before today, so Today's P&L is
    // 1,000 — and 1,000 is 100 x (540 - 530), today's move.
    const realizedToday = 4000;
    const flattened = markToMarketChangeToday(0, anchoredSessionOpenUnrealized(500, 540, 100, 530));
    expect(accountDailyPnl(realizedToday, [flattened])).toBe(1000);
  });

  it('still reads 0.00 for that fill when the feed had no close — unchanged, not a regression', () => {
    const flattened = markToMarketChangeToday(0, anchoredSessionOpenUnrealized(500, 540, 100, null));
    expect(accountDailyPnl(4000, [flattened])).toBe(0);
  });
});

/** Mirrors PositionService's own rounding of unrealized P&L. */
function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/* ------------------------------------------------------------------ *
 * Wiring. The arithmetic above passes against the unfixed services,  *
 * so these drive the real ones.                                      *
 * ------------------------------------------------------------------ */

function positionService(row: Record<string, unknown>, price: { ltp: number; previousClose?: number | null }) {
  const prisma = {
    paperWallet: { findUnique: vi.fn(async () => ({ resetAt: null })) },
    position: { findMany: vi.fn(async () => [row]) },
    trade: { aggregate: vi.fn(async () => ({ _sum: { realizedPnl: 0 } })) },
  };
  const settlement = { settleUser: vi.fn(async () => undefined) };
  const marketPrice = { getPrice: vi.fn(async () => price) };
  return new PositionService(prisma as never, marketPrice as never, settlement as never);
}

/** 100 at an average of 500, marked 545 — 4,500 of lifetime unrealized P&L. */
function carriedRow(sessionAnchorAt: Date | null, stampedMark: number | null) {
  return {
    id: 'p1',
    userId: 'u1',
    instrumentId: 'i1',
    productType: 'NRML',
    quantity: 100,
    avgPrice: 500,
    realizedPnl: 0,
    marginUsed: 0,
    sessionOpenQty: 100,
    sessionOpenAvgPrice: 500,
    sessionOpenMarketPrice: stampedMark,
    sessionAnchorAt,
    instrument: { symbol: 'ACME', displayName: 'Acme', type: 'EQUITY' },
  };
}

describe('PositionService.list — which baseline each row gets', () => {
  it("re-marks a row no fill touched today against yesterday's close", async () => {
    // The stamp says 505, from whatever day this position last traded.
    // Reading it would call 4,000 of the 4,500 today's. The close says 530,
    // so today's move is 1,500.
    const [dto] = await positionService(carriedRow(LAST_WEEK, 505), { ltp: 545, previousClose: 530 }).list('u1');
    expect(dto.unrealizedPnl).toBe(4500);
    expect(dto.mtmChangeToday).toBe(1500);
  });

  it("ignores a stale snapshot whose quantity and cost are no longer the row's", async () => {
    // The shape the real world actually produces: this position was added to
    // on Monday, so Monday's fill stamped the 50 @ 480 it held BEFORE that
    // fill, and nothing has traded since. Today it holds 100 @ 500. The stamp
    // describes a position that no longer exists, and only the row's own
    // quantity and cost against yesterday's close give today's 1,500.
    const row = { ...carriedRow(LAST_WEEK, 505), sessionOpenQty: 50, sessionOpenAvgPrice: 480 };
    const [dto] = await positionService(row, { ltp: 545, previousClose: 530 }).list('u1');
    expect(dto.mtmChangeToday).toBe(1500);
  });

  it('claims nothing for that row when the feed gives no close', async () => {
    const [dto] = await positionService(carriedRow(LAST_WEEK, 505), { ltp: 545, previousClose: null }).list('u1');
    expect(dto.mtmChangeToday).toBe(0);
  });

  it('also claims nothing when the row was never anchored at all', async () => {
    const [dto] = await positionService(carriedRow(null, null), { ltp: 545, previousClose: null }).list('u1');
    expect(dto.mtmChangeToday).toBe(0);
  });

  it("prefers today's close over the fill price stamped on a row traded today", async () => {
    // Anchored today, so the snapshot's quantity and cost are used — but its
    // mark was a fill price, and the real close is better.
    const [dto] = await positionService(carriedRow(TODAY, 540), { ltp: 545, previousClose: 530 }).list('u1');
    expect(dto.mtmChangeToday).toBe(1500);
  });

  it('keeps the stamped mark for a row traded today when there is no close', async () => {
    const [dto] = await positionService(carriedRow(TODAY, 540), { ltp: 545, previousClose: null }).list('u1');
    expect(dto.mtmChangeToday).toBe(500);
  });
});

describe('OrderService.executeFill — what it stamps as the session open', () => {
  function harness(existing: Record<string, unknown> | null) {
    const captured: { update?: Record<string, unknown> } = {};
    const tx = {
      trade: { create: vi.fn(async () => ({ id: 't1' })), update: vi.fn(async () => ({})) },
      position: {
        findUnique: vi.fn(async () => existing),
        create: vi.fn(async (a: { data: Record<string, unknown> }) => ({ id: 'p1', ...a.data })),
        update: vi.fn(async (a: { data: Record<string, unknown> }) => {
          captured.update = a.data;
          return { id: 'p1' };
        }),
      },
      paperWallet: { update: vi.fn(async () => ({})) },
      order: { update: vi.fn(async () => ({ id: 'o1' })) },
    };
    const discipline = { applyRealizedPnl: vi.fn(async () => undefined) };
    const service = new OrderService({} as never, {} as never, discipline as never);
    const order = { id: 'o1', userId: 'u1', side: 'SELL', productType: 'NRML', quantity: 100, marginBlocked: 0 };
    const instrument = { id: 'i1', symbol: 'ACME', type: 'EQUITY' };
    return { captured, tx, service, order, instrument };
  }

  /** 100 at 500, last traded a week ago — its anchor is stale, so this fill
   *  is the first of a new session and takes the snapshot. */
  const carriedIn = { id: 'p1', quantity: 100, avgPrice: 500, realizedPnl: 0, marginUsed: 0, settlesAt: null, sessionAnchorAt: LAST_WEEK };

  it("stamps yesterday's close when the caller's quote carried one", async () => {
    const h = harness(carriedIn);
    await h.service.executeFill(h.tx as never, h.order as never, h.instrument as never, 540, 100, 540, 530);
    expect(h.captured.update?.sessionOpenMarketPrice).toBe(530);
    // The quantity and cost from BEFORE this fill — what the position was
    // actually holding when the session began.
    expect(h.captured.update?.sessionOpenQty).toBe(100);
    expect(h.captured.update?.sessionOpenAvgPrice).toBe(500);
  });

  it('falls back to the fill price when it has no close — the square-off path', async () => {
    const h = harness(carriedIn);
    await h.service.executeFill(h.tx as never, h.order as never, h.instrument as never, 540, 100, 540);
    expect(h.captured.update?.sessionOpenMarketPrice).toBe(540);
  });

  it('leaves a snapshot already taken today alone', async () => {
    // A second fill in the same session must not move the baseline: what the
    // position held at the open does not change because it traded again.
    const h = harness({ ...carriedIn, sessionAnchorAt: TODAY });
    await h.service.executeFill(h.tx as never, h.order as never, h.instrument as never, 540, 100, 540, 530);
    expect(h.captured.update).not.toHaveProperty('sessionOpenMarketPrice');
    expect(h.captured.update).not.toHaveProperty('sessionAnchorAt');
  });
});

/* ------------------------------------------------------------------ *
 * The bridge boundary. Everything above would still pass if the      *
 * close never left MarketPriceService, or never reached executeFill  *
 * from a caller — a field-name mismatch with the bridge would just   *
 * degrade silently to the old behaviour, with nothing to flag it.    *
 * So these drive the real service against bridge-shaped bodies.      *
 * ------------------------------------------------------------------ */

describe('MarketPriceService — the close crosses the bridge boundary', () => {
  const TODAY_KEY = istDayKey(new Date());
  const YESTERDAY_KEY = istDayKey(new Date(Date.now() - 24 * 60 * 60 * 1000));

  /** Stubs `fetch` with bodies keyed by path. Throws on anything unstubbed,
   *  so no test can reach a real bridge. */
  function bridge(bodies: Record<string, unknown>) {
    return vi.fn(async (url: unknown) => {
      const path = new URL(String(url)).pathname;
      if (!(path in bodies)) throw new Error(`unstubbed bridge path ${path}`);
      return { ok: true, json: async () => bodies[path] } as never;
    });
  }

  function quotesBody(quote: Record<string, unknown>, bucket = 'stocks') {
    return { marketOpen: true, indices: [], stocks: [], etfs: [], commodities: [], [bucket]: [quote] };
  }

  const EQUITY = { id: 'i1', symbol: 'ACME', type: 'EQUITY' };
  const OPTION = {
    id: 'o1',
    symbol: 'NIFTY:20261231:24000:CE',
    type: 'OPTION',
    underlying: 'NIFTY',
    expiryDate: new Date('2026-12-31T00:00:00Z'),
    strikePrice: 24000,
    optionType: 'CE',
  };

  function service(bodies: Record<string, unknown>) {
    vi.stubGlobal('fetch', bridge(bodies));
    // A fresh instance per test: the snapshot is cached for 2s per service.
    return new MarketPriceService({} as never);
  }

  afterEach(() => vi.unstubAllGlobals());

  it("carries an equity's previous close through to LivePrice", async () => {
    const svc = service({
      '/quotes': quotesBody({
        symbol: 'ACME',
        ltp: 545,
        bid: 544,
        ask: 546,
        marketStatus: 'open',
        previousClose: 530,
        session: TODAY_KEY,
      }),
    });
    const price = await svc.getPrice(EQUITY as never);
    expect(price.ltp).toBe(545);
    expect(price.previousClose).toBe(530);
  });

  it('drops it when the quote has not ticked today', async () => {
    const svc = service({
      '/quotes': quotesBody({
        symbol: 'ACME',
        ltp: 545,
        bid: 544,
        ask: 546,
        marketStatus: 'closed',
        previousClose: 530,
        session: YESTERDAY_KEY,
      }),
    });
    await expect(svc.getPrice(EQUITY as never)).resolves.toMatchObject({ previousClose: null });
  });

  it("carries an option leg's previous close through, gated on the underlying's session", async () => {
    const svc = service({
      '/quotes': quotesBody({ symbol: 'NIFTY', ltp: 24100, bid: 0, ask: 0, marketStatus: 'open', previousClose: 24000, session: TODAY_KEY }, 'indices'),
      '/optionchain': { spot: 24100, strikes: [{ strike: 24000, ce: { ltp: 50, bid: 49, ask: 51, previousClose: 42.5 }, pe: null }] },
    });
    const price = await svc.getPrice(OPTION as never);
    expect(price.ltp).toBe(50);
    expect(price.previousClose).toBe(42.5);
  });

  it("drops an option's close over a weekend, when the underlying's session is not today", async () => {
    // `withLiveOptionPrices` keeps serving the last premium the websocket
    // streamed, so the leg looks live while the close is two sessions old.
    const svc = service({
      '/quotes': quotesBody({ symbol: 'NIFTY', ltp: 24100, bid: 0, ask: 0, marketStatus: 'closed', previousClose: 24000, session: YESTERDAY_KEY }, 'indices'),
      '/optionchain': { spot: 24100, strikes: [{ strike: 24000, ce: { ltp: 50, bid: 49, ask: 51, previousClose: 42.5 }, pe: null }] },
    });
    await expect(svc.getPrice(OPTION as never)).resolves.toMatchObject({ previousClose: null });
  });

  it("treats the bridge's absent close of 0 as absent", async () => {
    const svc = service({
      '/quotes': quotesBody({ symbol: 'NIFTY', ltp: 24100, bid: 0, ask: 0, marketStatus: 'open', previousClose: 24000, session: TODAY_KEY }, 'indices'),
      '/optionchain': { spot: 24100, strikes: [{ strike: 24000, ce: { ltp: 50, bid: 49, ask: 51, previousClose: 0 }, pe: null }] },
    });
    await expect(svc.getPrice(OPTION as never)).resolves.toMatchObject({ previousClose: null });
  });
});

describe('every fill path hands the close to executeFill', () => {
  /**
   * Structural, like the module-boundary assertion in `setup-scanner.spec.ts`,
   * and for the same reason: driving `placeOrder` end to end would need a
   * wallet, a discipline plan and a margin check stubbed to assert one
   * argument, and the argument is what matters. Dropping it is otherwise
   * invisible — the stamp just reverts to the fill price and every other test
   * here still passes.
   */
  const occurrences = (src: string, needle: string) => src.split(needle).length - 1;
  const read = (f: string) => readFileSync(join(__dirname, f), 'utf8');

  it('placeOrder passes the quote it filled against', () => {
    expect(occurrences(read('order.service.ts'), 'price.previousClose')).toBeGreaterThanOrEqual(1);
  });

  it('the matching engine passes it on both resting-fill paths', () => {
    // SL_M at market, and a resting LIMIT the price has reached. Miss either
    // and resting orders stamp a fill price while MARKET orders stamp a close.
    expect(occurrences(read('matching-engine.service.ts'), 'price.previousClose')).toBe(2);
  });

  it('and executeFill prefers it over the fill price when stamping', () => {
    expect(read('order.service.ts')).toContain('sessionOpenMarketPrice: sessionOpenMark ?? fillPrice');
  });
});
