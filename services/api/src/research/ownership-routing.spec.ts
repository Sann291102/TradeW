/**
 * Which source answers the shareholding section, and which never gets asked.
 *
 * Two sources now feed one page: Twelve Data serves every section except the
 * register, and Dhan serves only the register. `resolveFinancialDataProvider`
 * is a named lookup rather than a chain of fallbacks because `Provenance.source`
 * is a per-value field — a silent swap mislabels every figure on screen — and
 * that constraint does not stop applying just because a second source exists.
 *
 * So the rule under test is: the ownership source is chosen by whether it
 * COVERS THE LISTING, never by the other vendor having failed. The assertions
 * that matter most are the ones counting calls that must not happen.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FundamentalsUnavailableError, type OwnershipBreakdown } from '@tradew/market-data';
import { ResearchService } from './research.service';

/** Only the methods these tests reach. The rest of the port is unused here. */
function fundamentals(exchange: string | null, overrides: Record<string, unknown> = {}) {
  const calls = { getProfile: 0, getOwnership: 0 };
  const provider = {
    name: 'twelvedata',
    getProfile: async (symbol: string) => {
      calls.getProfile++;
      if (exchange === null) {
        throw new FundamentalsUnavailableError(`no company profile published for "${symbol}"`);
      }
      return {
        symbol,
        exchange,
        name: `${symbol} Ltd`,
        currency: 'INR',
        provenance: { source: 'twelvedata', sourceTimestamp: null, fetchedAt: NOW },
      };
    },
    getOwnership: async () => {
      calls.getOwnership++;
      throw new FundamentalsUnavailableError(
        'the configured data provider (twelvedata) publishes no shareholding register',
      );
    },
    ...overrides,
  };
  return { provider, calls };
}

const NOW = '2026-12-08T04:30:00.000Z';

const REGISTER: OwnershipBreakdown = {
  symbol: 'RELIANCE',
  asOf: '2026-03-31',
  categories: [
    { holder: 'Promoters', percent: 55.84 },
    { holder: 'Public', percent: 8.06 },
  ],
  topHolders: [],
  provenance: { source: 'dhan', sourceTimestamp: '2026-03-31', fetchedAt: NOW },
};

/** An ownership source that records every call and claims only NSE/BSE. */
function ownership(result: 'ok' | 'throws' = 'ok') {
  const calls = { covers: [] as string[], getOwnership: 0 };
  const source = {
    name: 'dhan',
    covers: (exchange: string) => {
      calls.covers.push(exchange);
      return exchange.trim().toUpperCase() === 'NSE' || exchange.trim().toUpperCase() === 'BSE';
    },
    getOwnership: async () => {
      calls.getOwnership++;
      if (result === 'throws') {
        throw new FundamentalsUnavailableError('Dhan published no shareholding pattern for RELIANCE');
      }
      return REGISTER;
    },
  };
  return { source, calls };
}

/**
 * The profile cache is a database read, so it is stubbed to always miss. The
 * routing being tested does not depend on caching, and a real cache would make
 * the call counts below depend on test order.
 */
const cache = {
  readProfile: async () => null,
  writeProfile: async () => undefined,
};

function service(
  fundamentalsProvider: unknown,
  ownershipSource: unknown,
): ResearchService {
  return new ResearchService(
    {} as never,
    {} as never,
    cache as never,
    fundamentalsProvider as never,
    ownershipSource as never,
  );
}

beforeEach(() => {
  // The source is injected in every case below, so the env var must not be
  // able to change what these tests mean on a machine that has it set.
  delete process.env.RESEARCH_OWNERSHIP_PROVIDER;
  // Nothing in this file may reach a bridge. A fetch here is the bug.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('no test in this file may make a network call');
    }),
  );
});

describe('with an ownership source configured', () => {
  it('uses it for an NSE listing and keeps its provenance', async () => {
    const fd = fundamentals('NSE');
    const own = ownership();
    const section = await service(fd.provider, own.source).ownershipSection('RELIANCE');

    expect(section.available).toBe(true);
    expect(section.available && section.provenance.source).toBe('dhan');
    expect(own.calls.getOwnership).toBe(1);
    // The decisive assertion: the vendor that cannot answer is never asked, so
    // nothing on the page can end up attributed to it.
    expect(fd.calls.getOwnership).toBe(0);
  });

  it('asks the source about the exchange the profile reported', async () => {
    const own = ownership();
    await service(fundamentals('BSE').provider, own.source).ownershipSection('RELIANCE');
    expect(own.calls.covers).toEqual(['BSE']);
  });

  it('reports the source failing, rather than trying the other vendor', async () => {
    // When Dhan covers the listing it IS the source, so its refusal is the
    // answer. Falling through to Twelve Data here is the forbidden chain: the
    // user would be told "twelvedata publishes no register" about a listing
    // Twelve Data was never the source for.
    const fd = fundamentals('NSE');
    const own = ownership('throws');
    const section = await service(fd.provider, own.source).ownershipSection('RELIANCE');

    expect(section.available).toBe(false);
    expect(!section.available && section.reason).toContain('Dhan published no shareholding pattern');
    expect(fd.calls.getOwnership).toBe(0);
  });

  it('does not touch the source for a listing it does not cover', async () => {
    // The namesake hazard: `INFY` exists on both the NSE and the NYSE, and the
    // bridge resolves a bare ticker against the Indian scrip master. Asking it
    // about the ADR would answer with an unrelated company's register under the
    // symbol the user searched.
    const fd = fundamentals('NYSE');
    const own = ownership();
    const section = await service(fd.provider, own.source).ownershipSection('INFY');

    expect(own.calls.getOwnership).toBe(0);
    expect(own.calls.covers).toEqual(['NYSE']);
    // Twelve Data is the only source claiming this listing, so asking it is
    // routing, not a fallback — and its honest answer is what renders.
    expect(fd.calls.getOwnership).toBe(1);
    expect(!section.available && section.reason).toContain('shareholding register');
  });

  it('refuses when the profile cannot say which exchange this is', async () => {
    // Without an exchange the register cannot be attributed, and guessing is
    // how the wrong company's holdings end up on screen.
    const own = ownership();
    const section = await service(fundamentals(null).provider, own.source).ownershipSection('XYZ');

    expect(section.available).toBe(false);
    expect(!section.available && section.reason).toContain('which exchange XYZ trades on');
    expect(own.calls.getOwnership).toBe(0);
    expect(own.calls.covers).toEqual([]);
  });
});

describe('the profile read the routing depends on', () => {
  it('is shared between concurrent sections of one page', async () => {
    // `snapshot()` awaits `profileSection` and `ownershipSection` in the same
    // `Promise.all`, and the ownership route needs the profile to know which
    // exchange it is attributing a register to. Unshared, one cold-cache page
    // view spends two vendor profile calls, and Twelve Data's free tier allows
    // eight requests a minute.
    const fd = fundamentals('NSE');
    const svc = service(fd.provider, ownership().source);
    const [a, b] = await Promise.all([
      svc.ownershipSection('RELIANCE'),
      svc.ownershipSection('RELIANCE'),
    ]);

    expect(fd.calls.getProfile).toBe(1);
    expect(a.available).toBe(true);
    expect(b.available).toBe(true);
  });

  it('does not hold the shared read past settling', async () => {
    // The in-flight map must not become a second cache with its own staleness:
    // a later call re-reads rather than replaying the first answer.
    const fd = fundamentals('NSE');
    const svc = service(fd.provider, ownership().source);
    await svc.ownershipSection('RELIANCE');
    await svc.ownershipSection('RELIANCE');
    expect(fd.calls.getProfile).toBe(2);
  });
});

describe('with no ownership source configured', () => {
  it('behaves exactly as before and reads no profile', async () => {
    // The default. `RESEARCH_OWNERSHIP_PROVIDER` unset must leave this section
    // untouched — including not spending a profile read it never needed.
    const fd = fundamentals('NSE');
    const section = await service(fd.provider, null).ownershipSection('RELIANCE');

    expect(section.available).toBe(false);
    expect(!section.available && section.reason).toContain('publishes no shareholding register');
    expect(fd.calls.getOwnership).toBe(1);
    expect(fd.calls.getProfile).toBe(0);
  });
});
