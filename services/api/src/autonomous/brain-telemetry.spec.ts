/**
 * The brain's loop reports itself to the admin timeline.
 *
 * `AgentRun` and `AgentActivity` were purpose-built for that timeline and both
 * were EMPTY, because their only writer was the request-driven chat
 * orchestrator. So the console's orbit — the picture of which agents are alive
 * and what they are doing — had nothing to draw for the only agents that
 * actually trade.
 *
 * Asserted through the REAL telemetry bus with a capturing sink, not by
 * spying on the service's own methods: the bus is what decides whether an
 * event survives (it drops activity with no ambient run), so testing around it
 * would pass on code that writes nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTelemetrySink } from '@tradew/ai-core';
import type {
  AgentActivityEvent,
  AgentRunEndEvent,
  AgentRunStartEvent,
} from '@tradew/ai-core';
import { BrainObserverService, OBSERVE_MS } from './brain-observer.service';
import { RECENCY_SECONDS } from '../admin/admin.service';

const NOW = new Date('2026-12-04T05:00:00.000Z');

function captureSink() {
  const activity: AgentActivityEvent[] = [];
  const starts: AgentRunStartEvent[] = [];
  const ends: AgentRunEndEvent[] = [];
  setTelemetrySink({
    recordApiCall: () => {},
    aiCall: () => {},
    agentActivity: (e: AgentActivityEvent) => activity.push(e),
    runStart: (e: AgentRunStartEvent) => starts.push(e),
    runEnd: (e: AgentRunEndEvent) => ends.push(e),
  } as never);
  return { activity, starts, ends };
}

const candidate = (over: Record<string, unknown> = {}) => ({
  symbol: 'NIFTY',
  setupId: 'trend-momentum',
  accepted: true,
  ...over,
});

function harness(over: {
  scanned?: Record<string, unknown>[];
  executed?: boolean;
  refusal?: string | null;
  managed?: Record<string, number>;
  throws?: boolean;
} = {}) {
  const positions = {
    manageAll: vi.fn(async () => {
      if (over.throws) throw new Error('provider exploded');
      return { evaluated: 2, trailed: 1, exited: 0, held: 1, errors: 0, ...over.managed };
    }),
  };
  const scanner = {
    scanAll: vi.fn(async () =>
      over.scanned ?? [{ symbol: 'NIFTY', status: 'scanned', candidates: [candidate()] }],
    ),
  };
  const journal = {
    record: vi.fn(async () => ({ scanId: 'scan-1' })),
    findCandidateId: vi.fn(async () => ({ id: 'cand-1' })),
    recordExecutionOutcome: vi.fn(async () => {}),
  };
  const benchmark = { attach: vi.fn(async () => {}) };
  const execution = {
    execute: vi.fn(async () => ({
      executed: over.executed ?? false,
      refusal: over.refusal ?? 'contract',
      detail: 'stub detail',
    })),
  };
  const resolver = { resolveDue: vi.fn(async () => ({})) };
  const leader = { register: vi.fn(), isLeader: () => true };

  const service = new BrainObserverService(
    scanner as never,
    journal as never,
    resolver as never,
    benchmark as never,
    execution as never,
    positions as never,
    leader as never,
    // Shadow (the default mode): records, changes nothing — so every
    // assertion below is also a check that shadow mode is the baseline.
    { mode: () => 'shadow', deliberate: vi.fn(async () => new Map()) } as never,
  );
  Object.defineProperty(service, 'logger', {
    value: { log: () => {}, warn: () => {}, error: () => {} },
    configurable: true,
  });
  return { service, scanner, journal, execution, positions };
}

let sink: ReturnType<typeof captureSink>;

beforeEach(() => {
  process.env.AUTONOMOUS_ENGINE_ENABLED = 'true';
  sink = captureSink();
  vi.clearAllMocks();
});

afterEach(() => {
  setTelemetrySink(null);
  delete process.env.AUTONOMOUS_ENGINE_ENABLED;
});

describe('the brain reports its pass as an AgentRun', () => {
  it('opens exactly one run per pass, not one per symbol', async () => {
    // A run per symbol would multiply the rows by six and still not say
    // whether the loop itself ticked.
    const h = harness({
      scanned: [
        { symbol: 'NIFTY', status: 'scanned', candidates: [] },
        { symbol: 'BANKNIFTY', status: 'scanned', candidates: [] },
        { symbol: 'SENSEX', status: 'scanned', candidates: [] },
      ],
    });
    await h.service.observeTick(NOW);

    expect(sink.starts).toHaveLength(1);
    expect(sink.ends).toHaveLength(1);
  });

  it('files under its own system, not Sentinel’s', async () => {
    // The brain runs BESIDE Sentinel on the same market. One orbit drawn from
    // two independent agent sets would be readable as neither.
    await harness().service.observeTick(NOW);

    expect(sink.starts[0]!.system).toBe('autonomous');
    expect(sink.starts[0]!.trigger).toBe('observe');
  });

  it('closes the run even when the pass throws', async () => {
    // The error row is the most interesting one in the table and the one an
    // emit at the end of the happy path never writes.
    const h = harness({ throws: true });
    await h.service.observeTick(NOW);

    expect(sink.ends).toHaveLength(1);
    expect(sink.ends[0]!.status).toBe('error');
    expect(sink.ends[0]!.error).toContain('provider exploded');
  });

  it('does not let a thrown pass escape the tick', async () => {
    const h = harness({ throws: true });
    await expect(h.service.observeTick(NOW)).resolves.toBeUndefined();
  });

  it('counts the run as surfaced only when a TRADE was placed', async () => {
    // "Surfaced" is "this run produced its output". For the brain that output
    // is a trade, not an accepted candidate — the gap between accepting and
    // trading is the whole fault this work exists to expose.
    const refused = harness({ executed: false, refusal: 'contract' });
    await refused.service.observeTick(NOW);
    expect(sink.ends[0]!.surfaced).toBe(false);

    sink = captureSink();
    const traded = harness({ executed: true, refusal: null });
    await traded.service.observeTick(NOW);
    expect(sink.ends[0]!.surfaced).toBe(true);
  });

  it('claims no confidence, because the brain has none to report', async () => {
    // It decides by rule confirmation. A number here would be invented.
    await harness().service.observeTick(NOW);
    expect(sink.ends[0]!.confidence).toBeUndefined();
  });

  it('names every agent that actually ran', async () => {
    await harness().service.observeTick(NOW);

    expect(sink.ends[0]!.agentsRan.sort()).toEqual([
      'autonomous-brain',
      'autonomous-position-manager',
      'autonomous-setup-scanner',
    ]);
  });
});

describe('the brain reports what each agent did', () => {
  const states = (agent: string) =>
    sink.activity.filter((a) => a.agent === agent).map((a) => a.state);

  it('reports the position manager before the scanner, every pass', async () => {
    // Money already committed is advanced first; a slow provider on the scan
    // must never delay it. The order of the rows is that guarantee, visible.
    await harness().service.observeTick(NOW);

    const order = sink.activity.map((a) => a.agent);
    expect(order.indexOf('autonomous-position-manager')).toBeLessThan(
      order.indexOf('autonomous-setup-scanner'),
    );
  });

  it('carries the real management figures, not a label', async () => {
    const h = harness({ managed: { evaluated: 3, trailed: 2, exited: 1, held: 0, errors: 0 } });
    await h.service.observeTick(NOW);

    const done = sink.activity.find(
      (a) => a.agent === 'autonomous-position-manager' && a.state === 'done',
    );
    expect(done!.detail).toContain('3 open');
    expect(done!.detail).toContain('2 trailed');
    expect(done!.detail).toContain('1 exited');
  });

  it('carries the real scan figures', async () => {
    const h = harness({
      scanned: [
        { symbol: 'NIFTY', status: 'scanned', candidates: [candidate(), candidate({ accepted: false })] },
        { symbol: 'GOLD', status: 'skipped', candidates: [] },
      ],
    });
    await h.service.observeTick(NOW);

    const done = sink.activity.find(
      (a) => a.agent === 'autonomous-setup-scanner' && a.state === 'done',
    );
    expect(done!.detail).toContain('2 candidate(s)');
    expect(done!.detail).toContain('1 accepted');
  });

  it('draws a placed order as travelling to the OMS', async () => {
    // `sending` with a peer is what the orbit animates along the connector. A
    // refusal travels nowhere, so it must not be drawn as if it had.
    const h = harness({ executed: true, refusal: null });
    await h.service.observeTick(NOW);

    const sent = sink.activity.find((a) => a.agent === 'autonomous-brain' && a.state === 'sending');
    expect(sent!.peer).toBe('order-service');
    expect(sent!.detail).toContain('PAPER entry placed');
  });

  it('draws a refusal as going nowhere, and names the gate', async () => {
    const h = harness({ executed: false, refusal: 'feed-fresh' });
    await h.service.observeTick(NOW);

    const idle = sink.activity.find((a) => a.agent === 'autonomous-brain' && a.state === 'idle');
    expect(idle!.detail).toContain('feed-fresh');
    expect(idle!.peer).toBeUndefined();
    expect(states('autonomous-brain')).toEqual(['thinking', 'idle']);
  });

  it('says nothing about an already-executed candidate', async () => {
    // Re-seeing a candidate it has already acted on is the idempotency guard
    // working, not an event.
    const h = harness({ executed: false, refusal: 'already-executed' });
    await h.service.observeTick(NOW);

    expect(states('autonomous-brain')).toEqual(['thinking']);
  });

  it('reports the scan even when the engine is disarmed', async () => {
    // Observation and execution are separate powers. With the engine off the
    // brain still watches, and the orbit must still show it alive.
    delete process.env.AUTONOMOUS_ENGINE_ENABLED;
    await harness().service.observeTick(NOW);

    expect(states('autonomous-setup-scanner')).toEqual(['thinking', 'done']);
    expect(states('autonomous-brain')).toEqual([]);
  });

  it('correlates every row to the pass that produced it', async () => {
    // An activity row with no run to belong to is dropped by the bus and would
    // render as a ghost node, so this is what proves the rows will appear.
    const h = harness({ executed: true, refusal: null });
    await h.service.observeTick(NOW);

    const runId = sink.starts[0]!.runId;
    expect(sink.activity.length).toBeGreaterThan(0);
    expect(sink.activity.every((a) => a.runId === runId)).toBe(true);
    expect(sink.activity.every((a) => a.system === 'autonomous')).toBe(true);
  });

  it('reports the manager’s work even on a pass that scans nothing', async () => {
    const h = harness({ scanned: [] });
    await h.service.observeTick(NOW);

    expect(states('autonomous-position-manager')).toEqual(['thinking', 'done']);
  });
});

describe('the console can actually see a polled loop', () => {
  it('looks back further than the brain’s own cadence', () => {
    // `agentStates` decides what "right now" means. Sentinel's 30 s default is
    // right for a request-driven system; against a 60-second loop it reports
    // every agent idle for most of every minute, which reads "between passes"
    // as "not running" — the exact confusion this screen exists to end.
    expect(RECENCY_SECONDS.autonomous! * 1000).toBeGreaterThan(OBSERVE_MS);
  });

  it('still goes grey within a few minutes of a loop that really stopped', () => {
    // A window so wide that a dead loop looks alive is no better than one so
    // narrow that a live one looks dead.
    expect(RECENCY_SECONDS.autonomous! * 1000).toBeLessThanOrEqual(OBSERVE_MS * 3);
  });
});
