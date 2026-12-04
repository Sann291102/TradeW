/**
 * The contract the workspace's empty state reads.
 *
 * A 503 from Sentinel means Sentinel ANSWERED and had no real data. With only
 * a status to go on the browser could not tell that from "Sentinel is not
 * answering", and said the latter: "Sentinel service not connected", above
 * advice to check that services/sentinel was running on port 4010 — printed
 * directly over Sentinel's own account of what its feed and its candle table
 * held. The code is what makes those two distinguishable, so it is asserted
 * here rather than assumed.
 *
 * Why this is a unit and not an end-to-end check: dropping the code fails
 * nothing. The screen falls back to vaguer wording and carries on. A silent
 * regression needs a test that is not itself silent.
 */

import { describe, expect, it } from 'vitest';
import {
  SENTINEL_ANSWERED_WITH_ERROR,
  SENTINEL_NO_MARKET_DATA,
  SENTINEL_UNREACHABLE,
  relayNoMarketData,
} from './sentinel.service';

describe('relaying Sentinel’s 503', () => {
  it('passes Sentinel’s own diagnosis through untouched', () => {
    // The provider composes this from what each tier actually reported, after
    // a hardcoded guess sent the 2026-08-17 investigation into two innocent
    // services. Rewriting or truncating it here would undo that.
    const message =
      'No real market data available for SENSEX (15m candles). Live feed: bridge reported rate-limit fault. ' +
      'Stored history: no 15m rows backfilled for SENSEX. Sentinel does not substitute simulated data.';
    expect(relayNoMarketData({ message, code: 'NO_MARKET_DATA' }).message).toBe(message);
  });

  it('carries the code that tells "no data" from "no answer"', () => {
    expect(relayNoMarketData({ message: 'x', code: 'NO_MARKET_DATA' }).code).toBe(SENTINEL_NO_MARKET_DATA);
  });

  it('carries the operator bit, and defaults it to false', () => {
    // False must mean "Sentinel did not say a human is needed", never "a human
    // is not needed" — so only an explicit true sets it.
    expect(relayNoMarketData({ message: 'x', needsOperator: true }).needsOperator).toBe(true);
    expect(relayNoMarketData({ message: 'x' }).needsOperator).toBe(false);
    expect(relayNoMarketData(null).needsOperator).toBe(false);
  });

  it('still names the fault when Sentinel sends prose and nothing else', () => {
    // A Sentinel older than this change. Reaching this function already means
    // it answered 503, and 503 is the status it uses for one thing, so the
    // code is safe to assume — without it the workspace loses the distinction
    // for every user until both services are redeployed together.
    expect(relayNoMarketData({ message: 'no data' }).code).toBe(SENTINEL_NO_MARKET_DATA);
    expect(relayNoMarketData(null).code).toBe(SENTINEL_NO_MARKET_DATA);
  });

  it('says something true when Sentinel sends no message at all', () => {
    expect(relayNoMarketData(null).message).toContain('no real market data');
  });
});

describe('the codes themselves', () => {
  it('are the exact strings apps/web branches on', () => {
    // Mirrored in apps/web/src/lib/sentinel/faults.ts, which cannot import
    // from services/api. A rename on one side is invisible to the compiler on
    // the other, and shows up only as copy quietly falling back to its
    // vaguest branch — so the literals are pinned on both sides.
    expect(SENTINEL_NO_MARKET_DATA).toBe('NO_MARKET_DATA');
    expect(SENTINEL_UNREACHABLE).toBe('SENTINEL_UNREACHABLE');
    expect(SENTINEL_ANSWERED_WITH_ERROR).toBe('SENTINEL_ANSWERED_WITH_ERROR');
  });

  it('are three distinct values', () => {
    const all = [SENTINEL_NO_MARKET_DATA, SENTINEL_UNREACHABLE, SENTINEL_ANSWERED_WITH_ERROR];
    expect(new Set(all).size).toBe(all.length);
  });
});
