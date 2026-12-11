/**
 * The shareholding register's parser, held to the one standard that matters:
 * it must never produce a percentage the vendor did not publish.
 *
 * The register it replaces was hardcoded — "Promoters 50.13%" for every
 * company listed — so the failure mode being tested for is not a crash. It is
 * a plausible-looking number with nothing behind it. Most of these cases are
 * therefore about what the provider REFUSES.
 *
 * The `SHP` field names are quoted from Dhan's published response-parameter
 * table. The shape they sit in is inferred (the endpoint's only sample shows
 * the `CO` section), which is exactly why the fixtures below are deliberately
 * hostile about shape.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DhanOwnershipProvider, resolveOwnershipProvider } from './dhan.ownership';
import { FundamentalsUnavailableError } from './fundamentals.contract';

const BRIDGE = 'http://bridge.test:4600';

/** Dhan's own documented sample values, which notably sum to 91.30 — not 100. */
const SAMPLE_SHP = {
  REPORTING_PERIOD: '202603',
  PROMOTER_HOLDING: '55.84',
  DII_HOLDING: '20.25',
  CHANGE_IN_DII_HOLDING: '1.26',
  FII_HOLDING: '7.15',
  CHANGE_IN_FII_HOLDING: '-0.77',
  PUBLIC_HOLDING: '8.06',
};

const FETCHED_AT = '2026-12-08T04:30:00.000Z';

/** Stub the bridge with one JSON body, and record what was requested. */
function bridgeReturns(body: unknown, status = 200) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (url: string | URL) => {
    calls.push(String(url));
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function info(sections: Record<string, Record<string, unknown>>, fetchedAt: unknown = FETCHED_AT) {
  return { info: { symbol: 'RELIANCE', sections, fetchedAt } };
}

const provider = () => new DhanOwnershipProvider(BRIDGE);

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.RESEARCH_OWNERSHIP_PROVIDER;
});

describe('which listings the source claims', () => {
  it('covers NSE and BSE, as CompanyProfile.exchange spells them', () => {
    const p = provider();
    expect(p.covers('NSE')).toBe(true);
    expect(p.covers('BSE')).toBe(true);
    expect(p.covers(' nse ')).toBe(true);
  });

  // The namesake hazard this gate exists for: Dhan's scrip master would
  // happily answer for NSE `INFY` when the user is looking at the NYSE ADR.
  it('does not claim a US listing', () => {
    const p = provider();
    expect(p.covers('NYSE')).toBe(false);
    expect(p.covers('NASDAQ')).toBe(false);
    expect(p.covers('')).toBe(false);
  });
});

describe('reading a register', () => {
  it('maps the four holdings and dates them from the reporting period', async () => {
    bridgeReturns(info({ SHP: SAMPLE_SHP }));
    const out = await provider().getOwnership('RELIANCE');

    expect(out.categories).toEqual([
      { holder: 'Promoters', percent: 55.84 },
      { holder: 'Domestic institutions', percent: 20.25 },
      { holder: 'Foreign institutions', percent: 7.15 },
      { holder: 'Public', percent: 8.06 },
    ]);
    // 202603 is a quarter END, so the register is as of the last day of March.
    expect(out.asOf).toBe('2026-03-31');
    expect(out.provenance).toEqual({
      source: 'dhan',
      sourceTimestamp: '2026-03-31',
      fetchedAt: FETCHED_AT,
    });
  });

  it('accepts a register that does not sum to 100', async () => {
    bridgeReturns(info({ SHP: SAMPLE_SHP }));
    const out = await provider().getOwnership('RELIANCE');
    const total = out.categories.reduce((sum, c) => sum + c.percent, 0);
    // Dhan publishes four categories; custodian, government and other holdings
    // are not among them. Requiring ~100 would reject every real response, and
    // rescaling would hand the missing holders' shares to the promoters.
    expect(total).toBeCloseTo(91.3, 2);
  });

  it('never maps a CHANGE_IN_* delta as a holding', async () => {
    bridgeReturns(info({ SHP: SAMPLE_SHP }));
    const out = await provider().getOwnership('RELIANCE');
    // -0.77 and 1.26 are quarter-on-quarter percentage-point changes.
    expect(out.categories.map((c) => c.percent)).not.toContain(-0.77);
    expect(out.categories.map((c) => c.percent)).not.toContain(1.26);
    expect(out.categories).toHaveLength(4);
  });

  it('publishes no named holders, because Dhan publishes none', async () => {
    bridgeReturns(info({ SHP: SAMPLE_SHP }));
    const out = await provider().getOwnership('RELIANCE');
    expect(out.topHolders).toEqual([]);
  });

  it('takes fetchedAt from the bridge, not from this process', async () => {
    // The bridge caches a filing for six hours, so its stamp is the only true
    // statement about freshness. Stamping "now" would relabel a six-hour-old
    // register as just-retrieved.
    bridgeReturns(info({ SHP: SAMPLE_SHP }, '2026-12-08T00:00:00.000Z'));
    const out = await provider().getOwnership('RELIANCE');
    expect(out.provenance.fetchedAt).toBe('2026-12-08T00:00:00.000Z');
  });

  it('asks only for the SHP section', async () => {
    const { calls } = bridgeReturns(info({ SHP: SAMPLE_SHP }));
    await provider().getOwnership('RELIANCE');
    expect(calls[0]).toBe(`${BRIDGE}/companyinfo?symbol=RELIANCE&metrics=SHP`);
  });
});

describe('what it refuses rather than invent', () => {
  it('drops an empty percentage instead of calling it zero', async () => {
    // `Number('')` is 0. Unguarded, this is how "foreign institutions hold
    // none of this company" gets asserted on the vendor's behalf.
    bridgeReturns(info({ SHP: { ...SAMPLE_SHP, FII_HOLDING: '' } }));
    const out = await provider().getOwnership('RELIANCE');
    expect(out.categories.map((c) => c.holder)).toEqual([
      'Promoters',
      'Domestic institutions',
      'Public',
    ]);
    expect(out.categories.map((c) => c.percent)).not.toContain(0);
  });

  it.each(['abc', '12%', '1e2', ' ', '--3'])('drops an unreadable value (%s)', async (raw) => {
    bridgeReturns(info({ SHP: { ...SAMPLE_SHP, PROMOTER_HOLDING: raw } }));
    const out = await provider().getOwnership('RELIANCE');
    expect(out.categories.map((c) => c.holder)).not.toContain('Promoters');
  });

  it('drops a holding outside 0-100', async () => {
    bridgeReturns(info({ SHP: { ...SAMPLE_SHP, PROMOTER_HOLDING: '-5', DII_HOLDING: '140' } }));
    const out = await provider().getOwnership('RELIANCE');
    expect(out.categories.map((c) => c.holder)).toEqual(['Foreign institutions', 'Public']);
  });

  it('refuses when no holding is readable', async () => {
    bridgeReturns(info({ SHP: { REPORTING_PERIOD: '202603' } }));
    await expect(provider().getOwnership('RELIANCE')).rejects.toBeInstanceOf(
      FundamentalsUnavailableError,
    );
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('no readable holding percentage'),
    });
  });

  it('refuses a register summing past 100', async () => {
    bridgeReturns(
      info({
        SHP: { PROMOTER_HOLDING: '60', DII_HOLDING: '30', FII_HOLDING: '20', PUBLIC_HOLDING: '10' },
      }),
    );
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('cannot be a share of one register'),
    });
  });

  it('refuses fractions rather than multiplying them up', async () => {
    // Guessing the units wrong scales the whole panel by 100, so a response
    // that reads as fractions is reported, never rescaled.
    bridgeReturns(info({ SHP: { PROMOTER_HOLDING: '0.5584', DII_HOLDING: '0.2025' } }));
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('reads as fractions'),
    });
  });

  it('leaves asOf and sourceTimestamp null together when the period is unusable', async () => {
    // Backfilling the stamp from `fetchedAt` would claim Dhan dated a register
    // it did not date. `Provenance` documents null as the honest answer.
    for (const period of ['', '2026-03', '209913', 'Q4FY26']) {
      bridgeReturns(info({ SHP: { ...SAMPLE_SHP, REPORTING_PERIOD: period } }));
      const out = await provider().getOwnership('RELIANCE');
      expect(out.asOf, `period ${period}`).toBeNull();
      expect(out.provenance.sourceTimestamp, `period ${period}`).toBeNull();
      expect(out.provenance.fetchedAt).toBe(FETCHED_AT);
    }
  });

  it('refuses a response with no retrieval time', async () => {
    // Built inline rather than through `info`, whose default would supply the
    // very field this case is about removing.
    bridgeReturns({ info: { symbol: 'RELIANCE', sections: { SHP: SAMPLE_SHP } } });
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('no retrieval time'),
    });
  });
});

describe('the three things an HTTP 200 can mean', () => {
  // The bridge answers 200 for all three. They are three different sentences
  // on screen: an outage is temporary, a refusal is about this instrument, and
  // "nothing published" is about this company.
  it('reads a fault as an outage', async () => {
    bridgeReturns({ info: null, fault: 'auth', error: 'token rejected', needsOperator: true });
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('faulting'),
    });
  });

  it('reads a bare error as a refusal about the instrument', async () => {
    bridgeReturns({ info: null, error: 'NIFTY is INDEX on NSE_INDEX' });
    await expect(provider().getOwnership('NIFTY')).rejects.toMatchObject({
      detail: expect.stringContaining('NIFTY is INDEX on NSE_INDEX'),
    });
  });

  it('reads a bare null as nothing published for the company', async () => {
    bridgeReturns({ info: null });
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('published no shareholding pattern'),
    });
  });

  it('reads a missing SHP section as unavailable', async () => {
    bridgeReturns(info({ CO: { MARKET_CAP: '36318.4' } }));
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('without a shareholding section'),
    });
  });
});

describe('when the bridge itself is the problem', () => {
  it('names a missing route as needing a restart', async () => {
    // What a bridge that has not been restarted since the route was added
    // returns. The fix is an operator action, not a wait, so it says so.
    bridgeReturns({}, 404);
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('needs restarting'),
    });
  });

  it('reports any other HTTP status', async () => {
    bridgeReturns({}, 500);
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('HTTP 500'),
    });
  });

  it('reports an unreachable bridge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    await expect(provider().getOwnership('RELIANCE')).rejects.toMatchObject({
      detail: expect.stringContaining('unreachable'),
    });
  });
});

describe('resolveOwnershipProvider', () => {
  it('is off unless configured', () => {
    // The safety property: every spec that builds ResearchService with a fake
    // fundamentals provider would otherwise reach localhost:4600, which on the
    // owner's machine is the live bridge and a real Dhan call against a shared
    // quota.
    expect(resolveOwnershipProvider(undefined)).toBeNull();
    expect(resolveOwnershipProvider('')).toBeNull();
  });

  it('returns the Dhan source when named', () => {
    expect(resolveOwnershipProvider('dhan')?.name).toBe('dhan');
  });

  it('refuses a name this build does not know', () => {
    expect(() => resolveOwnershipProvider('moneycontrol')).toThrow(FundamentalsUnavailableError);
  });
});
