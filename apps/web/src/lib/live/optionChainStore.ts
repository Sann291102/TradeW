'use client';

import { fetchDhanOptionChain, type DhanOptionChain, type DhanOptionLeg } from '../dhanLiveFeed';

/**
 * ONE live option chain per underlying+expiry, shared by every reader.
 *
 * ── THE DEFECT THIS EXISTS TO END ─────────────────────────────────────────
 *
 * An open NIFTY option position showed one premium on the contract chart and a
 * different one, a second or two behind it, on the blotter row directly beside
 * it. Two numbers for the same contract on the same screen, and the P&L the
 * trader was acting on was the slower of the two.
 *
 * They disagreed because they came from two timers that were never in phase:
 *
 *   chart / Option Chain tab  -> bridge /optionchain, own 3s setInterval
 *   blotter position row      -> API /sim/positions, react-query's 5s poll
 *                                (the API re-reads /optionchain per position)
 *
 * Nothing was stale in the sense of "wrong"; both numbers had been true. They
 * were simply observed at different instants, up to five seconds apart, and
 * the row was always the older one.
 *
 * The fix is not a smaller number on either timer — two independent timers
 * drift however fast they run. It is one subscription per `UNDERLYING|expiry`,
 * fanned out to every listener, so the chart's premium and the position's mark
 * are not "kept in sync": they are literally the same value read from the same
 * fetch. See `useLiveMarks` for the position side and `useOptionQuote` for the
 * chart side.
 *
 * ── WHY 1s IS SAFE HERE, AND WHY IT IS NOT A RATE-LIMIT CHANGE ────────────
 *
 * Dhan's option-chain REST endpoint allows ~1 call / 3s, and that floor is
 * enforced inside the bridge (`OPTION_CHAIN_MIN_GAP_MS`, a process-wide FIFO
 * with a gap). Polling the BRIDGE faster does not poll Dhan faster.
 *
 * What polling the bridge faster does buy is real: the bridge subscribes the
 * strikes around spot on its websocket and overlays those live ticks onto
 * whatever chain body it serves — cache hit, fresh REST payload or last-good
 * fallback alike (`withLiveOptionPrices` in live-feed-server.ts). So `ltp` in
 * the response is the newest websocket tick, not a REST-cadence price, and a
 * cache hit is answered from memory with no upstream call at all. At a 3s poll
 * the client was discarding two thirds of a feed it was already paying for.
 *
 * OI, IV, volume and Greeks still move at the REST cadence; they are read from
 * the same payload and simply repeat between upstream refreshes.
 */

/** How often a subscribed chain is re-read from the bridge. */
export const CHAIN_POLL_MS = 1_000;

export type ChainListener = (chain: DhanOptionChain | null) => void;

interface Entry {
  symbol: string;
  expiryIso: string;
  listeners: Set<ChainListener>;
  /** Last chain that actually had strikes. Held through a failed poll. */
  chain: DhanOptionChain | null;
  timer: ReturnType<typeof setInterval> | null;
  /**
   * A poll is out. The bridge answers a cache hit instantly but can hold a
   * cache miss for its 3.1s upstream gap; without this guard a 1s timer would
   * stack three requests deep on one key and they would all land together.
   */
  inFlight: boolean;
}

const entries = new Map<string, Entry>();

/** Both halves uppercased/trimmed so the chart and the blotter cannot key the
 *  same series two ways and end up with two subscriptions after all. */
export function chainKey(symbol: string, expiryIso: string): string {
  return `${symbol.trim().toUpperCase()}|${expiryIso.trim()}`;
}

/** Strikes come back as floats; `23800` vs `23800.0` must not miss. */
const STRIKE_EPSILON = 0.001;

/** The one leg a caller cares about, or null when the chain has no such row. */
export function legFor(
  chain: DhanOptionChain | null,
  strike: number,
  optionType: 'CE' | 'PE',
): { leg: DhanOptionLeg; strike: number } | null {
  if (!chain) return null;
  const row = chain.strikes.find((s) => Math.abs(s.strike - strike) < STRIKE_EPSILON);
  const leg = optionType === 'CE' ? row?.ce : row?.pe;
  return leg && row ? { leg, strike: row.strike } : null;
}

async function poll(key: string): Promise<void> {
  const entry = entries.get(key);
  if (!entry || entry.inFlight) return;
  // A backgrounded terminal must not keep a timer's worth of requests going
  // for a screen nobody can see. The next visible tick recovers it.
  if (typeof document !== 'undefined' && document.hidden) return;

  entry.inFlight = true;
  let chain: DhanOptionChain | null = null;
  try {
    chain = await fetchDhanOptionChain(entry.symbol, entry.expiryIso);
  } catch {
    // fetchDhanOptionChain already swallows its own failures; this is belt and
    // braces so one bad poll can never kill the interval.
    chain = null;
  }

  const current = entries.get(key);
  if (!current) return;
  current.inFlight = false;
  // A null/empty answer is "the bridge could not say right now", not "this
  // contract has no price". Keep the last good chain and let the next tick
  // try again, exactly as the chain table has always done.
  if (!chain || chain.strikes.length === 0) return;
  current.chain = chain;
  current.listeners.forEach((l) => l(chain));
}

/**
 * Read one underlying+expiry's chain for as long as the returned function is
 * uncalled. The listener is invoked immediately with whatever is already held
 * (possibly null) and then on every poll that returns a chain.
 */
export function subscribeChain(symbol: string, expiryIso: string, listener: ChainListener): () => void {
  const key = chainKey(symbol, expiryIso);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      symbol: symbol.trim().toUpperCase(),
      expiryIso: expiryIso.trim(),
      listeners: new Set(),
      chain: null,
      timer: null,
      inFlight: false,
    };
    entries.set(key, entry);
  }
  entry.listeners.add(listener);

  // Whatever is already known, now — a second reader joining an established
  // subscription paints at once instead of waiting out a poll.
  listener(entry.chain);

  if (!entry.timer) {
    void poll(key);
    entry.timer = setInterval(() => void poll(key), CHAIN_POLL_MS);
  }

  return () => {
    const current = entries.get(key);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    // Last reader gone: stop the timer AND drop the entry, so a chain that is
    // re-opened minutes later cannot paint a price from the last session.
    if (current.timer) clearInterval(current.timer);
    entries.delete(key);
  };
}

/** Test seam — drops every subscription and timer. */
export function __resetChainStore(): void {
  entries.forEach((entry) => {
    if (entry.timer) clearInterval(entry.timer);
  });
  entries.clear();
}
