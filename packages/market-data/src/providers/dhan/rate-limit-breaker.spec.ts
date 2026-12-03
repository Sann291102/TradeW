import { describe, expect, it } from 'vitest';

import { DhanUpstreamError } from './dhan-fault';
import { MAX_COOLDOWN_MS, RateLimitBreaker } from './rate-limit-breaker';

/**
 * The chart routes had no rate bounding at all. `UpstreamGuard` dedupes
 * identical concurrent reads and caches per key, but neither bounds the rate
 * across DISTINCT keys — and a multi-symbol scan produces nothing but distinct
 * keys. The bridge's log showed repeated `/charts/intraday` 429s (DH-904),
 * and on the chain route Dhan's blunter warning that further requests may
 * result in the user being blocked.
 *
 * So the point of this breaker is not latency. It is to stop sending requests
 * that are certain to fail and that count against the account.
 */

const limit = (detail = 'DH-904 too many requests') =>
  new DhanUpstreamError('rate-limit', 429, detail, '/charts/intraday');

/** A clock the test moves by hand; nothing here may depend on wall time. */
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('RateLimitBreaker', () => {
  it('is closed until Dhan actually refuses', () => {
    const c = clock();
    const breaker = new RateLimitBreaker({ now: c.now });
    expect(breaker.isOpen()).toBeNull();
    expect(breaker.stats.open).toBe(false);
  });

  it('opens on a rate-limit refusal and refuses locally', () => {
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 10_000, now: c.now });
    breaker.note(limit());

    const open = breaker.isOpen();
    expect(open).toBeInstanceOf(DhanUpstreamError);
    // Callers must not be able to tell this came from memory rather than the
    // wire, so every existing degradation path keeps working unchanged.
    expect(open?.kind).toBe('rate-limit');
    expect(breaker.stats.shed).toBe(1);
  });

  it('closes again once the cooldown elapses', () => {
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 10_000, now: c.now });
    breaker.note(limit());
    c.advance(9_999);
    expect(breaker.isOpen()).not.toBeNull();
    c.advance(1);
    expect(breaker.isOpen()).toBeNull();
  });

  it('backs off exponentially while refusals keep coming', () => {
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 1_000, now: c.now });
    breaker.note(limit());
    expect(breaker.stats.openForMs).toBe(1_000);
    breaker.note(limit());
    expect(breaker.stats.openForMs).toBe(2_000);
    breaker.note(limit());
    expect(breaker.stats.openForMs).toBe(4_000);
  });

  it('caps the backoff rather than going quiet indefinitely', () => {
    // A limit that has not cleared in a minute is a quota or subscription
    // problem. Waiting longer stops helping and becomes its own outage, so the
    // right behaviour is to keep failing VISIBLY.
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 10_000, now: c.now });
    for (let i = 0; i < 20; i++) breaker.note(limit());
    expect(breaker.stats.openForMs).toBe(MAX_COOLDOWN_MS);
  });

  it('clears immediately on success rather than decaying', () => {
    // The limit demonstrably is not breached any more. Recovering gradually
    // would waste headroom that just became available.
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 10_000, now: c.now });
    breaker.note(limit());
    breaker.note(limit());
    breaker.noteSuccess();
    expect(breaker.isOpen()).toBeNull();
    expect(breaker.stats.consecutive).toBe(0);
  });

  it('is not cleared by a success on a DIFFERENT endpoint', () => {
    // This nearly made the whole breaker inert. `/optionchain` is bounded by a
    // 3.1 s floor gap and succeeds; `/charts/intraday` was unbounded and was
    // being refused at the same time. An unscoped success therefore cleared
    // the chart route's 15 s hold-off about three seconds into it.
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 10_000, now: c.now });
    breaker.note(limit());
    breaker.noteSuccess('/optionchain');
    expect(breaker.isOpen()).not.toBeNull();
  });

  it('is cleared by a success on the endpoint that was refused', () => {
    // Only the endpoint that was refused can say the refusal is over.
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 10_000, now: c.now });
    breaker.note(limit());
    breaker.noteSuccess('/charts/intraday');
    expect(breaker.isOpen()).toBeNull();
  });

  it('keeps accumulating backoff across an unrelated endpoint’s successes', () => {
    // Unscoped, `consecutive` was reset every ~3 s, so the exponential backoff
    // could never reach a second step however long the route kept failing.
    const c = clock();
    const breaker = new RateLimitBreaker({ cooldownMs: 1_000, now: c.now });
    breaker.note(limit());
    breaker.noteSuccess('/optionchain');
    breaker.note(limit());
    breaker.noteSuccess('/optionchain');
    breaker.note(limit());
    expect(breaker.stats.openForMs).toBe(4_000);
  });

  it('ignores faults that are not rate limits', () => {
    // An auth fault has its own breaker, and an ordinary upstream error is not
    // evidence about the rate limit. Treating every failure as a rate limit
    // would turn one bad symbol into a bridge-wide pause.
    const c = clock();
    const breaker = new RateLimitBreaker({ now: c.now });
    breaker.note(new DhanUpstreamError('auth', 401, 'token expired', '/charts/intraday'));
    breaker.note(new DhanUpstreamError('upstream', 500, 'boom', '/charts/intraday'));
    breaker.note(new Error('not a Dhan error at all'));
    expect(breaker.isOpen()).toBeNull();
  });

  it('carries Dhan’s own words into the local refusal', () => {
    // What an operator needs is the vendor's message, not ours about it.
    const c = clock();
    const breaker = new RateLimitBreaker({ now: c.now });
    breaker.note(limit('Further requests may result in the user being blocked'));
    expect(breaker.isOpen()?.message).toContain('Further requests may result in the user being blocked');
  });
});
