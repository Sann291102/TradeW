import { describe, expect, it } from 'vitest';

import { DEGRADED_CHAIN_MAX_AGE_MS, decideDegradedChain, describeDegradedChain } from './degraded-chain';

/**
 * These cases are the reason the decision is a pure function at all.
 *
 * The branch it guards only runs while the Dhan breaker is open, which cannot
 * be arranged against a running bridge — so before this spec existed the
 * fallback was code nothing could exercise. Each test below is one of the
 * three conditions in `degraded-chain.ts`, plus the refusal that keeps a
 * rolled-over series from being served under the requested name.
 */

const TRADING_DATE = '2026-12-08';
const NOW = Date.parse('2026-12-08T05:27:50Z');

const decide = (over: Partial<Parameters<typeof decideDegradedChain>[0]> = {}) =>
  decideDegradedChain({
    expiry: TRADING_DATE,
    tradingDate: TRADING_DATE,
    retainedAt: NOW - 2_000,
    now: NOW,
    ...over,
  });

describe('decideDegradedChain', () => {
  it('serves a recently retained chain for a live expiry', () => {
    // The 2026-12-08 case: chain cached seconds ago, expiry list shed by the
    // breaker. The chain was always obtainable; only the lookup was refused.
    expect(decide()).toEqual({ serve: true, ageMs: 2_000 });
  });

  it('serves on the expiry day itself, because the contract still trades', () => {
    // NSE contracts trade until 15:30 IST ON the expiry date. Dropping the
    // series at midnight would roll the chain off a live contract.
    expect(decide({ expiry: TRADING_DATE, tradingDate: TRADING_DATE }).serve).toBe(true);
  });

  it('refuses once the retained chain is older than the cap', () => {
    // The regression this cap exists to prevent: with a dead credential the
    // route would otherwise resolve from memory and keep pricing orders off
    // one frozen chain indefinitely. getOptionPrice has no freshness check.
    expect(decide({ retainedAt: NOW - DEGRADED_CHAIN_MAX_AGE_MS - 1 })).toEqual({
      serve: false,
      reason: 'retained-chain-too-old',
    });
  });

  it('serves right up to the cap but not past it', () => {
    expect(decide({ retainedAt: NOW - DEGRADED_CHAIN_MAX_AGE_MS }).serve).toBe(true);
    expect(decide({ retainedAt: NOW - DEGRADED_CHAIN_MAX_AGE_MS - 1 }).serve).toBe(false);
  });

  it('refuses an expiry whose day has passed', () => {
    expect(decide({ expiry: '2026-12-05' })).toEqual({ serve: false, reason: 'expiry-not-live' });
  });

  it('refuses when the caller could not normalise the expiry', () => {
    // Null is how the caller reports that `normaliseExpiry` rejected what the
    // client sent. What counts as malformed is decided there and tested
    // there; the only rule here is that it is never guessed at.
    expect(decide({ expiry: null })).toEqual({ serve: false, reason: 'expiry-not-live' });
  });

  it('refuses when nothing is retained for this symbol and expiry', () => {
    // This is also what stops an auto-roll: the caller keys the retained chain
    // on the expiry ASKED FOR, so a series that has since rolled simply misses
    // here and the upstream fault is reported instead of a substitute series.
    expect(decide({ retainedAt: null })).toEqual({ serve: false, reason: 'no-retained-chain' });
  });

  it('judges the expiry against IST, not UTC', () => {
    // 2026-12-09T00:30 IST is still 2026-12-08 in UTC. A chain requested for
    // the 9th must not be refused as "past" because the UTC clock disagrees;
    // the caller passes an IST trading date and this is what consumes it.
    expect(decide({ expiry: '2026-12-09', tradingDate: '2026-12-09' }).serve).toBe(true);
    expect(decide({ expiry: '2026-12-08', tradingDate: '2026-12-09' }).serve).toBe(false);
  });

  it('treats a backwards clock step as fresh rather than as an outage', () => {
    expect(decide({ retainedAt: NOW + 5_000 })).toEqual({ serve: true, ageMs: 0 });
  });
});

describe('describeDegradedChain', () => {
  it('names the symbol, expiry and outcome on both paths', () => {
    expect(describeDegradedChain('NIFTY', TRADING_DATE, { serve: true, ageMs: 2_000 })).toBe(
      'DegradedChain symbol=NIFTY expiry=2026-12-08 served=true ageMs=2000',
    );
    expect(describeDegradedChain('NIFTY', TRADING_DATE, { serve: false, reason: 'no-retained-chain' })).toBe(
      'DegradedChain symbol=NIFTY expiry=2026-12-08 served=false reason=no-retained-chain',
    );
  });
});
