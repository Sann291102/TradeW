/**
 * Path B (the autonomous brain) obeys the same operator controls as Path A —
 * proven against a REAL Postgres, not a mocked Prisma.
 *
 *     TEST_DATABASE_URL=postgresql://…:5435/… npx vitest run src/autonomous/autonomous-safety.db.spec.ts
 *
 * REAL: the schema and every row, `OrderService` (paper wallet, margin, fills),
 * `ExecutionControlService` (the halt row), `ExecutionAccountService` (consent,
 * scope and allowlists), `AutonomousExecutionService`,
 * `AutonomousPositionManagerService`, `PositionManagerService` (Path A flatten),
 * `WalletResetService` and the admin flatten endpoint.
 *
 * STUBBED: the Dhan bridge (`MarketPriceService`) so prices are deterministic,
 * and the contract selector, which would otherwise read a live option chain.
 *
 * Skips without TEST_DATABASE_URL, and REFUSES to run against port 5433 — the
 * owner's development database — because it writes and deletes its own rows.
 */
import { ConflictException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import type { TradeCandidate } from '@tradew/strategy-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminController } from '../admin/admin.controller';
import { DisciplineService } from '../discipline/discipline.service';
import { ExecutionAccountService } from '../paper-execution/execution-account.service';
import { ExecutionControlService } from '../paper-execution/execution-control.service';
import { PositionManagerService } from '../paper-execution/position-manager.service';
import { PrismaService } from '../prisma/prisma.service';
import type { LivePrice, MarketPriceService } from '../sim/market-price.service';
import { OrderService } from '../sim/order.service';
import { WalletResetService } from '../sim/wallet-reset.service';
import { AutonomousExecutionService } from './autonomous-execution.service';
import { AutonomousPositionManagerService } from './autonomous-position-manager.service';
import type { ContractSelectorService } from './contract-selector.service';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
const hasDatabase = DATABASE_URL.length > 0;
if (/:5433\//.test(DATABASE_URL)) {
  throw new Error('autonomous-safety.db.spec refuses to run against port 5433 (the shared development database).');
}

const EMAIL = 'phase1-brain-safety@example.com';
const PROFILE = 'phase1-autonomous-NIFTY';
const CONTRACT = 'NIFTY:20261229:24500:CE';
const LOT = 75;

/** A weekday at 11:02 IST, inside the NSE session, so venue checks pass. */
function marketHours(): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7)); // next Monday
  d.setUTCHours(5, 32, 0, 0); // 11:02 IST
  return d;
}
const NOW = marketHours();

/** The Dhan bridge, replaced by a price the test sets. */
let currentPrice = 150;
class StubMarketPrice {
  async resolveInstrument(symbol: string) {
    const prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
    const [underlying, ymd, strike, optionType] = symbol.split(':');
    const row = await prisma.instrument.upsert({
      where: { symbol },
      create: {
        symbol,
        displayName: symbol,
        exchange: 'NSE',
        exchangeSegment: 'NSE_FNO',
        securityId: `phase1-${symbol}`,
        type: 'OPTION',
        lotSize: LOT,
        tickSize: 0.05,
        underlying,
        expiryDate: new Date(`${ymd.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')}T00:00:00.000Z`),
        strikePrice: Number(strike),
        optionType,
        active: true,
      },
      update: { active: true },
    });
    await prisma.$disconnect();
    return row;
  }
  async getPrice(): Promise<LivePrice> {
    return { ltp: currentPrice, bid: currentPrice * 0.998, ask: currentPrice * 1.002, marketOpen: true, underlyingSpot: 24_500 } as LivePrice;
  }
  async feedFreshness() {
    return { quotedAt: new Date(NOW.getTime() - 800), marketOpen: true, instruments: 4 };
  }
}

const contracts = {
  resolve: async () => ({
    ok: true as const,
    contract: {
      tradedSymbol: CONTRACT,
      optionType: 'CE' as const,
      strike: 24_500,
      expiry: new Date('2026-12-29T10:00:00.000Z'),
      tradable: { entry: 150, stop: 120, target: 240, firstReward: 180, risk: 30, reward: 90, rr: 3 },
      premium: null,
      quotedSpreadPctOfMid: 0.4,
      rationale: [],
    },
  }),
} as unknown as ContractSelectorService;

function candidate(): TradeCandidate {
  return {
    market: 'INDIA',
    symbol: 'NIFTY',
    timeframe: '15m',
    decidedAt: NOW,
    signalBarAt: new Date(NOW.getTime() - 15 * 60_000),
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
    explanation: 'phase 1 safety test',
    plan: {
      direction: 'long',
      entry: 24_450,
      stop: 24_350,
      target: 24_750,
      firstRewardPrice: 24_550,
      riskPerUnit: 100,
      rewardPerUnit: 300,
      plannedRR: 3,
      anchor: { archetype: 'signal-bar', level: 24_360, note: 'test' },
      atr: 60,
      riskAtr: 1.6,
      targetAtr: 5,
      exitPlan: {
        structuralInvalidation: 'test',
        trailActivationR: 1,
        trailLockR: 0.5,
        trailStepR: 1,
        invalidationRules: [],
      },
    },
  } as unknown as TradeCandidate;
}

describe.skipIf(!hasDatabase)('Path B safety controls, against a real database', () => {
  let prisma: PrismaService;
  let execution: AutonomousExecutionService;
  let manager: AutonomousPositionManagerService;
  let control: ExecutionControlService;
  let walletReset: WalletResetService;
  let admin: AdminController;
  let userId = '';
  let profileId = '';
  const savedAgents = process.env.PAPER_EXECUTION_ALLOWED_AGENTS;

  /** A persisted candidate row, which every AutonomousTrade must point at. */
  async function candidateRow(): Promise<string> {
    const scan = await prisma.autonomousScan.create({
      data: { market: 'INDIA', symbol: 'NIFTY', venue: 'NSE', timeframe: '15m', status: 'SCANNED', brainVersion: 'phase1-test' },
    });
    const row = await prisma.autonomousCandidate.create({
      data: {
        scanId: scan.id, market: 'INDIA', symbol: 'NIFTY', venue: 'NSE', timeframe: '15m',
        setupId: 'agent-ema-cross', setupName: 'EMA Cross Continuation', setupVersion: '1.0.0',
        archetype: 'signal-bar', brainVersion: 'phase1-test', bias: 'bullish', quality: 100, accepted: true,
        features: {}, confirmed: [], unmet: [], invalidated: [], explanation: 'phase 1 safety test',
      },
    });
    return row.id;
  }

  async function brainOrders() {
    return prisma.order.findMany({ where: { userId }, orderBy: { placedAt: 'asc' } });
  }

  async function cleanup() {
    const user = await prisma.user.findUnique({ where: { email: EMAIL }, select: { id: true } });
    await prisma.autonomousTrade.deleteMany({ where: { brainVersion: { not: '' }, candidate: { brainVersion: 'phase1-test' } } });
    await prisma.autonomousCandidate.deleteMany({ where: { brainVersion: 'phase1-test' } });
    await prisma.autonomousScan.deleteMany({ where: { brainVersion: 'phase1-test' } });
    await prisma.executionProfile.deleteMany({ where: { name: PROFILE } });
    await prisma.executionControl.deleteMany({ where: { id: 'global' } });
    if (user) {
      await prisma.trade.deleteMany({ where: { userId: user.id } });
      await prisma.position.deleteMany({ where: { userId: user.id } });
      await prisma.order.deleteMany({ where: { userId: user.id } });
      await prisma.paperWallet.deleteMany({ where: { userId: user.id } });
      await prisma.disciplineSession.deleteMany({ where: { userId: user.id } });
      await prisma.auditEvent.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.AUTONOMOUS_ENGINE_ENABLED = 'true';
    process.env.DISCIPLINE_OVERRIDE_SECRET ??= 'phase1-spec-secret-not-a-real-one';
    delete process.env.PAPER_EXECUTION_ALLOWED_AGENTS;

    prisma = new PrismaService();
    await prisma.$connect();
    await cleanup();

    const marketPrice = new StubMarketPrice() as unknown as MarketPriceService;
    const orders = new OrderService(prisma, marketPrice, new DisciplineService(prisma));
    control = new ExecutionControlService(prisma);
    execution = new AutonomousExecutionService(prisma, orders, marketPrice, contracts, control, new ExecutionAccountService(prisma));
    manager = new AutonomousPositionManagerService(prisma, orders, marketPrice);
    walletReset = new WalletResetService(prisma);
    const pathA = new PositionManagerService(prisma, orders, marketPrice);
    // Only the two flatten collaborators are used by the endpoint under test.
    const unused = undefined as never;
    admin = new AdminController(
      unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused,
      pathA, unused, unused, control, unused, unused, unused, unused, manager,
    );

    // A USER_PAPER account whose holder consented: the shape the real
    // autonomous profiles on the development database have.
    const user = await prisma.user.create({
      data: {
        email: EMAIL,
        passwordHash: 'not-a-real-hash',
        agentPaperTradingEnabledAt: new Date(),
        agentPaperTradingGrantedBy: 'phase1-test',
      },
    });
    userId = user.id;
    await prisma.paperWallet.create({ data: { userId } });
    const profile = await prisma.executionProfile.create({
      data: {
        name: PROFILE,
        agent: 'autonomous-brain',
        symbol: 'NIFTY',
        accountUserId: userId,
        accountScope: 'USER_PAPER',
        environment: 'PAPER',
        enabled: true,
        lots: 2,
        productType: 'NRML',
        minConfidence: 60,
        maxOpenPositions: 3,
      },
    });
    profileId = profile.id;
  });

  afterAll(async () => {
    if (savedAgents === undefined) delete process.env.PAPER_EXECUTION_ALLOWED_AGENTS;
    else process.env.PAPER_EXECUTION_ALLOWED_AGENTS = savedAgents;
    if (prisma) {
      await cleanup();
      await prisma.$disconnect();
    }
  });

  it('refuses an unauthorized entry: the brain is not on the default agent allowlist', async () => {
    const out = await execution.execute(await candidateRow(), candidate(), 'agent', NOW);
    expect(out.executed).toBe(false);
    expect(out.refusal).toBe('account-unauthorized');
    expect(await brainOrders()).toHaveLength(0);
  });

  it('refuses when the account holder has withdrawn consent, even when allowlisted', async () => {
    process.env.PAPER_EXECUTION_ALLOWED_AGENTS = 'sentinel-alpha,autonomous-brain';
    await prisma.user.update({ where: { id: userId }, data: { agentPaperTradingEnabledAt: null } });
    const out = await execution.execute(await candidateRow(), candidate(), 'agent', NOW);
    expect(out.refusal).toBe('account-unauthorized');
    expect(await brainOrders()).toHaveLength(0);
    await prisma.user.update({ where: { id: userId }, data: { agentPaperTradingEnabledAt: new Date() } });
  });

  it('cannot bypass the global halt: halted → refused, nothing written', async () => {
    await control.setHalt({ halted: true, reason: 'phase 1 test', operator: 'phase1-test' });
    const out = await execution.execute(await candidateRow(), candidate(), 'agent', NOW);
    expect(out.refusal).toBe('execution-halted');
    expect(await brainOrders()).toHaveLength(0);
    expect(await prisma.autonomousTrade.count({ where: { symbol: 'NIFTY', candidate: { brainVersion: 'phase1-test' } } })).toBe(0);
    await control.setHalt({ halted: false, operator: 'phase1-test' });
  });

  it('with halt off and an authorized account, places a PAPER order through the OMS', async () => {
    currentPrice = 150;
    const out = await execution.execute(await candidateRow(), candidate(), 'agent', NOW);
    expect(out.detail).toBeNull();
    expect(out.refusal).toBeNull();
    expect(out.executed).toBe(true);
    const orders = await brainOrders();
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ side: 'BUY', status: 'FILLED', placedByAgent: 'autonomous-brain' });
    const trade = await prisma.autonomousTrade.findUnique({ where: { id: out.tradeId! } });
    expect(trade?.positionStatus).toBe('OPEN');
  });

  it('keeps managing an open position while halted: the stop still exits it', async () => {
    await control.setHalt({ halted: true, reason: 'halt does not abandon positions', operator: 'phase1-test' });
    currentPrice = 110; // below the 120 stop
    const summary = await manager.manageAll(NOW);
    expect(summary.exited).toBe(1);
    const trade = await prisma.autonomousTrade.findFirst({ where: { candidate: { brainVersion: 'phase1-test' } }, orderBy: { createdAt: 'desc' } });
    expect(trade?.positionStatus).toBe('CLOSED');
    expect(trade?.exitReason).toBe('STOP');
    const position = await prisma.position.findFirst({ where: { userId } });
    expect(position?.quantity).toBe(0);
    await control.setHalt({ halted: false, operator: 'phase1-test' });
  });

  it('blocks a wallet reset while a Path B position is open, and changes nothing', async () => {
    currentPrice = 150;
    const out = await execution.execute(await candidateRow(), candidate(), 'agent', NOW);
    expect(out.executed).toBe(true);
    const before = await prisma.paperWallet.findUnique({ where: { userId } });
    await expect(walletReset.reset(userId)).rejects.toBeInstanceOf(ConflictException);
    const after = await prisma.paperWallet.findUnique({ where: { userId } });
    expect(after?.cashBalance.toString()).toBe(before?.cashBalance.toString());
    expect(after?.marginUsed.toString()).toBe(before?.marginUsed.toString());
    expect((await prisma.position.findFirst({ where: { userId } }))?.quantity).toBeGreaterThan(0);
  });

  it('the admin flatten endpoint closes Path B positions (and reports Path A)', async () => {
    currentPrice = 160;
    const result = await admin.flattenExecutionPositions({ reason: 'phase 1 test' }, { user: { sub: 'phase1-operator' } });
    expect(result.requested).toBe(0); // Path A: no ExecutionPosition open
    expect(result.autonomous).toMatchObject({ requested: 1, flattened: 1, errors: 0 });
    const trade = await prisma.autonomousTrade.findFirst({ where: { candidate: { brainVersion: 'phase1-test' } }, orderBy: { createdAt: 'desc' } });
    expect(trade?.positionStatus).toBe('CLOSED');
    expect(trade?.exitReason).toBe('KILL_SWITCH');
    expect((await prisma.position.findFirst({ where: { userId } }))?.quantity).toBe(0);
    const orders = await brainOrders();
    expect(orders.at(-1)).toMatchObject({ side: 'SELL', status: 'FILLED', placedByAgent: 'autonomous-brain' });
  });

  it('a profile-scoped flatten of a Sentinel profile never touches Path B', async () => {
    const result = await manager.flattenAll({ operator: 'phase1-operator', profileId: 'not-an-autonomous-profile' });
    expect(result).toMatchObject({ requested: 0, flattened: 0 });
    expect(profileId).not.toBe('');
  });

  it('recovers a stuck PENDING claim (no order ever placed): FAILED + audited, row kept', async () => {
    const template = await prisma.autonomousTrade.findFirst({ where: { candidate: { brainVersion: 'phase1-test' } } });
    expect(template).not.toBeNull();
    const { id: _id, candidateId: _c, createdAt: _ca, updatedAt: _u, ...rest } = template!;
    const stuck = await prisma.autonomousTrade.create({
      data: {
        ...(rest as unknown as Prisma.AutonomousTradeUncheckedCreateInput),
        candidateId: await candidateRow(),
        entryOrderId: null,
        orderStatus: 'PENDING',
        positionStatus: 'PENDING',
        exitOrderId: null, exitPrice: null, exitAt: null, exitReason: null,
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
      },
    });
    // While PENDING it holds the symbol: a new candidate is refused.
    const blocked = await execution.execute(await candidateRow(), candidate(), 'agent', NOW);
    expect(blocked.refusal).toBe('symbol-already-open');

    const summary = await manager.manageAll(NOW);
    expect(summary.recovered).toBe(1);
    const after = await prisma.autonomousTrade.findUnique({ where: { id: stuck.id } });
    expect(after?.positionStatus).toBe('FAILED');
    expect(after?.exitReason).toMatch(/no entry order was ever placed/);
    const audit = await prisma.auditEvent.findFirst({ where: { eventType: 'autonomous.pending-recovered', userId } });
    expect(audit?.metadata).toMatchObject({ tradeId: stuck.id, from: 'PENDING', to: 'FAILED' });
  });

  it('allows the wallet reset once Path B holds nothing', async () => {
    const result = await walletReset.reset(userId);
    expect(result.balance).toBe(1_000_000);
  });
});
