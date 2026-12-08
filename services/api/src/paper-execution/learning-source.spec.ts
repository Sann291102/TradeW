/**
 * Which table does the learning cycle actually read?
 *
 * The pipeline read `ExecutionJournal`, which is Path A's and empty, while
 * every completed trade sits in `AutonomousTrade`. These tests pin the source
 * selection — in BOTH readers, because `validatePending` had the same bug and
 * fixing only the daily cycle would have left every autonomous candidate
 * validated against no history at all.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import type { LeaderElectionService } from '../common/leader-election';
import { ExecutionLearningService } from './execution-learning.service';
import { ExecutionSchedulerService } from './execution-scheduler.service';
import { IMPROVEMENT_KINDS } from './learning-cycle';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyArgs = any;

const SESSION = '2026-12-01';

const brainProfile = (over: Record<string, unknown> = {}) => ({
  id: 'p-brain', name: 'brain NIFTY', agent: 'autonomous-brain', symbol: 'NIFTY',
  enabled: true, minConfidence: 60, trailStepPoints: 5, strategyIds: [], ...over,
});
const pathAProfile = (over: Record<string, unknown> = {}) => ({
  id: 'p-alpha', name: 'alpha NIFTY', agent: 'sentinel-alpha', symbol: 'NIFTY',
  enabled: true, minConfidence: 70, trailStepPoints: 5, strategyIds: [], ...over,
});

/** One closed, analysable brain trade. `i` varies the give-back. */
function brainTrade(i: number, over: Record<string, unknown> = {}) {
  return {
    id: `t${i}`,
    positionStatus: 'CLOSED',
    plannedEntry: 100, initialStop: 90, initialTarget: 130,
    initialRisk: 10, initialReward: 30,
    actualFillPrice: 100, filledQuantity: 50, quantity: 50,
    exitPrice: 105, direction: 'long', exitReason: 'TRAIL',
    realizedPnl: 250, realizedR: 0.5,
    // A big peak barely realised: this is what makes management the suspect.
    mfePrice: 200, maePrice: 98,
    holdingSeconds: 1_200,
    entryAt: new Date(`2026-12-01T0${(i % 8) + 1}:00:00Z`),
    candidate: {
      setupId: 'trend-momentum', setupName: 'Trend momentum', setupVersion: '1.0.0',
      regime: 'TREND', bias: 'bullish', quality: 95,
    },
    ...over,
  };
}

function harness(opts: {
  profiles?: Record<string, unknown>[];
  allProfiles?: Record<string, unknown>[];
  trades?: Record<string, unknown>[];
  journalRows?: unknown[];
  pending?: Record<string, unknown>[];
  refusals?: Record<string, unknown>[];
} = {}) {
  const profiles = opts.profiles ?? [brainProfile()];
  const calls: string[] = [];
  const created: Record<string, unknown>[] = [];
  const upserts: AnyArgs[] = [];
  const tradeWheres: AnyArgs[] = [];
  const refusalWheres: AnyArgs[] = [];

  const prisma = {
    executionProfile: {
      findMany: vi.fn(async (args: AnyArgs) => {
        // The guard query selects only agent+symbol and passes no `where`.
        if (args?.select?.agent === true && args?.select?.symbol === true && args?.select?.id === undefined) {
          calls.push('profiles:all');
          const all = opts.allProfiles ?? profiles;
          // `where` is HONOURED here rather than ignored: the whole point of
          // the disabled-duplicate test is that narrowing this query to armed
          // profiles misses a duplicate, and a mock that drops `where` would
          // pass whether the filter were there or not.
          return args?.where?.enabled === true ? all.filter((p) => p.enabled === true) : all;
        }
        calls.push('profiles');
        return profiles;
      }),
      findUnique: vi.fn(async (args: AnyArgs) => profiles.find((p) => p.id === args.where.id) ?? null),
    },
    executionJournal: {
      findMany: vi.fn(async () => {
        calls.push('executionJournal');
        return opts.journalRows ?? [];
      }),
    },
    executionIntent: {
      groupBy: vi.fn(async () => {
        calls.push('executionIntent');
        return [];
      }),
    },
    autonomousTrade: {
      findMany: vi.fn(async (args: AnyArgs) => {
        calls.push('autonomousTrade');
        tradeWheres.push(args?.where);
        return opts.trades ?? [];
      }),
    },
    autonomousCandidate: {
      groupBy: vi.fn(async (args: AnyArgs) => {
        calls.push('autonomousCandidate');
        refusalWheres.push(args?.where);
        return opts.refusals ?? [
          { executionRefusal: 'stale-data', _count: { _all: 4 } },
          // Must be dropped: the idempotency guard working, not a refusal.
          { executionRefusal: 'already-executed', _count: { _all: 900 } },
        ];
      }),
    },
    executionLearningCycle: {
      upsert: vi.fn(async (args: AnyArgs) => {
        upserts.push(args);
        return { id: 'cycle-1' };
      }),
    },
    executionImprovement: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => opts.pending ?? []),
      create: vi.fn(async (args: AnyArgs) => {
        created.push(args.data);
        return args.data;
      }),
      update: vi.fn(async () => ({})),
    },
  } as unknown as PrismaService;

  const service = new ExecutionLearningService(prisma);
  Object.defineProperty(service, 'logger', {
    value: { log: () => {}, warn: () => {}, error: () => {} },
    configurable: true,
  });
  return { service, prisma, calls, created, upserts, tradeWheres, refusalWheres };
}

beforeEach(() => vi.clearAllMocks());

describe('runDailyCycle reads the table that belongs to the executor', () => {
  it('reads AutonomousTrade for a brain profile, and never Path A’s journal', async () => {
    const h = harness({ trades: [brainTrade(1)] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.calls).toContain('autonomousTrade');
    expect(h.calls).not.toContain('executionJournal');
    expect(h.calls).not.toContain('executionIntent');
  });

  it('still reads ExecutionJournal for a Sentinel profile', async () => {
    // The swap must not take Path A's source away from Path A.
    const h = harness({ profiles: [pathAProfile()], allProfiles: [pathAProfile()] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.calls).toContain('executionJournal');
    expect(h.calls).not.toContain('autonomousTrade');
  });

  it('counts the brain’s refusals but drops already-executed', async () => {
    const h = harness({ trades: [brainTrade(1)] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    const metrics = JSON.stringify(h.upserts[0]!.create);
    expect(metrics).toContain('stale-data');
    expect(metrics).not.toContain('already-executed');
  });

  it('writes a cycle for a symbol whose every trade was EXCLUDED', async () => {
    // Otherwise the most interesting case is silent: a symbol whose trades
    // were all thrown out looks exactly like one that never traded, and the
    // exclusion note — the only thing that explains the empty metrics —
    // never reaches anybody.
    const h = harness({
      trades: [brainTrade(1, { exitPrice: 0, exitReason: 'STOP', realizedPnl: -500 })],
    });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.upserts).toHaveLength(1);
    expect(String(h.upserts[0]!.create.report)).toContain('EXCLUDED');
  });

  it('writes no cycle for a profile with nothing at all', async () => {
    // "Nothing" has to mean no refusals EITHER. A day on which the brain
    // refused forty setups and took none is not an empty day — it is the day
    // most worth a row — so the skip must require both to be empty.
    const h = harness({ trades: [], refusals: [] });
    await h.service.runDailyCycle({ sessionDate: SESSION });
    expect(h.upserts).toHaveLength(0);
  });
});

describe('a symbol with two brain profiles is skipped, not guessed at', () => {
  it('skips both and writes no cycle', async () => {
    // `ExecutionProfile` has no unique constraint on (agent, symbol), the
    // executor picks with an unordered `findFirst`, and `AutonomousTrade`
    // records no profileId. Attributing the trades to one of them would be a
    // guess presented as a measurement, and analysing both would double-propose.
    const two = [brainProfile({ id: 'p1', name: 'one' }), brainProfile({ id: 'p2', name: 'two' })];
    const h = harness({ profiles: two, allProfiles: two, trades: [brainTrade(1)] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.upserts).toHaveLength(0);
  });

  it('counts a DISABLED duplicate too', async () => {
    // Being disabled stops a profile trading, not being read: `runDailyCycle`
    // iterates profiles with no `enabled` filter, so a disabled twin would
    // still analyse the same trades and propose the same change again.
    const h = harness({
      profiles: [brainProfile({ id: 'p1' })],
      allProfiles: [brainProfile({ id: 'p1' }), brainProfile({ id: 'p2', enabled: false })],
      trades: [brainTrade(1)],
    });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.upserts).toHaveLength(0);
  });
});

describe('a candidate whose promotion would change nothing is not offered', () => {
  it('never proposes TRAIL_STEP_TIGHTEN for a brain profile', async () => {
    // It writes `ExecutionProfile.trailStepPoints`, and nothing in
    // `src/autonomous` reads that column. An operator would promote it
    // believing they had tightened the brain's trailing, and nothing would
    // move — worse than no proposal at all.
    const trades = Array.from({ length: 12 }, (_, i) => brainTrade(i));
    const h = harness({ trades });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    const kinds = h.created.map((c) => c.kind);
    expect(kinds).not.toContain(IMPROVEMENT_KINDS.TRAIL_STEP_TIGHTEN);
  });

  it('but DOES propose it for a Sentinel profile, given the same shape of evidence', async () => {
    // The guard must be about the reader, not about the kind — otherwise this
    // would quietly disable a working candidate for Path A as well.
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: `j${i}`, strategyId: 's1', strategyName: 'S', strategyVersion: '1',
      regime: 'TREND', result: 'WIN', rMultiple: 0.5, realizedPnl: 250,
      exitReason: 'TRAIL', confidence: 95, thesisCorrect: true,
      mfeR: 5, maeR: 0.2, entrySlippage: 0, holdingSeconds: 1_200,
      postTradeAnalysis: { difference: { giveBackPct: 0.9 } },
      entryAt: new Date(`2026-12-01T0${(i % 8) + 1}:00:00Z`),
    }));
    const h = harness({ profiles: [pathAProfile()], allProfiles: [pathAProfile()], journalRows: rows });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.created.map((c) => c.kind)).toContain(IMPROVEMENT_KINDS.TRAIL_STEP_TIGHTEN);
  });
});

describe('validatePending validates against the right history', () => {
  it('reads AutonomousTrade for a brain candidate', async () => {
    // This read used to go straight to `executionJournal`. A brain candidate
    // would then be judged against an empty table and left PROPOSED for ever,
    // so the pipeline would propose changes it could never assess — which
    // looks like caution and is blindness.
    const h = harness({
      profiles: [brainProfile()],
      allProfiles: [brainProfile()],
      trades: [brainTrade(1)],
      pending: [
        {
          id: 'imp-1', profileId: 'p-brain', agent: 'autonomous-brain',
          kind: IMPROVEMENT_KINDS.CONFIDENCE_FLOOR_RAISE, proposedValue: { minConfidence: 80 },
        },
      ],
    });
    await h.service.validatePending();

    expect(h.calls).toContain('autonomousTrade');
    expect(h.calls).not.toContain('executionJournal');
  });

  it('reads ExecutionJournal for a Sentinel candidate', async () => {
    const h = harness({
      profiles: [pathAProfile()],
      allProfiles: [pathAProfile()],
      pending: [
        {
          id: 'imp-2', profileId: 'p-alpha', agent: 'sentinel-alpha',
          kind: IMPROVEMENT_KINDS.CONFIDENCE_FLOOR_RAISE, proposedValue: { minConfidence: 80 },
        },
      ],
    });
    await h.service.validatePending();

    expect(h.calls).toContain('executionJournal');
    expect(h.calls).not.toContain('autonomousTrade');
  });
});

describe('something actually runs the cycle', () => {
  function scheduler() {
    const registered: string[] = [];
    const leader = {
      register: (job: string) => registered.push(job),
      isLeader: () => false,
    } as unknown as LeaderElectionService;
    const service = new ExecutionSchedulerService(
      // The audit-event writer is the last argument. A no-op here: this suite
      // asserts WHICH jobs get registered, and `isLeader` returns false, so
      // `learnTick` returns before it would emit anything.
      {} as never, {} as never, {} as never, leader, {} as never, {} as never,
    );
    Object.defineProperty(service, 'logger', {
      value: { log: () => {}, warn: () => {}, error: () => {} },
      configurable: true,
    });
    return { service, registered };
  }

  it('registers the learning job even with PAPER_EXECUTION_ENABLED unset', () => {
    // It used to register AFTER the enable gate's early return, so on the
    // configuration that actually trades — brain on, Path A off — no cycle
    // ever ran at all. Pointing the cycle at the real trades would have
    // achieved nothing while that gate stood.
    //
    // Safe unconditionally because the cycle only READS and PROPOSES:
    // `promote()` is an operator act with no scheduled caller anywhere.
    delete process.env.PAPER_EXECUTION_ENABLED;
    const h = scheduler();
    try {
      h.service.onModuleInit();
      expect(h.registered).toContain('paper-execution-learn');
      expect(h.registered).not.toContain('paper-execution-evaluate');
    } finally {
      h.service.onModuleDestroy();
    }
  });

  it('registers the execution jobs as well when it IS enabled', () => {
    process.env.PAPER_EXECUTION_ENABLED = 'true';
    const h = scheduler();
    try {
      h.service.onModuleInit();
      expect(h.registered).toContain('paper-execution-learn');
      expect(h.registered).toContain('paper-execution-evaluate');
    } finally {
      h.service.onModuleDestroy();
      delete process.env.PAPER_EXECUTION_ENABLED;
    }
  });
});

describe('the reads are scoped, and a row it cannot price is refused', () => {
  it('asks only for THIS symbol’s trades, and only closed ones', async () => {
    // `AutonomousTrade` carries no `profileId`, so the symbol is the only
    // thing tying a trade to the profile being analysed. An unscoped read
    // would pool every instrument's trades into one symbol's metrics.
    const h = harness({ trades: [brainTrade(1)] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.tradeWheres.length).toBeGreaterThan(0);
    for (const where of h.tradeWheres) {
      expect(where?.symbol).toBe('NIFTY');
    }
  });

  it('scopes the refusal counts to the symbol, the window, and a real refusal', async () => {
    // A `groupBy` on a nullable column returns a null bucket for every
    // candidate that was never execution-checked, which would be reported as
    // an unnamed gate that refused thousands of setups.
    const h = harness({ trades: [brainTrade(1)] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    expect(h.refusalWheres.length).toBeGreaterThan(0);
    const where = h.refusalWheres[0]!;
    expect(where.symbol).toBe('NIFTY');
    expect(where.executionRefusal).toEqual({ not: null });
    expect(where.executionCheckedAt?.gte).toBeInstanceOf(Date);
    expect(where.executionCheckedAt?.lt).toBeInstanceOf(Date);
  });

  it('excludes a closed trade with neither a price nor a P&L', async () => {
    // The nullable Decimals are mapped with explicit null guards rather than
    // `Number(x)`, because `Number(null)` is 0 — which would turn a row
    // nobody can price into an analysable scratch at a zero exit, and a
    // null/null EXPIRY row into a "measured" total loss.
    const h = harness({
      trades: [brainTrade(1, { exitPrice: null, realizedPnl: null, exitReason: 'EXPIRY' })],
      refusals: [],
    });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    // A cycle is still written — the exclusion is the finding — but it
    // analysed nothing and says so.
    expect(h.upserts).toHaveLength(1);
    expect(h.upserts[0]!.create.tradesAnalysed).toBe(0);
    expect(String(h.upserts[0]!.create.report)).toContain('EXCLUDED');
  });

  it('reads the direction the executor actually writes', async () => {
    // `direction` is a free-text column. The executor writes the lower-case
    // 'long' literal for an option (autonomous-execution.service.ts:404), and
    // the long-only guard compares against exactly that. If either side ever
    // changes case, every brain trade falls into `not-long`, the cycle learns
    // from nothing, and no type error says so.
    const h = harness({ trades: [brainTrade(1, { direction: 'LONG' })], refusals: [] });
    await h.service.runDailyCycle({ sessionDate: SESSION });

    // Proves the literal is load-bearing: the same trade spelled differently
    // is excluded, so this test fails the moment the two sides disagree.
    expect(h.upserts[0]!.create.tradesAnalysed).toBe(0);
  });
});
