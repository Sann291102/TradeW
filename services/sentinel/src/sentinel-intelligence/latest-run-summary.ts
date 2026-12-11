import type { ReasoningRun, Stance } from './types';

/**
 * The compact, cache-only view of Layer A's latest run for one symbol: what
 * the Trader CEO reads as the Layer A finding.
 *
 * Built from `SentinelIntelligenceService.latestRun()` — a memory read of the
 * run the background market watch already computed. Producing it invokes no
 * agent, no model and no retrieval; a symbol nobody is watching simply has no
 * run, which is reported as `null`, never as a neutral finding.
 */
export interface LatestRunSummary {
  runId: string;
  finishedAt: string;
  leadingStance: Stance;
  confidence: number;
  threshold: number;
  surfaced: boolean;
  silenceReason: string | null;
  corroboratingAgents: number;
  requiredCorroboration: number;
  conflicts: Array<{ kind: string; between: string[]; resolution: string }>;
  verdicts: Array<{ agent: string; stance: Stance; confidence: number; abstained: boolean; headline: string }>;
}

/** Bounds a request: the watch keeps at most a handful of symbols anyway. */
export const MAX_LATEST_SYMBOLS = 25;

export function summarizeRun(run: ReasoningRun | null): LatestRunSummary | null {
  if (!run) return null;
  const s = run.synthesis;
  return {
    runId: run.runId,
    finishedAt: run.finishedAt,
    leadingStance: s.leadingStance,
    confidence: s.confidence,
    threshold: s.threshold,
    surfaced: s.surfaced,
    silenceReason: s.silenceReason,
    corroboratingAgents: s.corroboratingAgents,
    requiredCorroboration: s.requiredCorroboration,
    conflicts: s.conflicts.map((c) => ({ kind: c.kind, between: [...c.between], resolution: c.resolution })),
    verdicts: run.verdicts.map((v) => ({
      agent: v.agent,
      stance: v.stance,
      confidence: v.confidence,
      abstained: v.abstained,
      headline: v.headline.slice(0, 240),
    })),
  };
}

/** `?symbols=NIFTY,BANKNIFTY` → upper-cased, de-duplicated, bounded. */
export function parseSymbols(raw: string | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const s = part.trim().toUpperCase();
    if (/^[A-Z0-9&_.-]{1,40}$/.test(s)) out.add(s);
    if (out.size >= MAX_LATEST_SYMBOLS) break;
  }
  return [...out];
}
