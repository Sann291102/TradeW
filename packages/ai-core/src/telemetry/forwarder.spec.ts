import { describe, expect, it, vi } from 'vitest';
import { createForwardingSink, forwardingSinkFromEnv, TELEMETRY_INGEST_PATH, type TelemetryBatch } from './forwarder';
import { emitHeartbeat, setTelemetrySink } from './bus';

function okFetch(batches: TelemetryBatch[]) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    batches.push(JSON.parse(String(init.body)));
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
}

describe('forwarding telemetry sink', () => {
  it('has no default destination: no URL or no token means no sink at all', () => {
    expect(forwardingSinkFromEnv('sentinel', 'SERVICE_TOKEN', {})).toBeNull();
    expect(forwardingSinkFromEnv('sentinel', 'SERVICE_TOKEN', { TELEMETRY_INGEST_URL: 'http://127.0.0.1:4100' })).toBeNull();
    expect(forwardingSinkFromEnv('sentinel', 'SERVICE_TOKEN', { SERVICE_TOKEN: 'x'.repeat(32) })).toBeNull();
    expect(
      forwardingSinkFromEnv('sentinel', 'SERVICE_TOKEN', { TELEMETRY_INGEST_URL: 'http://127.0.0.1:4100', SERVICE_TOKEN: 'x'.repeat(32) }),
    ).not.toBeNull();
  });

  it('posts one batch with every event kind to the ingest path, with the token', async () => {
    const batches: TelemetryBatch[] = [];
    const fetchImpl = okFetch(batches);
    const sink = createForwardingSink({ url: 'http://api:4100/', token: 't', source: 'sentinel', fetchImpl });
    sink.runStart({ runId: 'r', system: 'sentinel', trigger: 'observe', at: 1 });
    sink.agentActivity({ runId: 'r', system: 'sentinel', agent: 'emotion', state: 'thinking', at: 2 });
    sink.heartbeat({ componentId: 'sentinel.orchestrator', status: 'ok', at: 3 });
    await sink.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(`http://api:4100${TELEMETRY_INGEST_PATH}`);
    expect((init.headers as Record<string, string>)['x-service-token']).toBe('t');
    expect(batches[0].source).toBe('sentinel');
    expect(batches[0].runStarts).toHaveLength(1);
    expect(batches[0].activity).toHaveLength(1);
    expect(batches[0].heartbeats).toHaveLength(1);
    expect(sink.stats().pending).toBe(0);
  });

  it('keeps the batch on failure and sends it with the next flush', async () => {
    let fail = true;
    const batches: TelemetryBatch[] = [];
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      if (fail) throw new Error('connect ECONNREFUSED');
      batches.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const errors: string[] = [];
    const sink = createForwardingSink({ url: 'http://api', token: 't', source: 'sentinel', fetchImpl, onError: (m) => errors.push(m) });
    sink.heartbeat({ componentId: 'a', status: 'ok', at: 1 });
    await sink.flush();
    expect(sink.stats().failedBatches).toBe(1);
    expect(sink.stats().pending).toBe(1);
    expect(errors[0]).toContain('ECONNREFUSED');
    fail = false;
    sink.heartbeat({ componentId: 'b', status: 'ok', at: 2 });
    await sink.flush();
    expect(batches[0].heartbeats.map((h) => h.componentId)).toEqual(['a', 'b']);
    expect(sink.stats().pending).toBe(0);
  });

  it('caps each buffer, drops the OLDEST events, and reports how many it dropped', async () => {
    const batches: TelemetryBatch[] = [];
    const sink = createForwardingSink({ url: 'http://api', token: 't', source: 's', maxBuffer: 3, fetchImpl: okFetch(batches) });
    for (let i = 0; i < 5; i++) sink.heartbeat({ componentId: `c${i}`, status: 'ok', at: i });
    expect(sink.stats().dropped).toBe(2);
    await sink.flush();
    expect(batches[0].heartbeats.map((h) => h.componentId)).toEqual(['c2', 'c3', 'c4']);
    expect(batches[0].dropped).toBe(2);
    expect(sink.stats().dropped).toBe(0);
  });

  it('sends at most maxPerBatch events per POST and drains the rest on later flushes', async () => {
    const batches: TelemetryBatch[] = [];
    const sink = createForwardingSink({ url: 'http://api', token: 't', source: 's', maxPerBatch: 4, fetchImpl: okFetch(batches) });
    for (let i = 0; i < 6; i++) sink.agentActivity({ runId: 'r', system: 's', agent: 'a', state: 'done', at: i });
    sink.heartbeat({ componentId: 'h', status: 'ok', at: 0 });
    await sink.flush();
    expect(batches[0].heartbeats).toHaveLength(1);
    expect(batches[0].activity).toHaveLength(3);
    await sink.flush();
    expect(batches[1].activity).toHaveLength(3);
    expect(sink.stats().pending).toBe(0);
  });

  it('treats a non-2xx answer as a failure', async () => {
    const fetchImpl = vi.fn(async () => new Response('no', { status: 401 })) as unknown as typeof fetch;
    const sink = createForwardingSink({ url: 'http://api', token: 'bad', source: 's', fetchImpl });
    sink.heartbeat({ componentId: 'a', status: 'ok', at: 1 });
    await sink.flush();
    expect(sink.stats().lastError).toContain('401');
    expect(sink.stats().pending).toBe(1);
  });

  it('emitHeartbeat reaches an installed sink and is a no-op without one', () => {
    setTelemetrySink(null);
    expect(() => emitHeartbeat('x', 'ok')).not.toThrow();
    const sink = createForwardingSink({ url: 'http://api', token: 't', source: 's', fetchImpl: okFetch([]) });
    setTelemetrySink(sink);
    emitHeartbeat('sentinel.market-watch', 'degraded', { detail: 'd'.repeat(400) });
    expect(sink.stats().pending).toBe(1);
    setTelemetrySink(null);
  });
});
