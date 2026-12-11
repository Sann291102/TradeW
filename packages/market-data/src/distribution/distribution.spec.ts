import { describe, expect, it } from 'vitest';
import { DistributionStats, TickClock, TICK_STALE_MS, bridgeHealth, consumerOf, routeOf } from './distribution';

describe('routeOf', () => {
  it('maps every bridge route, longest first, and anything else to other', () => {
    expect(routeOf('/candles')).toBe('/candles');
    expect(routeOf('/candles/option')).toBe('/candles/option');
    expect(routeOf('/optionchain/expirylist')).toBe('/optionchain/expirylist');
    expect(routeOf('/instrument/option')).toBe('/instrument/option');
    expect(routeOf('/quotes')).toBe('/quotes');
    expect(routeOf('/admin')).toBe('other');
    // No prefix bleed: /quotesx is not /quotes.
    expect(routeOf('/quotesx')).toBe('other');
  });
});

describe('consumerOf', () => {
  it('trusts only a well-formed caller name, calls a browser web, and never guesses', () => {
    expect(consumerOf({ 'x-tradew-caller': 'sentinel-py' })).toBe('sentinel-py');
    expect(consumerOf({ 'x-tradew-caller': ['api', 'x'] })).toBe('api');
    expect(consumerOf({ 'x-tradew-caller': 'Robert"); DROP' })).toBe('unknown');
    expect(consumerOf({ origin: 'https://tradew.example.com' })).toBe('web');
    expect(consumerOf({})).toBe('unknown');
  });
});

describe('DistributionStats', () => {
  it('counts per consumer and route; 5xx and dropped connections are failures, 404 is served', () => {
    const d = new DistributionStats();
    d.record('api', '/quotes', 200, 12, 1_000);
    d.record('api', '/quotes', 200, 30, 2_000);
    d.record('api', '/candles', 404, 5, 3_000);
    d.record('api', '/candles', 502, 900, 4_000);
    d.record('sentinel', '/candles', 0, 50, 5_000);
    const snap = d.snapshot();
    const api = snap.find((c) => c.consumer === 'api')!;
    expect(api).toMatchObject({ requests: 4, failures: 1 });
    expect(api.routes.find((r) => r.route === '/quotes')).toMatchObject({ requests: 2, failures: 0, meanLatencyMs: 21, maxLatencyMs: 30 });
    expect(api.routes.find((r) => r.route === '/candles')).toMatchObject({ requests: 2, failures: 1, lastFailureStatus: 502 });
    expect(api.lastServedAt).toBe(new Date(3_000).toISOString());
    const sentinel = snap.find((c) => c.consumer === 'sentinel')!;
    expect(sentinel).toMatchObject({ requests: 1, failures: 1, lastServedAt: null });
  });

  it('bounds the number of distinct consumers', () => {
    const d = new DistributionStats();
    for (let i = 0; i < 80; i++) d.record(`c${i}`, '/quotes', 200, 1);
    expect(d.snapshot()).toHaveLength(50);
  });
});

describe('TickClock', () => {
  it('reports the last tick and the trailing-minute count', () => {
    const t = new TickClock();
    expect(t.lastAt()).toBeNull();
    t.tick(1_000_000);
    t.tick(1_030_000);
    t.tick(1_065_000);
    expect(t.lastAt()).toBe(1_065_000);
    expect(t.perMinute(1_065_000)).toBe(2); // 1_000_000 is 65 s old
  });
});

describe('bridgeHealth', () => {
  const base = { marketOpen: true, feedStatus: 'connected', lastTickAgeMs: 2_000, credentialHealthy: true };

  it('is ok when connected with fresh ticks in session', () => {
    expect(bridgeHealth(base)).toEqual({ status: 'ok', reason: null });
  });

  it('does not demand ticks while the market is closed', () => {
    expect(bridgeHealth({ ...base, marketOpen: false, feedStatus: 'idle', lastTickAgeMs: null })).toEqual({ status: 'ok', reason: null });
  });

  it('is degraded, with the reason, for each real fault', () => {
    expect(bridgeHealth({ ...base, lastTickAgeMs: TICK_STALE_MS + 1 }).reason).toMatch(/last tick 60 s ago/);
    expect(bridgeHealth({ ...base, lastTickAgeMs: null }).reason).toMatch(/no tick received yet/);
    expect(bridgeHealth({ ...base, feedStatus: 'reconnecting', feedReason: 'socket closed' }).reason).toMatch(/feed reconnecting: socket closed/);
    expect(bridgeHealth({ ...base, marketOpen: false, credentialHealthy: false, credentialFault: 'token expired' })).toEqual({
      status: 'degraded',
      reason: 'Dhan credential unhealthy: token expired',
    });
  });
});
