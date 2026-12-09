import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketPriceService } from './market-price.service';
import { istDayKey } from './ist-time.util';

/**
 * WHICH SERIES a paper fill was priced from.
 *
 * ## The defect
 *
 * The bridge's `/optionchain` does not promise the expiry it was asked for.
 * When the request names a series that has expired or is not listed it serves
 * the earliest live one instead, and reports the substitution
 * (`resolvedExpiry`, `autoRolled`). `MarketPriceService.getOptionPrice` never
 * read either field, so the morning after an expiry a resting order on the
 * dead series was priced against NEXT week's chain: the same strike is listed
 * there at a different premium, the strike lookup found it, and the fill went
 * through at it. The position then carried a price its own contract never
 * traded at.
 *
 * Nothing about that failure was visible. The chain was healthy, the strike
 * was present, the premium was real — it just belonged to a different
 * contract. No log, no flag, no rejected order: only a fill at a price that
 * could not be reconciled with the expired contract's own last print.
 *
 * ## Why these tests drive the real service
 *
 * The check is three lines, and every way of getting it wrong is a way of
 * passing a narrower test. Reading `autoRolled` instead of comparing the
 * expiries passes any test that sets both. Placing the check after the strike
 * lookup passes every test whose rolled chain happens to omit the strike —
 * which is the case that was never the bug. Comparing against the request
 * echoed back by the bridge rather than against the contract's own expiry
 * passes everything, and checks nothing.
 *
 * So these run `getPrice` against bridge-shaped bodies, with the fault and
 * empty-chain branches asserted alongside: the series check sits in front of
 * them, and the quickest way to break a message a trader reads is to shadow
 * it with a new branch.
 */
describe('MarketPriceService — a premium may only come from the contract’s own series', () => {
  const TODAY_KEY = istDayKey(new Date());

  /** Stubs `fetch` with bodies keyed by path. Throws on anything unstubbed, so
   *  no test can reach a real bridge. */
  function bridge(bodies: Record<string, unknown>) {
    return vi.fn(async (url: unknown) => {
      const path = new URL(String(url)).pathname;
      if (!(path in bodies)) throw new Error(`unstubbed bridge path ${path}`);
      return { ok: true, json: async () => bodies[path] } as never;
    });
  }

  /** The underlying's quote, needed for `marketOpen` and the session test. */
  const QUOTES = {
    marketOpen: true,
    indices: [{ symbol: 'NIFTY', ltp: 26100, bid: 0, ask: 0, marketStatus: 'open', previousClose: 26000, session: TODAY_KEY }],
    stocks: [],
    etfs: [],
    commodities: [],
  };

  /** The contract from the 2026-12-08 rejection, which expires on the 8th. */
  const OPTION = {
    id: 'o1',
    symbol: 'NIFTY:20261208:26050:CE',
    displayName: 'NIFTY 08 DEC 26050 CALL',
    type: 'OPTION',
    underlying: 'NIFTY',
    expiryDate: new Date('2026-12-08T00:00:00Z'),
    strikePrice: 26050,
    optionType: 'CE',
  };

  /** 26050 CE is listed in both series — at ₹94.45 in one and ₹181.20 in the
   *  next. That the strike EXISTS in the rolled chain is the whole defect. */
  const STRIKES = [{ strike: 26050, ce: { ltp: 94.45, bid: 94.3, ask: 94.6, previousClose: 88 }, pe: null }];
  const ROLLED_STRIKES = [{ strike: 26050, ce: { ltp: 181.2, bid: 181, ask: 181.4, previousClose: 174 }, pe: null }];

  function service(optionchain: unknown) {
    vi.stubGlobal('fetch', bridge({ '/optionchain': optionchain, '/quotes': QUOTES }));
    // A fresh instance per test: the snapshot is cached for 2s per service.
    return new MarketPriceService({} as never);
  }

  afterEach(() => vi.unstubAllGlobals());

  it('prices the contract when the chain is the series that was asked for', async () => {
    const svc = service({ spot: 26100, strikes: STRIKES, requestedExpiry: '2026-12-08', resolvedExpiry: '2026-12-08' });
    await expect(svc.getPrice(OPTION as never)).resolves.toMatchObject({ ltp: 94.45, underlyingSpot: 26100 });
  });

  it('refuses a rolled chain rather than filling at the next series’ premium', async () => {
    // THE defect. Everything here is healthy: a real chain, the right strike,
    // a real premium. It is simply not this contract's premium.
    const svc = service({
      spot: 26100,
      strikes: ROLLED_STRIKES,
      requestedExpiry: '2026-12-08',
      resolvedExpiry: '2026-12-15',
      expirySource: 'market_api',
      autoRolled: true,
    });
    await expect(svc.getPrice(OPTION as never)).rejects.toThrow(/rolled to the 2026-12-15 series/);
  });

  it('names the rolled series even when the strike is missing from it', async () => {
    // The next series need not list the same strikes. Without the check in
    // front, this fell to "is not in the live option chain for NIFTY
    // 2026-12-08" — a true sentence about a chain that was never consulted,
    // pointing a trader at their strike selection instead of at the rollover.
    const svc = service({
      spot: 26100,
      strikes: [{ strike: 26200, ce: { ltp: 120, bid: 119, ask: 121 }, pe: null }],
      requestedExpiry: '2026-12-08',
      resolvedExpiry: '2026-12-15',
      autoRolled: true,
    });
    await expect(svc.getPrice(OPTION as never)).rejects.toThrow(/rolled to the 2026-12-15 series/);
  });

  it('refuses a rolled chain that the bridge did not label as rolled', async () => {
    // `autoRolled` is the bridge's account of its own decision; the expiries
    // are the fact. A reader that trusted the flag would price this one.
    const svc = service({ spot: 26100, strikes: ROLLED_STRIKES, resolvedExpiry: '2026-12-15', autoRolled: false });
    await expect(svc.getPrice(OPTION as never)).rejects.toThrow(/rolled to the 2026-12-15 series/);
  });

  it('still reports an upstream fault as a fault, not as a rollover', async () => {
    // The 2026-12-08 rejection itself: the expiry lookup was shed by the
    // rate-limit breaker. `resolvedExpiry` is null here, which must not read
    // as "a different series".
    const svc = service({
      spot: null,
      strikes: [],
      fault: 'rate-limit',
      error: 'DH-904 rate limit',
      resolvedExpiry: null,
      degradedRefusal: 'no-retained-chain',
    });
    await expect(svc.getPrice(OPTION as never)).rejects.toThrow(/catching up/);
  });

  it('still reports a dead series as a dead contract', async () => {
    // No fault, and the bridge found no live expiry at all for the underlying.
    const svc = service({ spot: null, strikes: [], requestedExpiry: '2026-12-08', resolvedExpiry: null, expirySource: 'none' });
    await expect(svc.getPrice(OPTION as never)).rejects.toThrow(/not a live contract/);
  });

  it('prices a degraded chain, which is the requested series by construction', async () => {
    // The retained-chain path answers under the contract's OWN key, so its
    // `resolvedExpiry` is the requested one. The series check must not turn
    // the degraded rescue — added for exactly this breaker — back into a
    // refusal.
    const svc = service({
      spot: 26100,
      strikes: STRIKES,
      requestedExpiry: '2026-12-08',
      resolvedExpiry: '2026-12-08',
      degraded: true,
      expiryVerified: false,
      retainedAgeMs: 4_000,
    });
    await expect(svc.getPrice(OPTION as never)).resolves.toMatchObject({ ltp: 94.45 });
  });

  it('prices a chain that names no series at all, rather than refusing every order', async () => {
    // A bridge older than the provenance stamp. Unverified is not the same as
    // mismatched, and treating it as a mismatch would refuse every option
    // order against such a bridge — strictly worse than the defect. The
    // service logs the unverified fill instead.
    const svc = service({ spot: 26100, strikes: STRIKES });
    await expect(svc.getPrice(OPTION as never)).resolves.toMatchObject({ ltp: 94.45 });
  });

  it('compares against the contract’s own expiry, not the bridge’s two echoed fields', async () => {
    // Both provenance fields agree with each other here and neither is this
    // contract's expiry. An implementation that checked the bridge's account
    // of itself — `requestedExpiry` against `resolvedExpiry`, or `autoRolled`
    // — finds nothing wrong and prices ₹181.20 onto an 08 DEC contract.
    const svc = service({
      spot: 26100,
      strikes: ROLLED_STRIKES,
      requestedExpiry: '2026-12-15',
      resolvedExpiry: '2026-12-15',
      autoRolled: false,
    });
    await expect(svc.getPrice(OPTION as never)).rejects.toThrow(/NIFTY 08 DEC 26050 CALL/);
  });

  it('reads the expiry from the canonical symbol, so an IST-midnight row still fills', async () => {
    // THE regression this check could have caused. `Instrument.expiryDate` is
    // a timestamp whose instant depends on which writer set it: the
    // scrip-master importer parses provider strings with `new Date(v)`, and a
    // non-ISO string is read as LOCAL time, so on an IST host midnight is
    // 18:30Z the day before and `toISOString()` reads 2026-12-07.
    //
    // The bridge used to absorb that silently — it would resolve the real
    // series and serve it — so the day-early request was invisible. Comparing
    // the resolved expiry against the ROW would have turned every order on
    // this live contract into "the feed has rolled", permanently. The symbol
    // is the authority, which is also the precedence `SquareOffService` takes.
    const istRow = { ...OPTION, expiryDate: new Date('2026-12-08T00:00:00+05:30') };
    expect(istRow.expiryDate.toISOString().slice(0, 10)).toBe('2026-12-07');

    const svc = service({ spot: 26100, strikes: STRIKES, requestedExpiry: '2026-12-08', resolvedExpiry: '2026-12-08' });
    await expect(svc.getPrice(istRow as never)).resolves.toMatchObject({ ltp: 94.45 });
  });

  it('asks the bridge for the series it will then check, never for a different one', async () => {
    // One value feeds the query and the comparison. Were the query built from
    // the row while the check read the symbol, this request would go out as
    // 2026-12-07 — and a bridge honouring it would answer about a contract
    // nobody holds.
    const fetchSpy = vi.fn(async (url: unknown) => {
      const path = new URL(String(url)).pathname;
      const bodies: Record<string, unknown> = {
        '/optionchain': { spot: 26100, strikes: STRIKES, resolvedExpiry: '2026-12-08' },
        '/quotes': QUOTES,
      };
      if (!(path in bodies)) throw new Error(`unstubbed bridge path ${path}`);
      return { ok: true, json: async () => bodies[path] } as never;
    });
    vi.stubGlobal('fetch', fetchSpy);
    const svc = new MarketPriceService({} as never);
    await svc.getPrice({ ...OPTION, expiryDate: new Date('2026-12-08T00:00:00+05:30') } as never);

    const asked = fetchSpy.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/optionchain'));
    expect(asked).toContain('expiry=2026-12-08');
  });
});
