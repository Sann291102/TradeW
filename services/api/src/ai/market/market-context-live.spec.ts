/**
 * The AI chat's prices (Phase 1, 2026-12-11).
 *
 * Before: the assistant read only Postgres `Quote`, whose writer is not part of
 * `start:all`. On the development database the newest row was 2026-09-04, and
 * because its source was `dhan` the answer was labelled LIVE. Now:
 *   - live last prices come from the same bridge the OMS fills against;
 *   - when the bridge is down the stored row is used but flagged STALE, with a
 *     disclosure the model must give, and `live` is false.
 */
import { describe, expect, it, vi } from 'vitest';
import type { QuoteDto } from '../../market-data/market-data.service';
import { MarketContextService } from './market-context.service';

const NOW = new Date('2026-12-11T05:00:00Z'); // 10:30 IST, a Friday: market open
const SEPT = new Date('2026-09-04T04:49:55Z'); // the dev DB's newest Quote row

const row = (symbol: string, ltp: number, updatedAt = SEPT): QuoteDto => ({
  instrumentId: `id-${symbol}`,
  symbol,
  displayName: symbol,
  ltp,
  change: 10,
  changePct: 0.04,
  open: ltp - 5,
  high: ltp + 5,
  low: ltp - 9,
  close: ltp - 10,
  bid: ltp,
  ask: ltp,
  volume: 1,
  marketStatus: 'open',
  updatedAt,
  source: 'dhan',
});

function build(live: 'up' | 'down' | 'absent') {
  const prisma = { instrument: { findMany: vi.fn(async () => []) } };
  const marketData = {
    quotesBySymbols: vi.fn(async (s: string[]) => s.map((x) => row(x, 24_000))),
    indices: vi.fn(async () => [row('NIFTY', 24_000), row('BANKNIFTY', 51_000)]),
  };
  const livePrices = {
    liveQuotes: vi.fn(async (symbols: string[]) => {
      if (live === 'down') throw new Error('live-feed bridge /quotes returned 502');
      return symbols
        .filter((s) => s === 'NIFTY' || s === 'BANKNIFTY')
        .map((s) => ({
          symbol: s,
          ltp: s === 'NIFTY' ? 25_910.5 : 58_420,
          bid: 0,
          ask: 0,
          marketOpen: true,
          previousClose: s === 'NIFTY' ? 25_800 : null,
          updatedAt: new Date(NOW.getTime() - 2_000),
        }));
    }),
  };
  const svc = new MarketContextService(prisma as never, marketData as never, live === 'absent' ? undefined : (livePrices as never));
  return { svc, livePrices };
}

describe('AI chat prices', () => {
  it('uses the live bridge price, not the September row, and is live', async () => {
    const { svc } = build('up');
    const ev = await svc.gather('what is NIFTY doing', NOW);
    const nifty = ev.quotes.find((q) => q.symbol === 'NIFTY')!;
    expect(nifty.ltp).toBe(25_910.5);
    expect(nifty.change).toBe(110.5);
    expect(nifty.ltpOnly).toBe(true);
    expect(ev.provenance.live).toBe(true);
    expect(ev.provenance.stale).toBe(false);
    expect(ev.provenance.caveat).toBeUndefined();
  });

  it('reports no change rather than a fake one when the feed cannot vouch for a close', async () => {
    const { svc } = build('up');
    const ev = await svc.gather('how is bank nifty', NOW);
    const bn = ev.quotes.find((q) => q.symbol === 'BANKNIFTY')!;
    expect(bn.ltp).toBe(58_420);
    expect(bn.change).toBe(0);
  });

  it('keeps the session OHLC out of the prompt for a live-only figure', async () => {
    const { svc } = build('up');
    const block = MarketContextService.toPromptBlock(await svc.gather('NIFTY', NOW));
    expect(block).toMatch(/NIFTY \(NIFTY\): last 25910\.5.*session OHLC\/volume not available/);
    expect(block).not.toMatch(/NIFTY \(NIFTY\): last 25910\.5.*open 23995/);
  });

  it('falls back to the stored row when the bridge is down, flagged stale and NOT live', async () => {
    const { svc } = build('down');
    const ev = await svc.gather('what is NIFTY doing', NOW);
    expect(ev.quotes[0].ltp).toBe(24_000);
    expect(ev.provenance.stale).toBe(true);
    expect(ev.provenance.live).toBe(false);
    expect(ev.provenance.caveat).toMatch(/NOT current prices/);
    const block = MarketContextService.toPromptBlock(ev);
    expect(block).toMatch(/REQUIRED DISCLOSURE: .*2026-09-04/);
    expect(block).toMatch(/stale=true/);
  });

  it('works without the live source wired at all (stored rows, flagged)', async () => {
    const { svc } = build('absent');
    const ev = await svc.gather('NIFTY', NOW);
    expect(ev.provenance.stale).toBe(true);
  });
});
