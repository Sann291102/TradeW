import { withEdge } from '@tradew/ai-core';
import { omsLinkFailure } from '../connections/link-failure';
/**
 * Turning an accepted candidate into a real position in the application's own
 * PAPER-MONEY engine.
 *
 * ## It builds no second broker
 *
 * Every order here goes through `OrderService.placeOrder` — the same call a
 * human order ticket makes — against the same `PaperWallet`, producing the same
 * `Order` and `Position` rows, with the same charges and the same fill model.
 * Nothing in this file simulates money. It decides, sizes, and asks the
 * existing OMS, which is the only thing that moves it.
 *
 * ## And it asks Sentinel nothing
 *
 * The contract comes from `ContractSelectorService` (the bridge's option
 * chain), the levels from the brain's own plan, the size from the account. The
 * pre-existing paper path reads its strike off a Sentinel response; this one
 * has no Sentinel client to read from.
 *
 * ## Idempotency is a database constraint, not a check
 *
 * `AutonomousTrade.candidateId` is UNIQUE. A repeated observer tick, a retry, a
 * duplicate delivery, or a process that died between placing the order and
 * recording it all converge on the same outcome: the second attempt loses the
 * insert. A check-then-place would race — two ticks can both read "no trade
 * yet" before either writes.
 *
 * The row is therefore claimed BEFORE the order is placed, and updated with
 * the fill afterwards. That ordering is deliberate: an unclaimed order is a
 * position nobody is managing, while a claimed row with no order is a visible,
 * repairable inconsistency.
 *
 * ## It fails closed
 *
 * No data, stale data, closed market, unreadable contract, unknown position
 * state, uncertain risk — every one of them produces a refusal, never a
 * best-effort trade.
 */

import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PREMIUM_RR_FLOOR, type TradeCandidate } from '@tradew/strategy-core';
import { tradableSpec } from '@tradew/market-data';
import { composeTradeReason, type TradeOrigin } from './trade-reason';
import { PrismaService } from '../prisma/prisma.service';
import { OrderService } from '../sim/order.service';
import { MarketPriceService } from '../sim/market-price.service';
import { assessFreshness } from '../paper-execution/execution-freshness';
import { ExecutionControlService } from '../paper-execution/execution-control.service';
import { ExecutionAccountService } from '../paper-execution/execution-account.service';
import { AUTONOMOUS_AGENT } from '../paper-execution/execution-ownership';
import { evaluatePolicy } from '../paper-execution/execution-policy';
import { computeDailyDrawdown, computeExposure } from '../paper-execution/execution-drawdown';
import { modelPaperFill } from '../paper-execution/execution-fill';
import { istParts } from '../paper-execution/execution-identity';
import { ContractSelectorService } from './contract-selector.service';
import { sizeFromRisk } from './autonomous-sizing';
import { BRAIN_VERSION } from './brain-version';
import { autonomousExecutionEnabled } from './setup-scanner.service';

/**
 * The agent name autonomous execution profiles carry.
 *
 * Imported, not defined here, and re-exported so existing importers are
 * unaffected. The identity is a fact BOTH executors need — Path B to select
 * its profiles, Path A to skip them — so it lives in `execution-ownership.ts`
 * alongside the reasoning about who owns what.
 */
export { AUTONOMOUS_AGENT };

/**
 * How far past the planned entry price the market may have moved and still be
 * entered, as a fraction of the planned risk.
 *
 * §8 — NO CHASING. The plan's edge is the distance between entry and stop; if
 * price has already travelled a quarter of that in the trade's favour before
 * the order goes in, the remaining reward:risk is no longer the one that was
 * validated, and entering anyway would be silently taking a worse trade than
 * the one the gate approved.
 *
 * The answer is never to move the entry, widen the stop or trim the target —
 * it is to let the setup go and wait for a new one.
 */
export const MAX_ENTRY_DRIFT_R = 0.25;

export type ExecutionRefusal =
  | 'execution-disabled'
  /**
   * TRADER_CEO_MODE=active only: the Trader CEO's verdict for this candidate
   * was not TRADE (`ceo-wait`, `ceo-reject`, `ceo-halted`), or no verdict could
   * be recorded (`ceo-unavailable`, fail closed). Recorded by the observer
   * BEFORE `execute()` is called; `execute()` itself never returns these.
   */
  | 'ceo-wait'
  | 'ceo-reject'
  | 'ceo-halted'
  | 'ceo-unavailable'
  | 'no-plan'
  /**
   * The instrument is priced outside the Dhan bridge (BTCUSDT on Binance). The
   * paper OMS resolves and fills only through `MarketPriceService`, which is
   * Dhan-only, so such an order could never be priced. Refused up front, by
   * name, instead of surfacing later as an `instrument-unresolvable` that reads
   * like a data outage.
   */
  | 'unsupported-instrument'
  /** The operator's global halt (`ExecutionControlService`) is on. */
  | 'execution-halted'
  /**
   * `ExecutionAccountService.authorize()` refused the profile's account: the
   * same consent, scope and allowlist check every Sentinel profile passes.
   */
  | 'account-unauthorized'
  | 'already-executed'
  | 'symbol-already-open'
  | 'no-profile'
  | 'contract-unavailable'
  | 'instrument-unresolvable'
  | 'stale-data'
  | 'market-closed'
  | 'entry-missed'
  | 'sizing-refused'
  | 'risk-gate-refused'
  | 'order-failed'
  /**
   * `execute` THREW instead of returning a refusal. Written by the observer, not
   * by `execute` itself: a throw by definition never reached a `refuse(...)`.
   * It is NOT a claim that no order was placed — a throw after the OMS call
   * (for instance while marking a failed claim) leaves that undetermined here.
   * The candidate's `AutonomousTrade` row, if any, is the authority on that, and
   * the idempotency gate stops the next tick placing a second order either way.
   */
  | 'execution-error';

/** Thrown inside the claim transaction when the symbol is already held. */
class SymbolBusyError extends Error {
  constructor(readonly tradeId: string) {
    super(`symbol already held by ${tradeId}`);
  }
}

export interface ExecutionResult {
  executed: boolean;
  tradeId: string | null;
  orderId: string | null;
  refusal: ExecutionRefusal | null;
  detail: string | null;
  /** Every gate that ran, for the journal. */
  checks: { id: string; passed: boolean; detail: string }[];
}

@Injectable()
export class AutonomousExecutionService {
  private readonly logger = new Logger(AutonomousExecutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrderService,
    private readonly marketPrice: MarketPriceService,
    private readonly contracts: ContractSelectorService,
    // The two operator controls Path A has always obeyed. Path B placed orders
    // without either until 2026-12-11; both are re-read on every call, never
    // cached, because a cached halt or consent is one that outlives its change.
    private readonly control: ExecutionControlService,
    private readonly accounts: ExecutionAccountService,
  ) {}

  /**
   * Execute one accepted candidate, or say why not.
   *
   * `candidateId` is the persisted row; `candidate` is the in-memory decision.
   * Both are required — the row is what makes execution idempotent, the
   * decision is what carries the plan.
   */
  /**
   * @param origin What is asking for this trade.
   *
   *   A PARAMETER rather than a constant, because this service cannot know the
   *   answer: `scripts/verify-trade-lifecycle.ts` drives this very method with
   *   a synthetic candidate to prove the path works, so its rows are written
   *   by the real executor and were indistinguishable from decisions. Two of
   *   them sit in the learning dataset. A hardcoded `'agent'` would have
   *   labelled them as agent decisions, which is worse than the unlabelled
   *   state it replaced.
   *
   *   REQUIRED, and placed before `now` so that it can be. A default of
   *   `'agent'` would be exactly the guess this column exists to remove — a
   *   new caller would silently inherit it — so the compiler is made to ask
   *   instead, the same way the `never` check in `classifyAutonomousTrade`
   *   makes it ask about a new population.
   */
  async execute(
    candidateId: string,
    candidate: TradeCandidate,
    origin: TradeOrigin,
    now: Date = new Date(),
  ): Promise<ExecutionResult> {
    const checks: ExecutionResult['checks'] = [];
    const check = (id: string, passed: boolean, detail: string) => {
      checks.push({ id, passed, detail });
      return passed;
    };
    const refuse = (refusal: ExecutionRefusal, detail: string): ExecutionResult => ({
      executed: false,
      tradeId: null,
      orderId: null,
      refusal,
      detail,
      checks,
    });

    // ---- 0. May the brain trade at all? ------------------------------------
    if (!check('execution-enabled', autonomousExecutionEnabled(), 'AUTONOMOUS_ENGINE_ENABLED')) {
      return refuse('execution-disabled', 'AUTONOMOUS_ENGINE_ENABLED is not true — the brain may observe but not trade.');
    }
    if (!candidate.plan || !candidate.accepted) {
      return refuse('no-plan', 'Only an accepted candidate carrying a complete plan may be executed.');
    }

    // ---- 0b. Can the paper OMS price this instrument at all? ---------------
    const spec = tradableSpec(candidate.symbol);
    if (spec && spec.quoteSource !== 'dhan') {
      const detail =
        `${candidate.symbol} is quoted from ${spec.quoteSource} (${spec.venue}). The paper OMS prices and ` +
        `fills only through the Dhan bridge, so this instrument is not supported for execution. The ` +
        `candidate is still journalled and its outcome still tracked.`;
      check('instrument-supported', false, detail);
      return refuse('unsupported-instrument', detail);
    }
    check('instrument-supported', true, `${candidate.symbol} is priced through the Dhan bridge.`);

    // ---- 0c. The operator's global halt -------------------------------------
    //
    // Read before anything touches the market, and on every call. A failed
    // read THROWS rather than defaulting to "not halted": the observer records
    // that as `execution-error` and no order is placed, which is the safe way
    // for a kill switch to fail.
    const control = await this.control.state();
    if (control.entriesHalted) {
      const detail =
        `Execution is halted by ${control.haltedBy ?? 'an operator'}` +
        (control.haltedAt ? ` since ${control.haltedAt}` : '') +
        (control.reason ? `: ${control.reason}` : '.') +
        ' No new entry may be opened; open positions remain managed.';
      check('execution-halt', false, detail);
      return refuse('execution-halted', detail);
    }
    check('execution-halt', true, 'Execution is not halted.');

    // ---- 1. Has this candidate already been executed? ----------------------
    const existing = await this.prisma.autonomousTrade.findUnique({
      where: { candidateId },
      select: { id: true, entryOrderId: true },
    });
    if (existing) {
      check('idempotency', false, `Candidate already has trade ${existing.id}.`);
      return {
        executed: false,
        tradeId: existing.id,
        orderId: existing.entryOrderId,
        refusal: 'already-executed',
        detail: `This candidate already produced trade ${existing.id}. One candidate, one lifecycle.`,
        checks,
      };
    }
    check('idempotency', true, 'No trade exists for this candidate yet.');

    // ---- 1b. Is this symbol already in a position? -------------------------
    //
    // ── THE DEFECT THIS EXISTS TO END ──────────────────────────────────
    //
    // On 2026-09-10 two DISTINCT GOLD candidates, 156 ms apart, both became
    // positions. Every protection in place held, and none of them covered it:
    //
    //   · `idempotency` above is per CANDIDATE, and these were two candidates.
    //   · `maxOpenPositions` is a per-PROFILE TOTAL, not a per-symbol one, and
    //     it was not reached.
    //
    // Two simultaneous positions on one symbol are not a hedge and not
    // diversification. They are the SAME directional view taken twice, at
    // twice the risk the plan sized for — the plan's 1R is 1R of ONE position,
    // and the sizing arithmetic has no idea a sibling exists.
    //
    // Deliberately a refusal and not a merge or a resize: the second candidate
    // carries its own entry, stop and target, and quietly folding it into the
    // first would execute a plan nobody wrote.
    //
    // NOT airtight against two PROCESSES racing. The observer's loop is
    // sequential and the trade row is written before `execute` returns, so two
    // candidates in one pass cannot both pass this. Two instances of the API
    // could, and the honest fix for that is a partial unique index
    // (`... ON "AutonomousTrade"("symbol") WHERE "positionStatus" = 'OPEN'`),
    // which Prisma's schema cannot express — so it would drift from the
    // schema and `migrate dev` would try to drop it. Left as an application
    // guard with the limit stated rather than a hidden index that lies.
    // PENDING counts as held: a claimed trade whose order has not resolved is a
    // position in flight, and a second claim beside it is the same double risk.
    const openOnSymbol = await this.prisma.autonomousTrade.findFirst({
      where: { symbol: candidate.symbol, positionStatus: { in: ['OPEN', 'PENDING'] } },
      select: { id: true, tradedSymbol: true, entryAt: true },
    });
    if (openOnSymbol) {
      const detail =
        `${candidate.symbol} already holds an open position (${openOnSymbol.tradedSymbol}, trade ` +
        `${openOnSymbol.id}, opened ${openOnSymbol.entryAt?.toISOString() ?? 'unknown'}). One ` +
        `directional view, one position: a second would double the risk the plan sized for ` +
        `without doubling the thesis.`;
      check('symbol-concurrency', false, detail);
      return refuse('symbol-already-open', detail);
    }
    check('symbol-concurrency', true, `No open position on ${candidate.symbol}.`);

    // ---- 2. The account and its limits -------------------------------------
    const profile = await this.prisma.executionProfile.findFirst({
      where: { agent: AUTONOMOUS_AGENT, symbol: candidate.symbol, enabled: true },
    });
    if (!profile) {
      return refuse(
        'no-profile',
        `No enabled ${AUTONOMOUS_AGENT} execution profile exists for ${candidate.symbol}. ` +
          `The brain may only trade an account that has been deliberately armed for it.`,
      );
    }
    check('profile-armed', true, `Trading account ${profile.accountUserId} via profile ${profile.name}.`);

    // ---- 2b. Is this account authorized for agent paper trading? ------------
    //
    // The same check Path A runs: environment is PAPER, the declared scope
    // matches the account's real shape, a USER_PAPER account holder consented,
    // a wallet exists, and the agent and symbol are on the allowlists.
    const auth = await this.accounts.authorize({
      environment: profile.environment,
      accountScope: profile.accountScope,
      accountUserId: profile.accountUserId,
      symbol: profile.symbol,
      agent: profile.agent,
    });
    if (!auth.authorized) {
      const failed = auth.checks.find((c) => !c.passed);
      const detail =
        `Account authorization refused${failed ? ` [${failed.id}]` : ''}: ` +
        (auth.reason ?? 'Account authorization failed.');
      for (const c of auth.checks) checks.push({ id: `account:${c.id}`, passed: c.passed, detail: c.detail });
      check('account-authorized', false, detail);
      return refuse('account-unauthorized', detail);
    }
    check('account-authorized', true, `Account authorized (${profile.accountScope}).`);

    // ---- 3. The tradable contract, and the PREMIUM floor in ITS price space -
    const resolved = await this.contracts.resolve(candidate.symbol, candidate.plan, now);
    if (!resolved.ok) {
      // The refusal CODE is shared by outcomes that have nothing to do with one
      // another: no expiry available, the chain could not be read, no strike is
      // tradable, the premium-space reward:risk is below the floor, the market
      // is not supported. Grouping refusals by code therefore says nothing
      // about why, and that is not a theoretical loss — during the 2026-12
      // diagnosis a contract that simply did not pay the required reward:risk
      // was read as a market-data outage, because the code was all anyone could
      // group by. The inner reason is now carried in the detail, so the log and
      // any `group by` over it separate the five cases.
      const detail = `[${resolved.reason}] ${resolved.detail}`;
      check('contract', false, detail);
      return refuse('contract-unavailable', detail);
    }
    const contract = resolved.contract;
    check(
      'contract',
      true,
      `${contract.tradedSymbol} — tradable R:R ${contract.tradable.rr}:1` +
        (contract.premium ? ` (premium ${contract.tradable.entry} → ${contract.tradable.stop})` : '') +
        // The spread of a contract that WAS accepted, not only of one refused.
        // Without it the ceiling in `MAX_STRIKE_SPREAD_PCT` can only ever be
        // reviewed against rejections, which is the half of the distribution
        // that tells you least about whether the number is set right.
        (contract.quotedSpreadPctOfMid === null
          ? `, quoted spread unknown`
          : `, quoted spread ${contract.quotedSpreadPctOfMid}% of mid`),
    );

    // ---- 4. Make it a real instrument and price it -------------------------
    let instrument;
    let price;
    try {
      instrument = await this.marketPrice.resolveInstrument(contract.tradedSymbol);
      price = await this.marketPrice.getPrice(instrument);
    } catch (err) {
      const detail = `Could not resolve or price ${contract.tradedSymbol}: ${err instanceof Error ? err.message : String(err)}`;
      check('instrument', false, detail);
      return refuse('instrument-unresolvable', detail);
    }
    check('instrument', true, `${contract.tradedSymbol} lot ${instrument.lotSize}, ltp ${price.ltp}.`);

    // ---- 5. Is the feed ALIVE, and the venue open? -------------------------
    // Judged on the candidate's OWN venue: an MCX contract is fresh and open on
    // MCX ticks and MCX hours, not on NSE index ticks and the NSE clock.
    const feed = await this.marketPrice.feedFreshness(spec?.venue, now);
    const freshness = assessFreshness({
      now,
      quotedAt: feed.quotedAt,
      marketOpen: feed.marketOpen,
      maxQuoteAgeMs: profile.maxQuoteAgeMs,
    });
    const freshDetail = freshness.reason ?? `Newest tick ${freshness.ageMs ?? '—'} ms ago.`;
    if (!check('feed-fresh', freshness.ok, freshDetail)) {
      return refuse('stale-data', `Refusing to trade on stale data: ${freshDetail}`);
    }
    if (!check('market-open', price.marketOpen, price.marketOpen ? 'Venue is open.' : 'Venue is closed.')) {
      return refuse('market-closed', 'The venue is closed; no entry may be taken.');
    }

    // ---- 6. NO CHASING ------------------------------------------------------
    //
    // The plan was validated against a specific entry. If price has already run
    // in the trade's favour, the remaining reward:risk is not the one the gate
    // approved — and the correct response is to let it go.
    const drift = Math.abs(price.ltp - contract.tradable.entry);
    const driftR = contract.tradable.risk > 0 ? drift / contract.tradable.risk : Infinity;
    const favourable =
      candidate.plan.direction === 'long'
        ? price.ltp > contract.tradable.entry
        : price.ltp < contract.tradable.entry;
    if (favourable && driftR > MAX_ENTRY_DRIFT_R) {
      const detail =
        `Entry has run away: planned ${contract.tradable.entry}, now ${price.ltp} — ${driftR.toFixed(2)}R ` +
        `of drift, past the ${MAX_ENTRY_DRIFT_R}R limit. NOT chasing; this candidate expires and the ` +
        `brain waits for a new setup.`;
      check('no-chasing', false, detail);
      return refuse('entry-missed', detail);
    }
    check('no-chasing', true, `Entry drift ${driftR.toFixed(2)}R, inside the ${MAX_ENTRY_DRIFT_R}R limit.`);

    // ---- 7. Size it from the account and the stop distance ------------------
    const facts = await this.gatherFacts(profile.accountUserId, profile.id, now);
    const provisionalFill = modelPaperFill({
      side: 'BUY',
      ltp: price.ltp,
      bid: price.bid,
      ask: price.ask,
      quantity: instrument.lotSize,
      quoteAgeMs: freshness.ageMs ?? 0,
      marketOpen: price.marketOpen,
      orderType: profile.orderType,
    });

    const sizing = sizeFromRisk({
      walletEquity: facts.walletEquity,
      riskPerTradePct: Number(profile.riskPerTradePct),
      capitalAllocationPct: Number(profile.capitalAllocationPct),
      // Size on the price the order will actually PAY, not the LTP — sizing on
      // the LTP and filling on the ask overstates the position by the spread.
      entryPrice: provisionalFill.fillPrice,
      stopPrice: contract.tradable.stop,
      lotSize: instrument.lotSize,
      maxLots: profile.lots,
    });
    if (!sizing.ok) {
      check('sizing', false, sizing.detail);
      return refuse('sizing-refused', sizing.detail);
    }
    check('sizing', true, `${sizing.quantity} units risking ${sizing.stopDistance} each.`);

    const sizedFill = modelPaperFill({
      side: 'BUY',
      ltp: price.ltp,
      bid: price.bid,
      ask: price.ask,
      quantity: sizing.quantity,
      quoteAgeMs: freshness.ageMs ?? 0,
      marketOpen: price.marketOpen,
      orderType: profile.orderType,
    });
    const estimatedCost = sizedFill.fillPrice * sizing.quantity;

    // ---- 8. THE RISK GATE — the same one the Sentinel path uses -------------
    const ist = istParts(now);
    const policy = evaluatePolicy({
      enabled: profile.enabled,
      environment: profile.environment,
      minConfidence: profile.minConfidence,
      maxOpenPositions: profile.maxOpenPositions,
      maxOrdersPerDay: profile.maxOrdersPerDay,
      maxLossPerDay: Number(profile.maxLossPerDay),
      squareOffMinute: profile.squareOffMinute,
      // The brain's own quality score stands in for Sentinel's confidence.
      // Both are 0-100 measures of how much of the setup confirmed.
      confidence: candidate.quality,
      openPositions: facts.openPositions,
      ordersToday: facts.ordersToday,
      realizedPnlToday: facts.realizedPnlToday,
      minuteOfDay: ist.minuteOfDay,
      marketOpen: price.marketOpen,
      availableCash: facts.availableCash,
      estimatedCost,
      quoteFresh: freshness.ok,
      quoteFreshnessDetail: freshDetail,
      // The direction check the gate makes is index-read vs option side; the
      // brain's own bias IS the index read, so they agree by construction and
      // this is the second, independent assertion of it.
      indexDirection: candidate.plan.direction === 'long' ? 'bullish' : 'bearish',
      optionSide: contract.optionType ?? (candidate.plan.direction === 'long' ? 'CE' : 'PE'),
      calibrationAdjustment: 0,
      riskPlanOk: true,
      riskPlanReason: null,
      riskPlanCheckId: null,
      drawdown: computeDailyDrawdown(facts.realizedSeries, facts.walletEquity),
      maxDrawdownPct: profile.maxDrawdownPct == null ? null : Number(profile.maxDrawdownPct),
      exposure: computeExposure({
        openPremiumAtRisk: facts.openPremiumAtRisk,
        proposedCost: estimatedCost,
        walletEquity: facts.walletEquity,
      }),
      maxPortfolioExposurePct:
        profile.maxPortfolioExposurePct == null ? null : Number(profile.maxPortfolioExposurePct),
    });
    for (const c of policy.checks) checks.push({ id: c.id, passed: c.passed, detail: c.detail });
    if (!policy.allowed) {
      return refuse('risk-gate-refused', policy.reason ?? 'The risk gate refused this order.');
    }

    // ---- 9. CLAIM the candidate, THEN place the order -----------------------
    let tradeId: string;
    try {
      // Narrowed above (`no-plan`); bound here so the closure below keeps it.
      const plan = candidate.plan;
      // ---- 9a. Per-symbol atomicity at the claim ---------------------------
      //
      // The check at 1b ran before the network calls above, so another worker
      // could have claimed this symbol since. The re-check and the insert run in
      // ONE short transaction holding a Postgres advisory lock keyed on the
      // symbol: two API processes serialize here, and the second one sees the
      // first one's row. No schema change and no partial index for Prisma to
      // drift from (see the note at 1b); the lock is released at commit.
      const claimed = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`autonomous-trade:${candidate.symbol}`}))`;
        const busy = await tx.autonomousTrade.findFirst({
          where: { symbol: candidate.symbol, positionStatus: { in: ['OPEN', 'PENDING'] } },
          select: { id: true },
        });
        if (busy) throw new SymbolBusyError(busy.id);
        return tx.autonomousTrade.create({
        data: {
          candidateId,
          market: candidate.market,
          symbol: candidate.symbol,
          venue: profile.environment,
          // The TRADABLE direction, not the index direction. A bearish index
          // read is expressed by BUYING a put, so the position is LONG in
          // premium space: the stop sits below the entry premium and the
          // target above it. Storing the index direction here made the manager
          // read a long put as a short, and it exited the position on the tick
          // it opened. The index view is not lost — `optionType` carries it
          // (CE = bullish, PE = bearish).
          direction: contract.optionType ? 'long' : plan.direction,
          brainVersion: BRAIN_VERSION,
          tradedSymbol: contract.tradedSymbol,
          instrumentId: instrument.id,
          optionType: contract.optionType,
          strike: contract.strike == null ? null : new Prisma.Decimal(contract.strike),
          expiry: contract.expiry,
          lotSize: instrument.lotSize,
          lots: sizing.lots,
          quantity: sizing.quantity,
          indexEntry: new Prisma.Decimal(plan.entry),
          indexStop: new Prisma.Decimal(plan.stop),
          indexTarget: new Prisma.Decimal(plan.target),
          indexFirstReward: new Prisma.Decimal(plan.firstRewardPrice),
          plannedEntry: new Prisma.Decimal(contract.tradable.entry),
          initialStop: new Prisma.Decimal(contract.tradable.stop),
          initialTarget: new Prisma.Decimal(contract.tradable.target),
          firstRewardPrice: new Prisma.Decimal(contract.tradable.firstReward),
          initialRisk: new Prisma.Decimal(contract.tradable.risk),
          initialReward: new Prisma.Decimal(contract.tradable.reward),
          plannedRR: new Prisma.Decimal(contract.tradable.rr),
          premiumTranslation: contract.premium as unknown as Prisma.InputJsonValue,
          walletEquity: new Prisma.Decimal(facts.walletEquity),
          riskBudget: new Prisma.Decimal(sizing.riskBudget),
          stopDistance: new Prisma.Decimal(sizing.stopDistance),
          calculatedQuantity: sizing.calculatedQuantity,
          approvedQuantity: sizing.quantity,
          sizingRationale: sizing.steps as unknown as Prisma.InputJsonValue,
          // WHY this trade, and WHO decided it. Composed here, at the decision,
          // from the facts in hand — never afterwards, because a reason
          // reconstructed from the stored columns would read exactly like one
          // that was recorded and there would be no telling them apart.
          origin,
          decisionReason: composeTradeReason({
            setupId: candidate.setupId,
            setupName: candidate.setupName,
            quality: candidate.quality,
            symbol: candidate.symbol,
            regime: candidate.regime,
            bias: candidate.bias,
            indexDirection: plan.direction,
            tradedSymbol: contract.tradedSymbol,
            optionType: contract.optionType,
            entry: contract.tradable.entry,
            stop: contract.tradable.stop,
            target: contract.tradable.target,
            rewardRisk: contract.tradable.rr,
            // Named so a reader can CHECK the floor was cleared rather than
            // take it on trust. This is the premium floor the owner set to 2.0,
            // which is the one the tradable plan was actually measured against
            // — not the index plan's.
            rewardRiskFloor: contract.optionType ? PREMIUM_RR_FLOOR : null,
            lots: sizing.lots,
            lotSize: instrument.lotSize,
            riskAmount: sizing.stopDistance * sizing.quantity,
            riskBudget: sizing.riskBudget,
          }),
          orderStatus: 'PENDING',
          positionStatus: 'PENDING',
          currentStop: new Prisma.Decimal(contract.tradable.stop),
          executionAssumptions: {
            fillModel: sizedFill,
            quoteAgeMs: freshness.ageMs,
            orderType: profile.orderType,
          } as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
        });
      });
      tradeId = claimed.id;
    } catch (err) {
      if (err instanceof SymbolBusyError) {
        const detail =
          `${candidate.symbol} was claimed by trade ${err.tradeId} while this candidate was being ` +
          `priced. One directional view, one position — no second order was placed.`;
        check('symbol-concurrency', false, detail);
        return refuse('symbol-already-open', detail);
      }
      // A unique violation here is another worker winning the race — the
      // correct, quiet outcome.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        check('idempotency', false, 'Another worker claimed this candidate first.');
        return refuse('already-executed', 'Another worker claimed this candidate first; no second order was placed.');
      }
      throw err;
    }

    // ---- 10. The paper order, through the application's own OMS ------------
    try {
      const order = await withEdge('api.autonomous-brain->api.paper-oms', () => this.orders.placeOrder(profile.accountUserId, {
        symbol: contract.tradedSymbol,
        side: 'BUY',
        quantity: sizing.quantity,
        type: profile.orderType,
        productType: profile.productType,
        // Name the agent on the order itself. Until this existed, the brain's
        // orders were indistinguishable from manual ones: it records an
        // AutonomousTrade rather than an ExecutionIntent, so neither of the
        // Order model's intent links was ever set on the path that has actually
        // been filling orders.
        placedByAgent: AUTONOMOUS_AGENT,
      }), { isLinkFailure: omsLinkFailure });

      const filled = order.status === 'FILLED';
      await this.prisma.autonomousTrade.update({
        where: { id: tradeId },
        data: {
          entryOrderId: order.id,
          orderStatus: order.status,
          actualFillPrice: order.avgFillPrice,
          filledQuantity: order.filledQuantity,
          entryAt: filled ? (order.placedAt ?? now) : null,
          positionStatus: filled ? 'OPEN' : 'PENDING',
          // The high-water mark starts at the fill, so the ratchet measures
          // from what was actually paid.
          highWaterPrice: filled ? order.avgFillPrice : null,
        },
      });

      this.logger.log(
        `PAPER ENTRY ${contract.tradedSymbol} qty ${sizing.quantity} @ ${order.avgFillPrice ?? '—'} ` +
          `(${order.status}) — stop ${contract.tradable.stop}, target ${contract.tradable.target}, ` +
          `${contract.tradable.rr}R. trade=${tradeId}`,
      );

      return { executed: filled, tradeId, orderId: order.id, refusal: null, detail: null, checks };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // The claim stays, marked failed. A claimed row with no order is a
      // visible inconsistency; an order with no claim is an unmanaged position.
      await this.prisma.autonomousTrade.update({
        where: { id: tradeId },
        data: { orderStatus: 'FAILED', positionStatus: 'FAILED', exitReason: `order rejected: ${detail}` },
      });
      check('order', false, detail);
      return { executed: false, tradeId, orderId: null, refusal: 'order-failed', detail, checks };
    }
  }

  /** Account facts the gate and the sizer both need. */
  private async gatherFacts(userId: string, profileId: string, now: Date) {
    const ist = istParts(now);
    const dayStart = new Date(`${ist.dayKey}T00:00:00.000+05:30`);

    const [wallet, openTrades, ordersToday, closedToday] = await Promise.all([
      this.prisma.paperWallet.findUnique({ where: { userId } }),
      this.prisma.autonomousTrade.findMany({
        where: { positionStatus: 'OPEN' },
        select: { plannedEntry: true, quantity: true },
      }),
      this.prisma.autonomousTrade.count({ where: { createdAt: { gte: dayStart } } }),
      this.prisma.autonomousTrade.findMany({
        where: { positionStatus: 'CLOSED', exitAt: { gte: dayStart } },
        select: { realizedPnl: true, exitAt: true },
        orderBy: { exitAt: 'asc' },
      }),
    ]);

    const cash = wallet ? Number(wallet.cashBalance) : 0;
    const blocked = wallet ? Number(wallet.marginUsed) : 0;
    const realizedSeries = closedToday.map((t) => ({
      executedAt: t.exitAt ?? now,
      realizedPnl: Number(t.realizedPnl ?? 0),
    }));

    return {
      walletEquity: cash + blocked,
      availableCash: cash,
      openPositions: openTrades.length,
      ordersToday,
      realizedPnlToday: realizedSeries.reduce((a, t) => a + t.realizedPnl, 0),
      realizedSeries,
      openPremiumAtRisk: openTrades.reduce((sum, t) => sum + Number(t.plannedEntry) * t.quantity, 0),
      profileId,
    };
  }
}
