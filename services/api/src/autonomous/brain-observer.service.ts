/**
 * The parallel brain's clock.
 *
 * Runs the autonomous brain beside Sentinel on the same live market, journals
 * every decision, resolves what the market then did, and — when
 * `AUTONOMOUS_ENGINE_ENABLED` is set — places the order.
 *
 * This docstring used to end "It places no orders and has no code path that
 * could." That was true when it was written and has not been true since this
 * service began injecting `AutonomousExecutionService`. It is corrected rather
 * than deleted because the claim was load-bearing: anyone auditing what in this
 * system can reach an order would have read it and stopped.
 *
 * ## Two switches, because they are two different questions
 *
 * The Phase 2 scanner gated SCANNING on `AUTONOMOUS_ENGINE_ENABLED`, which was
 * wrong for what this is. Observation and execution are separate powers:
 *
 *   AUTONOMOUS_OBSERVER_ENABLED   may it watch, decide and journal?
 *   AUTONOMOUS_ENGINE_ENABLED     may it place an order?
 *
 * Read in `autonomous-execution.service.ts`, as the first gate of the execution
 * path. This line previously said "still nothing reads this".
 *
 * With the engine switch off, the brain still observes → builds features →
 * decides → journals → evaluates → learns. That is the entire point: it must be
 * able to be wrong ten thousand times at no cost while the dataset that would
 * let it stop being wrong accumulates. Tying the two together would mean the
 * only way to collect that dataset is to let it trade, which is exactly
 * backwards.
 *
 * The observer switch still defaults OFF — now for both reasons: observation
 * writes rows continuously, so a deployment that pulls this code must not
 * silently start filling a database, AND the observed decisions can reach an
 * order once the engine switch is also set.
 *
 * ## Cadence
 *
 *   OBSERVE  60 s  The brain decides on 15-minute bars, so a faster poll
 *                  re-derives an identical decision the journal then dedupes.
 *                  60 s is fast enough that the first poll of a new bar lands
 *                  within a minute of its close — and it is that FIRST decision
 *                  the journal keeps, because it is the one that could actually
 *                  have been acted on.
 *
 *   RESOLVE 300 s  Outcomes move at the speed of bars, not of polls. Five
 *                  minutes keeps the dataset current without re-walking the
 *                  same unresolved rows twenty times per bar.
 *
 * ## Leader election
 *
 * Shared with the execution loop's lease table for the same reason it uses one:
 * two replicas observing would double every row's write attempt. The unique
 * constraints would hold, but the second replica would spend a full provider
 * fetch to discover that.
 */

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { tradableSpec, TRADABLE_SPECS } from '@tradew/market-data';
// The in-process telemetry bus, and nothing else from ai-core: no model, no
// provider, no prompt. See `observeTick`.
import { emitAgentActivity, emitHeartbeat, recordEdge, runAgentRun, withEdge } from '@tradew/ai-core';
import { LeaderElectionService } from '../common/leader-election';
import { BrainJournalService } from './brain-journal.service';
import { OutcomeResolverService } from './outcome-resolver.service';
import { SentinelBenchmarkService } from './sentinel-benchmark.service';
import { AutonomousExecutionService, AUTONOMOUS_AGENT } from './autonomous-execution.service';
import { AutonomousPositionManagerService } from './autonomous-position-manager.service';
import { autonomousExecutionEnabled } from './setup-scanner.service';
import { SetupScannerService } from './setup-scanner.service';
import { TraderCeoService, type StoredVerdict } from '../trader-ceo/trader-ceo.service';
import { vetoRefusal } from '../trader-ceo/ceo-synthesis';

/**
 * The `system` every row from this loop carries.
 *
 * `AgentRun.system` is what the console groups the orbit by, and the chat
 * orchestrator writes `'sentinel'`. The brain is a SECOND system running
 * beside it on the same market — the whole point of the parallel-brain design
 * — so mixing the two under one name would draw one orbit out of two
 * independent sets of agents and make neither readable.
 */
const AUTONOMOUS_SYSTEM = 'autonomous';

/**
 * The agent names this loop reports under.
 *
 * Each is a real, separable unit of work with a service behind it, not a label
 * invented to fill a node: the position manager advances money already
 * committed, the scanner looks for setups, and `AUTONOMOUS_AGENT` is the
 * identity that actually places the order and is stamped on
 * `Order.placedByAgent`. That last one matters — it is the same string the
 * orders table attributes a trade to, so the orbit and the blotter name the
 * same actor.
 */
const POSITION_AGENT = 'autonomous-position-manager';
const SCANNER_AGENT = 'autonomous-setup-scanner';

const OBSERVE_JOB = 'autonomous-observe';
const RESOLVE_JOB = 'autonomous-resolve';

/** Exported so the console's recency window can be asserted against it.
 *  See `RECENCY_SECONDS` in `admin.service.ts`. */
export const OBSERVE_MS = 60_000;
const RESOLVE_MS = 300_000;

/** May the brain watch, decide and journal? Independent of execution. */
export function observerEnabled(): boolean {
  return process.env.AUTONOMOUS_OBSERVER_ENABLED === 'true';
}

/**
 * The instruments the brain watches.
 *
 * Every tradable spec in the registry, so adding a market to the universe adds
 * it to the brain rather than needing a second list to be remembered.
 */
export function observedSymbols(): string[] {
  return TRADABLE_SPECS.filter((s) => s.tradeable).map((s) => s.symbol);
}

export interface ObserverStatus {
  enabled: boolean;
  observeMs: number | null;
  resolveMs: number | null;
  isObserveLeader: boolean;
  isResolveLeader: boolean;
  observing: boolean;
  resolving: boolean;
  startedAt: string | null;
  lastObserveAt: string | null;
  lastResolveAt: string | null;
  lastObserve: {
    symbols: number;
    scanned: number;
    candidates: number;
    accepted: number;
    /** Accepted candidates that had no journalled row, so execution could not even be attempted. */
    unjournalled: number;
    /** Trader CEO verdicts recorded this pass (first sight of a candidate only). */
    ceoDecided: number;
    /** Scans on which the CEO could not record a verdict. */
    ceoErrors: number;
    /** Entries the CEO withheld (TRADER_CEO_MODE=active only). */
    ceoWithheld: number;
    /** Candidates whose `execute` THREW (recorded as `execution-error`, and the pass went on). */
    executionErrors: number;
    /** Outcomes computed but not persisted — `executionCheckedAt` stays null for these. */
    outcomeWriteFailures: number;
  } | null;
  lastResolve: { examined: number; resolved: number; stillOpen: number } | null;
  symbols: string[];
}

@Injectable()
export class BrainObserverService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BrainObserverService.name);

  private observeTimer: ReturnType<typeof setInterval> | null = null;
  private resolveTimer: ReturnType<typeof setInterval> | null = null;
  private observing = false;
  private resolving = false;
  private startedAt: Date | null = null;
  private lastObserveAt: Date | null = null;
  private lastResolveAt: Date | null = null;
  private lastObserve: ObserverStatus['lastObserve'] = null;
  private lastResolve: ObserverStatus['lastResolve'] = null;

  constructor(
    private readonly scanner: SetupScannerService,
    private readonly journal: BrainJournalService,
    private readonly resolver: OutcomeResolverService,
    private readonly benchmark: SentinelBenchmarkService,
    private readonly execution: AutonomousExecutionService,
    private readonly positions: AutonomousPositionManagerService,
    private readonly leader: LeaderElectionService,
    private readonly ceo: TraderCeoService,
  ) {}

  onModuleInit(): void {
    if (!observerEnabled()) {
      this.logger.log(
        'autonomous observer OFF — set AUTONOMOUS_OBSERVER_ENABLED=true to let the brain watch and journal. It still places no orders.',
      );
      return;
    }
    // Registering is what makes this process a CANDIDATE for the lease; the
    // service renews it in the background and `isLeader` is a local read
    // against the deadline it last confirmed. Asking the database per tick
    // would put a round trip on the critical path of every poll.
    this.leader.register(OBSERVE_JOB);
    this.leader.register(RESOLVE_JOB);

    this.startedAt = new Date();
    this.observeTimer = setInterval(() => void this.observeTick(), OBSERVE_MS);
    this.resolveTimer = setInterval(() => void this.resolveTick(), RESOLVE_MS);
    this.logger.log(
      `autonomous observer started — observe every ${OBSERVE_MS}ms, resolve every ${RESOLVE_MS}ms, ` +
        `watching ${observedSymbols().join(', ')}. Paper execution is ` +
        `${autonomousExecutionEnabled() ? 'ARMED (AUTONOMOUS_ENGINE_ENABLED=true)' : 'OFF'}.`,
    );
  }

  onModuleDestroy(): void {
    if (this.observeTimer) clearInterval(this.observeTimer);
    if (this.resolveTimer) clearInterval(this.resolveTimer);
  }

  status(): ObserverStatus {
    return {
      enabled: observerEnabled(),
      observeMs: this.observeTimer ? OBSERVE_MS : null,
      resolveMs: this.resolveTimer ? RESOLVE_MS : null,
      isObserveLeader: this.leader.isLeader(OBSERVE_JOB),
      isResolveLeader: this.leader.isLeader(RESOLVE_JOB),
      observing: this.observing,
      resolving: this.resolving,
      startedAt: this.startedAt?.toISOString() ?? null,
      lastObserveAt: this.lastObserveAt?.toISOString() ?? null,
      lastResolveAt: this.lastResolveAt?.toISOString() ?? null,
      lastObserve: this.lastObserve,
      lastResolve: this.lastResolve,
      symbols: observedSymbols(),
    };
  }

  /**
   * One observation pass over every watched instrument.
   *
   * ## Why this pass writes `AgentRun` / `AgentActivity`
   *
   * Both tables were purpose-built for the admin timeline and both were EMPTY,
   * because their only writer was the request-driven chat orchestrator. So the
   * orbit — the console's picture of which agents are alive and what they are
   * doing — had nothing to draw for the only agents that actually trade. A
   * screen whose whole job is "is it cooking?" was showing a system that had
   * never run.
   *
   * The instrumentation is `runAgentRun` and `emitAgentActivity` from
   * `@tradew/ai-core`. What is imported is the in-process TELEMETRY BUS and
   * nothing else — no model, no provider, no prompt. No agent on this path
   * uses an LLM and this does not change that; writing the lifecycle by hand
   * instead would only duplicate the run's error path and duration accounting,
   * which is the part that is easy to get wrong.
   *
   * Emission is deliberately total but cheap: the helpers swallow their own
   * failures (`safely`), the sink buffers in memory and flushes on its own
   * timer, and the buffers are capped. Observability cannot fail a trade.
   */
  async observeTick(now: Date = new Date()): Promise<void> {
    // A pass still running when the next fires means a provider is slow;
    // stacking them would multiply the load on exactly the thing struggling.
    if (this.observing) return;
    if (!this.leader.isLeader(OBSERVE_JOB)) return;

    this.observing = true;
    try {
      // One run per PASS, not per symbol. The pass is the unit of work that
      // either happened or did not; a run per symbol would multiply the rows
      // by six and still not say whether the loop itself ticked.
      //
      // `symbol` is left unset for the same reason. `runAgentRun` closes the
      // run on the throw path too, which is the row that matters most and the
      // one a naive emit at the end of the happy path never writes.
      await runAgentRun({ system: AUTONOMOUS_SYSTEM, trigger: 'observe' }, async () => {
        // Open positions first. A stop that needs advancing matters more than a
        // setup that has not happened yet, and a slow provider on the scan must
        // never delay management of money already committed.
        emitAgentActivity(POSITION_AGENT, 'thinking', { detail: 'advancing open positions' });
        const managed = await this.positions.manageAll(now);
        emitAgentActivity(POSITION_AGENT, 'done', {
          detail:
            `${managed.evaluated} open: ${managed.trailed} trailed, ${managed.exited} exited, ` +
            `${managed.held} held, ${managed.errors} errored`,
        });
        if (managed.trailed || managed.exited) {
          this.logger.log(`managed ${managed.evaluated} position(s): ${managed.trailed} trailed, ${managed.exited} exited.`);
        }

        const symbols = observedSymbols();
        emitAgentActivity(SCANNER_AGENT, 'thinking', { detail: `scanning ${symbols.join(', ')}` });
        const results = await withEdge('api.autonomous-observer->api.autonomous-setup-scanner', () => this.scanner.scanAll(symbols, now));

        let candidates = 0;
        let accepted = 0;
        let scanned = 0;
        let traded = 0;
        let unjournalled = 0;
        let ceoDecided = 0;
        let ceoErrors = 0;
        let ceoWithheld = 0;
        let executionErrors = 0;
        let outcomeWriteFailures = 0;

        for (const result of results) {
          const venue = tradableSpec(result.symbol)?.venue ?? 'UNKNOWN';
          const write = await this.journal.record(result, venue, now);
          // AFTER the decision is journalled, never before — a benchmark value
          // that reached the brain before it decided would make this a filter on
          // Sentinel rather than an independent brain.
          if (write.scanId) {
            // A benchmark failure is a loss of a comparison column, never a
            // reason to stop the pass: it used to propagate, abort the loop and
            // starve every symbol after this one (GOLD is last).
            try {
              await this.benchmark.attach(
                write.scanId,
                result.symbol,
                now,
                result.candidates.filter((c) => c.accepted).length,
              );
            } catch (err) {
              this.logger.warn(
                `benchmark attach failed for ${result.symbol}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }

          // The journalled row of every ACCEPTED candidate. Looked up in every
          // mode, not only when the engine is armed: the Trader CEO decides on
          // them with the engine off too (that is what shadow mode is for).
          const acceptedRows: Array<{ candidate: (typeof result.candidates)[number]; row: string | null }> = [];
          for (const candidate of result.candidates.filter((c) => c.accepted)) {
            acceptedRows.push({ candidate, row: await this.journal.findCandidateId(candidate) });
          }

          // ── The Trader CEO ──────────────────────────────────────────────
          // AFTER the brain's decision is journalled and the benchmark
          // attached, so nothing the CEO reads can reach the brain's own
          // decision. One verdict per candidate, recorded once (see
          // `TraderCeoService.deliberate`). A CEO failure never stops the pass.
          const ceoMode = this.ceo.mode();
          let verdicts = new Map<string, StoredVerdict>();
          let ceoFailed = false;
          const subjects = acceptedRows.filter((a) => a.row !== null).map((a) => ({ candidateId: a.row as string, candidate: a.candidate }));
          if (ceoMode !== 'off' && subjects.length > 0) {
            try {
              verdicts = await withEdge('api.autonomous-setup-scanner->api.trader-ceo', () =>
                this.ceo.deliberate({ scanId: write.scanId, symbol: result.symbol, venue }, subjects, now),
              );
              ceoDecided += [...verdicts.values()].filter((v) => v.fresh).length;
            } catch (err) {
              ceoFailed = true;
              ceoErrors += 1;
              const detail = err instanceof Error ? err.message : String(err);
              this.logger.error(`Trader CEO could not record a verdict for ${result.symbol}: ${detail}`);
              emitHeartbeat('api.trader-ceo', 'error', { error: detail });
            }
          }

          // Execution is attempted only for candidates that were both ACCEPTED
          // and journalled — the persisted row's id is what makes the attempt
          // idempotent, so an unjournalled decision is deliberately unexecutable.
          if (autonomousExecutionEnabled()) {
            // Named `candidate`, not `accepted`: the outer counter is called
            // `accepted` too, and one of them silently shadowing the other in
            // the body below is a mistake waiting to be made.
            for (const { candidate, row } of acceptedRows) {
              if (!row) {
                // Nothing to hang an outcome on, so this one cannot be recorded
                // against the candidate — but it must not vanish. It used to be
                // a bare `continue`: an accepted decision that never reached a
                // gate and left no trace anywhere.
                unjournalled += 1;
                this.logger.warn(
                  `accepted ${candidate.symbol} ${candidate.setupId} (bar ${String(candidate.signalBarAt)}) has no ` +
                    `journalled row, so execution was NOT attempted and no outcome can be recorded.`,
                );
                continue;
              }
              // TRADER_CEO_MODE=active: only a recorded TRADE verdict may go on
              // to the execution gates. The CEO can withhold an entry; it can
              // never create one, and it never touches exits. No verdict (the
              // CEO failed) fails CLOSED. In shadow mode nothing here runs.
              if (ceoMode === 'active') {
                const verdict = ceoFailed ? null : (verdicts.get(row)?.verdict ?? null);
                recordEdge('api.trader-ceo->api.autonomous-brain', { ok: verdict !== null, error: verdict === null ? 'no verdict recorded' : undefined });
                const refusal = vetoRefusal(verdict);
                if (refusal) {
                  ceoWithheld += 1;
                  const detail =
                    verdict === null
                      ? 'The Trader CEO could not record a verdict, so no entry is taken (fail closed).'
                      : `The Trader CEO's verdict is ${verdict}; only TRADE may proceed to the execution gates.`;
                  const persisted = await this.journal.recordExecutionOutcome(
                    row,
                    { refusal, detail, checks: [{ id: 'trader-ceo', passed: false, detail }] },
                    now,
                  );
                  if (persisted === false) outcomeWriteFailures += 1;
                  emitAgentActivity(AUTONOMOUS_AGENT, 'idle', { detail: `withheld [${refusal}] ${candidate.symbol}` });
                  continue;
                }
              }
              emitAgentActivity(AUTONOMOUS_AGENT, 'thinking', {
                detail: `${candidate.symbol} ${candidate.setupId} — running the execution gates`,
              });
              // One candidate's failure must not end the pass. Symbols are walked
              // in registry order and GOLD is the LAST of them, so a throw from
              // any earlier symbol used to abort the loop before GOLD was ever
              // reached — and the outer catch recorded nothing against it.
              let outcome: Awaited<ReturnType<AutonomousExecutionService['execute']>>;
              try {
                outcome = await withEdge('api.autonomous-setup-scanner->api.autonomous-brain', () => this.execution.execute(row, candidate, 'agent', now));
              } catch (err) {
                executionErrors += 1;
                const detail = `execute() threw: ${err instanceof Error ? err.message : String(err)}`;
                this.logger.error(`execution errored for ${candidate.symbol} ${candidate.setupId}: ${detail}`);
                outcome = {
                  executed: false,
                  tradeId: null,
                  orderId: null,
                  refusal: 'execution-error',
                  detail,
                  checks: [{ id: 'execution', passed: false, detail }],
                };
              }
              // Persist the gate trace BEFORE logging it. The log line was the
              // only record of this until now, which is precisely why nobody
              // could see why the brain was not trading.
              if (outcome.refusal !== 'already-executed') {
                const persisted = await this.journal.recordExecutionOutcome(row, outcome, now);
                // `=== false`, not `!persisted`: only an explicit failure counts.
                if (persisted === false) outcomeWriteFailures += 1;
              }
              if (outcome.executed) {
                traded += 1;
                // `sending` rather than `done`: an order LEFT the brain for the
                // OMS, and the orbit draws that as a pulse along the connector.
                // A refusal travels nowhere, so it is `idle`.
                emitAgentActivity(AUTONOMOUS_AGENT, 'sending', {
                  peer: 'order-service',
                  detail: `PAPER entry placed for ${candidate.symbol} (${candidate.setupId})`,
                });
                this.logger.log(`autonomous PAPER trade opened for ${candidate.symbol} (${candidate.setupId}).`);
              } else if (outcome.refusal && outcome.refusal !== 'already-executed') {
                emitAgentActivity(AUTONOMOUS_AGENT, 'idle', {
                  detail: `refused [${outcome.refusal}] ${candidate.symbol}`,
                });
                this.logger.log(`execution refused for ${candidate.symbol}: [${outcome.refusal}] ${outcome.detail}`);
              }
            }
          }
          if (result.status === 'scanned') scanned += 1;
          candidates += result.candidates.length;
          accepted += result.candidates.filter((c) => c.accepted).length;
        }

        emitAgentActivity(SCANNER_AGENT, 'done', {
          detail: `${scanned}/${symbols.length} scanned, ${candidates} candidate(s), ${accepted} accepted`,
        });

        this.lastObserveAt = now;
        this.lastObserve = {
          symbols: symbols.length,
          scanned,
          candidates,
          accepted,
          unjournalled,
          ceoDecided,
          ceoErrors,
          ceoWithheld,
          executionErrors,
          outcomeWriteFailures,
        };
        if (outcomeWriteFailures > 0) {
          // The decision was made and the answer thrown away. Left as one
          // `warn` per candidate this was invisible in aggregate: a missing
          // column dropped all of them for a day and the only symptom was a
          // field that stayed null.
          this.logger.error(
            `${outcomeWriteFailures} execution outcome(s) were NOT persisted this pass — the console will show those ` +
              `candidates as never checked. Check the database schema is migrated.`,
          );
        }
        if (accepted > 0) {
          this.logger.log(`brain accepted ${accepted} candidate(s) across ${scanned} scanned market(s) — journalled, not traded.`);
        }
        emitHeartbeat('api.autonomous-observer', managed.errors > 0 || executionErrors > 0 || outcomeWriteFailures > 0 || ceoErrors > 0 ? 'degraded' : 'ok', {
          detail:
            `${scanned}/${symbols.length} scanned, ${candidates} candidate(s), ${accepted} accepted, ${traded} traded; ` +
            `${managed.evaluated} open managed`,
          meta: { scanned, symbols: symbols.length, candidates, accepted, traded, managed: managed.evaluated, engineEnabled: autonomousExecutionEnabled(), ceoMode: this.ceo.mode(), ceoDecided, ceoWithheld, ceoErrors },
        });

        // `surfaced` means "this run produced its output". For the chat
        // orchestrator that is user-facing copy; for the brain it is a TRADE.
        // Reading it as "accepted a candidate" would be the wrong question —
        // the whole point of this work is that accepting and trading are two
        // different things and the gap between them is where the fault was.
        //
        // No `confidence`. The brain decides by rule confirmation and carries
        // no confidence score, and putting a number here would mean inventing
        // one.
        return { surfaced: traded > 0 };
      });
    } catch (err) {
      this.logger.error(`observe tick failed: ${err instanceof Error ? err.message : String(err)}`);
      emitHeartbeat('api.autonomous-observer', 'error', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.observing = false;
    }
  }

  /** One outcome-resolution pass. */
  async resolveTick(now: Date = new Date()): Promise<void> {
    if (this.resolving) return;
    if (!this.leader.isLeader(RESOLVE_JOB)) return;

    this.resolving = true;
    try {
      const summary = await this.resolver.resolvePending(200, now);
      this.lastResolveAt = now;
      this.lastResolve = {
        examined: summary.examined,
        resolved: summary.resolved,
        stillOpen: summary.stillOpen,
      };
      if (summary.resolved > 0) {
        this.logger.log(`resolved ${summary.resolved} shadow outcome(s), ${summary.stillOpen} still open.`);
      }
      emitHeartbeat('api.autonomous-outcome-resolver', 'ok', {
        detail: `${summary.examined} examined, ${summary.resolved} resolved, ${summary.stillOpen} still open`,
      });
    } catch (err) {
      emitHeartbeat('api.autonomous-outcome-resolver', 'error', { error: err instanceof Error ? err.message : String(err) });
      this.logger.error(`resolve tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.resolving = false;
    }
  }
}
