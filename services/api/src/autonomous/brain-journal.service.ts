/**
 * The learning dataset's writer.
 *
 * Turns a `ScanResult` into rows: one `AutonomousScan` for what the brain saw,
 * and one `AutonomousCandidate` per decision it reached. Nothing here executes
 * anything, and nothing here reads a decision back to influence one.
 *
 * ## Idempotent by BAR, not by poll
 *
 * The observer polls every 30 s against a 15-minute timeframe, so thirty passes
 * see the same closed bars and reach the same decision. Writing each one would
 * inflate the dataset thirtyfold with exact duplicates and bias every aggregate
 * toward whichever setups happened to persist longest across a bar.
 *
 * So the unit of record is `(symbol, timeframe, signalBarAt)` for a scan and
 * `(symbol, setupId, timeframe, signalBarAt)` for a candidate, both enforced by
 * unique constraints rather than by a check-then-write (which races two
 * workers). A repeated poll UPDATES the scan's volatile counters and leaves
 * every candidate alone.
 *
 * ## Candidates are written once and never updated
 *
 * `createMany({ skipDuplicates: true })`, deliberately, rather than an upsert.
 * A candidate records what the brain believed at a moment; re-deciding the same
 * bar later in that bar's life (with more of the forming bar visible) would
 * quietly rewrite history, and the question this dataset exists to answer —
 * "was the original reasoning correct?" — is unanswerable once the original
 * reasoning has been edited by hindsight.
 *
 * The FIRST decision on a bar is the one kept, because it is the one that would
 * actually have been acted on.
 *
 * ## A scan with no signal bar
 *
 * A closed market or a data fault produces no bar to key on. Those rows carry a
 * null `signalBarAt` and are written at most once per (symbol, timeframe) by the
 * same unique constraint — Postgres treats NULLs as distinct in a unique index,
 * so this would otherwise append one row per poll forever. `recordSkip` handles
 * it explicitly rather than relying on the constraint.
 */

import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type AutonomousScanStatus } from '@prisma/client';
import { latestBarAt, type TradeCandidate } from '@tradew/strategy-core';
import { PrismaService } from '../prisma/prisma.service';
import { BRAIN_VERSION } from './brain-version';
import type { ScanResult, ScanStatus } from './setup-scanner.service';

/** How long a skip row is reused before another is written for the same symbol. */
const SKIP_DEDUPE_MS = 15 * 60_000;

const STATUS_MAP: Record<ScanStatus, AutonomousScanStatus> = {
  scanned: 'SCANNED',
  'skipped-closed': 'SKIPPED_CLOSED',
  'skipped-disabled': 'SKIPPED_DISABLED',
  'data-unavailable': 'DATA_UNAVAILABLE',
  'not-tradable': 'NOT_TRADABLE',
};

export interface JournalWrite {
  scanId: string | null;
  candidatesWritten: number;
  /** True when this bar had already been journalled — the common case. */
  deduped: boolean;
}

/** One gate the execution path ran, in the order it ran. */
export interface GateCheck {
  id: string;
  passed: boolean;
  detail: string;
}

/** One reason accepted candidates did not become orders, and how often. */
export interface BrainRefusalBucket {
  /** Null for the bucket that DID trade. */
  refusal: string | null;
  label: string;
  count: number;
  lastAt: string | null;
  lastDetail: string | null;
  symbols: string[];
}

export interface BrainExecutionSummary {
  hours: number;
  /** Candidates the brain accepted in the window. */
  accepted: number;
  /** Those execution actually ran on. `accepted - checked` never reached a gate. */
  checked: number;
  executed: number;
  refused: number;
  buckets: BrainRefusalBucket[];
  /** The newest complete gate trace — the part that diagnoses a refusal. */
  lastTrace: {
    symbol: string;
    setupName: string;
    at: string;
    refusal: string | null;
    detail: string | null;
    checks: GateCheck[];
  } | null;
}

@Injectable()
export class BrainJournalService {
  private readonly logger = new Logger(BrainJournalService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Persist one scan and its candidates. Safe to call on every poll. */
  async record(result: ScanResult, venue: string, now: Date = new Date()): Promise<JournalWrite> {
    if (result.status !== 'scanned') {
      return this.recordSkip(result, venue, now);
    }

    // Every candidate in one scan shares a signal bar — it is a property of the
    // snapshot, not of the setup. Taken from the first candidate rather than
    // recomputed so the scan and its candidates can never disagree.
    const signalBarAt = result.candidates[0]?.signalBarAt ?? null;
    const accepted = result.candidates.filter((c) => c.accepted).length;

    // A scanned market with no candidate at all has no bar to key on — the
    // meaningfulness filter dropped everything, so nothing carries a signal
    // bar. Those go down the skip path, which dedupes on a time window
    // instead: keying them on a null would append a row per poll forever,
    // because Postgres treats NULLs in a unique index as distinct.
    if (signalBarAt === null) {
      return this.recordSkip({ ...result, detail: result.detail ?? 'Scanned; no setup came within one rule of validating.' }, venue, now);
    }

    try {
      const scan = await this.prisma.autonomousScan.upsert({
        where: {
          symbol_timeframe_signalBarAt: {
            symbol: result.symbol,
            timeframe: this.timeframe(result),
            signalBarAt,
          },
        },
        create: {
          market: result.market ?? 'UNKNOWN',
          symbol: result.symbol,
          venue,
          timeframe: this.timeframe(result),
          scannedAt: now,
          signalBarAt,
          status: 'SCANNED',
          dataSource: result.source,
          dataAgeSeconds: result.dataAgeSeconds,
          lastPrice: this.decimal(result.candidates[0]?.features.lastPrice ?? null),
          regime: result.candidates[0]?.regime ?? null,
          candidateCount: result.candidates.length,
          acceptedCount: accepted,
          brainVersion: BRAIN_VERSION,
        },
        // Only the volatile facts are refreshed. `signalBarAt`, the decision
        // itself and the brain version are not — a later poll on the same bar
        // is the same decision seen again, not a new one.
        update: {
          dataAgeSeconds: result.dataAgeSeconds,
          candidateCount: result.candidates.length,
          acceptedCount: accepted,
        },
      });

      const written = await this.writeCandidates(scan.id, result, venue);
      return { scanId: scan.id, candidatesWritten: written, deduped: written === 0 };
    } catch (err) {
      // Journalling must never break the brain. An observer that crashes on a
      // write is worse than one that misses a row: the whole point is that it
      // runs continuously and cheaply beside production.
      this.logger.error(
        `journal write failed for ${result.symbol}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { scanId: null, candidatesWritten: 0, deduped: false };
    }
  }

  private async writeCandidates(scanId: string, result: ScanResult, venue: string): Promise<number> {
    if (result.candidates.length === 0) return 0;

    const rows = result.candidates.map((c) => this.toRow(scanId, c, venue));
    // `skipDuplicates` is the immutability guarantee: a candidate already
    // written for this (symbol, setup, bar) is left exactly as it was.
    const created = await this.prisma.autonomousCandidate.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return created.count;
  }

  private toRow(
    scanId: string,
    c: TradeCandidate,
    venue: string,
  ): Prisma.AutonomousCandidateCreateManyInput {
    const plan = c.plan;
    return {
      scanId,
      market: c.market,
      symbol: c.symbol,
      venue,
      timeframe: c.timeframe,
      decidedAt: c.decidedAt,
      signalBarAt: c.signalBarAt,
      setupId: c.setupId,
      setupName: c.setupName,
      setupVersion: c.setupVersion,
      archetype: c.archetype,
      brainVersion: BRAIN_VERSION,
      bias: c.bias,
      direction: c.direction,
      quality: c.quality,
      accepted: c.accepted,
      rejectionReason: c.rejectionReason,
      rejectionDetail: c.rejectionDetail,
      entry: this.decimal(plan?.entry ?? null),
      stop: this.decimal(plan?.stop ?? null),
      target: this.decimal(plan?.target ?? null),
      riskPerUnit: this.decimal(plan?.riskPerUnit ?? null),
      rewardPerUnit: this.decimal(plan?.rewardPerUnit ?? null),
      plannedRR: this.decimal(plan?.plannedRR ?? null),
      riskAtr: this.decimal(plan?.riskAtr ?? null),
      targetAtr: this.decimal(plan?.targetAtr ?? null),
      anchorArchetype: plan?.anchor.archetype ?? null,
      anchorLevel: this.decimal(plan?.anchor.level ?? null),
      anchorNote: plan?.anchor.note ?? null,
      regime: c.regime,
      features: c.features as unknown as Prisma.InputJsonValue,
      confirmed: c.confirmed as unknown as Prisma.InputJsonValue,
      unmet: c.unmet as unknown as Prisma.InputJsonValue,
      invalidated: c.invalidated as unknown as Prisma.InputJsonValue,
      explanation: c.explanation,
    };
  }

  /**
   * A scan that produced no decision — closed, disabled, faulted.
   *
   * These carry no signal bar, so the unique constraint cannot dedupe them
   * (Postgres treats NULLs as distinct). Without an explicit window a closed
   * market would append a row every 30 s all night, which is exactly the
   * 98%-noise ledger this dataset was designed to avoid.
   */
  private async recordSkip(result: ScanResult, venue: string, now: Date): Promise<JournalWrite> {
    try {
      const since = new Date(now.getTime() - SKIP_DEDUPE_MS);
      const recent = await this.prisma.autonomousScan.findFirst({
        where: {
          symbol: result.symbol,
          status: STATUS_MAP[result.status],
          scannedAt: { gte: since },
        },
        select: { id: true },
      });
      if (recent) return { scanId: recent.id, candidatesWritten: 0, deduped: true };

      const scan = await this.prisma.autonomousScan.create({
        data: {
          market: result.market ?? 'UNKNOWN',
          symbol: result.symbol,
          venue,
          timeframe: this.timeframe(result),
          scannedAt: now,
          signalBarAt: null,
          status: STATUS_MAP[result.status],
          detail: result.detail,
          dataSource: result.source,
          dataAgeSeconds: result.dataAgeSeconds,
          brainVersion: BRAIN_VERSION,
        },
      });
      return { scanId: scan.id, candidatesWritten: 0, deduped: false };
    } catch (err) {
      this.logger.error(
        `journal skip-write failed for ${result.symbol}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { scanId: null, candidatesWritten: 0, deduped: false };
    }
  }

  /**
   * The persisted row id for an in-memory decision.
   *
   * Execution is keyed on the JOURNALLED candidate, not the in-memory one, so
   * a decision that failed to journal is deliberately unexecutable — the row
   * id is what `AutonomousTrade.candidateId` makes unique, and without it
   * there is nothing for idempotency to hang on.
   */
  async findCandidateId(candidate: TradeCandidate): Promise<string | null> {
    const row = await this.prisma.autonomousCandidate.findFirst({
      where: {
        symbol: candidate.symbol,
        setupId: candidate.setupId,
        timeframe: candidate.timeframe,
        signalBarAt: candidate.signalBarAt,
        accepted: candidate.accepted,
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /**
   * Record why an accepted candidate did not become an order.
   *
   * ── WHY THIS IS PERSISTED AT ALL ────────────────────────────────────────
   *
   * It used to be a log line and nothing else. So the console could show that
   * the brain had accepted ten candidates of quality 100 with a planned 3.00
   * reward:risk, and could not say why not one of them traded — the answer
   * only existed in `api.log`, where finding it required knowing to look.
   *
   * `ExecutionEvaluationLog` is not the place for it: that table is written by
   * Path A (`paper-execution.service.ts`) alone. Routing Path B's refusals
   * into it would mean the brain writing to the scheduler's audit trail, which
   * is the executor consolidation the plan defers, not a logging change.
   *
   * The candidate row is the natural home. It already exists, it is already
   * keyed by the id execution is made idempotent with, and it already carries
   * the SCAN-stage `rejectionReason` — so the two stages sit side by side and
   * can be told apart.
   *
   * A write failure here must never fail the trade: by the time this runs the
   * order has either been placed or refused, and that already happened.
   *
   * Returns whether the record was persisted. It used to return nothing, which
   * is how a missing column turned every one of these writes into a `warn` line
   * and left `executionCheckedAt` null on every candidate for a day: the caller
   * had no way to know the answer it just computed had been thrown away, so
   * nothing could count it or surface it.
   */
  async recordExecutionOutcome(
    candidateId: string,
    outcome: { refusal: string | null; detail: string | null; checks: { id: string; passed: boolean; detail: string }[] },
    at: Date,
  ): Promise<boolean> {
    try {
      await this.prisma.autonomousCandidate.update({
        where: { id: candidateId },
        data: {
          executionRefusal: outcome.refusal,
          executionDetail: outcome.detail,
          executionChecks: outcome.checks as unknown as Prisma.InputJsonValue,
          executionCheckedAt: at,
        },
      });
      return true;
    } catch (err) {
      this.logger.warn(
        `could not record the execution outcome for candidate ${candidateId} ` +
          `(${err instanceof Error ? err.message : String(err)}). The order itself is unaffected.`,
      );
      return false;
    }
  }

  /**
   * "Why is the brain not trading?", as one answer.
   *
   * Groups the accepted candidates in a window by what refused them, newest
   * detail kept per bucket, and carries the most recent FULL gate trace —
   * which is the part that actually diagnoses anything, because the refusal
   * code alone is what misled this project for a fortnight. `contract` was
   * read as a chain-read failure when every instance was
   * `premium-rr-below-floor`, a different problem with a different fix.
   *
   * Aggregated in JS rather than SQL on purpose: an accepted candidate is a
   * rare thing (ten in the whole of the observed day), so the row count here
   * is tiny and the readable version is worth more than the clever one.
   */
  async executionSummary(hours = 24, now: Date = new Date()): Promise<BrainExecutionSummary> {
    const since = new Date(now.getTime() - hours * 3_600_000);
    const rows = await this.prisma.autonomousCandidate.findMany({
      where: { accepted: true, decidedAt: { gte: since } },
      select: {
        symbol: true,
        setupName: true,
        decidedAt: true,
        executionRefusal: true,
        executionDetail: true,
        executionChecks: true,
        executionCheckedAt: true,
      },
      orderBy: { decidedAt: 'desc' },
    });

    const checked = rows.filter((r) => r.executionCheckedAt != null);
    const buckets = new Map<string, BrainRefusalBucket>();
    for (const r of checked) {
      // Null refusal on a checked row means it became an order.
      const key = r.executionRefusal ?? 'executed';
      const b = buckets.get(key) ?? { refusal: r.executionRefusal, label: key, count: 0, lastAt: null, lastDetail: null, symbols: [] };
      b.count += 1;
      if (b.lastAt == null) {
        // Rows arrive newest first, so the first one seen is the latest.
        b.lastAt = (r.executionCheckedAt ?? r.decidedAt).toISOString();
        b.lastDetail = r.executionDetail;
      }
      if (!b.symbols.includes(r.symbol)) b.symbols.push(r.symbol);
      buckets.set(key, b);
    }

    const latest = checked[0] ?? null;
    return {
      hours,
      accepted: rows.length,
      checked: checked.length,
      executed: checked.filter((r) => r.executionRefusal == null).length,
      refused: checked.filter((r) => r.executionRefusal != null).length,
      buckets: [...buckets.values()].sort((a, b) => b.count - a.count),
      lastTrace: latest
        ? {
            symbol: latest.symbol,
            setupName: latest.setupName,
            at: (latest.executionCheckedAt ?? latest.decidedAt).toISOString(),
            refusal: latest.executionRefusal,
            detail: latest.executionDetail,
            checks: Array.isArray(latest.executionChecks)
              ? (latest.executionChecks as unknown as GateCheck[])
              : [],
          }
        : null,
    };
  }

  private timeframe(result: ScanResult): string {
    return result.candidates[0]?.timeframe ?? '15m';
  }

  /** Null stays null. A missing measurement is never stored as zero. */
  private decimal(value: number | null): Prisma.Decimal | null {
    return value === null || value === undefined || Number.isNaN(value)
      ? null
      : new Prisma.Decimal(value);
  }
}

/** Re-exported for the resolver, which keys its forward walk off the same bar. */
export { latestBarAt };
