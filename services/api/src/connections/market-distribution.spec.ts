import { describe, expect, it } from 'vitest';
import { QUOTE_FRESH_MS, venueFreshness, venueOf, type QuoteGroupRow } from './market-distribution';

// Thursday 2026-12-10, 11:00 IST: NSE/BSE/MCX open, crypto continuous.
const OPEN = new Date('2026-12-10T05:30:00.000Z');
// Same day 23:59 IST: equities closed, MCX closed (closes 23:30/23:55), crypto open.
const NIGHT = new Date('2026-12-10T18:29:00.000Z');

const row = (o: Partial<QuoteGroupRow>): QuoteGroupRow => ({
  exchange: 'NSE',
  exchangeSegment: 'NSE_EQ',
  source: 'dhan',
  instruments: 10,
  fresh: 10,
  newest: new Date(OPEN.getTime() - 5_000),
  ...o,
});

const pick = (rows: QuoteGroupRow[], venue: string, at = OPEN) => venueFreshness(rows, at).find((v) => v.venue === venue)!;

describe('venueOf', () => {
  it('uses the exchange when it names a venue, else the broker segment', () => {
    expect(venueOf('NSE', 'NSE_EQ')).toBe('NSE');
    expect(venueOf('BINANCE', null)).toBe('BINANCE');
    expect(venueOf('IDX', 'BSE_FNO')).toBe('BSE');
    expect(venueOf('NASDAQ', null)).toBe('OTHER');
  });
});

describe('venueFreshness', () => {
  it('is live only when every live instrument updated recently in an open session', () => {
    expect(pick([row({})], 'NSE')).toMatchObject({ verdict: 'live', sessionOpen: true, liveInstruments: 10, freshInstruments: 10, sources: ['dhan'] });
    expect(pick([row({ fresh: 4 })], 'NSE')).toMatchObject({ verdict: 'partial' });
  });

  it('calls an open session with only old quotes stale, with the age', () => {
    const v = pick([row({ fresh: 0, newest: new Date(OPEN.getTime() - 10 * 60_000) })], 'NSE');
    expect(v.verdict).toBe('stale');
    expect(v.reason).toContain('10 min');
  });

  it('never counts seeded simulated prices as live', () => {
    const v = pick([row({ source: 'simulated', fresh: 10 })], 'NSE');
    expect(v).toMatchObject({ verdict: 'no-live-quotes', liveInstruments: 0, simulatedInstruments: 10 });
  });

  it('does not judge freshness while a venue is closed', () => {
    const rows = [row({ fresh: 0, newest: new Date(NIGHT.getTime() - 8 * 3_600_000) })];
    expect(pick(rows, 'NSE', NIGHT)).toMatchObject({ verdict: 'closed', sessionOpen: false });
  });

  it('judges crypto against its own continuous session', () => {
    const rows = [row({ exchange: 'BINANCE', exchangeSegment: null, source: 'binance', fresh: 0, newest: new Date(NIGHT.getTime() - QUOTE_FRESH_MS - 1_000) })];
    expect(pick(rows, 'BINANCE', NIGHT)).toMatchObject({ verdict: 'stale', sessionOpen: true });
  });

  it('lists every venue even with no rows, and OTHER only when present', () => {
    const v = venueFreshness([], OPEN);
    expect(v.map((x) => x.venue)).toEqual(['NSE', 'BSE', 'MCX', 'BINANCE', 'FX']);
    expect(v.find((x) => x.venue === 'MCX')).toMatchObject({ verdict: 'no-live-quotes' });
    expect(venueFreshness([row({ exchange: 'NASDAQ', exchangeSegment: null })], OPEN).at(-1)).toMatchObject({ venue: 'OTHER', sessionOpen: null });
  });
});
