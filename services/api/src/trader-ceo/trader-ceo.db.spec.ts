/**
 * The Trader CEO against a real Postgres: what it reads, what it writes, and
 * that a decision is made once.
 *
 * Runs only with TEST_DATABASE_URL, and refuses the shared development
 * database. Every row it touches is on the made-up symbol CEOTEST or the
 * example.com account below, and is removed before and after.
 */
import { PrismaClient } from '@prisma/client';
import type { TradeCandidate } from '@tradew/strategy-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionControlService } from '../paper-execution/execution-control.service';
import { TraderCeoService } from './trader-ceo.service';
import { TraderCeoQueryService } from './trader-ceo-query.service';
import type { LayerAClient, LayerAReading } from './layer-a.client';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
const hasDatabase = DATABASE_URL.length > 0;
if (/:5433\//.test(DATABASE_URL)) {
  throw new Error('trader-ceo.db.spec refuses to run against port 5433 (the shared development database).');
}

const SYMBOL = 'CEOTEST';
const EMAIL = 'phase5-ceo-db@example.com';
const NOW = new Date('2026-12-10T05:30:00.000Z');

let prisma: PrismaService;
let profileId = '';
let userId = '';

/** Layer A, controllable per test. */
let layerAReading: LayerAReading = { runs: new Map(), failure: 'unconfigured' };
const layerA = { latest: async () => layerAReading } as unknown as LayerAClient;

async function cleanup() {
  await prisma.traderCeoDecision.deleteMany({ where: { symbol: SYMBOL } });
  await prisma.autonomousOutcome.deleteMany({ where: { candidate: { symbol: SYMBOL } } });
  await prisma.autonomousCandidate.deleteMany({ where: { symbol: SYMBOL } });
  await prisma.autonomousScan.deleteMany({ where: { symbol: SYMBOL } });
  await prisma.executionEvaluationLog.deleteMany({ where: { symbol: SYMBOL } });
  await prisma.strategyCalibration.deleteMany({ where: { symbol: SYMBOL } });
  await prisma.executionProfile.deleteMany({ where: { name: 'phase5-ceo-profile' } });
  await prisma.user.deleteMany({ where: { email: EMAIL } });
}

async function candidateRow(setupId: string, decidedAt: Date, accepted = true): Promise<string> {
  // One scan per bar (the journal's own unique key); candidates share it.
  const scan = await prisma.autonomousScan.upsert({
    where: { symbol_timeframe_signalBarAt: { symbol: SYMBOL, timeframe: '15m', signalBarAt: decidedAt } },
    create: { market: 'INDIA', symbol: SYMBOL, venue: 'NSE', timeframe: '15m', status: 'SCANNED', brainVersion: 'test', scannedAt: decidedAt, signalBarAt: decidedAt },
    update: {},
  });
  const c = await prisma.autonomousCandidate.create({
    data: {
      scanId: scan.id,
      market: 'INDIA',
      symbol: SYMBOL,
      venue: 'NSE',
      timeframe: '15m',
      decidedAt,
      signalBarAt: decidedAt,
      setupId,
      setupName: 'Test setup',
      setupVersion: '1',
      archetype: 'breakout',
      brainVersion: 'test',
      bias: 'bullish',
      direction: 'long',
      quality: 80,
      accepted,
      features: {},
      confirmed: [],
      unmet: [],
      invalidated: [],
      explanation: 'test',
    },
  });
  return c.id;
}

const candidate = (setupId = 'ceo-setup'): TradeCandidate =>
  ({
    symbol: SYMBOL,
    setupId,
    setupName: 'Test setup',
    direction: 'long',
    quality: 80,
    accepted: true,
    plan: { plannedRR: 2.5 },
  }) as unknown as TradeCandidate;

describe.skipIf(!hasDatabase)('TraderCeoService (real Postgres)', () => {
  let ceo: TraderCeoService;
  let query: TraderCeoQueryService;

  beforeAll(async () => {
    // An explicit URL, never the ambient DATABASE_URL.
    prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } }) as unknown as PrismaService;
    await cleanup();
    const user = await prisma.user.create({ data: { email: EMAIL, passwordHash: 'not-a-real-hash' } });
    userId = user.id;
    const profile = await prisma.executionProfile.create({
      data: { name: 'phase5-ceo-profile', agent: 'sentinel-test', symbol: SYMBOL, accountUserId: userId, accountScope: 'USER_PAPER', environment: 'PAPER', enabled: false, lots: 1, productType: 'NRML', minConfidence: 60, maxOpenPositions: 1 },
    });
    profileId = profile.id;
    ceo = new TraderCeoService(prisma, new ExecutionControlService(prisma), layerA);
    query = new TraderCeoQueryService(prisma);
  });

  afterAll(async () => {
    if (prisma) {
      await cleanup();
      await prisma.$disconnect();
    }
    delete process.env.TRADER_CEO_MODE;
  });

  it('records one decision per candidate, and a later pass reads it back instead of re-deciding', async () => {
    const id = await candidateRow('ceo-once', NOW);
    const first = await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: id, candidate: candidate('ceo-once') }], NOW);
    expect(first.get(id)).toMatchObject({ verdict: 'TRADE', fresh: true });

    // The market moves: a confident opposing Layer B row now exists. The
    // stored decision must not change.
    await prisma.executionEvaluationLog.create({
      data: { profileId, agent: 'sentinel-test', symbol: SYMBOL, at: new Date(NOW.getTime() + 30_000), outcome: 'REJECTED', reason: 'bearish', executable: false, confidence: 90, indexDirection: 'bearish' },
    });
    const second = await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: id, candidate: candidate('ceo-once') }], new Date(NOW.getTime() + 60_000));
    expect(second.get(id)).toMatchObject({ verdict: 'TRADE', fresh: false, decisionId: first.get(id)?.decisionId });
    expect(await prisma.traderCeoDecision.count({ where: { candidateId: id } })).toBe(1);
  });

  it('weighs a past Layer B row in the window and never a future one', async () => {
    await prisma.executionEvaluationLog.deleteMany({ where: { symbol: SYMBOL } });
    const past = await candidateRow('ceo-past', NOW);
    await prisma.executionEvaluationLog.create({
      data: { profileId, agent: 'sentinel-test', symbol: SYMBOL, at: new Date(NOW.getTime() - 30_000), outcome: 'REJECTED', reason: 'index falling', executable: false, confidence: 80, indexDirection: 'bearish', strategyId: 'cal-strat', strategyName: 'Cal strat' },
    });
    await prisma.strategyCalibration.create({
      data: { key: `phase5-ceo-${Date.now()}`, agent: 'sentinel-test', symbol: SYMBOL, strategyId: 'cal-strat', strategyVersion: '1', regime: 'any', trades: 12, wins: 5, losses: 7, avgRMultiple: -0.2, confidenceAdjustment: -5 },
    });
    const v = await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: past, candidate: candidate('ceo-past') }], NOW);
    expect(v.get(past)?.verdict).toBe('WAIT');
    const row = await prisma.traderCeoDecision.findUniqueOrThrow({ where: { subjectKey: `B:${past}` } });
    const contributors = row.contributors as Array<{ id: string; present: boolean; stance: string; detail: string }>;
    expect(contributors.find((c) => c.id === 'layer-b')).toMatchObject({ present: true, stance: 'opposes' });
    expect(contributors.find((c) => c.id === 'calibration')).toMatchObject({ present: true });
    expect(contributors.find((c) => c.id === 'calibration')?.detail).toContain('12 trade(s)');
    expect(contributors.find((c) => c.id === 'layer-a')).toMatchObject({ present: false });

    // A row AFTER the decision moment is a different (later) moment.
    await prisma.executionEvaluationLog.deleteMany({ where: { symbol: SYMBOL } });
    await prisma.executionEvaluationLog.create({
      data: { profileId, agent: 'sentinel-test', symbol: SYMBOL, at: new Date(NOW.getTime() + 10_000), outcome: 'REJECTED', reason: 'later', executable: false, confidence: 99, indexDirection: 'bearish' },
    });
    const future = await candidateRow('ceo-future', NOW);
    const f = await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: future, candidate: candidate('ceo-future') }], NOW);
    expect(f.get(future)?.verdict).toBe('TRADE');
  });

  it('reads historical memory from resolved outcomes of the same setup and symbol', async () => {
    for (let i = 0; i < 3; i++) {
      const id = await candidateRow('ceo-hist', new Date(NOW.getTime() - (i + 1) * 86_400_000));
      await prisma.autonomousOutcome.create({ data: { candidateId: id, status: i === 0 ? 'TARGET_HIT' : 'STOP_HIT', actualR: i === 0 ? 2 : -1 } });
    }
    const id = await candidateRow('ceo-hist', NOW);
    await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: id, candidate: candidate('ceo-hist') }], NOW);
    const row = await prisma.traderCeoDecision.findUniqueOrThrow({ where: { subjectKey: `B:${id}` } });
    const hist = (row.contributors as Array<{ id: string; present: boolean; detail: string }>).find((c) => c.id === 'historical-memory');
    expect(hist).toMatchObject({ present: true });
    expect(hist?.detail).toContain('3 resolved');
    expect((row.risk as { historicalSample: number }).historicalSample).toBe(3);
  });

  it('is HALTED while the operator halt is on', async () => {
    const control = new ExecutionControlService(prisma);
    const before = await control.state();
    await control.setHalt({ halted: true, reason: 'phase5 test', operator: 'phase5-test' });
    try {
      const id = await candidateRow('ceo-halt', NOW);
      const v = await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: id, candidate: candidate('ceo-halt') }], NOW);
      expect(v.get(id)?.verdict).toBe('HALTED');
    } finally {
      await control.setHalt({ halted: before.entriesHalted, reason: before.reason, operator: 'phase5-test-restore' });
    }
  });

  it('records nothing in off mode', async () => {
    process.env.TRADER_CEO_MODE = 'off';
    try {
      const id = await candidateRow('ceo-off', NOW);
      const v = await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: id, candidate: candidate('ceo-off') }], NOW);
      expect(v.size).toBe(0);
      expect(await prisma.traderCeoDecision.count({ where: { candidateId: id } })).toBe(0);
    } finally {
      delete process.env.TRADER_CEO_MODE;
    }
  });

  it('records a Path A intent in shadow only, and never throws', async () => {
    await ceo.shadowPathA({ intentId: 'phase5-intent-1', symbol: SYMBOL, direction: 'short', strategyId: null, strategyName: null, evaluationRowId: null }, NOW);
    await ceo.shadowPathA({ intentId: 'phase5-intent-1', symbol: SYMBOL, direction: 'short', strategyId: null, strategyName: null, evaluationRowId: null }, NOW);
    const rows = await prisma.traderCeoDecision.findMany({ where: { subjectKey: 'A:phase5-intent-1' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: 'A', mode: 'shadow' });
  });

  it('serves a trace that joins what happened afterwards without writing it in', async () => {
    const id = await candidateRow('ceo-trace', NOW);
    await ceo.deliberate({ scanId: null, symbol: SYMBOL, venue: 'NSE' }, [{ candidateId: id, candidate: candidate('ceo-trace') }], NOW);
    await prisma.autonomousCandidate.update({ where: { id }, data: { executionRefusal: 'execution-disabled', executionDetail: 'engine off', executionCheckedAt: NOW } });
    const d = await prisma.traderCeoDecision.findUniqueOrThrow({ where: { subjectKey: `B:${id}` } });
    const t = await query.trace(d.id);
    expect(t.after).toContain('Not traded: execution-disabled');
    expect(t.counterfactual).toBe('Not resolved yet.');
    const status = await query.status(new Date(NOW.getTime() + 60_000));
    expect(status.mode).toBe('shadow');
    expect(status.effect).toContain('Shadow');
  });
});
