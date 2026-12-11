import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { autonomousExecutionEnabled } from '../autonomous/setup-scanner.service';
import { ceoMode } from './ceo-synthesis';

const VERDICTS = ['TRADE', 'WAIT', 'REJECT', 'HALTED'] as const;

/**
 * Reads for the console. A decision's TRACE is the decision row plus what
 * happened afterwards, joined at read time (never written into the decision):
 * the execution gates' answer, the paper trade if one was placed, and the
 * counterfactual outcome the resolver measured.
 */
@Injectable()
export class TraderCeoQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async status(now = new Date()) {
    const dayStart = new Date(now.getTime() - 24 * 3_600_000);
    const [byVerdict, last] = await Promise.all([
      this.prisma.traderCeoDecision.groupBy({ by: ['verdict', 'path'], where: { decidedAt: { gte: dayStart } }, _count: { _all: true } }),
      this.prisma.traderCeoDecision.findFirst({ orderBy: { decidedAt: 'desc' }, select: { id: true, decidedAt: true, verdict: true, symbol: true, summary: true } }),
    ]);
    const last24h: Record<string, number> = Object.fromEntries(VERDICTS.map((v) => [v, 0]));
    const byPath: Record<string, number> = {};
    for (const r of byVerdict) {
      last24h[r.verdict] = (last24h[r.verdict] ?? 0) + r._count._all;
      byPath[r.path] = (byPath[r.path] ?? 0) + r._count._all;
    }
    return {
      mode: ceoMode(),
      engineEnabled: autonomousExecutionEnabled(),
      // What the mode means right now, in one sentence, so nobody has to infer it.
      effect:
        ceoMode() === 'off'
          ? 'The Trader CEO is off: nothing is decided or recorded.'
          : ceoMode() === 'shadow'
            ? 'Shadow: every accepted opportunity gets a recorded verdict; no verdict changes what executes.'
            : autonomousExecutionEnabled()
              ? 'Active: a verdict other than TRADE withholds the Path B entry; TRADE still passes every execution gate.'
              : 'Active, but the paper engine is off, so no entry is placed either way.',
      last24h,
      byPath,
      lastDecision: last,
    };
  }

  async list(q: { symbol?: string; verdict?: string; path?: string; since?: string; limit?: number }) {
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const since = q.since ? new Date(q.since) : null;
    const items = await this.prisma.traderCeoDecision.findMany({
      where: {
        ...(q.symbol ? { symbol: q.symbol.toUpperCase() } : {}),
        ...(q.verdict ? { verdict: q.verdict.toUpperCase() } : {}),
        ...(q.path ? { path: q.path.toUpperCase() } : {}),
        ...(since && !Number.isNaN(since.getTime()) ? { decidedAt: { gte: since } } : {}),
      },
      orderBy: { decidedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        path: true,
        symbol: true,
        setupName: true,
        direction: true,
        verdict: true,
        mode: true,
        engineEnabled: true,
        summary: true,
        supporting: true,
        opposing: true,
        decidedAt: true,
        candidateId: true,
        intentId: true,
      },
    });
    return { items };
  }

  async trace(id: string) {
    const d = await this.prisma.traderCeoDecision.findUnique({ where: { id } });
    if (!d) throw new NotFoundException(`No Trader CEO decision ${id}`);
    const [candidate, trade, outcome] = d.candidateId
      ? await Promise.all([
          this.prisma.autonomousCandidate.findUnique({
            where: { id: d.candidateId },
            select: {
              id: true,
              setupName: true,
              direction: true,
              quality: true,
              entry: true,
              stop: true,
              target: true,
              plannedRR: true,
              explanation: true,
              executionRefusal: true,
              executionDetail: true,
              executionChecks: true,
              executionCheckedAt: true,
            },
          }),
          this.prisma.autonomousTrade.findUnique({
            where: { candidateId: d.candidateId },
            select: { id: true, tradedSymbol: true, quantity: true, orderStatus: true, positionStatus: true, actualFillPrice: true, entryAt: true, exitAt: true, exitReason: true, realizedPnl: true, realizedR: true },
          }),
          this.prisma.autonomousOutcome.findUnique({
            where: { candidateId: d.candidateId },
            select: { status: true, resolvedAt: true, actualR: true, mfeR: true, maeR: true, barsToOutcome: true },
          }),
        ])
      : [null, null, null];

    // "What happened after", in one sentence, from the joined facts.
    const after = trade
      ? `Traded: ${trade.tradedSymbol} x${trade.quantity}, ${trade.positionStatus}${trade.realizedR !== null ? `, ${Number(trade.realizedR).toFixed(2)}R` : ''}.`
      : candidate?.executionRefusal
        ? `Not traded: ${candidate.executionRefusal}${candidate.executionDetail ? ` (${candidate.executionDetail})` : ''}.`
        : d.path === 'A'
          ? 'Path A intent: the CEO verdict was recorded in shadow; Path A decided on its own.'
          : 'No execution attempt was recorded (the paper engine was off).';
    const counterfactual = outcome
      ? `${outcome.status}${outcome.actualR !== null ? ` at ${Number(outcome.actualR).toFixed(2)}R` : ''}${outcome.resolvedAt ? ` (resolved ${outcome.resolvedAt.toISOString()})` : ''}.`
      : 'Not resolved yet.';

    return { decision: d, candidate, trade, outcome, after, counterfactual };
  }
}
