import { describe, expect, it } from 'vitest';
import { connectionById, type ConnectionSpec } from '@tradew/ai-core';
import { deriveConnection, type ConnectionEvidence } from './connection-status';

const NOW = new Date('2026-12-14T06:00:00Z'); // 11:30 IST, Monday
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const quiet = { attempts: 0, successes: 0, failures: 0, latencyMsSum: 0 };
const none: ConnectionEvidence = { last15m: quiet, last24h: { ...quiet, latencyMsMax: 0 }, lastSuccessAt: null, lastErrorAt: null, lastError: null, dataAgeMs: null };
const open = { gateOn: true, sessionOpen: true, senderForwarding: null };
const spec = (id: string) => connectionById(id) as ConnectionSpec;

const feedStatus = spec('api->live-feed:status'); // timed, 30 s
const evaluate = spec('api->sentinel:execution-evaluate'); // on demand, 20 s budget
const scanCandles = spec('api->live-feed:candles'); // timed, session-bound, gated
const quotesDb = spec('market-data.ingestor->api:quotes'); // database

describe('deriveConnection — observed traffic only', () => {
  it('no traffic is not-observed and not verified — never green', () => {
    const r = deriveConnection(feedStatus, none, open, NOW);
    expect(r.status).toBe('not-observed');
    expect(r.verified).toBe(false);
  });

  it('a remote caller that is not forwarding is named as the reason', () => {
    const r = deriveConnection(spec('sentinel->live-feed:candles'), none, { ...open, senderForwarding: false }, NOW);
    expect(r.reason).toContain('not forwarding');
  });

  it('a telemetry link with no batches names TELEMETRY_INGEST_URL', () => {
    expect(deriveConnection(spec('sentinel->api:telemetry'), none, open, NOW).reason).toContain('TELEMETRY_INGEST_URL');
  });

  it('a gated link whose switch is off is disabled', () => {
    const r = deriveConnection(scanCandles, none, { ...open, gateOn: false }, NOW);
    expect(r.status).toBe('disabled');
    expect(r.reason).toContain('AUTONOMOUS_OBSERVER_ENABLED');
  });

  it('a timed link with a recent success is healthy, with its freshness', () => {
    const r = deriveConnection(feedStatus, { ...none, last15m: { attempts: 30, successes: 30, failures: 0, latencyMsSum: 300 }, lastSuccessAt: ago(20_000) }, open, NOW);
    expect(r).toMatchObject({ status: 'healthy', verified: true, freshnessMs: 20_000, meanLatencyMs: 10 });
  });

  it('the last transmission failing with no success since is failing, with the error', () => {
    const r = deriveConnection(feedStatus, { ...none, lastSuccessAt: ago(300_000), lastErrorAt: ago(10_000), lastError: 'ECONNREFUSED on /status' }, open, NOW);
    expect(r.status).toBe('failing');
    expect(r.reason).toContain('ECONNREFUSED');
  });

  it('a success after the failure recovers it', () => {
    const r = deriveConnection(feedStatus, { ...none, last15m: { attempts: 20, successes: 19, failures: 1, latencyMsSum: 100 }, lastSuccessAt: ago(5_000), lastErrorAt: ago(60_000), lastError: 'x' }, open, NOW);
    expect(r.status).toBe('healthy');
  });

  it('a timed link silent for 3× its interval is stale', () => {
    const r = deriveConnection(feedStatus, { ...none, lastSuccessAt: ago(5 * 60_000) }, open, NOW);
    expect(r.status).toBe('stale');
  });

  it('a session-bound link outside the session is idle, not stale', () => {
    const r = deriveConnection(scanCandles, { ...none, lastSuccessAt: ago(10 * 3_600_000) }, { ...open, sessionOpen: false }, NOW);
    expect(r.status).toBe('idle');
    expect(r.reason).toContain('Market closed');
  });

  it('more than 10 % failures in 15 min is degraded', () => {
    const r = deriveConnection(evaluate, { ...none, last15m: { attempts: 10, successes: 8, failures: 2, latencyMsSum: 1000 }, lastSuccessAt: ago(5_000), lastErrorAt: ago(60_000), lastError: 'HTTP 503' }, open, NOW);
    expect(r.status).toBe('degraded');
    expect(r.reason).toContain('2 of 10');
  });

  it('mean latency above the budget is degraded', () => {
    const r = deriveConnection(evaluate, { ...none, last15m: { attempts: 2, successes: 2, failures: 0, latencyMsSum: 60_000 }, lastSuccessAt: ago(5_000) }, open, NOW);
    expect(r.status).toBe('degraded');
    expect(r.reason).toContain('budget');
  });

  it('on-demand: active within 15 min, idle after', () => {
    expect(deriveConnection(evaluate, { ...none, lastSuccessAt: ago(60_000) }, open, NOW).status).toBe('active');
    expect(deriveConnection(evaluate, { ...none, lastSuccessAt: ago(2 * 3_600_000) }, open, NOW).status).toBe('idle');
  });

  it('a database link is judged by the age of the newest row', () => {
    expect(deriveConnection(quotesDb, { ...none, dataAgeMs: 5_000 }, open, NOW).status).toBe('healthy');
    expect(deriveConnection(quotesDb, { ...none, dataAgeMs: 10 * 60_000 }, open, NOW).status).toBe('stale');
    expect(deriveConnection(quotesDb, { ...none, dataAgeMs: 10 * 60_000 }, { ...open, sessionOpen: false }, NOW).status).toBe('idle');
    expect(deriveConnection(quotesDb, none, open, NOW).status).toBe('not-observed');
  });

  it('an unlisted link is still evaluated from its traffic', () => {
    const r = deriveConnection(null, { ...none, lastSuccessAt: ago(30_000) }, open, NOW);
    expect(r.status).toBe('active');
  });
});
