import { describe, expect, it } from 'vitest';
import { parseOptionSymbol, type PositionDto } from '../oms';
import { remarkPosition } from './remark';
import { premiumFor } from './useLiveMarks';

/**
 * The arithmetic behind the live position mark.
 *
 * Asserted rather than eyeballed because every failure mode here is a WRONG
 * NUMBER on a trading screen that looks exactly as plausible as the right one:
 * a short position whose loss renders as a profit, a P&L that moves while the
 * price does not, or a live row that snaps to a 100% loss because the feed
 * answered 0 for one tick.
 *
 * The reference case is the reported one — NIFTY 08 DEC 26050 CALL, 650 @
 * 99.65, which the blotter showed at -2,600.00 against a 95.65 mark while the
 * chart beside it read 93.75.
 */

function position(over: Partial<PositionDto> = {}): PositionDto {
  return {
    id: 'p1',
    instrumentId: 'i1',
    symbol: 'NIFTY:20261208:26050:CE',
    displayName: 'NIFTY 08 DEC 26050 CALL',
    productType: 'NRML',
    quantity: 650,
    avgPrice: 99.65,
    currentPrice: 95.65,
    unrealizedPnl: -2600,
    realizedPnl: 0,
    dailyPnl: -2600,
    mtmChangeToday: -2600,
    mtm: -2600,
    positionValue: 62172.5,
    marginUsed: 64772.5,
    positionStatus: 'OPEN',
    priceStatus: 'live',
    ...over,
  };
}

describe('remarkPosition', () => {
  it('re-prices a long option to the live premium the chart is showing', () => {
    const marked = remarkPosition(position(), 93.75);
    expect(marked.currentPrice).toBe(93.75);
    // (93.75 - 99.65) * 650
    expect(marked.unrealizedPnl).toBe(-3835);
    expect(marked.mtm).toBe(-3835);
    expect(marked.positionValue).toBe(60937.5);
  });

  it('shifts dailyPnl by the change in unrealized P&L, never recomputing it', () => {
    // dailyPnl carries today's realized P&L and the session-open snapshot,
    // neither of which the client holds. Only the delta is ours to apply.
    const marked = remarkPosition(position({ dailyPnl: -1200 }), 93.75);
    expect(marked.dailyPnl).toBe(-1200 + (-3835 - -2600));
    expect(marked.dailyPnl).toBe(-2435);
  });

  it('reads a short position the right way round', () => {
    const short = position({ quantity: -650, unrealizedPnl: 2600, dailyPnl: 2600 });
    const marked = remarkPosition(short, 93.75);
    // Premium falling is a GAIN when short.
    expect(marked.unrealizedPnl).toBe(3835);
    expect(marked.positionValue).toBe(60937.5);
  });

  it('leaves the row untouched when there is no live price', () => {
    const p = position();
    expect(remarkPosition(p, null)).toBe(p);
    expect(remarkPosition(p, undefined)).toBe(p);
    expect(remarkPosition(p, Number.NaN)).toBe(p);
  });

  it('refuses a zero or negative price instead of booking a total loss', () => {
    const p = position();
    // The feed emits 0 for an unpriced leg. Marking to it would render a live
    // position as -64,772.50 and is the exact failure this guard exists for.
    expect(remarkPosition(p, 0)).toBe(p);
    expect(remarkPosition(p, -5)).toBe(p);
  });

  it('returns the same object when the price has not moved', () => {
    const p = position();
    expect(remarkPosition(p, p.currentPrice)).toBe(p);
  });

  it('clears the STALE badge once a live tick arrives', () => {
    // priceStatus 'stale' means the SERVER could not price the row; a client
    // tick answers exactly that question.
    const stale = position({ priceStatus: 'stale', currentPrice: 99.65, unrealizedPnl: 0 });
    expect(remarkPosition(stale, 93.75).priceStatus).toBe('live');
    expect(remarkPosition(stale, 93.75).unrealizedPnl).toBe(-3835);
  });

  it('rounds to paise so a re-mark and a server poll of one price agree', () => {
    const marked = remarkPosition(position({ avgPrice: 100.333, quantity: 3 }), 101.777);
    expect(marked.unrealizedPnl).toBe(4.33);
  });
});

describe('parseOptionSymbol', () => {
  it('round-trips the canonical contract symbol the OMS stores', () => {
    expect(parseOptionSymbol('NIFTY:20261208:26050:CE')).toEqual({
      underlying: 'NIFTY',
      expiryIso: '2026-12-08',
      strike: 26050,
      optionType: 'CE',
    });
  });

  it('keeps underlyings that contain a hyphen or ampersand intact', () => {
    expect(parseOptionSymbol('BAJAJ-AUTO:20261231:9000:PE')?.underlying).toBe('BAJAJ-AUTO');
    expect(parseOptionSymbol('M&M:20261231:3000:CE')?.underlying).toBe('M&M');
  });

  it('rejects anything that is not a contract, so equities fall through', () => {
    // A position row only knows its symbol; this shape is the ONLY thing
    // separating a contract from a stock, so a loose parse would send
    // RELIANCE to the option chain and leave it unpriced.
    expect(parseOptionSymbol('RELIANCE')).toBeNull();
    expect(parseOptionSymbol('NIFTY')).toBeNull();
    expect(parseOptionSymbol('NIFTY:2026128:26050:CE')).toBeNull();
    expect(parseOptionSymbol('NIFTY:20261208:26050:XX')).toBeNull();
    expect(parseOptionSymbol('NIFTY:20261208:abc:CE')).toBeNull();
    expect(parseOptionSymbol('NIFTY:20261208:0:CE')).toBeNull();
    expect(parseOptionSymbol('NIFTY:20261208:26050')).toBeNull();
  });
});

describe('premiumFor', () => {
  const leg = {
    ltp: 93.75,
    previousClose: 100,
    oi: 1,
    previousOi: 1,
    volume: 1,
    previousVolume: 1,
    iv: 10,
    bid: 93.7,
    ask: 93.8,
    delta: null,
    theta: null,
    gamma: null,
    vega: null,
  };
  const chain = (over = {}) => ({
    spot: 26097.4,
    strikes: [{ strike: 26050, ce: leg, pe: { ...leg, ltp: 40 } }],
    ...over,
  });

  it('reads the held leg', () => {
    expect(premiumFor(chain(), '2026-12-08', 26050, 'CE')).toBe(93.75);
    expect(premiumFor(chain(), '2026-12-08', 26050, 'PE')).toBe(40);
  });

  it('refuses a chain the bridge rolled to another expiry', () => {
    // The bridge rolls an expired or delisted request forward and says so.
    // Right for a chart, wrong for a holding: marking a 08 Dec position
    // against the 15 Dec chain puts a real price from a real contract against
    // the wrong one, and nothing on screen would look odd.
    const rolled = chain({ resolvedExpiry: '2026-12-15', requestedExpiry: '2026-12-08', autoRolled: true });
    expect(premiumFor(rolled, '2026-12-08', 26050, 'CE')).toBeNull();
  });

  it('accepts a chain that resolved to the expiry asked for', () => {
    const same = chain({ resolvedExpiry: '2026-12-08', requestedExpiry: '2026-12-08', autoRolled: false });
    expect(premiumFor(same, '2026-12-08', 26050, 'CE')).toBe(93.75);
  });

  it('accepts a bridge too old to stamp the expiry it served', () => {
    expect(premiumFor(chain({ resolvedExpiry: undefined }), '2026-12-08', 26050, 'CE')).toBe(93.75);
  });

  it('is null for a strike the chain does not carry, and for no chain', () => {
    expect(premiumFor(chain(), '2026-12-08', 26100, 'CE')).toBeNull();
    expect(premiumFor(null, '2026-12-08', 26050, 'CE')).toBeNull();
  });
});
