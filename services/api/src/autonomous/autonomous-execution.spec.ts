/**
 * The execution gates: what must be true before paper money moves, and what
 * must NOT happen when it isn't.
 *
 * Every case here is a way the brain could take a trade it should have
 * refused. The stubs are deliberately permissive — the assertions are about
 * the gates, so anything that gets past them would get past them in
 * production too.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutonomousExecutionService, MAX_ENTRY_DRIFT_R, AUTONOMOUS_AGENT } from './autonomous-execution.service';
import type { TradeCandidate } from '@tradew/strategy-core';

const NOW = new Date('2026-09-10T05:00:00.000Z'); // 10:30 IST — session open

const candidate = (over: Partial<TradeCandidate> = {}): TradeCandidate =>
  ({
    market: 'INDIA',
    symbol: 'NIFTY',
    timeframe: '15m',
    decidedAt: NOW,
    signalBarAt: new Date('2026-09-10T04:45:00.000Z'),
    setupId: 'agent-ema-cross',
    setupName: 'EMA Cross Continuation',
    setupVersion: '1.0.0',
    archetype: 'signal-bar',
    bias: 'bullish',
    direction: 'long',
    quality: 100,
    confirmed: [],
    unmet: [],
    invalidated: [],
    regime: 'trending',
    features: {} as never,
    accepted: true,
    rejectionReason: null,
    rejectionDetail: null,
    explanation: 'because',
    plan: {
      direction: 'long',
      entry: 23_450,
      stop: 23_350,
      target: 23_750,
      firstRewardPrice: 23_550,
      riskPerUnit: 100,
      rewardPerUnit: 300,
      plannedRR: 3,
      anchor: { archetype: 'signal-bar', level: 23_360, note: 'Signal bar low at 23360' },
      atr: 60,
      riskAtr: 1.6,
      targetAtr: 5,
      exitPlan: {
        structuralInvalidation: 'Signal bar low at 23360',
        trailActivationR: 1,
        trailLockR: 0.5,
        trailStepR: 1,
        invalidationRules: ['ema_fast_below_slow'],
        exits: ['Stop', 'Target', 'Trail', 'Square-off'],
        summary: 'plan',
      },
      rationale: [],
    },
    ...over,
  }) as TradeCandidate;

/** A contract that comfortably clears the premium 1:3 floor. */
const goodContract = {
  ok: true as const,
  contract: {
    tradedSymbol: 'NIFTY:20260915:23450:CE',
    optionType: 'CE' as const,
    strike: 23_450,
    expiry: new Date('2026-09-15T10:00:00.000Z'),
    tradable: { entry: 150, stop: 120, target: 240, firstReward: 180, risk: 30, reward: 90, rr: 3 },
    premium: null,
    rationale: [],
  },
};

function harness(over: Record<string, unknown> = {}) {
  let claimReads = 0;
  const created: Record<string, unknown>[] = [];
  const placed: Record<string, unknown>[] = [];

  const prisma = {
    autonomousTrade: {
      findUnique: vi.fn(async () => (over.existingTrade as unknown) ?? null),
      // The per-symbol concurrency guard reads this. Default: nothing open.
      findFirst: vi.fn(async () => {
        if (over.claimRace) {
          // First call is the early check (clear); the second is the re-check
          // inside the claim transaction (taken).
          claimReads += 1;
          return claimReads > 1 ? { id: 'trade-other-worker', tradedSymbol: 'x', entryAt: null } : null;
        }
        return (over.openOnSymbol as unknown) ?? null;
      }),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        created.push(args.data);
        return { id: 'trade-1' };
      }),
      update: vi.fn(async (_args: { where: Record<string, unknown>; data: Record<string, unknown> }) => ({})),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
    executionProfile: {
      findFirst: vi.fn(async () =>
        over.profile === null
          ? null
          : {
              id: 'p1',
              name: 'autonomous-nifty',
              accountUserId: 'u1',
              enabled: true,
              environment: 'PAPER',
              minConfidence: 70,
              maxOpenPositions: 3,
              maxOrdersPerDay: 6,
              maxLossPerDay: 25_000,
              squareOffMinute: 910,
              maxQuoteAgeMs: 15_000,
              lots: 10,
              orderType: 'MARKET',
              productType: 'NRML',
              riskPerTradePct: 3,
              capitalAllocationPct: 20,
              maxDrawdownPct: null,
              maxPortfolioExposurePct: null,
            },
      ),
    },
    paperWallet: {
      findUnique: vi.fn(async () => ({ cashBalance: 500_000, marginUsed: 0 })),
    },
  };

  // The claim runs in a transaction holding a per-symbol advisory lock. The
  // stub runs the callback against itself; `claimRace` simulates another
  // worker claiming the symbol between the early check and the claim.
  const txApi = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    $executeRaw: vi.fn(async () => 1),
  };
  Object.assign(prisma, txApi);

  const orders = {
    placeOrder: vi.fn(async (userId: string, input: Record<string, unknown>) => {
      placed.push({ userId, ...input });
      if (over.orderThrows) throw new Error(String(over.orderThrows));
      return {
        id: 'order-1',
        status: 'FILLED',
        avgFillPrice: 151,
        filledQuantity: input.quantity,
        placedAt: NOW,
        charges: 20,
      };
    }),
  };

  const marketPrice = {
    resolveInstrument: vi.fn(async () => ({ id: 'inst-1', lotSize: 65 })),
    getPrice: vi.fn(async () => ({
      ltp: (over.ltp as number) ?? 150,
      bid: 149,
      ask: 151,
      marketOpen: over.marketOpen !== false,
    })),
    // `feedFreshness` returns a Date, not an ISO string — matching the real
    // `MarketPriceService` signature so this stub cannot pass against a shape
    // the service never sees.
    feedFreshness: vi.fn(async () => ({
      quotedAt: over.stale ? new Date(NOW.getTime() - 600_000) : NOW,
      marketOpen: over.marketOpen !== false,
      instruments: 5,
    })),
  };

  const contracts = {
    resolve: vi.fn(async () => (over.contract as unknown) ?? goodContract),
  };

  // The operator's halt. Default: running. `over.halted` turns it on;
  // `over.haltThrows` makes the read itself fail.
  const control = {
    state: vi.fn(async () => {
      if (over.haltThrows) throw new Error('database unavailable');
      return over.halted
        ? { entriesHalted: true, reason: 'operator test', haltedBy: 'ops', haltedAt: NOW.toISOString(), updatedAt: NOW.toISOString() }
        : { entriesHalted: false, reason: null, haltedBy: null, haltedAt: null, updatedAt: null };
    }),
  };

  // Account authorization. Default: authorized. `over.unauthorized` refuses it
  // with the same shape `authorizeAccount` returns.
  const accounts = {
    authorize: vi.fn(async () =>
      over.unauthorized
        ? {
            authorized: false,
            reason: 'Agent autonomous-brain is not on the allowlist.',
            checks: [{ id: 'agent-allowed', label: 'Agent allowed', passed: false, detail: 'not allowlisted' }],
          }
        : { authorized: true, reason: null, checks: [] },
    ),
  };

  const service = new AutonomousExecutionService(
    prisma as never,
    orders as never,
    marketPrice as never,
    contracts as never,
    control as never,
    accounts as never,
  );
  return { service, prisma, txApi, orders, marketPrice, contracts, control, accounts, created, placed };
}

beforeEach(() => {
  process.env.AUTONOMOUS_ENGINE_ENABLED = 'true';
});

describe('the execution switch', () => {
  it('places nothing when AUTONOMOUS_ENGINE_ENABLED is not exactly "true"', async () => {
    for (const value of ['false', '1', 'TRUE', '']) {
      process.env.AUTONOMOUS_ENGINE_ENABLED = value;
      const h = harness();
      const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);
      expect(out.executed).toBe(false);
      expect(out.refusal).toBe('execution-disabled');
      expect(h.placed).toEqual([]);
    }
  });

  it('refuses a candidate that was not accepted, or carries no plan', async () => {
    const h = harness();
    expect((await h.service.execute('c', candidate({ accepted: false }), 'agent', NOW)).refusal).toBe('no-plan');
    expect((await h.service.execute('c', candidate({ plan: null }), 'agent', NOW)).refusal).toBe('no-plan');
    expect(h.placed).toEqual([]);
  });
});

describe('idempotency', () => {
  it('never places a second order for a candidate that already traded', async () => {
    const h = harness({ existingTrade: { id: 'trade-existing', entryOrderId: 'order-existing' } });
    const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);

    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('already-executed');
    expect(out.tradeId).toBe('trade-existing');
    expect(h.placed).toEqual([]);
  });

  it('claims the candidate row BEFORE placing the order', async () => {
    // Ordering matters: an unclaimed order is a position nobody manages, while
    // a claimed row with no order is a visible, repairable inconsistency.
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(h.prisma.autonomousTrade.create).toHaveBeenCalled();
    expect(h.created[0]).toMatchObject({ candidateId: 'cand-1', orderStatus: 'PENDING' });
    expect(h.placed).toHaveLength(1);
  });

  it('loses the race quietly when another worker claimed it first', async () => {
    const h = harness();
    const unique = Object.assign(new Error('unique'), { code: 'P2002' });
    Object.setPrototypeOf(unique, (await import('@prisma/client')).Prisma.PrismaClientKnownRequestError.prototype);
    h.prisma.autonomousTrade.create.mockRejectedValueOnce(unique as never);

    const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(out.refusal).toBe('already-executed');
    expect(h.placed).toEqual([]);
  });
});

describe('fail closed', () => {
  it('refuses on stale data', async () => {
    const h = harness({ stale: true });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    expect(out.refusal).toBe('stale-data');
    expect(h.placed).toEqual([]);
  });

  it('refuses when the venue is closed', async () => {
    const h = harness({ marketOpen: false });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    // Either the freshness gate or the market gate may catch it first; both
    // are correct and both refuse.
    expect(['market-closed', 'stale-data']).toContain(out.refusal);
    expect(h.placed).toEqual([]);
  });

  it('refuses when no armed profile exists for the symbol', async () => {
    const h = harness({ profile: null });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    expect(out.refusal).toBe('no-profile');
    expect(h.placed).toEqual([]);
  });

  it('refuses when the contract cannot be established', async () => {
    const h = harness({
      contract: { ok: false, reason: 'premium-rr-below-floor', detail: 'contract pays 1.4:1' },
    });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    expect(out.refusal).toBe('contract-unavailable');
    expect(out.detail).toContain('1.4:1');
    expect(h.placed).toEqual([]);
  });

  it('records the claim as FAILED when the OMS rejects the order', async () => {
    const h = harness({ orderThrows: 'insufficient funds' });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('order-failed');
    expect(h.prisma.autonomousTrade.update).toHaveBeenCalled();
  });
});

describe('NO CHASING', () => {
  it('refuses when price has already run past the planned entry', async () => {
    // Planned premium entry 150, risk 30. A 0.25R limit allows 7.5 of drift.
    const h = harness({ ltp: 150 + 30 * (MAX_ENTRY_DRIFT_R + 0.2) });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);

    expect(out.refusal).toBe('entry-missed');
    expect(out.detail).toContain('NOT chasing');
    expect(h.placed).toEqual([]);
  });

  it('still enters inside the drift allowance', async () => {
    const h = harness({ ltp: 150 + 30 * (MAX_ENTRY_DRIFT_R - 0.05) });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    expect(out.refusal).toBeNull();
    expect(h.placed).toHaveLength(1);
  });

  it('does NOT refuse when price moved AGAINST the trade', async () => {
    // A better entry than planned is not chasing — the validated reward:risk
    // has improved, not decayed.
    const h = harness({ ltp: 150 - 30 * 2 });
    const out = await h.service.execute('c', candidate(), 'agent', NOW);
    expect(out.refusal).not.toBe('entry-missed');
  });

  it('never rewrites the plan to make a missed entry work', async () => {
    const h = harness({ ltp: 150 + 30 });
    await h.service.execute('c', candidate(), 'agent', NOW);
    // Nothing was claimed and nothing was placed — the setup simply expires.
    expect(h.prisma.autonomousTrade.create).not.toHaveBeenCalled();
    expect(h.placed).toEqual([]);
  });
});

describe('what it writes when it does trade', () => {
  it('persists both the index plan and the tradable plan', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    const row = h.created[0];

    // The translation is auditable because both ends are stored.
    expect(Number(row.indexEntry)).toBe(23_450);
    expect(Number(row.indexStop)).toBe(23_350);
    expect(Number(row.plannedEntry)).toBe(150);
    expect(Number(row.initialStop)).toBe(120);
    expect(Number(row.plannedRR)).toBe(3);
    expect(row.tradedSymbol).toBe('NIFTY:20260915:23450:CE');
  });

  it('persists the sizing working, so a quantity can be re-derived', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    const row = h.created[0];
    expect(Number(row.riskBudget)).toBeGreaterThan(0);
    expect(Number(row.stopDistance)).toBeGreaterThan(0);
    expect(row.approvedQuantity).toBeGreaterThan(0);
    expect(Array.isArray(row.sizingRationale)).toBe(true);
  });

  it('places a BUY through the paper OMS with a lot-aligned quantity', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    const order = h.placed[0];
    expect(order).toMatchObject({ symbol: 'NIFTY:20260915:23450:CE', side: 'BUY' });
    expect((order.quantity as number) % 65).toBe(0);
  });

  it('names the agent on the order it places', async () => {
    // ── WHY THIS IS PINNED ────────────────────────────────────────────────
    //
    // The Order model makes "was this agent-generated?" structural through
    // `executionIntentId` / `exitOfIntentId` — but only for the Sentinel
    // paper-execution loop, which models a decision as an ExecutionIntent.
    // This path records an AutonomousTrade instead, so neither link was ever
    // set, and every order the brain has placed was indistinguishable from one
    // a human placed. On the only path that has actually been filling orders.
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(h.placed[0]).toMatchObject({ placedByAgent: AUTONOMOUS_AGENT });
  });

  it('seeds the high-water mark at the ACTUAL fill, not the planned entry', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    const update = h.prisma.autonomousTrade.update.mock.calls[0]![0];
    expect(update.data.actualFillPrice).toBe(151);
    expect(update.data.highWaterPrice).toBe(151);
    expect(update.data.positionStatus).toBe('OPEN');
  });
});

describe('the option position is LONG in premium space', () => {
  it('stores the TRADABLE direction, not the index direction', async () => {
    // The bug this pins, caught by the live lifecycle proof on 2026-09-10: a
    // bearish index read is expressed by BUYING a put, so the position is long
    // the premium — stop below entry, target above. Storing the index
    // direction ('short') made the position manager read it as a short and
    // exit on the very tick it opened.
    const bearish = candidate({
      bias: 'bearish',
      plan: { ...candidate().plan!, direction: 'short' },
    });
    const putContract = {
      ok: true as const,
      contract: {
        ...goodContract.contract,
        tradedSymbol: 'NIFTY:20260915:23450:PE',
        optionType: 'PE' as const,
      },
    };
    const h = harness({ contract: putContract });
    await h.service.execute('cand-put', bearish, 'agent', NOW);

    expect(h.created[0].direction).toBe('long');
    // The index view is not lost — `optionType` carries it.
    expect(h.created[0].optionType).toBe('PE');
  });

  it('writes the origin it was GIVEN, not an assumption about it', async () => {
    // The whole reason `origin` is a parameter. `verify-trade-lifecycle.ts`
    // drives this same method, so its rows are written by production code and
    // were indistinguishable from decisions the brain made — two of them are
    // in the learning dataset. A hardcoded 'agent' here would relabel them as
    // agent decisions, which is worse than leaving them unlabelled.
    const a = harness();
    await a.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(a.created[0].origin).toBe('agent');

    const v = harness();
    await v.service.execute('cand-1', candidate(), 'verification', NOW);
    expect(v.created[0].origin).toBe('verification');
  });

  it('writes a decision reason naming the setup, the contract and the plan', async () => {
    // Composed at the decision and never rewritten, so what lands in the row
    // is the only version there will ever be. Asserted on the row itself, not
    // on `composeTradeReason` — a pure-function test would pass while nothing
    // reached the database.
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    const reason = h.created[0].decisionReason as string;

    expect(typeof reason).toBe('string');
    expect(reason.length).toBeGreaterThan(0);
    expect(reason).toContain(candidate().setupId);
    expect(reason).toContain('reward:risk');
    // It is written BEFORE the order is placed, so it cannot speak of results.
    expect(reason.toLowerCase()).not.toContain('realised');
    expect(reason.toLowerCase()).not.toContain('profit');
  });

  it('keeps the index direction for a directly-traded instrument', async () => {
    // GOLD is a future: the analysed instrument IS the traded one, so a
    // bearish read really is a short position.
    const bearish = candidate({ symbol: 'GOLD', plan: { ...candidate().plan!, direction: 'short' } });
    const futureContract = {
      ok: true as const,
      contract: { ...goodContract.contract, tradedSymbol: 'GOLD', optionType: null, strike: null, expiry: null },
    };
    const h = harness({ contract: futureContract });
    await h.service.execute('cand-gold', bearish, 'agent', NOW);
    expect(h.created[0].direction).toBe('short');
  });
});

describe('Sentinel cannot influence any of this', () => {
  it('constructs no Sentinel client and reads no Sentinel table', async () => {
    const { readFileSync } = await import('node:fs');
    const body = readFileSync(`${__dirname}/autonomous-execution.service.ts`, 'utf8');
    expect(body).not.toMatch(/SentinelExecutionClient|SentinelApiService|sentinelExecution/);
    // The one Sentinel-shaped table in the app must not be read here either.
    expect(body).not.toMatch(/executionEvaluationLog/);
  });
});


describe('one open position per symbol', () => {
  /**
   * On 2026-09-10 two DISTINCT GOLD candidates, 156 ms apart, both became
   * positions. Nothing in place covered it: `idempotency` is per candidate and
   * these were two candidates, and `maxOpenPositions` is a per-profile TOTAL
   * that was not reached. Two positions on one symbol are the same
   * directional view taken twice, at twice the risk the plan sized for.
   */
  it('refuses a second position on a symbol that already holds one', async () => {
    const h = harness({
      openOnSymbol: { id: 'trade-0', tradedSymbol: 'NIFTY:20260915:23450:CE', entryAt: new Date('2026-09-10T04:00:00.000Z') },
    });
    const out = await h.service.execute('cand-2', candidate(), 'agent', NOW);

    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('symbol-already-open');
    expect(h.prisma.autonomousTrade.create).not.toHaveBeenCalled();
  });

  it('says which position is in the way, so an operator can check it', async () => {
    const h = harness({
      openOnSymbol: { id: 'trade-0', tradedSymbol: 'NIFTY:20260915:23450:CE', entryAt: new Date('2026-09-10T04:00:00.000Z') },
    });
    const out = await h.service.execute('cand-2', candidate(), 'agent', NOW);

    expect(out.detail).toContain('trade-0');
    expect(out.detail).toContain('NIFTY:20260915:23450:CE');
  });

  it('records the guard as a named gate in the trace', async () => {
    // The page reads `checks` to show WHICH gate refused. A refusal with no
    // corresponding check is invisible there.
    const h = harness({
      openOnSymbol: { id: 'trade-0', tradedSymbol: 'NIFTY:20260915:23450:CE', entryAt: new Date('2026-09-10T04:00:00.000Z') },
    });
    const out = await h.service.execute('cand-2', candidate(), 'agent', NOW);

    expect(out.checks.find((c) => c.id === 'symbol-concurrency')).toEqual(
      expect.objectContaining({ passed: false }),
    );
  });

  it('lets the first position through and records the gate as passed', async () => {
    const h = harness();
    const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);

    expect(out.checks.find((c) => c.id === 'symbol-concurrency')).toEqual(
      expect.objectContaining({ passed: true }),
    );
  });

  it('looks only for an OPEN or PENDING position on THIS symbol', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);

    expect(h.prisma.autonomousTrade.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ symbol: 'NIFTY', positionStatus: { in: ['OPEN', 'PENDING'] } }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 1 (2026-12-11): Path B obeys the same operator controls as Path A.
// ---------------------------------------------------------------------------

describe('the global halt', () => {
  it('refuses every entry while halted, before any market call, and places nothing', async () => {
    const h = harness({ halted: true });
    const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('execution-halted');
    expect(out.detail).toMatch(/halted by ops/);
    expect(h.placed).toEqual([]);
    expect(h.created).toEqual([]);
    expect(h.contracts.resolve).not.toHaveBeenCalled();
    expect(h.marketPrice.getPrice).not.toHaveBeenCalled();
    expect(out.checks.find((c) => c.id === 'execution-halt')?.passed).toBe(false);
  });

  it('fails closed when the halt cannot be read: the error propagates and no order is placed', async () => {
    const h = harness({ haltThrows: true });
    await expect(h.service.execute('cand-1', candidate(), 'agent', NOW)).rejects.toThrow('database unavailable');
    expect(h.placed).toEqual([]);
    expect(h.created).toEqual([]);
  });

  it('re-reads the halt on every call (never cached)', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    await h.service.execute('cand-2', candidate(), 'agent', NOW);
    expect(h.control.state).toHaveBeenCalledTimes(2);
  });
});

describe('account authorization', () => {
  it('refuses an unauthorized account, records the failing check, and places nothing', async () => {
    const h = harness({ unauthorized: true });
    const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('account-unauthorized');
    expect(out.detail).toMatch(/\[agent-allowed\]/);
    expect(h.placed).toEqual([]);
    expect(h.created).toEqual([]);
    expect(out.checks.some((c) => c.id === 'account:agent-allowed' && !c.passed)).toBe(true);
  });

  it('authorizes against the armed profile, not the candidate', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(h.accounts.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'PAPER', accountUserId: 'u1' }),
    );
  });
});

describe('instruments the paper OMS cannot price', () => {
  it('refuses BTCUSDT up front with a clear unsupported-instrument reason', async () => {
    const h = harness();
    const out = await h.service.execute('cand-1', candidate({ symbol: 'BTCUSDT', market: 'CRYPTO' }), 'agent', NOW);
    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('unsupported-instrument');
    expect(out.detail).toMatch(/BTCUSDT is quoted from binance/);
    expect(h.placed).toEqual([]);
    expect(h.marketPrice.resolveInstrument).not.toHaveBeenCalled();
    expect(h.control.state).not.toHaveBeenCalled();
  });
});

describe('venue-aware freshness', () => {
  it('judges a GOLD (MCX) candidate on MCX ticks and hours', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate({ symbol: 'GOLD', market: 'GOLD' }), 'agent', NOW);
    expect(h.marketPrice.feedFreshness).toHaveBeenCalledWith('MCX', NOW);
  });

  it('judges a NIFTY candidate on the NSE feed', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(h.marketPrice.feedFreshness).toHaveBeenCalledWith('NSE', NOW);
  });
});

describe('per-symbol atomicity at the claim', () => {
  it('re-checks the symbol under an advisory lock and refuses when another worker claimed it', async () => {
    const h = harness({ claimRace: true });
    const out = await h.service.execute('cand-1', candidate(), 'agent', NOW);
    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('symbol-already-open');
    expect(out.detail).toMatch(/trade-other-worker/);
    expect(h.created).toEqual([]);
    expect(h.placed).toEqual([]);
    expect(h.txApi.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('treats a PENDING trade on the symbol as held', async () => {
    const h = harness();
    await h.service.execute('cand-1', candidate(), 'agent', NOW);
    const firstCheck = h.prisma.autonomousTrade.findFirst.mock.calls[0] as unknown as [{ where: { positionStatus: unknown } }];
    expect(firstCheck[0].where.positionStatus).toEqual({ in: ['OPEN', 'PENDING'] });
  });
});
