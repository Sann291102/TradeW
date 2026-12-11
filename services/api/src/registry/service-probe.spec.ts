import { describe, expect, it } from 'vitest';
import { PROCESSES } from '@tradew/ai-core';
import { probeUrl } from './service-probe.service';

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
