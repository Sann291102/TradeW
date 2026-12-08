'use client';

import { useEffect, useMemo, useState } from 'react';
import type { DhanOptionChain } from '../dhanLiveFeed';
import { useDhanLiveFeed } from '../hooks/useDhanLiveFeed';
import { parseOptionSymbol, type PositionDto } from '../oms';
import { chainKey, legFor, subscribeChain } from './optionChainStore';
import { remarkPosition } from './remark';

/**
 * The premium for one held contract, or null.
 *
 * The expiry check is the part that is not obvious. The bridge VALIDATES a
 * requested expiry against the live list and rolls an expired or delisted one
 * forward, stamping what it actually served on `resolvedExpiry`. That is right
 * for a chart, which is showing whatever series is live — and wrong for a
 * position, which is a holding in one specific contract. Marking a 08 Dec
 * position against a 15 Dec chain would put a real number, from a real
 * contract, against the wrong one, and nothing on screen would look odd.
 */
export function premiumFor(
  chain: Parameters<typeof legFor>[0],
  expiryIso: string,
  strike: number,
  optionType: 'CE' | 'PE',
): number | null {
  if (!chain) return null;
  const served = chain.resolvedExpiry;
  if (served != null && served !== expiryIso) return null;
  return legFor(chain, strike, optionType)?.leg.ltp ?? null;
}

/**
 * Open positions, marked to the SAME live price the rest of the screen shows.
 *
 * `/sim/positions` remains the source of truth for the account; this only
 * re-prices what the server already returned, between its polls, from the two
 * feeds the UI is already subscribed to:
 *
 *   option contracts -> the shared `/optionchain` subscription, which is the
 *                       identical fetch the contract chart and the Option
 *                       Chain tab read (see optionChainStore)
 *   everything else  -> the `useDhanLiveFeed` SSE snapshot, which is what the
 *                       ticker, index cards and watchlist already render
 *
 * So a position row cannot show a different premium from the chart above it:
 * there is one fetch, and both read the number out of it.
 *
 * A symbol with no live price falls through `remarkPosition` untouched and
 * keeps the server's mark — never a blank and never a zero.
 */
export function useLiveMarks(positions: PositionDto[] | null, enabled = true): PositionDto[] | null {
  const { quotes, stocks, etfs, commodities } = useDhanLiveFeed();

  /**
   * The distinct `UNDERLYING|expiry` series these positions need, as one
   * sorted string.
   *
   * A string and not an array deliberately: react-query hands back a NEW
   * `positions` array on every poll even when nothing in it changed, so an
   * effect keyed on the array (or on anything derived from it by identity)
   * would tear down and rebuild every chain subscription on a 5s heartbeat —
   * which is exactly the restart-on-every-tick behaviour the shared store
   * exists to avoid.
   */
  const seriesKey = useMemo(() => {
    if (!positions || !enabled) return '';
    const keys: string[] = [];
    for (const p of positions) {
      const parsed = parseOptionSymbol(p.symbol);
      if (!parsed) continue;
      const key = chainKey(parsed.underlying, parsed.expiryIso);
      if (!keys.includes(key)) keys.push(key);
    }
    return keys.sort().join(',');
  }, [positions, enabled]);

  const [chains, setChains] = useState<Record<string, DhanOptionChain | null>>({});

  useEffect(() => {
    if (!seriesKey) {
      setChains((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const unsubscribes = seriesKey.split(',').map((key) => {
      const [symbol, expiryIso] = key.split('|');
      // A settled null clears this series, so a position falls back to the
      // server's own mark rather than being held at a price from minutes ago.
      return subscribeChain(symbol, expiryIso, (chain) =>
        setChains((prev) => (prev[key] === chain ? prev : { ...prev, [key]: chain })),
      );
    });
    return () => unsubscribes.forEach((off) => off());
  }, [seriesKey]);

  /** Every non-option live price the SSE snapshot carries, by symbol. */
  const spotLtp = useMemo(() => {
    const bySymbol = new Map<string, number>();
    for (const q of [...(quotes ?? []), ...(stocks ?? []), ...(etfs ?? []), ...(commodities ?? [])]) {
      if (q.ltp != null && q.ltp > 0) bySymbol.set(q.symbol.toUpperCase(), q.ltp);
    }
    return bySymbol;
  }, [quotes, stocks, etfs, commodities]);

  return useMemo(() => {
    if (!positions || !enabled) return positions;
    let changed = false;
    const marked = positions.map((p) => {
      const parsed = parseOptionSymbol(p.symbol);
      const ltp = parsed
        ? premiumFor(
            chains[chainKey(parsed.underlying, parsed.expiryIso)] ?? null,
            parsed.expiryIso,
            parsed.strike,
            parsed.optionType,
          )
        : (spotLtp.get(p.symbol.toUpperCase()) ?? null);
      const next = remarkPosition(p, ltp);
      if (next !== p) changed = true;
      return next;
    });
    // Hand back the ORIGINAL array when no row moved, so a tick that changed
    // nothing cannot re-render the blotter.
    return changed ? marked : positions;
  }, [positions, chains, spotLtp, enabled]);
}
