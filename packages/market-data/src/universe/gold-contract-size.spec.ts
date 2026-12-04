/**
 * What `lotSize` MEANS on the MCX gold contracts.
 *
 * This suite exists because the comment above those specs was wrong for
 * months, and wrong in the direction that makes a contract sound affordable:
 * it called `lotSize: 100` "grams" and GOLDM "(10 g)". GOLD is 1 kg and GOLDM
 * is 100 g. `lotSize` counts QUOTE UNITS — tenths of a tola, in effect — not
 * grams, because MCX quotes gold per 10 g.
 *
 * The numbers were right while the prose was wrong, which is the dangerous
 * combination: nothing failed, and anyone reading the file to choose a
 * contract was misled by a factor of ten. A unit error here does not throw —
 * it sizes a position a hundred times too large or refuses one that was
 * affordable, and `markets/market-isolation.spec.ts` already records that
 * zero lots reads exactly like an agent that found no setup.
 *
 * So these assertions are on the RELATIONSHIPS between the three contracts,
 * not on absolute prices. A future editor who "corrects" `lotSize` to a gram
 * count breaks them.
 */
import { describe, expect, it } from 'vitest';
import { tradableSpec, TRADABLE_SPECS } from './market-spec';

/** MCX trading unit, in grams, per the exchange's contract specifications. */
const TRADING_UNIT_GRAMS = { GOLD: 1000, GOLDM: 100, GOLDTEN: 10 } as const;
/** Gold is quoted per 10 g on all three. */
const QUOTE_UNIT_GRAMS = 10;

describe('MCX gold contract sizes', () => {
  it.each(['GOLD', 'GOLDM', 'GOLDTEN'] as const)('%s exists and is an MCX gold future', (symbol) => {
    const spec = tradableSpec(symbol);
    expect(spec, `${symbol} is missing from TRADABLE_SPECS`).not.toBeNull();
    expect(spec!.venue).toBe('MCX');
    expect(spec!.market).toBe('GOLD');
    // Every gold contract here trades the instrument itself. If one ever
    // became 'long-option', ContractSelectorService would start reading an
    // option chain for it and `direct()` would stop being the path.
    expect(spec!.executionStyle).toBe('futures');
  });

  it.each(['GOLD', 'GOLDM', 'GOLDTEN'] as const)('%s lotSize counts 10g quote units, not grams', (symbol) => {
    const spec = tradableSpec(symbol)!;
    expect(spec.lotSize).toBe(TRADING_UNIT_GRAMS[symbol] / QUOTE_UNIT_GRAMS);
  });

  it('orders the three contracts by cost, GOLDTEN cheapest', () => {
    const lot = (s: string) => tradableSpec(s)!.lotSize!;
    // The entire reason GOLDTEN was added: cost per lot is `price x lotSize`,
    // so these ratios ARE the ratios of what a wallet must find.
    expect(lot('GOLD')).toBe(100 * lot('GOLDTEN'));
    expect(lot('GOLDM')).toBe(10 * lot('GOLDTEN'));
    expect(lot('GOLDTEN')).toBeLessThan(lot('GOLDM'));
    expect(lot('GOLDM')).toBeLessThan(lot('GOLD'));
  });

  it('keeps every gold lotSize a positive integer', () => {
    // `autonomous-sizing.ts` refuses a non-integer lot size outright
    // (`invalid-lot-size`), because MCX trades whole lots. There is no 0.01
    // lot on an Indian exchange — that is an MT4/CFD micro-lot convention —
    // so a fractional value here would be unreachable, not merely unusual.
    for (const symbol of ['GOLD', 'GOLDM', 'GOLDTEN'] as const) {
      const { lotSize } = tradableSpec(symbol)!;
      expect(Number.isInteger(lotSize), `${symbol} lotSize ${lotSize} is not an integer`).toBe(true);
      expect(lotSize!).toBeGreaterThan(0);
    }
  });

  it('marks no gold contract tradeable unless the bridge can resolve it', () => {
    // The rule this file states for GOLDM and GOLDTEN: a spec is only
    // `tradeable` once it is in `COMMODITY_UNDERLYINGS` in
    // services/market-data/scripts/live-feed-server.ts, because a missing feed
    // and a quiet market are indistinguishable from the agent's side.
    //
    // Asserted as an exact set rather than "GOLDTEN is false": flipping one
    // true without adding it to the bridge is precisely the mistake, and a
    // per-symbol assertion would have to be remembered for the next contract.
    const goldTradeable = TRADABLE_SPECS.filter((s) => s.market === 'GOLD' && s.tradeable).map((s) => s.symbol);
    expect(goldTradeable).toEqual(['GOLD']);
  });

  it('never claims fractional quantity on a whole-lot venue', () => {
    for (const symbol of ['GOLD', 'GOLDM', 'GOLDTEN'] as const) {
      expect(tradableSpec(symbol)!.fractionalQuantity).toBe(false);
    }
  });
});
