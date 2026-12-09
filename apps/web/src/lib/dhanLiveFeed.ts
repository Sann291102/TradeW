const DHAN_LIVE_URL = process.env.NEXT_PUBLIC_DHAN_LIVE_URL || '/feed';

/**
 * Client for the standalone Dhan live-feed bridge
 * (services/market-data/scripts/live-feed-server.ts) — a read-only, no-DB,
 * no-auth server that wraps the real `DhanMarketFeed` client so the dashboard
 * can show genuine broker ticks without Postgres or a login. Separate from
 * `marketData.ts`, which talks to services/api's DB-backed, auth-gated,
 * simulated-engine routes.
 */

/**
 * Where a quote's price came from. `live` is a trade printed in the session the
 * quote names; the other two are a carried-forward LAST VALID price, which is
 * what every instrument shows once the market shuts.
 */
export type DhanPriceSource = 'live' | 'previous-close' | 'last-session-bar';

export interface DhanLiveQuote {
  instrumentId: string;
  symbol: string;
  displayName: string;
  /**
   * The last valid price, of any age — NEVER a placeholder zero.
   *
   * `null` means, and only means, that no valid price has ever been observed
   * for this instrument. Render it as "—" (see `fmtPrice`). Coalescing it to 0
   * recreates the defect this contract was changed to end: with the market
   * closed, the dashboard's index cards read "0.00", which is not a missing
   * price but a false statement about the market.
   */
  ltp: number | null;
  previousClose: number | null;
  /** Null — not 0 — when it cannot be computed. A market that did not move and
   *  a move that is unknown must not look the same. */
  change: number | null;
  changePct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  bid: number | null;
  ask: number | null;
  volume: number | null;
  /** Provenance of `ltp`. Null when `ltp` is null. */
  priceSource: DhanPriceSource | null;
  /** IST trading day (YYYY-MM-DD) `ltp` was observed in. */
  session: string | null;
  marketStatus: 'open' | 'closed';
  updatedAt: string | null;
  source: 'dhan';
}

export interface DhanLiveSnapshot {
  marketOpen: boolean;
  indices: DhanLiveQuote[];
  stocks: DhanLiveQuote[];
  etfs: DhanLiveQuote[];
  commodities: DhanLiveQuote[];
  /**
   * The NSE sectoral indices (NIFTY IT, FMCG, PHARMA, AUTO, METAL, REALTY,
   * MEDIA, PSU BANK, plus Nifty Bank, which is both a headline index and the
   * Banking sector).
   *
   * OPTIONAL, and it must stay optional. A bridge built before 2026-12-09
   * does not send this key, and the owner's bridge is whatever build is
   * running until it is restarted — so a consumer that assumes an array here
   * would crash the page against a perfectly healthy older bridge rather than
   * showing one widget as unavailable.
   *
   * Kept apart from `indices` on purpose: that array is "the headline index
   * strip" to a dozen surfaces, and in services/api it prices orders.
   */
  sectors?: DhanLiveQuote[];
}

export async function fetchDhanQuotes(): Promise<DhanLiveSnapshot> {
  const res = await fetch(`${DHAN_LIVE_URL}/quotes`);
  if (!res.ok) throw new Error(`dhan live-feed bridge returned ${res.status}`);
  return res.json();
}

/** One real OHLC candle from Dhan's Historical Data API (timestamp in ms). */
export interface DhanCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * Real historical candles for the TradingView (lightweight-charts) charts,
 * from the bridge's `/candles` route (which proxies Dhan's charged, cached
 * Historical Data REST API).
 *
 * Two failure shapes, deliberately kept apart so the chart can name the right
 * one (see `CandlesUnavailableReason`):
 *  - THROWS when the bridge or Dhan itself faulted ('api-unreachable').
 *  - Returns [] when the answer was good but empty — a symbol the bridge does
 *    not cover, or one Dhan holds no bars for ('no-history').
 * Neither path ever yields a fabricated series.
 */
export async function fetchDhanCandles(symbol: string, interval: string, days: number): Promise<DhanCandle[]> {
  const url = `${DHAN_LIVE_URL}/candles?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&days=${days}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`market-data bridge returned ${res.status}`);
  const data = (await res.json()) as { candles?: DhanCandle[]; source?: string; error?: string };
  if (data.source === 'dhan') return Array.isArray(data.candles) ? data.candles : [];
  if (data.source === 'none') return [];
  throw new Error(data.error ?? `market-data bridge reported source '${data.source ?? 'unknown'}'`);
}

/**
 * REAL OHLC for one option contract, from the bridge's `/candles/option` route
 * (Dhan's historical API addressed by the contract's own securityId, resolved
 * out of the scrip master).
 *
 * This replaces the Black-Scholes-derived stand-in the contract chart used to
 * draw. That series could only approximate the shape, and once its scale anchor
 * drifted from the live premium it rendered a visible cliff at the final bar.
 *
 * Same two-shape contract as `fetchDhanCandles`: THROWS when the bridge or Dhan
 * faulted, returns [] when the contract simply has no bars. The caller needs
 * the difference to say "no traded history" versus "the data API declined" —
 * they are not the same message to a trader watching an illiquid strike.
 */
export async function fetchDhanOptionCandles(
  symbol: string,
  expiryIso: string,
  strike: number,
  optionType: 'CE' | 'PE',
  interval: string,
  days: number,
  /**
   * The securityId the caller believes this contract has, VERIFIED by the
   * bridge rather than trusted. Supplying it turns "the chart and the engine
   * are on the same contract" from an assumption into a checked fact: on a
   * mismatch the bridge fails the request instead of serving another
   * contract's bars under this label. Omitted, resolution is unchanged.
   */
  securityId?: string | null,
): Promise<DhanCandle[]> {
  const url =
    `${DHAN_LIVE_URL}/candles/option?symbol=${encodeURIComponent(symbol)}` +
    `&expiry=${encodeURIComponent(expiryIso)}&strike=${strike}&type=${optionType}` +
    `&interval=${encodeURIComponent(interval)}&days=${days}` +
    (securityId ? `&securityId=${encodeURIComponent(securityId)}` : '');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`market-data bridge returned ${res.status}`);
  const data = (await res.json()) as { candles?: DhanCandle[]; source?: string; error?: string };
  if (data.source === 'dhan') return Array.isArray(data.candles) ? data.candles : [];
  // 'none' — unresolvable contract or a malformed request. Nothing to draw,
  // but nothing faulted upstream either.
  if (data.source === 'none') return [];
  throw new Error(data.error ?? `market-data bridge reported source '${data.source ?? 'unknown'}'`);
}

/** One option leg (CE or PE) from Dhan's real Option Chain API. */
export interface DhanOptionLeg {
  ltp: number;
  previousClose: number;
  oi: number;
  previousOi: number;
  volume: number;
  previousVolume: number;
  iv: number;
  bid: number;
  ask: number;
  delta: number | null;
  theta: number | null;
  gamma: number | null;
  vega: number | null;
}

export interface DhanOptionStrike {
  strike: number;
  ce: DhanOptionLeg | null;
  pe: DhanOptionLeg | null;
}

export interface DhanOptionChain {
  spot: number | null;
  strikes: DhanOptionStrike[];
  /**
   * The expiry the bridge ACTUALLY served, which may not be the one asked for.
   *
   * The bridge validates every requested expiry against the live list and rolls
   * an expired or delisted one forward (see `resolveRequestedExpiry` in
   * live-feed-server.ts). Carrying its answer back means the client displays the
   * series it received rather than the one it requested — the specific failure
   * in the 2026-08-19 report, where a panel named "18 Aug" in a message about
   * data that could only ever have been about some other series.
   *
   * Optional because a bridge older than this change omits it; consumers fall
   * back to the requested expiry, which is what they used before.
   */
  resolvedExpiry?: string | null;
  /** What the client asked for, echoed. Present alongside `resolvedExpiry`. */
  requestedExpiry?: string | null;
  /** True when `resolvedExpiry` differs from `requestedExpiry`. */
  autoRolled?: boolean;
}

/**
 * Raised when the expiry list could not be READ, as distinct from an instrument
 * that genuinely has no options market.
 *
 * ── WHY A THROW AND NOT AN EMPTY ARRAY ────────────────────────────────────
 *
 * `fetchDhanExpiryList` used to `return []` for every failure — a non-2xx, a
 * network error, a named upstream fault in the body. `[]` is also the correct
 * answer for an ETF or a commodity, so the two became one value, and every
 * consumer that had to describe the situation to a user described the wrong one.
 *
 * The user-visible result, captured on 2026-08-17 while the bridge's Dhan
 * credential was being refused:
 *
 *   "NIFTY has no live option chain, so this watch will follow the underlying
 *    itself. Indices like NIFTY, BANKNIFTY, FINNIFTY and SENSEX have one."
 *
 * The message contradicts itself in consecutive clauses, which is what this
 * class of bug looks like from the outside: the UI had no way to say "I could
 * not find out", so it said the only other thing it knew how to say.
 */
export class ExpiryListUnreadableError extends Error {
  constructor(
    readonly reason: string,
    /** True when only an operator can fix it — e.g. a renewed Dhan credential. */
    readonly needsOperator: boolean,
  ) {
    super(reason);
    this.name = 'ExpiryListUnreadableError';
  }
}

/**
 * Real expiry dates (ISO `YYYY-MM-DD`) for an underlying's option chain, from
 * the bridge's `/optionchain/expirylist` route (proxying Dhan's Option Chain
 * API, server-side rate-limited — see live-feed-server.ts).
 *
 * Returns [] ONLY for symbols with genuinely no options market (ETFs,
 * commodities). Throws `ExpiryListUnreadableError` when the list could not be
 * read, so a caller can tell the two apart. See that class for why.
 */
export async function fetchDhanExpiryList(symbol: string): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(`${DHAN_LIVE_URL}/optionchain/expirylist?symbol=${encodeURIComponent(symbol)}`);
  } catch (err) {
    throw new ExpiryListUnreadableError(
      `The market-data bridge could not be reached (${err instanceof Error ? err.message : String(err)}).`,
      false,
    );
  }
  if (!res.ok) {
    throw new ExpiryListUnreadableError(`The market-data bridge answered HTTP ${res.status}.`, false);
  }
  const data = (await res.json().catch(() => null)) as
    | { expiries?: string[]; error?: string; fault?: string; needsOperator?: boolean }
    | null;
  if (!data) throw new ExpiryListUnreadableError('The market-data bridge returned an unreadable response.', false);
  // The bridge names its upstream faults now (see `describeFault` in
  // live-feed-server.ts). A named fault is never "this symbol has no options".
  if (data.fault || data.error) {
    throw new ExpiryListUnreadableError(
      data.fault === 'auth'
        ? 'The market-data feed’s broker credential was refused, so the option chain could not be read.'
        : data.fault === 'rate-limit'
          ? 'The option-chain feed is rate limited right now, so the chain could not be read.'
          : `The option chain could not be read (${data.error ?? data.fault}).`,
      data.needsOperator === true,
    );
  }
  if (!Array.isArray(data.expiries)) {
    throw new ExpiryListUnreadableError('The market-data bridge returned no expiry list.', false);
  }
  return data.expiries;
}

/**
 * Whether `symbol` has a live options market at all — the same
 * `/optionchain/expirylist` call as `fetchDhanExpiryList`, but distinguishing
 * "confirmed no options" (`false`) from "couldn't determine right now"
 * (`null`, e.g. bridge unreachable). That distinction matters to callers
 * that cache the result: a confirmed no is safe to cache indefinitely for
 * the session, an unknown is not (retry later instead of caching a false
 * negative). See useHasOptionChain, which is the actual consumer.
 */
export async function fetchDhanHasOptionChain(symbol: string): Promise<boolean | null> {
  try {
    const res = await fetch(`${DHAN_LIVE_URL}/optionchain/expirylist?symbol=${encodeURIComponent(symbol)}`);
    if (!res.ok) {
      console.error(`fetchDhanHasOptionChain(${symbol}): bridge returned ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { expiries?: string[]; error?: string };
    if (data.error) {
      console.error(`fetchDhanHasOptionChain(${symbol}): ${data.error}`);
      return null;
    }
    return Array.isArray(data.expiries) && data.expiries.length > 0;
  } catch (err) {
    console.error(`fetchDhanHasOptionChain(${symbol}): unreachable`, err);
    return null;
  }
}

/**
 * Real option chain (spot + every strike's CE/PE — OI, volume, LTP, IV, real
 * Greeks) for an underlying + expiry, from the bridge's `/optionchain`
 * route. Returns null on any failure/empty result; the caller reports that as
 * 'unavailable' rather than falling back to a fabricated chain.
 */
export async function fetchDhanOptionChain(symbol: string, expiryIso: string): Promise<DhanOptionChain | null> {
  try {
    const res = await fetch(`${DHAN_LIVE_URL}/optionchain?symbol=${encodeURIComponent(symbol)}&expiry=${encodeURIComponent(expiryIso)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as DhanOptionChain & { error?: string };
    if (data.error || !Array.isArray(data.strikes) || data.strikes.length === 0) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * One listed option contract's identity, from the bridge's `/instrument/option`
 * route — the same `optionContractIndex` (built from Dhan's scrip master) that
 * the bridge itself uses to subscribe a leg on the websocket and to address it
 * on the historical API.
 *
 * Mirrors `OptionInstrument` in `lib/sentinel/watchState.ts`.
 */
export interface DhanOptionInstrument {
  securityId: string;
  exchangeSegment: string;
  dhanInstrument: string;
  tradingSymbol: string;
  displayName: string;
  underlying: string;
  expiry: string;
  strike: number;
  optionType: 'CE' | 'PE';
  lotSize: number | null;
  tickSize: number | null;
}

/**
 * Resolve (underlying, expiry, strike, side) to the contract that actually
 * trades — securityId, exchange segment, instrument class, lot and tick.
 *
 * ── WHY THIS IS THE EXISTING PATH AND NOT A NEW ONE ────────────────────────
 *
 * `/instrument/option` has existed on the bridge since the paper-execution work
 * and is already on the web origin's proxy allowlist (`feed-proxy-routes.mjs`).
 * `services/api`'s `resolveOptionInstrument` resolves contracts for the OMS
 * through the very same route. The Sentinel workspace was the only surface
 * addressing option contracts WITHOUT it, re-deriving each one from a strike
 * number at four separate call sites. This closes that gap by reusing the
 * resolver rather than adding a fifth derivation.
 *
 * Returns null for a contract the scrip master does not list, and null on any
 * transport fault. The caller must treat null as "cannot address this leg" and
 * refuse to start a watch on it — never as "use the strike number instead",
 * which is the state this replaced.
 */
export async function fetchDhanOptionInstrument(
  symbol: string,
  expiryIso: string,
  strike: number,
  optionType: 'CE' | 'PE',
): Promise<DhanOptionInstrument | null> {
  const url =
    `${DHAN_LIVE_URL}/instrument/option?symbol=${encodeURIComponent(symbol)}` +
    `&expiry=${encodeURIComponent(expiryIso)}&strike=${strike}&type=${optionType}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = (await res.json()) as { instrument?: DhanOptionInstrument | null; error?: string };
    const instrument = data.instrument;
    if (!instrument || !instrument.securityId) return null;
    /**
     * Trust the request, verify the response.
     *
     * The bridge resolves an expiry with a ±1 day tolerance (a scrip-master
     * Date vs. a plain ISO day can differ by a timezone), so its echo of
     * `expiry` may legitimately differ from what was asked. `strike` and
     * `optionType` may not: a response naming a different side or a different
     * strike is a resolution fault, and accepting it would put a PE token in a
     * CE slot — the one outcome the pair selector exists to prevent.
     */
    if (instrument.strike !== strike || instrument.optionType !== optionType) return null;
    return { ...instrument, expiry: expiryIso, underlying: symbol };
  } catch {
    return null;
  }
}
