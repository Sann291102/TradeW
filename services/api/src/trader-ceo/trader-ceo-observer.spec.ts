/**
 * The Trader CEO inside the observer pass: the order-count matrix.
 *
 *   engine {off, on} × TRADER_CEO_MODE {off, shadow, active}
 *     × CEO {TRADE, WAIT, REJECT, HALTED, throws, no verdict}
 *
 * Invariants (the whole safety case for the CEO):
 *   1. Engine off → zero `execute` calls, whatever the CEO says.
 *   2. Shadow → exactly the baseline (mode off) `execute` calls, same args.
 *   3. Active → a SUBSET of baseline: only TRADE reaches `execute`; the CEO
 *      can withhold an entry, never originate one.
 *   4. A CEO failure → baseline in shadow, NO entry in active (fail closed).
 *   5. Open positions are managed first and never pass through the CEO.
 *   6. The CEO decides in shadow/active even with the engine off.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTelemetrySink } from '@tradew/ai-core';
import { BrainObserverService } from '../autonomous/brain-observer.service';
import type { CeoMode, CeoVerdict } from './ceo-synthesis';

const NOW = new Date('2026-12-10T05:30:00.000Z');

type CeoBehaviour = CeoVerdict | 'throws' | 'no-verdict';

const results = [
  { symbol: 'NIFTY', status: 'scanned', candidates: [{ symbol: 'NIFTY', setupId: 'orb', accepted: true }, { symbol: 'NIFTY', setupId: 'x', accepted: false }] },
  { symbol: 'GOLD', status: 'scanned', candidates: [{ symbol: 'GOLD', setupId: 'trend', accepted: true }] },
];

function run(opts: { engine: boolean; mode: CeoMode; ceo: CeoBehaviour }) {
  if (opts.engine) process.env.AUTONOMOUS_ENGINE_ENABLED = 'true';
  else delete process.env.AUTONOMOUS_ENGINE_ENABLED;
  setTelemetrySink(null);

  const order: string[] = [];
  const journal = {
    record: vi.fn(async () => ({ scanId: 'scan-1' })),
    findCandidateId: vi.fn(async (c: { symbol: string }) => `row-${c.symbol}`),
    recordExecutionOutcome: vi.fn(async (_id: string, _outcome: { refusal: string }) => true),
  };
  const execution = {
    execute: vi.fn(async () => {
      order.push('execute');
      return { executed: true, tradeId: 't', orderId: 'o', refusal: null, detail: null, checks: [] };
    }),
  };
  const positions = {
    manageAll: vi.fn(async () => {
      order.push('manage');
      return { evaluated: 1, trailed: 0, exited: 0, held: 1, errors: 0 };
    }),
  };
  const ceo = {
    mode: () => opts.mode,
    deliberate: vi.fn(async (_scan: unknown, subjects: Array<{ candidateId: string; candidate: { accepted: boolean } }>) => {
      order.push('ceo');
      if (opts.ceo === 'throws') throw new Error('decision table unavailable');
      const m = new Map<string, { decisionId: string; verdict: CeoVerdict; mode: string; fresh: boolean }>();
      if (opts.ceo === 'no-verdict') return m;
      for (const s of subjects) m.set(s.candidateId, { decisionId: `d-${s.candidateId}`, verdict: opts.ceo as CeoVerdict, mode: opts.mode, fresh: true });
      return m;
    }),
  };
  const service = new BrainObserverService(
    { scanAll: vi.fn(async () => results) } as never,
    journal as never,
    { resolveDue: vi.fn() } as never,
    { attach: vi.fn(async () => {}) } as never,
    execution as never,
    positions as never,
    { register: vi.fn(), isLeader: () => true } as never,
    ceo as never,
  );
  Object.defineProperty(service, 'logger', { value: { log: () => {}, warn: () => {}, error: () => {} }, configurable: true });
  return { service, journal, execution, positions, ceo, order };
}

async function executeCalls(opts: { engine: boolean; mode: CeoMode; ceo: CeoBehaviour }) {
  const h = run(opts);
  await h.service.observeTick(NOW);
  return { h, calls: h.execution.execute.mock.calls.map((c) => JSON.stringify(c)) };
}

afterEach(() => {
  delete process.env.AUTONOMOUS_ENGINE_ENABLED;
});

const BEHAVIOURS: CeoBehaviour[] = ['TRADE', 'WAIT', 'REJECT', 'HALTED', 'throws', 'no-verdict'];
const MODES: CeoMode[] = ['off', 'shadow', 'active'];

describe('engine off: zero orders in every cell', () => {
  for (const mode of MODES) {
    for (const ceo of BEHAVIOURS) {
      it(`mode ${mode}, CEO ${ceo}`, async () => {
        const { h, calls } = await executeCalls({ engine: false, mode, ceo });
        expect(calls).toEqual([]);
        expect(h.journal.recordExecutionOutcome).not.toHaveBeenCalled();
      });
    }
  }
});

describe('engine on', () => {
  it('baseline (CEO off) executes every accepted, journalled candidate and never consults the CEO', async () => {
    const { h, calls } = await executeCalls({ engine: true, mode: 'off', ceo: 'WAIT' });
    expect(calls).toHaveLength(2);
    expect(h.ceo.deliberate).not.toHaveBeenCalled();
  });

  for (const ceo of BEHAVIOURS) {
    it(`shadow equals baseline exactly (CEO ${ceo})`, async () => {
      const baseline = await executeCalls({ engine: true, mode: 'off', ceo });
      const shadow = await executeCalls({ engine: true, mode: 'shadow', ceo });
      expect(shadow.calls).toEqual(baseline.calls);
      expect(shadow.h.journal.recordExecutionOutcome.mock.calls.filter((c) => String(c[1].refusal).startsWith('ceo-'))).toEqual([]);
    });
  }

  for (const ceo of BEHAVIOURS) {
    it(`active is a subset of baseline (CEO ${ceo})`, async () => {
      const baseline = await executeCalls({ engine: true, mode: 'off', ceo });
      const active = await executeCalls({ engine: true, mode: 'active', ceo });
      for (const c of active.calls) expect(baseline.calls).toContain(c);
      if (ceo === 'TRADE') {
        expect(active.calls).toEqual(baseline.calls);
      } else {
        expect(active.calls).toEqual([]);
        const refusals = active.h.journal.recordExecutionOutcome.mock.calls.map((c) => c[1].refusal);
        const expected = ceo === 'throws' || ceo === 'no-verdict' ? 'ceo-unavailable' : `ceo-${ceo.toLowerCase()}`;
        expect(refusals).toEqual([expected, expected]);
        expect(active.h.service.status().lastObserve).toMatchObject({ ceoWithheld: 2 });
      }
    });
  }

  it('a CEO failure is counted and degrades the observer, without ending the pass', async () => {
    const { h, calls } = await executeCalls({ engine: true, mode: 'shadow', ceo: 'throws' });
    expect(calls).toHaveLength(2);
    expect(h.service.status().lastObserve).toMatchObject({ ceoErrors: 2, accepted: 2 });
  });
});

describe('ordering and scope', () => {
  it('manages open positions before any CEO call, and the CEO never sees them', async () => {
    const { h } = await executeCalls({ engine: true, mode: 'active', ceo: 'WAIT' });
    expect(h.order[0]).toBe('manage');
    expect(h.positions.manageAll).toHaveBeenCalledTimes(1);
    for (const call of h.ceo.deliberate.mock.calls) {
      const subjects = call[1];
      expect(subjects.every((s) => s.candidate.accepted)).toBe(true);
    }
  });

  it('decides with the engine off in shadow and active, and only on accepted candidates', async () => {
    for (const mode of ['shadow', 'active'] as const) {
      const { h } = await executeCalls({ engine: false, mode, ceo: 'TRADE' });
      expect(h.ceo.deliberate).toHaveBeenCalledTimes(2);
      expect(h.service.status().lastObserve).toMatchObject({ ceoDecided: 2 });
    }
    const off = await executeCalls({ engine: false, mode: 'off', ceo: 'TRADE' });
    expect(off.h.ceo.deliberate).not.toHaveBeenCalled();
  });
});
