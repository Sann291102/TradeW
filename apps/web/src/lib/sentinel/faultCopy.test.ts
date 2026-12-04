/**
 * What the empty state is allowed to claim.
 *
 * The card this covers told an operator "Sentinel service not connected" and
 * "check that services/sentinel is running on port 4010" — while printing,
 * two lines below, Sentinel's own three-clause account of what its live feed
 * had said and what its stored history held. A service that is not connected
 * cannot answer like that. The real fault was a Dhan rate limit and an empty
 * candle table, and the card sent its reader to the one component that was
 * demonstrably working.
 *
 * So these assertions are mostly about what must NOT be said. A test that
 * only checked the happy wording would have passed on the broken copy too:
 * the old sentence was perfectly well-formed, it was just false.
 */

import { describe, expect, it } from 'vitest';
import { describeFault } from './faultCopy';
import type { SentinelUnavailable } from './faults';

/** The message Sentinel actually sent on the day, shortened but same shape. */
const REAL_503 =
  'No real market data available for SENSEX (15m candles). Live feed: bridge reported rate-limit fault — ' +
  'Dhan rate-limit-breaker 429 (rate-limit): Dhan refused the last request as rate-limited. Not sending ' +
  'another for ~36s. Stored history: no 15m rows backfilled for SENSEX. Sentinel does not substitute simulated data.';

const serviceError = (over: Partial<Extract<SentinelUnavailable, { kind: 'service-error' }>> = {}) =>
  ({
    kind: 'service-error',
    status: 503,
    message: REAL_503,
    code: 'NO_MARKET_DATA',
    needsOperator: false,
    ...over,
  }) as SentinelUnavailable;

describe('a 503 is Sentinel answering, and must never be read as silence', () => {
  it('does not call the service disconnected', () => {
    const copy = describeFault(serviceError(), 'BSE Sensex');
    expect(copy.title.toLowerCase()).not.toContain('not connected');
    expect(`${copy.title} ${copy.detail}`.toLowerCase()).not.toContain('not connected');
  });

  it('does not send the reader to port 4010', () => {
    // The port is the tell. Sentinel answered this request, so the one
    // component named by the old advice is the one that cannot be at fault.
    const copy = describeFault(serviceError(), 'BSE Sensex');
    expect(copy.detail).not.toContain('4010');
  });

  it('says the service is running, which is the fact that was inverted', () => {
    const copy = describeFault(serviceError(), 'BSE Sensex');
    expect(copy.detail).toContain('Sentinel is running');
  });

  it('carries Sentinel’s own diagnosis instead of replacing it', () => {
    // The provider composes this from what each tier actually reported, after
    // a hardcoded guess sent a 2026-08-17 investigation into two innocent
    // services. Summarising it here would reintroduce exactly that.
    const copy = describeFault(serviceError(), 'BSE Sensex');
    expect(copy.detail).toContain('rate-limit');
    expect(copy.detail).toContain('no 15m rows backfilled for SENSEX');
  });

  it('names the market in the title, so the subtitle reads correctly', () => {
    // The subtitle is `fault.title.toLowerCase()`, rendered after
    // "Reading BSE Sensex · ".
    const copy = describeFault(serviceError(), 'BSE Sensex');
    expect(copy.title).toContain('BSE Sensex');
  });

  it('says a human is needed only when the API says so', () => {
    // A rate-limit breaker counts down by itself. An unset feed URL or a
    // rejected broker credential does not. They produce the same empty screen.
    const waits = describeFault(serviceError({ needsOperator: true }), 'BSE Sensex');
    expect(waits.detail).toContain('someone has to act');

    const clears = describeFault(serviceError({ needsOperator: false }), 'BSE Sensex');
    expect(clears.detail).not.toContain('someone has to act');
  });

  it('does not guess WHICH thing a person has to fix', () => {
    // Sentinel sets `needsOperator` for an unset SENTINEL_LIVE_FEED_URL as
    // well as for a credential the bridge could not use. Naming either one
    // here would be a hardcoded diagnosis — the exact fault this whole change
    // is about, reintroduced one layer up. Sentinel's own message, printed
    // immediately before this clause, already names the cause.
    const copy = describeFault(serviceError({ needsOperator: true }), 'BSE Sensex');
    expect(copy.detail).not.toMatch(/credential|token|password|URL is unset/i);
  });

  it('does not promise that it will come back', () => {
    // Retries continuing is a fact about this client. Recovery is not: the
    // breaker can re-trip, and there was no stored history to fall back on.
    const copy = describeFault(serviceError(), 'BSE Sensex');
    expect(copy.detail).not.toMatch(/will (come back|recover|resolve|resume)/i);
  });
});

describe('the fault where the port advice IS right', () => {
  it('names the service and its port when nothing answered', () => {
    const copy = describeFault(
      serviceError({ status: 502, code: 'SENTINEL_UNREACHABLE', message: 'Sentinel service unreachable: ECONNREFUSED' }),
      'BSE Sensex',
    );
    expect(copy.detail).toContain('4010');
    expect(copy.title).toContain('not answering');
  });

  it('is the ONLY branch that names the port', () => {
    // Otherwise the advice drifts back to being the default, which is how it
    // came to be printed under a 503 in the first place.
    const others: SentinelUnavailable[] = [
      serviceError(),
      serviceError({ status: 429 }),
      serviceError({ status: 502, code: 'SENTINEL_ANSWERED_WITH_ERROR', message: 'Sentinel service error: 500' }),
      serviceError({ status: 500, code: null, message: 'something else' }),
      { kind: 'unauthenticated' },
      { kind: 'entitlement-required' },
      { kind: 'api-unreachable' },
    ];
    for (const fault of others) {
      expect(describeFault(fault, 'BSE Sensex').detail).not.toContain('4010');
    }
  });
});

describe('an unknown or absent code still produces an honest sentence', () => {
  // This is the branch that runs if web, API and Sentinel are not all
  // restarted together. It has to be true of every service error on its own,
  // because it is what a half-deployed stack will show.
  const unknown = serviceError({ status: 500, code: null, message: 'upstream exploded' });

  it('claims no diagnosis it cannot support', () => {
    const copy = describeFault(unknown, 'BSE Sensex');
    expect(`${copy.title} ${copy.detail}`.toLowerCase()).not.toContain('not connected');
    expect(copy.detail).not.toContain('4010');
  });

  it('still states what IS known — that the API answered, and the status', () => {
    const copy = describeFault(unknown, 'BSE Sensex');
    expect(copy.detail).toContain('500');
    expect(copy.detail).toContain('upstream exploded');
    // The status belongs to the API: a 502 here wraps whatever Sentinel said.
    // Calling it Sentinel's is a smaller version of the same misattribution.
    expect(copy.detail).toContain('The API returned');
    expect(copy.detail).not.toContain('Sentinel returned');
  });
});

describe('the branches this change must not disturb', () => {
  it('leaves rate limiting alone', () => {
    const copy = describeFault(serviceError({ status: 429 }), 'BSE Sensex');
    expect(copy.title).toBe('Sentinel is rate limited');
  });

  it('still separates not-signed-in from not-entitled', () => {
    // The reason faults.ts gives for never merging 401 and 403.
    expect(describeFault({ kind: 'unauthenticated' }, 'BSE Sensex').title).toBe('Not signed in');
    expect(describeFault({ kind: 'entitlement-required' }, 'BSE Sensex').title).toBe('Sentinel Pro required');
  });

  it('still blames the API, not Sentinel, when the API is the one missing', () => {
    const copy = describeFault({ kind: 'api-unreachable' }, 'BSE Sensex');
    expect(copy.title).toBe('API not connected');
    expect(copy.detail).toContain('4000');
  });
});
