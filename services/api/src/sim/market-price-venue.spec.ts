/**
 * `feedFreshness(venue)` answers for the instrument's own venue.
 *
 * An MCX contract (GOLD) after 15:30 IST used to be judged on NSE index ticks
 * that had stopped and on the bridge's NSE-wide session flag, and was refused
 * as stale while MCX was still trading. Called with no venue, the answer is
 * unchanged — every existing caller keeps its behaviour.
 */
import { describe, expect, it } from 'vitest';
import { MarketPriceService } from './market-price.service';

// 2026-12-14 (Mon) 18:00 IST: NSE closed, MCX open (09:00-23:30 IST).
const EVENING = new Date('2026-12-14T12:30:00.000Z');
// 2026-12-14 (Mon) 23:45 IST: MCX closed too.
const LATE = new Date('2026-12-14T18:15:00.000Z');

function serviceWith(snapshot: unknown): MarketPriceService {
  const svc = new MarketPriceService({} as never);
  (svc as unknown as { getSnapshot: () => Promise<unknown> }).getSnapshot = async () => snapshot;
  return svc;
}

const snapshot = {
  marketOpen: false, // the bridge's NSE-wide flag after 15:30
  indices: [{ symbol: 'NIFTY', updatedAt: '2026-12-14T10:00:00.000Z' }], // 15:30 IST, the last NSE tick
  stocks: [],
  etfs: [],
  commodities: [{ symbol: 'GOLD', updatedAt: '2026-12-14T12:29:59.000Z' }], // one second ago
};

describe('feedFreshness by venue', () => {
  it('unchanged with no venue: NSE index ticks and the bridge flag', async () => {
    const f = await serviceWith(snapshot).feedFreshness(undefined, EVENING);
    expect(f.marketOpen).toBe(false);
    expect(f.quotedAt?.toISOString()).toBe('2026-12-14T10:00:00.000Z');
    expect(f.instruments).toBe(1);
  });

  it('MCX in the evening: open on MCX hours, fresh on the commodity tick', async () => {
    const f = await serviceWith(snapshot).feedFreshness('MCX', EVENING);
    expect(f.marketOpen).toBe(true);
    expect(f.quotedAt?.toISOString()).toBe('2026-12-14T12:29:59.000Z');
  });

  it('MCX after 23:30 IST: closed', async () => {
    const f = await serviceWith(snapshot).feedFreshness('MCX', LATE);
    expect(f.marketOpen).toBe(false);
  });

  it('an unreachable bridge is still "unknown age, closed" for MCX', async () => {
    const svc = new MarketPriceService({} as never);
    (svc as unknown as { getSnapshot: () => Promise<unknown> }).getSnapshot = async () => {
      throw new Error('ECONNREFUSED');
    };
    const f = await svc.feedFreshness('MCX', EVENING);
    expect(f).toEqual({ quotedAt: null, marketOpen: false, instruments: 0 });
  });
});
