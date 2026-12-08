'use client';

import { useEffect, useState } from 'react';
import { legFor, subscribeChain } from '../live/optionChainStore';

/** The real, live values for ONE option leg (a single strike + CE/PE), taken
 *  straight from Dhan's option chain — the same numbers the Option Chain table
 *  renders. */
export interface OptionQuote {
  strike: number;
  optionType: 'CE' | 'PE';
  ltp: number;
  previousClose: number;
  changePct: number;
  iv: number;
  oi: number;
  volume: number;
  bid: number;
  ask: number;
  /** Underlying spot from the same chain response, so the caller never mixes a
   *  chain LTP with a spot from a different source/instant. */
  spot: number | null;
}

export type OptionQuoteStatus = 'loading' | 'live' | 'unavailable';

/**
 * The REAL live quote for one option contract.
 *
 * This exists because the contract chart used to display a Black-Scholes
 * *theoretical* premium derived from the underlying, which does not match the
 * price the Option Chain (and the broker) actually shows for that strike — e.g.
 * NIFTY 23800 CE quoted at 160.75 in the chain while the chart showed ~220.
 * Every consumer that displays an option's price must source it from here so
 * one strike never shows two different numbers in the same app.
 *
 * Returns status 'unavailable' (not a fabricated number) when there is no live
 * chain for this underlying/expiry — the caller decides what to fall back to
 * and must label it as derived.
 */
export function useOptionQuote(
  underlyingSymbol: string | undefined,
  /** Real ISO `YYYY-MM-DD` expiry. Without it there is no chain to query, so
   *  the hook reports 'unavailable' rather than guessing an expiry. */
  expiryIso: string | undefined,
  strike: number | undefined,
  optionType: 'CE' | 'PE' | undefined,
): { quote: OptionQuote | null; status: OptionQuoteStatus } {
  const [quote, setQuote] = useState<OptionQuote | null>(null);
  const [status, setStatus] = useState<OptionQuoteStatus>('loading');

  useEffect(() => {
    if (!underlyingSymbol || !expiryIso || strike == null || !optionType) {
      setQuote(null);
      setStatus('unavailable');
      return;
    }

    setStatus('loading');
    /**
     * Drop the previous contract's quote before subscribing to this one.
     *
     * Distinct from the `!hit` branch below, which deliberately KEEPS the last
     * value when a row momentarily vanishes from the chain for the SAME
     * contract. Here the contract itself changed, and holding the old number
     * leaks one strike's price into another's panel: `SentinelLiveCharts` feeds
     * this LTP to `sanitizeOptionCandles`, which rescales the whole series
     * against it, so a stale quote does not merely mislabel the last price — it
     * silently re-prices every bar of the new contract's chart.
     */
    setQuote(null);

    return subscribeChain(underlyingSymbol, expiryIso, (chain, settled) => {
      if (!chain) {
        // Null before any poll has answered is "nothing yet"; null after one
        // is the bridge saying there is no chain. Only the second is
        // 'unavailable' — reporting the first as one would make a slow first
        // read indistinguishable from a dead feed, and leaving the second on
        // 'loading' is a spinner that never resolves.
        if (settled) setStatus('unavailable');
        return;
      }
      const hit = legFor(chain, strike, optionType);
      if (!hit) {
        // Keep whatever we last had rather than blanking the price mid-session;
        // status tells the caller the number is no longer confirmed live.
        setStatus('unavailable');
        return;
      }
      const { leg } = hit;
      setQuote({
        strike: hit.strike,
        optionType,
        ltp: leg.ltp,
        previousClose: leg.previousClose,
        changePct: leg.previousClose ? ((leg.ltp - leg.previousClose) / leg.previousClose) * 100 : 0,
        iv: leg.iv,
        oi: leg.oi,
        volume: leg.volume,
        bid: leg.bid,
        ask: leg.ask,
        spot: chain.spot ?? null,
      });
      setStatus('live');
    });
  }, [underlyingSymbol, expiryIso, strike, optionType]);

  return { quote, status };
}
