/**
 * The Trader CEO's judgement, as a pure function.
 *
 * ## What the CEO is, and what it is not
 *
 * One coordinator that reads every intelligence contributor's finding about
 * the same moment, resolves their conflicts, weighs risk, and records ONE
 * traceable verdict per opportunity:
 *
 *   StrategyCore       the setup scanner's accepted candidate (the opportunity)
 *   Layer B            Sentinel's orchestrator verdict, from ExecutionEvaluationLog
 *   Layer A            Sentinel's intelligence desk, from its latest cached run
 *   Historical memory  how this setup actually resolved on this symbol before
 *   Calibration        Path A's measured record for Layer B's strategy
 *   Controls           the operator halt
 *
 * It is NOT a second execution orchestrator. It places no order, sizes
 * nothing, and re-implements none of the execution gates: `execute()` remains
 * the only enforcement path, and a TRADE verdict still has to pass every gate
 * there. In `active` mode the CEO can only take an entry AWAY (veto); it can
 * never originate one, because it only ever sees candidates StrategyCore
 * already accepted. Exits are never the CEO's: open positions stay with their
 * position managers.
 *
 * ## Independence of the brain
 *
 * The brain decides first and journals its decision; only then does the CEO
 * read anything from Sentinel. Nothing here is written back into the brain's
 * own rows, so "Sentinel is never an input to the brain" still holds — the CEO
 * is a separate layer above both.
 *
 * ## Absent is never agreement
 *
 * A contributor that did not speak about this moment (off, stale, unreachable,
 * a different instrument) is recorded as ABSENT with the reason. It neither
 * supports nor opposes, and the verdict says how many contributors actually
 * corroborated it.
 */

export type CeoVerdict = 'TRADE' | 'WAIT' | 'REJECT' | 'HALTED';
export type CeoMode = 'off' | 'shadow' | 'active';
export type ContributorId = 'strategy-core' | 'layer-b' | 'layer-a' | 'historical-memory' | 'calibration' | 'controls';
export type ContributorStance = 'supports' | 'opposes' | 'neutral' | 'risk' | 'absent';

/** Bumped whenever the rules below change, and stored on every decision. */
export const CEO_VERSION = 'ceo-1';

/** A Layer B row further from the decision than this is a different moment. */
export const LAYER_B_WINDOW_MS = 120_000;
/** Layer A's watch refreshes about once a minute; older than this is stale. */
export const LAYER_A_MAX_AGE_MS = 15 * 60_000;
/** An opposing (or risk-raising) finding at or above this confidence vetoes. */
export const VETO_CONFIDENCE = 0.6;
/** Below this many resolved outcomes, history is reported but never weighed. */
export const HISTORY_MIN_SAMPLE = 30;

/**
 * `TRADER_CEO_MODE`: `shadow` (the default) records every verdict and changes
 * nothing; `active` lets a non-TRADE verdict withhold an entry; `off` skips
 * the CEO. Anything unrecognised is `shadow` — `active` is never a default.
 */
export function ceoMode(env: NodeJS.ProcessEnv = process.env): CeoMode {
  const v = (env.TRADER_CEO_MODE ?? '').trim().toLowerCase();
  if (v === 'off' || v === 'active') return v;
  return 'shadow';
}

export interface StrategyInput {
  candidateId: string;
  symbol: string;
  setupId: string;
  setupName: string;
  direction: 'long' | 'short' | null;
  quality: number | null;
  plannedRR: number | null;
  accepted: boolean;
  hasPlan: boolean;
}

export interface LayerBInput {
  rowId: string;
  at: Date;
  outcome: string;
  verdict: string | null;
  executable: boolean | null;
  /** 0..100, as Sentinel reports it. */
  confidence: number | null;
  indexDirection: string | null;
  marketState: string | null;
  strategyId: string | null;
  strategyName: string | null;
  reason: string;
}

export interface LayerAInput {
  runId: string;
  finishedAt: Date;
  leadingStance: 'bullish' | 'bearish' | 'neutral' | 'risk-elevated' | 'no-read';
  /** 0..1. */
  confidence: number;
  surfaced: boolean;
  silenceReason: string | null;
  corroboratingAgents: number;
  conflicts: number;
}

/** Why Layer A said nothing, when it said nothing. */
export type LayerAAbsence = 'unconfigured' | 'unreachable' | 'no-run';

export interface HistoryInput {
  windowDays: number;
  resolved: number;
  targetHits: number;
  stopHits: number;
  expired: number;
  avgR: number | null;
}

export interface CalibrationInput {
  strategyId: string;
  trades: number;
  winRate: number | null;
  avgR: number | null;
  confidenceAdjustment: number;
}

export interface ControlsInput {
  /** null when the control row could not be read — treated as halted (fail closed). */
  halted: boolean | null;
  reason: string | null;
  engineEnabled: boolean;
}

export interface CeoInputs {
  now: Date;
  strategy: StrategyInput;
  layerB: LayerBInput | null;
  layerA: LayerAInput | null;
  layerAAbsence: LayerAAbsence | null;
  history: HistoryInput | null;
  calibration: CalibrationInput | null;
  controls: ControlsInput;
}

export interface ContributorFinding {
  id: ContributorId;
  present: boolean;
  stance: ContributorStance;
  /** 0..1 when the contributor states one; null otherwise (never invented). */
  confidence: number | null;
  ageMs: number | null;
  /** The row / run the finding came from, so it can be opened. */
  sourceId: string | null;
  detail: string;
}

export interface CeoConflict {
  between: ContributorId[];
  detail: string;
  /** `veto`: decided the verdict. `noted`: recorded, below the veto bar. */
  resolution: 'veto' | 'noted';
}

export interface CeoDecisionDraft {
  verdict: CeoVerdict;
  summary: string;
  reasons: string[];
  contributors: ContributorFinding[];
  conflicts: CeoConflict[];
  supporting: number;
  opposing: number;
  risk: {
    halted: boolean;
    engineEnabled: boolean;
    plannedRR: number | null;
    quality: number | null;
    historicalAvgR: number | null;
    historicalSample: number;
    notes: string[];
  };
  version: string;
}

function directionOf(stance: string | null): 'long' | 'short' | null {
  if (stance === 'bullish') return 'long';
  if (stance === 'bearish') return 'short';
  return null;
}

function layerBFinding(b: LayerBInput | null, s: StrategyInput, now: Date): ContributorFinding {
  if (!b) {
    return { id: 'layer-b', present: false, stance: 'absent', confidence: null, ageMs: null, sourceId: null, detail: `Sentinel evaluated nothing on ${s.symbol} in the ${LAYER_B_WINDOW_MS / 1000} s before this decision (Path A not evaluating this symbol, or Sentinel off).` };
  }
  const ageMs = now.getTime() - b.at.getTime();
  if (ageMs < 0 || ageMs > LAYER_B_WINDOW_MS) {
    return { id: 'layer-b', present: false, stance: 'absent', confidence: null, ageMs, sourceId: b.rowId, detail: `Nearest Sentinel evaluation is ${Math.round(ageMs / 1000)} s from this decision: a different moment, not counted.` };
  }
  const conf = b.confidence === null ? null : Math.max(0, Math.min(1, b.confidence / 100));
  const dir = directionOf(b.indexDirection);
  const label = `${b.verdict ?? b.outcome}${b.strategyName ? ` (${b.strategyName})` : ''}, index ${b.indexDirection ?? 'unknown'}`;
  if (dir && s.direction && dir !== s.direction) {
    return { id: 'layer-b', present: true, stance: 'opposes', confidence: conf, ageMs, sourceId: b.rowId, detail: `Sentinel reads the index ${b.indexDirection} against a ${s.direction} setup: ${label}.` };
  }
  if (b.executable === true && dir && dir === s.direction) {
    return { id: 'layer-b', present: true, stance: 'supports', confidence: conf, ageMs, sourceId: b.rowId, detail: `Sentinel found an executable ${b.indexDirection} read: ${label}.` };
  }
  return { id: 'layer-b', present: true, stance: 'neutral', confidence: conf, ageMs, sourceId: b.rowId, detail: `Sentinel did not commit: ${label}. ${b.reason}`.slice(0, 400) };
}

function layerAFinding(a: LayerAInput | null, absence: LayerAAbsence | null, s: StrategyInput, now: Date): ContributorFinding {
  if (!a) {
    const why =
      absence === 'unconfigured'
        ? 'The API has no Sentinel URL or service token configured.'
        : absence === 'unreachable'
          ? 'Sentinel did not answer the latest-run read.'
          : `Layer A has no run for ${s.symbol} (the market watch is not following it).`;
    return { id: 'layer-a', present: false, stance: 'absent', confidence: null, ageMs: null, sourceId: null, detail: why };
  }
  const ageMs = now.getTime() - a.finishedAt.getTime();
  if (ageMs > LAYER_A_MAX_AGE_MS) {
    return { id: 'layer-a', present: false, stance: 'absent', confidence: null, ageMs, sourceId: a.runId, detail: `Layer A's latest run is ${Math.round(ageMs / 60_000)} min old: stale, not counted.` };
  }
  const base = `desk leaning ${a.leadingStance} at ${a.confidence.toFixed(2)}, ${a.corroboratingAgents} agent(s) corroborating${a.conflicts ? `, ${a.conflicts} internal conflict(s)` : ''}${a.surfaced ? '' : ` (held back: ${a.silenceReason ?? 'gates not cleared'})`}`;
  if (a.leadingStance === 'risk-elevated') {
    return { id: 'layer-a', present: true, stance: 'risk', confidence: a.confidence, ageMs, sourceId: a.runId, detail: `Risk elevated: ${base}.` };
  }
  const dir = directionOf(a.leadingStance);
  if (dir && s.direction) {
    return {
      id: 'layer-a',
      present: true,
      stance: dir === s.direction ? 'supports' : 'opposes',
      confidence: a.confidence,
      ageMs,
      sourceId: a.runId,
      detail: `${dir === s.direction ? 'Agrees' : 'Disagrees'} with the ${s.direction} setup: ${base}.`,
    };
  }
  return { id: 'layer-a', present: true, stance: 'neutral', confidence: a.confidence, ageMs, sourceId: a.runId, detail: `No directional read: ${base}.` };
}

function historyFinding(h: HistoryInput | null, s: StrategyInput): ContributorFinding {
  if (!h || h.resolved === 0) {
    return { id: 'historical-memory', present: false, stance: 'absent', confidence: null, ageMs: null, sourceId: null, detail: `No resolved outcome for ${s.setupName} on ${s.symbol} yet.` };
  }
  const rate = h.targetHits / h.resolved;
  const avg = h.avgR === null ? 'n/a' : `${h.avgR >= 0 ? '+' : ''}${h.avgR.toFixed(2)}R`;
  const text = `${h.resolved} resolved in ${h.windowDays} d: ${h.targetHits} target, ${h.stopHits} stop, ${h.expired} expired (${Math.round(rate * 100)}% target), average ${avg}.`;
  if (h.resolved >= HISTORY_MIN_SAMPLE && h.avgR !== null && h.avgR < 0) {
    return { id: 'historical-memory', present: true, stance: 'risk', confidence: null, ageMs: null, sourceId: null, detail: `Negative record: ${text}` };
  }
  return { id: 'historical-memory', present: true, stance: 'neutral', confidence: null, ageMs: null, sourceId: null, detail: h.resolved < HISTORY_MIN_SAMPLE ? `Too few to weigh (${HISTORY_MIN_SAMPLE} needed): ${text}` : text };
}

function calibrationFinding(c: CalibrationInput | null): ContributorFinding {
  if (!c) {
    return { id: 'calibration', present: false, stance: 'absent', confidence: null, ageMs: null, sourceId: null, detail: 'No Path A calibration for the strategy Sentinel cited (or Sentinel cited none).' };
  }
  const wr = c.winRate === null ? 'n/a' : `${Math.round(c.winRate * 100)}%`;
  const avg = c.avgR === null ? 'n/a' : `${c.avgR.toFixed(2)}R`;
  return {
    id: 'calibration',
    present: true,
    stance: 'neutral',
    confidence: null,
    ageMs: null,
    sourceId: c.strategyId,
    detail: `Path A record for ${c.strategyId}: ${c.trades} trade(s), win rate ${wr}, average ${avg}, confidence adjustment ${c.confidenceAdjustment >= 0 ? '+' : ''}${c.confidenceAdjustment}.`,
  };
}

/**
 * The verdict. Deterministic in its inputs: the same findings always produce
 * the same decision, which is what makes a stored decision auditable.
 */
export function synthesize(i: CeoInputs): CeoDecisionDraft {
  const s = i.strategy;
  const reasons: string[] = [];
  const conflicts: CeoConflict[] = [];
  const notes: string[] = [];

  const strategy: ContributorFinding = {
    id: 'strategy-core',
    present: true,
    stance: s.accepted && s.direction ? 'supports' : 'neutral',
    confidence: null,
    ageMs: 0,
    sourceId: s.candidateId,
    detail: `${s.setupName} ${s.direction ?? 'no direction'}${s.quality !== null ? `, quality ${s.quality}` : ''}${s.plannedRR !== null ? `, planned ${s.plannedRR.toFixed(2)}R` : ''}.`,
  };
  const layerB = layerBFinding(i.layerB, s, i.now);
  const layerA = layerAFinding(i.layerA, i.layerAAbsence, s, i.now);
  const history = historyFinding(i.history, s);
  const calibration = calibrationFinding(i.calibration);
  const haltedUnknown = i.controls.halted === null;
  const halted = i.controls.halted !== false;
  const controls: ContributorFinding = {
    id: 'controls',
    present: true,
    stance: halted ? 'risk' : 'neutral',
    confidence: null,
    ageMs: null,
    sourceId: null,
    detail: haltedUnknown
      ? 'The operator halt could not be read, so entries are treated as halted (fail closed).'
      : halted
        ? `Entries are halted by the operator${i.controls.reason ? `: ${i.controls.reason}` : ''}.`
        : `Entries are not halted. Paper engine ${i.controls.engineEnabled ? 'armed' : 'off (AUTONOMOUS_ENGINE_ENABLED is not true)'}.`,
  };
  const contributors = [strategy, layerB, layerA, history, calibration, controls];

  const supporting = contributors.filter((c) => c.id !== 'strategy-core' && c.stance === 'supports').length;
  const opposingFindings = contributors.filter((c) => c.stance === 'opposes');

  // Conflicts: every opposing directional read, and every raised risk, is
  // recorded; only a confident one decides.
  for (const c of opposingFindings) {
    const veto = (c.confidence ?? 0) >= VETO_CONFIDENCE;
    conflicts.push({ between: ['strategy-core', c.id], detail: c.detail, resolution: veto ? 'veto' : 'noted' });
  }
  if (layerA.stance === 'risk') {
    const veto = (layerA.confidence ?? 0) >= VETO_CONFIDENCE;
    conflicts.push({ between: ['strategy-core', 'layer-a'], detail: layerA.detail, resolution: veto ? 'veto' : 'noted' });
  }
  if (history.stance === 'risk') notes.push(history.detail);

  let verdict: CeoVerdict;
  if (!s.accepted || !s.direction || !s.hasPlan) {
    verdict = 'REJECT';
    reasons.push('StrategyCore did not hand over a complete, accepted plan, so there is nothing to decide on.');
  } else if (halted) {
    verdict = 'HALTED';
    reasons.push(controls.detail);
  } else if (conflicts.some((c) => c.resolution === 'veto')) {
    verdict = 'WAIT';
    for (const c of conflicts.filter((x) => x.resolution === 'veto')) {
      reasons.push(`Conflict with ${c.between[1]} at or above ${VETO_CONFIDENCE} confidence: ${c.detail}`);
    }
  } else {
    verdict = 'TRADE';
    reasons.push(
      supporting > 0
        ? `StrategyCore's ${s.setupName} ${s.direction} is corroborated by ${supporting} contributor(s) and opposed by none at or above ${VETO_CONFIDENCE}.`
        : `StrategyCore's ${s.setupName} ${s.direction} stands uncorroborated: no other contributor spoke for or against it at or above ${VETO_CONFIDENCE}.`,
    );
    for (const c of conflicts) reasons.push(`Noted, below the veto bar: ${c.detail}`);
    if (!i.controls.engineEnabled) reasons.push('No order follows: the paper engine is off.');
  }

  const absent = contributors.filter((c) => !c.present).map((c) => c.id);
  const summary =
    `${verdict} ${s.symbol} ${s.setupName} ${s.direction ?? ''}`.trim() +
    ` — ${supporting} supporting, ${opposingFindings.length} opposing` +
    (absent.length ? `, absent: ${absent.join(', ')}` : '') +
    '.';

  return {
    verdict,
    summary,
    reasons,
    contributors,
    conflicts,
    supporting,
    opposing: opposingFindings.length,
    risk: {
      halted,
      engineEnabled: i.controls.engineEnabled,
      plannedRR: s.plannedRR,
      quality: s.quality,
      historicalAvgR: i.history?.avgR ?? null,
      historicalSample: i.history?.resolved ?? 0,
      notes,
    },
    version: CEO_VERSION,
  };
}

/**
 * What `active` mode does with a verdict before `execute()`: only a TRADE may
 * proceed, and only to the gates. Anything else is a refusal recorded on the
 * candidate under its own name.
 */
export type CeoRefusal = 'ceo-wait' | 'ceo-reject' | 'ceo-halted' | 'ceo-unavailable';

export function vetoRefusal(verdict: CeoVerdict | null): CeoRefusal | null {
  if (verdict === 'TRADE') return null;
  if (verdict === 'WAIT') return 'ceo-wait';
  if (verdict === 'REJECT') return 'ceo-reject';
  if (verdict === 'HALTED') return 'ceo-halted';
  return 'ceo-unavailable';
}
