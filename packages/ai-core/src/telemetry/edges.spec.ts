import { afterEach, describe, expect, it } from 'vitest';
import { CONNECTIONS, agentConnectionFor, httpConnectionFor } from '../registry/connections';
import { COMPONENTS, PROCESSES } from '../registry/catalog';
import { setTelemetrySink, runAgentRun, trackAgent } from './bus';
import { flushEdges, recordEdge, stopEdgeFlushing, withEdge } from './edges';
import type { ConnectionEdgeEvent, TelemetrySink } from './interfaces';
import { installFetchObserver, resolveDestination } from './observe-fetch';

function capture(): { sink: TelemetrySink; edges: ConnectionEdgeEvent[] } {
  const edges: ConnectionEdgeEvent[] = [];
  const sink: TelemetrySink = {
    aiCall: () => undefined,
    agentActivity: () => undefined,
    runStart: () => undefined,
    runEnd: () => undefined,
    edge: (e) => edges.push(e),
  };
  return { sink, edges };
}

afterEach(() => {
  stopEdgeFlushing();
  setTelemetrySink(null);
});

describe('connection catalog', () => {
  it('has unique ids and endpoints that exist', () => {
    const ids = CONNECTIONS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const known = new Set([...COMPONENTS.map((c) => c.id), ...PROCESSES.map((p) => p.id)]);
    for (const c of CONNECTIONS) {
      expect(known.has(c.from), `${c.id} from ${c.from}`).toBe(true);
      expect(known.has(c.to), `${c.id} to ${c.to}`).toBe(true);
    }
  });

  it('routes a call by destination and the longest matching path', () => {
    expect(httpConnectionFor('api', 'sentinel', '/execution/evaluate')).toBe('api->sentinel:execution-evaluate');
    expect(httpConnectionFor('api', 'sentinel', '/intelligence/latest')).toBe('api->sentinel:intelligence');
    expect(httpConnectionFor('api', 'live-feed', '/candles/option')).toBe('api->live-feed:candles');
    expect(httpConnectionFor('api', 'sentinel', '/something-new')).toBe('api->sentinel:unlisted');
  });

  it('maps tracked agents to their in-process connection only within their own system', () => {
    expect(agentConnectionFor('sentinel', 'emotion')).toBe('sentinel.engine.emotion->sentinel.orchestrator');
    expect(agentConnectionFor('sentinel', 'risk-intelligence')).toBe('sentinel.si.risk-intelligence->sentinel.intelligence-desk');
    expect(agentConnectionFor('autonomous', 'emotion')).toBeUndefined();
    expect(agentConnectionFor(undefined, 'emotion')).toBeUndefined();
  });
});

describe('recordEdge', () => {
  it('accumulates nothing without a sink', () => {
    recordEdge('a->b', { ok: true, latencyMs: 5 });
    const { sink, edges } = capture();
    setTelemetrySink(sink);
    flushEdges();
    expect(edges).toEqual([]);
  });

  it('aggregates a window and hands over deltas', () => {
    const { sink, edges } = capture();
    setTelemetrySink(sink);
    const at = Date.UTC(2026, 11, 14, 5, 0, 10);
    recordEdge('a->b', { ok: true, latencyMs: 10, at });
    recordEdge('a->b', { ok: false, latencyMs: 30, error: 'ECONNREFUSED', at: at + 1_000 });
    recordEdge('a->b', { ok: true, latencyMs: 20, at: at + 2_000 });
    flushEdges();
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      edgeId: 'a->b',
      windowStart: Date.UTC(2026, 11, 14, 5, 0, 0),
      attempts: 3,
      successes: 2,
      failures: 1,
      latencyMsSum: 60,
      latencyMsMax: 30,
      lastSuccessAt: at + 2_000,
      lastErrorAt: at + 1_000,
      lastError: 'ECONNREFUSED',
      observedFrom: 'out',
    });
    flushEdges();
    expect(edges).toHaveLength(1); // the delta was handed over once
  });

  it('withEdge records the outcome and passes results and errors through', async () => {
    const { sink, edges } = capture();
    setTelemetrySink(sink);
    await expect(withEdge('x->y', async () => 42)).resolves.toBe(42);
    await expect(withEdge('x->y', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    flushEdges();
    expect(edges[0]).toMatchObject({ attempts: 2, successes: 1, failures: 1, lastError: 'boom' });
  });

  it('trackAgent inside a Sentinel run records the engine → orchestrator link', async () => {
    const { sink, edges } = capture();
    setTelemetrySink(sink);
    await runAgentRun({ system: 'sentinel', trigger: 'observe' }, async () => {
      await trackAgent('emotion', async () => 'calm');
      return { surfaced: false };
    });
    flushEdges();
    expect(edges.map((e) => e.edgeId)).toEqual(['sentinel.engine.emotion->sentinel.orchestrator']);
  });
});

describe('fetch observer', () => {
  const env = { SENTINEL_SERVICE_URL: 'http://sentinel:4010', DHAN_LIVE_URL: 'http://127.0.0.1:4600' } as NodeJS.ProcessEnv;

  it('resolves configured origins and loopback ports, and ignores the rest', () => {
    const list = [
      { process: 'sentinel' as const, origin: 'http://sentinel:4010', basePath: '', loopbackPort: null },
      { process: 'live-feed' as const, origin: null, basePath: '', loopbackPort: '4600' },
    ];
    expect(resolveDestination(new URL('http://sentinel:4010/execution/evaluate'), list)).toEqual({ process: 'sentinel', path: '/execution/evaluate' });
    expect(resolveDestination(new URL('http://localhost:4600/quotes'), list)).toEqual({ process: 'live-feed', path: '/quotes' });
    expect(resolveDestination(new URL('https://api.stripe.com/v1/customers'), list)).toBeNull();
  });

  it('records real calls with status semantics and leaves other hosts alone', async () => {
    const { sink, edges } = capture();
    setTelemetrySink(sink);
    const original = globalThis.fetch;
    const answers: Record<string, number | 'throw'> = {
      'http://sentinel:4010/execution/evaluate': 200,
      'http://sentinel:4010/observe': 401,
      'http://127.0.0.1:4600/quotes': 'throw',
      'http://127.0.0.1:4600/candles?symbol=NIFTY': 404,
      'http://127.0.0.1:4600/status': 404,
      'http://sentinel:4010/health': 500,
      'https://example.com/x': 500,
    };
    const callers: Array<string | null> = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      callers.push(new Headers(init?.headers).get('x-tradew-caller'));
      const a = answers[input];
      if (a === 'throw') throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      return new Response('{}', { status: a as number });
    }) as typeof fetch;
    const restore = installFetchObserver('api', env);
    try {
      for (const url of Object.keys(answers)) await fetch(url).catch(() => undefined);
    } finally {
      restore();
      globalThis.fetch = original;
    }
    flushEdges();
    const by = new Map(edges.map((e) => [e.edgeId, e]));
    expect(by.get('api->sentinel:execution-evaluate')).toMatchObject({ successes: 1, failures: 0 });
    expect(by.get('api->sentinel:observe')).toMatchObject({ successes: 0, failures: 1 });
    expect(by.get('api->sentinel:observe')?.lastError).toContain('401');
    expect(by.get('api->live-feed:quotes')?.lastError).toContain('ECONNREFUSED');
    // 404 is a working link carrying a negative answer.
    expect(by.get('api->live-feed:candles')).toMatchObject({ successes: 1, failures: 0 });
    // Health probes and foreign hosts are not connections here.
    expect(edges.every((e) => !e.edgeId.includes('health'))).toBe(true);
    // 404 on a fixed endpoint: something else is listening on that port.
    expect(by.get('api->live-feed:status')).toMatchObject({ successes: 0, failures: 1 });
    expect(edges).toHaveLength(5);
    // Observed TradeW-bound calls name their caller; probes and foreign hosts pass through untouched.
    expect(callers.filter((c) => c === 'api')).toHaveLength(5);
    expect(callers.filter((c) => c === null)).toHaveLength(2); // the health probe and the foreign host
  });
});
