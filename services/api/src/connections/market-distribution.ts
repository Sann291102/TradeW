import { MARKET_VENUES, isVenueOpen, venueForExchangeSegment, type MarketVenue } from '@tradew/market-data';

/**
 * Stored-quote freshness per venue: did live prices reach the database the
 * quotes API and holdings read? (The OMS prices from the bridge directly.)
 *
 * Pure: the service feeds it grouped rows and a clock.
 */

/** A quote older than this, during its venue's session, is not live. */
export const QUOTE_FRESH_MS = 120_000;

export interface QuoteGroupRow {
  exchange: string;
  exchangeSegment: string | null;
  source: string;
  instruments: number;
  fresh: number;
  newest: Date | null;
}

export type VenueFeedVerdict = 'live' | 'partial' | 'stale' | 'no-live-quotes' | 'closed';

export interface VenueFreshness {
  venue: MarketVenue | 'OTHER';
  sessionOpen: boolean | null;
  liveInstruments: number;
  freshInstruments: number;
  simulatedInstruments: number;
  newestLiveAt: string | null;
  newestLiveAgeMs: number | null;
  sources: string[];
  verdict: VenueFeedVerdict;
  reason: string;
}

/** Which venue an instrument trades on: its exchange when that names a venue, else its broker segment. */
export function venueOf(exchange: string, segment: string | null): MarketVenue | 'OTHER' {
  const ex = exchange.toUpperCase();
  if ((MARKET_VENUES as readonly string[]).includes(ex)) return ex as MarketVenue;
  if (segment) return venueForExchangeSegment(segment);
  return 'OTHER';
}

export function venueFreshness(rows: QuoteGroupRow[], now: Date): VenueFreshness[] {
  const by = new Map<MarketVenue | 'OTHER', QuoteGroupRow[]>();
  for (const r of rows) {
    const v = venueOf(r.exchange, r.exchangeSegment);
    by.set(v, [...(by.get(v) ?? []), r]);
  }
  const out: VenueFreshness[] = [];
  for (const venue of [...MARKET_VENUES, 'OTHER'] as const) {
    const group = by.get(venue) ?? [];
    if (venue === 'OTHER' && group.length === 0) continue;
    const live = group.filter((r) => r.source !== 'simulated');
    const liveInstruments = live.reduce((n, r) => n + r.instruments, 0);
    const freshInstruments = live.reduce((n, r) => n + r.fresh, 0);
    const simulatedInstruments = group.filter((r) => r.source === 'simulated').reduce((n, r) => n + r.instruments, 0);
    const newest = live.reduce<Date | null>((m, r) => (r.newest && (!m || r.newest > m) ? r.newest : m), null);
    const ageMs = newest ? now.getTime() - newest.getTime() : null;
    const sessionOpen = venue === 'OTHER' ? null : isVenueOpen(venue, now);

    let verdict: VenueFeedVerdict;
    let reason: string;
    if (sessionOpen === false) {
      verdict = 'closed';
      reason = newest ? `Session closed; last live quote ${fmtAge(ageMs!)} ago.` : 'Session closed; no live quote stored.';
    } else if (liveInstruments === 0) {
      verdict = 'no-live-quotes';
      reason = simulatedInstruments
        ? `Session open but only simulated (seed) prices are stored for ${simulatedInstruments} instrument(s); is the market-data ingestor running?`
        : 'Session open and no quote is stored for this venue; is the market-data ingestor running?';
    } else if (freshInstruments === 0) {
      verdict = 'stale';
      reason = `Session open; newest live quote is ${fmtAge(ageMs!)} old (fresh means under ${QUOTE_FRESH_MS / 1000} s).`;
    } else if (freshInstruments < liveInstruments) {
      verdict = 'partial';
      reason = `${freshInstruments} of ${liveInstruments} instrument(s) updated in the last ${QUOTE_FRESH_MS / 1000} s.`;
    } else {
      verdict = 'live';
      reason = `All ${liveInstruments} instrument(s) updated in the last ${QUOTE_FRESH_MS / 1000} s.`;
    }
    out.push({
      venue,
      sessionOpen,
      liveInstruments,
      freshInstruments,
      simulatedInstruments,
      newestLiveAt: newest ? newest.toISOString() : null,
      newestLiveAgeMs: ageMs,
      sources: [...new Set(live.map((r) => r.source))].sort(),
      verdict,
      reason,
    });
  }
  return out;
}

function fmtAge(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m} min`;
  return `${Math.round(m / 60)} h`;
}
