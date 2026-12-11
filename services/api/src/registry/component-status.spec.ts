import { describe, expect, it } from 'vitest';
import { componentById, type ComponentSpec } from '@tradew/ai-core';
import { deriveStatus, type ComponentEvidence, type HeartbeatEvidence } from './component-status';

const NOW = new Date('2026-12-14T06:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const none: ComponentEvidence = { heartbeats: [], activity: null, runs: null, lease: null, perceptor: null };
const beat = (over: Partial<HeartbeatEvidence>): HeartbeatEvidence => ({
  instanceId: 'i1',
  process: 'api',
  status: 'ok',
  kind: 'cycle',
  detail: null,
  beatCount: 1,
  errorCount: 0,
  lastError: null,
  lastErrorAt: null,
  lastBeatAt: ago(10_000),
  ...over,
});
const timed = componentById('api.autonomous-observer') as ComponentSpec; // 60 s cadence
const onDemand = componentById('sentinel.orchestrator') as ComponentSpec; // request-driven
const remote = componentById('sentinel.market-watch') as ComponentSpec;

describe('deriveStatus — measurements only', () => {
  it('no measurement at all is not-reporting, never idle or running', () => {
    const r = deriveStatus(timed, none, true, NOW);
    expect(r.status).toBe('not-reporting');
    expect(r.lastWorkAt).toBeNull();
  });

  it('a remote component with no telemetry names the likely cause', () => {
    expect(deriveStatus(remote, none, true, NOW).reason).toContain('TELEMETRY_INGEST_URL');
  });

  it('a switched-off gate is disabled even with old evidence', () => {
    const r = deriveStatus(timed, { ...none, heartbeats: [beat({ lastBeatAt: ago(3_600_000) })] }, false, NOW);
    expect(r.status).toBe('disabled');
    expect(r.reason).toContain('AUTONOMOUS_OBSERVER_ENABLED');
  });

  it('a component that reports itself disabled is disabled', () => {
    const r = deriveStatus(remote, { ...none, heartbeats: [beat({ status: 'disabled', detail: 'sweep off' })] }, true, NOW);
    expect(r.status).toBe('disabled');
  });

  it('a held lease without work telemetry is lease-only, not running', () => {
    const r = deriveStatus(timed, { ...none, lease: { holder: 'h', renewedAt: ago(5_000), expiresAt: new Date(NOW.getTime() + 20_000) } }, true, NOW);
    expect(r.status).toBe('lease-only');
    expect(r.reason).toContain('unknown');
  });

  it('an expired lease with no work is not-reporting', () => {
    const r = deriveStatus(timed, { ...none, lease: { holder: 'h', renewedAt: ago(600_000), expiresAt: ago(570_000) } }, true, NOW);
    expect(r.status).toBe('not-reporting');
  });

  it('recent ok work on a timed component is running', () => {
    expect(deriveStatus(timed, { ...none, heartbeats: [beat({})] }, true, NOW).status).toBe('running');
  });

  it('timed work older than 3× its interval is stale', () => {
    const r = deriveStatus(timed, { ...none, heartbeats: [beat({ lastBeatAt: ago(4 * 60_000) })] }, true, NOW);
    expect(r.status).toBe('stale');
    expect(r.reason).toContain('expected every 60 s');
  });

  it('respects the 90 s floor for very fast loops', () => {
    const fast = componentById('api.paper-position-manager') as ComponentSpec; // 2 s
    expect(deriveStatus(fast, { ...none, heartbeats: [beat({ lastBeatAt: ago(60_000) })] }, true, NOW).status).toBe('running');
    expect(deriveStatus(fast, { ...none, heartbeats: [beat({ lastBeatAt: ago(120_000) })] }, true, NOW).status).toBe('stale');
  });

  it('a failed latest beat is failing', () => {
    const r = deriveStatus(timed, { ...none, heartbeats: [beat({ status: 'error', lastError: 'bridge 503' })] }, true, NOW);
    expect(r.status).toBe('failing');
    expect(r.reason).toContain('bridge 503');
  });

  it('a degraded latest beat is degraded', () => {
    expect(deriveStatus(timed, { ...none, heartbeats: [beat({ status: 'degraded', detail: 'fallback' })] }, true, NOW).status).toBe('degraded');
  });

  it('probes and boot beats are not work', () => {
    const r = deriveStatus(timed, { ...none, heartbeats: [beat({ kind: 'probe' }), beat({ kind: 'boot' })] }, true, NOW);
    expect(r.status).toBe('not-reporting');
  });

  it('on-demand: active within 15 min, idle after, never stale', () => {
    const run = (ms: number): ComponentEvidence => ({
      ...none,
      runs: { count24h: 3, errors24h: 0, abandoned24h: 0, lastStartedAt: ago(ms), lastStatus: 'ok', lastError: null },
    });
    expect(deriveStatus(onDemand, run(60_000), true, NOW).status).toBe('active');
    expect(deriveStatus(onDemand, run(3 * 3_600_000), true, NOW).status).toBe('idle');
    expect(deriveStatus(onDemand, run(30 * 86_400_000), true, NOW).status).toBe('idle');
  });

  it('agent activity counts as work, and its errors degrade', () => {
    const r = deriveStatus(onDemand, { ...none, activity: { count24h: 50, errors24h: 2, lastAt: ago(30_000), lastState: 'sending', lastDetail: null } }, true, NOW);
    expect(r.status).toBe('degraded');
    expect(r.reason).toContain('2 error');
  });

  it('a last transition of error is failing', () => {
    const r = deriveStatus(onDemand, { ...none, activity: { count24h: 5, errors24h: 1, lastAt: ago(30_000), lastState: 'error', lastDetail: '410 Gone' } }, true, NOW);
    expect(r.status).toBe('failing');
    expect(r.reason).toContain('410');
  });

  it('a perceptor disabled by an operator is disabled; a failing one is failing', () => {
    const p = componentById('api.perceptor.market.news') as ComponentSpec;
    const base = { enabled: true, status: 'healthy', lastSensedAt: ago(60_000), totalPercepts: 0, consecutiveFailures: 0, lastError: null };
    expect(deriveStatus(p, { ...none, perceptor: { ...base, enabled: false } }, true, NOW).status).toBe('disabled');
    expect(deriveStatus(p, { ...none, perceptor: { ...base, consecutiveFailures: 3, lastError: 'timeout' } }, true, NOW).status).toBe('failing');
    expect(deriveStatus(p, { ...none, perceptor: base }, true, NOW).status).toBe('running');
  });
});
