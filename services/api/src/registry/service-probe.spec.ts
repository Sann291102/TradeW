import { describe, expect, it } from 'vitest';
import { PROCESSES } from '@tradew/ai-core';
import { probeUrl, reportedState } from './service-probe.service';

const proc = (id: string) => PROCESSES.find((p) => p.id === id)!;

describe('service probe targets', () => {
  it('uses the configured URL first', () => {
    expect(probeUrl(proc('sentinel'), { SENTINEL_SERVICE_URL: 'http://sentinel:4010/' })).toBe('http://sentinel:4010/health');
  });

  it('falls back to loopback on the local stack, honouring a port override', () => {
    expect(probeUrl(proc('sentinel-py'), {})).toBe('http://127.0.0.1:4011/health');
    expect(probeUrl(proc('live-feed'), { DHAN_LIVE_PORT: '4700' })).toBe('http://127.0.0.1:4700/health');
  });

  it('never guesses loopback in production, where it would be the API’s own container', () => {
    expect(probeUrl(proc('tradew-ai'), { NODE_ENV: 'production' })).toBeNull();
    expect(probeUrl(proc('tradew-ai'), { NODE_ENV: 'production', TRADEW_AI_SERVICE_URL: 'http://tradew-ai:4020' })).toBe('http://tradew-ai:4020/health');
    expect(probeUrl(proc('tradew-ai'), { NODE_ENV: 'production', SERVICE_PROBE_LOOPBACK: 'true' })).toBe('http://127.0.0.1:4020/health');
  });

  it('has no probe for a process without a health path', () => {
    expect(probeUrl(proc('postgres'), {})).toBeNull();
  });
});


describe('reportedState', () => {
  it('keeps the bridge feed state and distribution, drops everything else, and bounds the size', () => {
    const body = {
      status: 'degraded',
      reason: 'last tick 90 s ago during an open session',
      feedStatus: 'connected',
      lastTickAgeMs: 90_000,
      ticksLastMinute: 0,
      marketOpen: true,
      credential: { healthy: true, source: 'file', lastFault: null, token: 'never-kept' },
      distribution: { since: '2026-12-11T03:30:00.000Z', consumers: [{ consumer: 'api', requests: 3 }] },
      secret: 'x',
    };
    const r = reportedState(body)!;
    expect(r).toEqual({
      marketOpen: true,
      feedStatus: 'connected',
      lastTickAgeMs: 90_000,
      ticksLastMinute: 0,
      credential: { healthy: true, lastFault: null },
      distribution: { since: '2026-12-11T03:30:00.000Z', consumers: [{ consumer: 'api', requests: 3 }] },
    });
    expect(JSON.stringify(r)).not.toContain('never-kept');
    const huge = reportedState({ feedStatus: 'connected', distribution: { consumers: Array.from({ length: 20 }, () => ({ pad: 'x'.repeat(2_000) })) } })!;
    expect(huge.distribution).toBeUndefined();
    expect(reportedState({ status: 'ok' })).toBeUndefined();
    expect(reportedState(null)).toBeUndefined();
  });
});
