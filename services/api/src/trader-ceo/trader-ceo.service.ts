import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { TradeCandidate } from '@tradew/strategy-core';
import { emitAgentActivity, emitHeartbeat, recordEdge } from '@tradew/ai-core';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionControlService } from '../paper-execution/execution-control.service';
import { BRAIN_VERSION } from '../autonomous/brain-version';
import { autonomousExecutionEnabled } from '../autonomous/setup-scanner.service';
import { LayerAClient } from './layer-a.client';
import {
  LAYER_B_WINDOW_MS,
  ceoMode,
  synthesize,
  type CalibrationInput,
  type CeoDecisionDraft,
  type CeoMode,
  type CeoVerdict,
  type ControlsInput,
  type HistoryInput,
  type LayerBInput,
} from './ceo-synthesis';

/** The agent name the CEO reports under in the autonomous system's telemetry. */
export const CEO_AGENT = 'trader-ceo';
/** How far back historical memory looks for this setup's resolved outcomes. */
const HISTORY_WINDOW_DAYS = 90;

export interface StoredVerdict {
  decisionId: string;
  verdict: CeoVerdict;
  mode: string;
  /** True when this pass made the decision; false when an earlier pass had. */
  fresh: boolean;
}

export interface DeliberationSubject {
  candidateId: string;
  candidate: TradeCandidate;
}

/**
 * The Trader CEO: gathers every contributor's finding about one opportunity,
 * hands them to the pure `synthesize`, and records the verdict once.
 *
 * See `ceo-synthesis.ts` for what the CEO is and is not. In short: it decides
 * and records; `execute()` still enforces; exits are never the CEO's.
 */
@Injectable()
export class TraderCeoService {
  private readonly logger = new Logger(TraderCeoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly control: ExecutionControlService,
    private readonly layerA: LayerAClient,
  ) {}

  mode(): CeoMode {
    return ceoMode();
  }

  /**
   * Decide on every accepted, journalled candidate of ONE scan (one symbol).
   *
   * One decision per candidate, ever: the first pass that sees a candidate
   * decides, and later passes on the same bar read that decision back rather
   * than re-deciding against a market that has since moved. That is what makes
   * the decision the one that could actually have been acted on, and what keeps
   * a stored verdict and an applied verdict the same thing.
   *
   * Throws only when the decision could not be RECORDED; the caller decides
   * what that means for its mode (shadow: nothing; active: no entry).
   */
  async deliberate(
    scan: { scanId: string | null; symbol: string; venue: string },
    subjects: DeliberationSubject[],
    now: Date = new Date(),
  ): Promise<Map<string, StoredVerdict>> {
    const out = new Map<string, StoredVerdict>();
    const mode = this.mode();
    if (mode === 'off' || subjects.length === 0) return out;

    const keys = subjects.map((s) => `B:${s.candidateId}`);
    const existing = await this.prisma.traderCeoDecision.findMany({
      where: { subjectKey: { in: keys } },
      select: { id: true, subjectKey: true, verdict: true, mode: true },
    });
    for (const e of existing) {
      out.set(e.subjectKey.slice(2), { decisionId: e.id, verdict: e.verdict as CeoVerdict, mode: e.mode, fresh: false });
    }
    const pending = subjects.filter((s) => !out.has(s.candidateId));
    if (pending.length === 0) return out;

    emitAgentActivity(CEO_AGENT, 'thinking', { detail: `${scan.symbol}: weighing ${pending.length} accepted candidate(s)` });

    const engineEnabled = autonomousExecutionEnabled();
    const [controls, layerB, layerARead] = await Promise.all([
      this.readControls(engineEnabled),
      this.readLayerB(scan.symbol, now),
      this.layerA.latest([scan.symbol]),
    ]);
    const calibration = layerB?.strategyId ? await this.readCalibration(scan.symbol, layerB.strategyId) : null;
    const layerAInput = layerARead.runs.get(scan.symbol.toUpperCase()) ?? null;
    const layerAAbsence = layerAInput ? null : layerARead.failure ?? 'no-run';

    const drafts: Array<{ subject: DeliberationSubject; draft: CeoDecisionDraft }> = [];
    for (const subject of pending) {
      const c = subject.candidate;
      const history = await this.readHistory(c.symbol, c.setupId, now);
      drafts.push({
        subject,
        draft: synthesize({
          now,
          strategy: {
            candidateId: subject.candidateId,
            symbol: c.symbol,
            setupId: c.setupId,
            setupName: c.setupName,
            direction: c.direction,
            quality: c.quality ?? null,
            plannedRR: c.plan?.plannedRR ?? null,
            accepted: c.accepted,
            hasPlan: c.plan !== null,
          },
          layerB,
          layerA: layerAInput,
          layerAAbsence,
          history,
          calibration,
          controls,
        }),
      });
    }

    // Only a Layer B row the CEO actually weighed is traffic on that link.
    if (drafts.some((d) => d.draft.contributors.find((x) => x.id === 'layer-b')?.present)) {
      recordEdge('api.paper-execution->api.trader-ceo', { ok: true });
    }

    await this.prisma.traderCeoDecision.createMany({
      data: drafts.map(({ subject, draft }) => this.row(scan, subject, draft, mode, engineEnabled, now)),
      skipDuplicates: true,
    });
    // Read back rather than trust the insert: another replica may have won.
    const stored = await this.prisma.traderCeoDecision.findMany({
      where: { subjectKey: { in: pending.map((p) => `B:${p.candidateId}`) } },
      select: { id: true, subjectKey: true, verdict: true, mode: true },
    });
    for (const s of stored) {
      out.set(s.subjectKey.slice(2), { decisionId: s.id, verdict: s.verdict as CeoVerdict, mode: s.mode, fresh: true });
    }

    const tally = drafts.map((d) => d.draft.verdict).join(', ');
    emitAgentActivity(CEO_AGENT, 'done', { detail: `${scan.symbol}: ${tally} (${mode})` });
    emitHeartbeat('api.trader-ceo', 'ok', {
      detail: `${scan.symbol}: ${drafts.length} decided (${tally}), mode ${mode}`,
      meta: { mode, decided: drafts.length, verdicts: drafts.map((d) => d.draft.verdict) },
    });
    return out;
  }

  /**
   * Path A, SHADOW ONLY: record what the CEO would have said about an intent
   * Sentinel's paper execution created. Never gates Path A — that needs its
   * own default-off switch and its own review. Never throws.
   */
  async shadowPathA(input: {
    intentId: string;
    symbol: string;
    direction: 'long' | 'short' | null;
    strategyId: string | null;
    strategyName: string | null;
    evaluationRowId: string | null;
  }, now: Date = new Date()): Promise<void> {
    try {
      if (this.mode() === 'off') return;
      const engineEnabled = autonomousExecutionEnabled();
      const [controls, layerB, layerARead] = await Promise.all([
        this.readControls(engineEnabled),
        this.readLayerB(input.symbol, now),
        this.layerA.latest([input.symbol]),
      ]);
      const layerAInput = layerARead.runs.get(input.symbol.toUpperCase()) ?? null;
      const calibration = input.strategyId ? await this.readCalibration(input.symbol, input.strategyId) : null;
      const draft = synthesize({
        now,
        strategy: {
          candidateId: input.intentId,
          symbol: input.symbol,
          setupId: input.strategyId ?? 'sentinel',
          setupName: input.strategyName ?? 'Sentinel strategy',
          direction: input.direction,
          quality: null,
          plannedRR: null,
          accepted: true,
          hasPlan: true,
        },
        layerB,
        layerA: layerAInput,
        layerAAbsence: layerAInput ? null : layerARead.failure ?? 'no-run',
        history: null,
        calibration,
        controls,
      });
      await this.prisma.traderCeoDecision.createMany({
        data: [
          {
            subjectKey: `A:${input.intentId}`,
            path: 'A',
            intentId: input.intentId,
            symbol: input.symbol,
            setupId: input.strategyId,
            setupName: input.strategyName,
            direction: input.direction,
            verdict: draft.verdict,
            mode: 'shadow',
            engineEnabled,
            summary: draft.summary,
            reasons: draft.reasons as unknown as Prisma.InputJsonValue,
            contributors: draft.contributors as unknown as Prisma.InputJsonValue,
            conflicts: draft.conflicts as unknown as Prisma.InputJsonValue,
            risk: draft.risk as unknown as Prisma.InputJsonValue,
            supporting: draft.supporting,
            opposing: draft.opposing,
            ceoVersion: draft.version,
            brainVersion: null,
            decidedAt: now,
          },
        ],
        skipDuplicates: true,
      });
    } catch (err) {
      this.logger.warn(`Path A shadow decision not recorded for intent ${input.intentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private row(
    scan: { scanId: string | null; symbol: string; venue: string },
    subject: DeliberationSubject,
    d: CeoDecisionDraft,
    mode: CeoMode,
    engineEnabled: boolean,
    now: Date,
  ): Prisma.TraderCeoDecisionCreateManyInput {
    const c = subject.candidate;
    return {
      subjectKey: `B:${subject.candidateId}`,
      path: 'B',
      candidateId: subject.candidateId,
      scanId: scan.scanId,
      symbol: c.symbol,
      venue: scan.venue,
      setupId: c.setupId,
      setupName: c.setupName,
      direction: c.direction,
      verdict: d.verdict,
      mode,
      engineEnabled,
      summary: d.summary,
      reasons: d.reasons as unknown as Prisma.InputJsonValue,
      contributors: d.contributors as unknown as Prisma.InputJsonValue,
      conflicts: d.conflicts as unknown as Prisma.InputJsonValue,
      risk: d.risk as unknown as Prisma.InputJsonValue,
      supporting: d.supporting,
      opposing: d.opposing,
      ceoVersion: d.version,
      brainVersion: BRAIN_VERSION,
      decidedAt: now,
    };
  }

  /** Halt state, failing CLOSED: an unreadable control is reported as halted. */
  private async readControls(engineEnabled: boolean): Promise<ControlsInput> {
    try {
      const s = await this.control.state();
      return { halted: s.entriesHalted, reason: s.reason, engineEnabled };
    } catch (err) {
      this.logger.warn(`execution control unreadable: ${err instanceof Error ? err.message : String(err)}`);
      return { halted: null, reason: null, engineEnabled };
    }
  }

  /** The newest Sentinel evaluation at or before `now`, inside the pairing window. Past rows only. */
  private async readLayerB(symbol: string, now: Date): Promise<LayerBInput | null> {
    try {
      const row = await this.prisma.executionEvaluationLog.findFirst({
        where: { symbol, at: { gte: new Date(now.getTime() - LAYER_B_WINDOW_MS), lte: now } },
        orderBy: { at: 'desc' },
        select: {
          id: true,
          at: true,
          outcome: true,
          verdict: true,
          executable: true,
          confidence: true,
          indexDirection: true,
          marketState: true,
          strategyId: true,
          strategyName: true,
          reason: true,
        },
      });
      if (!row) return null;
      return {
        rowId: row.id,
        at: row.at,
        outcome: String(row.outcome),
        verdict: row.verdict,
        executable: row.executable,
        confidence: row.confidence === null ? null : Number(row.confidence),
        indexDirection: row.indexDirection,
        marketState: row.marketState,
        strategyId: row.strategyId,
        strategyName: row.strategyName,
        reason: row.reason,
      };
    } catch (err) {
      this.logger.warn(`Layer B read failed for ${symbol}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async readCalibration(symbol: string, strategyId: string): Promise<CalibrationInput | null> {
    try {
      const rows = await this.prisma.strategyCalibration.findMany({
        where: { symbol, strategyId },
        select: { trades: true, wins: true, avgRMultiple: true, confidenceAdjustment: true },
      });
      if (rows.length === 0) return null;
      // Several regimes / versions: report the combined record, and the
      // adjustment of the best-sampled row (the one Path A leans on most).
      const trades = rows.reduce((n, r) => n + r.trades, 0);
      const wins = rows.reduce((n, r) => n + r.wins, 0);
      const weighted = rows.filter((r) => r.avgRMultiple !== null && r.trades > 0);
      const avgR = weighted.length
        ? weighted.reduce((n, r) => n + Number(r.avgRMultiple) * r.trades, 0) / weighted.reduce((n, r) => n + r.trades, 0)
        : null;
      const best = [...rows].sort((a, b) => b.trades - a.trades)[0];
      return { strategyId, trades, winRate: trades ? wins / trades : null, avgR, confidenceAdjustment: best.confidenceAdjustment };
    } catch (err) {
      this.logger.warn(`calibration read failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async readHistory(symbol: string, setupId: string, now: Date): Promise<HistoryInput | null> {
    try {
      const since = new Date(now.getTime() - HISTORY_WINDOW_DAYS * 86_400_000);
      const rows = await this.prisma.$queryRaw<Array<{ status: string; n: bigint; avg_r: number | null }>>`
        SELECT o."status"::text AS status, COUNT(*) AS n, AVG(o."actualR")::float8 AS avg_r
        FROM "AutonomousOutcome" o JOIN "AutonomousCandidate" c ON c."id" = o."candidateId"
        WHERE c."symbol" = ${symbol} AND c."setupId" = ${setupId} AND c."decidedAt" >= ${since} AND c."decidedAt" < ${now}
          AND o."status"::text IN ('TARGET_HIT', 'STOP_HIT', 'EXPIRED')
        GROUP BY o."status"`;
      const count = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
      const resolved = count('TARGET_HIT') + count('STOP_HIT') + count('EXPIRED');
      const withR = rows.filter((r) => r.avg_r !== null);
      const avgR = withR.length
        ? withR.reduce((s, r) => s + (r.avg_r as number) * Number(r.n), 0) / withR.reduce((s, r) => s + Number(r.n), 0)
        : null;
      return { windowDays: HISTORY_WINDOW_DAYS, resolved, targetHits: count('TARGET_HIT'), stopHits: count('STOP_HIT'), expired: count('EXPIRED'), avgR };
    } catch (err) {
      this.logger.warn(`history read failed for ${symbol} ${setupId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}
