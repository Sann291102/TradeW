/**
 * An accepted candidate must never be silently skipped.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 *
 * On 2026-12-04 every one of the brain's accepted candidates — all five symbols,
 * not one in particular — showed `executionCheckedAt = null` and no refusal. It
 * read as "nothing downstream ever evaluates them". The measured cause was a
 * missing migration: every outcome write failed into a swallowed `warn`. But
 * the investigation also found three places in `observeTick` where an accepted
 * candidate could genuinely vanish with no record, whatever the schema:
 *
 *   1. `execute` THROWS. The throw escaped the candidate loop, aborted the whole
 *      pass, and recorded nothing. Symbols are walked in registry order with
 *      GOLD last, so one earlier symbol's throw starved every later one.
 *   2. The candidate has no journalled row (`findCandidateId` → null). A bare
 *      `continue`: no log, no count.
 *   3. The outcome was computed and then not persisted. The caller was never
 *      told, so it could not count it.
 *
 * Each is pinned below. None widens a gate: every one still ends in a refusal
 * and no order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTelemetrySink } from '@tradew/ai-core';
import { BrainObserverService } from './brain-observer.service';

const NOW = new Date('2026-12-04T05:00:00.000Z');

const cand = (symbol: string, over: Record<string, unknown> = {}) => ({
  symbol,
  setupId: 'trend-momentum',
  accepted: true,
  ...over,
});
const scanned = (symbol: string, over: Record<string, unknown> = {}) => ({
  symbol,
  status: 'scanned',
  candidates: [cand(symbol, over)],
});

function harness(over: {
  results: Record<string, unknown>[];
  rowFor?: (c: { symbol: string }) => string | null;
  execute?: (id: string, c: { symbol: string }) => Promise<unknown>;
  persist?: (id: string) => Promise<boolean>;
  attach?: (symbol: string) => Promise<void>;
}) {
  const warn = vi.fn();
  const error = vi.fn();
  const journal = {
    record: vi.fn(async () => ({ scanId: 'scan-1' })),
    findCandidateId: vi.fn(async (c: { symbol: string }) =>
      over.rowFor ? over.rowFor(c) : `row-${c.symbol}`,
    ),
    recordExecutionOutcome: vi.fn(async (id: string) => (over.persist ? over.persist(id) : true)),
  };
  const execution = {
    execute: vi.fn(async (id: string, c: { symbol: string }) =>
      over.execute
        ? over.execute(id, c)
        : { executed: false, tradeId: null, orderId: null, refusal: 'sizing-refused', detail: 'stub', checks: [] },
    ),
  };
  const service = new BrainObserverService(
    { scanAll: vi.fn(async () => over.results) } as never,
    journal as never,
    { resolveDue: vi.fn() } as never,
    { attach: vi.fn(async (_scan: string, symbol: string) => over.attach?.(symbol)) } as never,
    execution as never,
    { manageAll: vi.fn(async () => ({ evaluated: 0, trailed: 0, exited: 0, held: 0, errors: 0 })) } as never,
    { register: vi.fn(), isLeader: () => true } as never,
    // Shadow (the default mode): every assertion here doubles as a check that
    // a shadow-mode Trader CEO changes nothing about execution.
    { mode: () => 'shadow', deliberate: vi.fn(async () => new Map()) } as never,
  );
  Object.defineProperty(service, 'logger', {
    value: { log: () => {}, warn, error },
    configurable: true,
  });
  return { service, journal, execution, warn, error };
}

beforeEach(() => {
  process.env.AUTONOMOUS_ENGINE_ENABLED = 'true';
  setTelemetrySink(null);
});

afterEach(() => {
  delete process.env.AUTONOMOUS_ENGINE_ENABLED;
});

describe('a throw from execute does not end the pass', () => {
  const throwsFor = (bad: string) => async (_id: string, c: { symbol: string }) => {
    if (c.symbol === bad) throw new Error('connection reset');
    return { executed: false, tradeId: null, orderId: null, refusal: 'sizing-refused', detail: 'stub', checks: [] };
  };

  it('still reaches GOLD, the last symbol, after an earlier symbol throws', async () => {
    const h = harness({
      results: [scanned('NIFTY'), scanned('BANKNIFTY'), scanned('GOLD')],
      execute: throwsFor('NIFTY'),
    });
    await h.service.observeTick(NOW);

    const reached = h.execution.execute.mock.calls.map((c) => (c[1] as { symbol: string }).symbol);
    expect(reached).toEqual(['NIFTY', 'BANKNIFTY', 'GOLD']);
  });

  it('records the throw as a refusal against that candidate, with the reason', async () => {
    const h = harness({ results: [scanned('NIFTY')], execute: throwsFor('NIFTY') });
    await h.service.observeTick(NOW);

    expect(h.journal.recordExecutionOutcome).toHaveBeenCalledTimes(1);
    const [id, outcome] = h.journal.recordExecutionOutcome.mock.calls[0] as unknown as [
      string,
      { refusal: string; detail: string; checks: { id: string; passed: boolean }[] },
    ];
    expect(id).toBe('row-NIFTY');
    expect(outcome.refusal).toBe('execution-error');
    expect(outcome.detail).toContain('connection reset');
    expect(outcome.checks).toEqual([expect.objectContaining({ id: 'execution', passed: false })]);
  });

  it('counts it, and never reports it as a trade', async () => {
    const h = harness({ results: [scanned('NIFTY')], execute: throwsFor('NIFTY') });
    await h.service.observeTick(NOW);

    expect(h.service.status().lastObserve).toMatchObject({ executionErrors: 1, accepted: 1 });
    expect(h.error).toHaveBeenCalled();
  });
});

describe('an accepted candidate with no journalled row is not silently dropped', () => {
  it('warns, counts it, and does not attempt execution', async () => {
    const h = harness({ results: [scanned('GOLD')], rowFor: () => null });
    await h.service.observeTick(NOW);

    expect(h.execution.execute).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('GOLD'));
    expect(h.service.status().lastObserve).toMatchObject({ unjournalled: 1, accepted: 1 });
  });

  it('keeps going to the next symbol', async () => {
    const h = harness({
      results: [scanned('NIFTY'), scanned('GOLD')],
      rowFor: (c) => (c.symbol === 'NIFTY' ? null : 'row-GOLD'),
    });
    await h.service.observeTick(NOW);

    expect(h.execution.execute).toHaveBeenCalledTimes(1);
    expect(h.execution.execute.mock.calls[0]![1]).toMatchObject({ symbol: 'GOLD' });
  });
});

describe('an outcome that could not be persisted is counted, not just warned about', () => {
  it('counts every dropped write and raises one pass-level error', async () => {
    const h = harness({
      results: [scanned('NIFTY'), scanned('GOLD')],
      persist: async () => false,
    });
    await h.service.observeTick(NOW);

    expect(h.service.status().lastObserve).toMatchObject({ outcomeWriteFailures: 2 });
    expect(h.error).toHaveBeenCalledWith(expect.stringContaining('NOT persisted'));
  });

  it('stays quiet when every write lands', async () => {
    const h = harness({ results: [scanned('NIFTY'), scanned('GOLD')] });
    await h.service.observeTick(NOW);

    expect(h.service.status().lastObserve).toMatchObject({
      outcomeWriteFailures: 0,
      executionErrors: 0,
      unjournalled: 0,
    });
    expect(h.error).not.toHaveBeenCalled();
  });
});

describe('a benchmark failure does not end the pass', () => {
  it('still executes later symbols when the benchmark attach throws', async () => {
    const h = harness({
      results: [scanned('NIFTY'), scanned('GOLD')],
      attach: async (symbol) => {
        if (symbol === 'NIFTY') throw new Error('benchmark down');
      },
    });
    await h.service.observeTick(NOW);

    const reached = h.execution.execute.mock.calls.map((c) => (c[1] as { symbol: string }).symbol);
    expect(reached).toEqual(['NIFTY', 'GOLD']);
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('benchmark attach failed'));
  });
});

describe('what this change deliberately does not do', () => {
  it('does not stamp a refusal on candidates the disarmed engine never looked at', async () => {
    // With the engine off no gate ran. Writing `execution-disabled` onto every
    // accepted candidate every minute would flood the refusal buckets that the
    // learning report groups by, and would make "never evaluated" look the same
    // as "evaluated and refused". `accepted - checked` already says it.
    delete process.env.AUTONOMOUS_ENGINE_ENABLED;
    const h = harness({ results: [scanned('GOLD')] });
    await h.service.observeTick(NOW);

    expect(h.execution.execute).not.toHaveBeenCalled();
    expect(h.journal.recordExecutionOutcome).not.toHaveBeenCalled();
  });

  it('does not stamp an already-executed candidate as a refusal', async () => {
    const h = harness({
      results: [scanned('NIFTY')],
      execute: async () => ({
        executed: false, tradeId: 't', orderId: 'o', refusal: 'already-executed', detail: 'x', checks: [],
      }),
    });
    await h.service.observeTick(NOW);

    expect(h.journal.recordExecutionOutcome).not.toHaveBeenCalled();
  });
});
