/**
 * The risk and discipline checks an execution intent must clear before it may
 * reach `OrderService`.
 *
 * Pure and dependency-free so every rule can be asserted without a database or
 * a Nest context — the same reason `sim/order.service.ts` keeps `applyFill`
 * pure. The caller gathers the live facts; this decides.
 *
 * ## This is a SECOND gate, never a replacement
 *
 * Sentinel's own four-condition publication gate already decided whether a
 * directional read exists at all, and `StrategyAdvisorService.sideInFocus`
 * already refuses to produce one below 70% confidence or on a neutral bias.
 * Nothing here can loosen either. Every check below can only subtract.
 *
 * ## And it is not the last gate
 *
 * `OrderService.placeOrder` still applies lot-size validation, simulated margin
 * and the trader-discipline limits to whatever this admits. An intent that
 * passes here can still be rejected there, and that is correct: this layer
 * governs whether the DECISION should be acted on, the OMS governs whether the
 * ORDER can be filled. Collapsing the two would put risk policy in the order
 * book and order mechanics in the strategy layer.
 */

import { PLATFORM_CONFIDENCE_FLOOR, applyCalibration } from './execution-calibration';
import {
  breachesDrawdown,
  breachesExposure,
  type DrawdownRead,
  type ExposureRead,
} from './execution-drawdown';

export interface PolicyCheck {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface PolicyDecision {
  allowed: boolean;
  checks: PolicyCheck[];
  /** The first failing check's detail, or null when allowed. */
  reason: string | null;
  /**
   * The first failing check's ID, or null when allowed.
   *
   * `reason` is a sentence with live numbers interpolated into it, so no two
   * refusals are ever the same string and the column it is stored in cannot be
   * grouped. This is the same refusal in a form that can be counted — it is
   * what `ExecutionIntent.rejectCheckId` records and what the console's
   * "why did nothing trade today?" breakdown groups by.
   */
  failedCheckId: string | null;
  /**
   * The confidence floor this decision was actually held to, after the
   * profile's own number and the bucket's learned adjustment, clamped at the
   * platform's 70. Recorded on the intent so a past refusal can be read
   * without recomputing what the calibration was at the time.
   */
  effectiveConfidenceFloor: number;
}

/**
 * Every id an intent's refusal can carry, and how to say it to a person.
 *
 * ONE map, used both to label a live check and to label a stored refusal
 * counted days later. Two lists would drift the moment a check is renamed, and
 * the drift would show up as an unlabelled bar on the console rather than as a
 * failure anyone notices.
 *
 * The last two are not policy checks: they are the ways an intent that PASSED
 * policy still never became a position. They belong here because the question
 * the console asks — "why did nothing trade?" — does not distinguish them.
 */
export const REJECT_CHECK_LABELS: Record<string, string> = {
  'profile-enabled': 'Profile enabled',
  'environment-paper': 'Environment is PAPER',
  'market-open': 'Market open',
  'before-square-off': 'Before square-off',
  'confidence-floor': 'Confidence floor',
  'max-open-positions': 'Open position limit',
  'max-orders-per-day': 'Daily order limit',
  'daily-loss-limit': 'Daily loss limit',
  affordable: 'Sufficient paper capital',
  'submission-raised': 'Submission raised',
  'oms-rejected': 'Rejected by the OMS',
  // ---- Autonomous agents (2026-08-30) ----
  'quote-freshness': 'Live quote is current',
  'index-direction': 'Index direction agrees',
  'risk-plan': 'Risk plan is sizeable',
  'allocation-ceiling': 'Capital allocation',
  'risk-budget': 'Risk budget',
  // ---- The autonomous brain's own refusal codes (2026-12-04) ----
  //
  // `rejectCheckLabel` falls back to the raw id, which is readable, but these
  // now appear in learning reports an operator reads, so they get real names.
  // `already-executed` is deliberately absent: it is the idempotency guard
  // working, not a refusal, and counting it would inflate every report.
  'no-plan': 'No confirmed setup',
  'stale-data': 'Live quote is current',
  'market-closed': 'Market open (brain)',
  'contract-unavailable': 'A tradable contract exists',
  'instrument-unresolvable': 'Instrument resolvable',
  'entry-missed': 'Entry still available',
  'sizing-refused': 'Position sizeable',
  'risk-gate-refused': 'Risk gate',
  'symbol-already-open': 'No open position on this symbol',
  'execution-disabled': 'Execution armed',
  'no-profile': 'An armed profile exists',
  // ---- Give-back and concentration bounds (2026-09-07) ----
  'daily-drawdown': 'Daily drawdown limit',
  'portfolio-exposure': 'Portfolio exposure limit',
  // The operator kill switch. Not a policy failure in the usual sense — a
  // human stopped the loop — but it lands in the same breakdown because the
  // question "why did nothing trade?" does not distinguish them.
  'entries-halted': 'Execution halted by operator',
  // Every refusal Sentinel itself produced, so the console's "why did nothing
  // trade today?" breakdown can group them beside this layer's own. Without
  // these the largest bar on that chart is an unlabelled id.
  'sentinel-stale-data': 'Sentinel: data too stale',
  'sentinel-no-agent-strategy': 'Sentinel: no agent strategy validated',
  'sentinel-index-direction-conflict': 'Sentinel: index disagreed with the side',
  'sentinel-evidence-conflict': 'Sentinel: strategy evidence did not support',
  'recovery-orphaned': 'Recovered — orphaned by a restart',
};

/** The non-policy stops, named so a caller cannot misspell one. */
export const SUBMISSION_RAISED = 'submission-raised';
export const OMS_REJECTED = 'oms-rejected';
/**
 * A PROPOSED intent that never became an order: the process died between
 * claiming the decision and submitting it. Recovery fails it under this id so
 * it is counted as its own bucket, distinct from a policy refusal or an OMS
 * rejection. (Ported from PR #24, 2026-11-16.)
 */
export const RECOVERY_ORPHANED = 'recovery-orphaned';

/** How to say a check id to a person; the id itself if it is not a known one. */
export function rejectCheckLabel(id: string | null): string {
  if (!id) return 'Not recorded';
  return REJECT_CHECK_LABELS[id] ?? id;
}

export interface PolicyInput {
  /** From ExecutionProfile. */
  enabled: boolean;
  environment: string;
  minConfidence: number;
  maxOpenPositions: number;
  maxOrdersPerDay: number;
  /** Positive number; compared against a negative realized P&L. */
  maxLossPerDay: number;
  squareOffMinute: number;

  /** Live facts the caller gathered. */
  confidence: number;
  openPositions: number;
  ordersToday: number;
  realizedPnlToday: number;
  /** IST minute-of-day at decision time. */
  minuteOfDay: number;
  marketOpen: boolean;
  /** Cash the paper wallet can actually block. */
  availableCash: number;
  /** Premium × quantity for a long option — the full cost and the full risk. */
  estimatedCost: number;

  // ---- Autonomous agents (2026-08-30) ------------------------------------
  /**
   * Whether the live feed is actually ticking, from `assessFreshness`.
   *
   * SEPARATE from `marketOpen`. The venue being open and the feed delivering
   * are different facts, and the 2026-08-17 incident is what it looks like
   * when only the first is checked: the bridge answered every request while
   * serving a tick map that had stopped advancing hours earlier.
   */
  quoteFresh: boolean;
  quoteFreshnessDetail: string;

  /**
   * The index's own direction, and the option side being taken.
   *
   * Sentinel has already refused a mismatch; this is the SECOND, independent
   * check of the same thing on this side of the network hop, for the same
   * reason `environment-paper` is checked twice. A response that arrived
   * saying `executable` with a conflicting direction did not come from the
   * Sentinel this deployment thinks it is talking to.
   */
  indexDirection: string;
  optionSide: 'CE' | 'PE';

  /**
   * The floor adjustment this (agent, symbol, strategy, version, regime)
   * bucket has earned from its own completed trades, in whole confidence
   * points. Positive raises the bar. See `execution-calibration.ts`.
   */
  calibrationAdjustment: number;

  /** Did `planRisk` produce a sizeable position, and if not, why not. */
  riskPlanOk: boolean;
  riskPlanReason: string | null;
  riskPlanCheckId: string | null;

  // ---- Give-back and concentration bounds (2026-09-07) -------------------
  /**
   * Today's realized equity curve, from `computeDailyDrawdown`.
   *
   * Measures what `maxLossPerDay` structurally cannot: a day that ran +50,000
   * and handed back 45,000 never goes below an absolute floor, so the loss
   * limit passes on every pass while the account bleeds out.
   */
  drawdown: DrawdownRead;
  /** Null disables the bound. */
  maxDrawdownPct: number | null;

  /** Combined premium at risk if this pass fills, from `computeExposure`. */
  exposure: ExposureRead;
  /** Null disables the bound. Inert at `maxOpenPositions: 1`. */
  maxPortfolioExposurePct: number | null;
}

/** IST minute-of-day the Indian equity session opens (09:15). */
export const SESSION_OPEN_MINUTE = 9 * 60 + 15;

export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const checks: PolicyCheck[] = [];

  // The label is looked up, never passed in: a check's display name lives in
  // exactly one place, so renaming one cannot leave the stored-refusal
  // breakdown showing the old wording.
  const push = (id: string, passed: boolean, detail: string) =>
    checks.push({ id, label: rejectCheckLabel(id), passed, detail });

  push(
    'profile-enabled',
    input.enabled,
    input.enabled ? 'Profile is enabled for execution.' : 'Profile is disabled; no order may be produced.',
  );

  // THE ENVIRONMENT CHECK IS NOT DECORATIVE. `ExecutionEnvironment` has exactly
  // one member, so a non-PAPER value here means the row was written by
  // something other than this application (a direct SQL edit, a restore from a
  // future schema). Refusing it costs nothing and is the difference between
  // "live money is unrepresentable" and "live money is unrepresentable unless
  // someone gets a row past Prisma".
  const isPaper = input.environment === 'PAPER';
  push(
    'environment-paper',
    isPaper,
    isPaper ? 'Executing against the paper engine.' : `Refused: environment is "${input.environment}", not PAPER.`,
  );

  push(
    'market-open',
    input.marketOpen,
    input.marketOpen ? 'The session is open.' : 'The market is closed; no entry is taken outside the session.',
  );

  // Entering a position minutes before the profile's own square-off would open
  // something the loop is about to close, booking two sets of charges to learn
  // nothing.
  const beforeSquareOff = input.minuteOfDay < input.squareOffMinute;
  push(
    'before-square-off',
    beforeSquareOff,
    beforeSquareOff
      ? `${formatIstMinute(input.minuteOfDay)} is before the ${formatIstMinute(input.squareOffMinute)} square-off.`
      : `${formatIstMinute(input.minuteOfDay)} is at or past the ${formatIstMinute(input.squareOffMinute)} square-off; entries are closed for the day.`,
  );

  // ---- THE FEED IS TICKING, not merely reachable -------------------------
  push('quote-freshness', input.quoteFresh, input.quoteFreshnessDetail);

  // ---- The index and the option side agree -------------------------------
  //
  // Sentinel refused this already. Checked again HERE because the two checks
  // are on opposite sides of a network hop, and this side must not take a
  // remote service's word for the one property that decides which direction
  // real money would be committed in. Exactly the reasoning behind checking
  // `environment-paper` twice.
  const permittedSide = input.indexDirection === 'bullish' ? 'CE' : input.indexDirection === 'bearish' ? 'PE' : null;
  const directionOk = permittedSide === input.optionSide;
  push(
    'index-direction',
    directionOk,
    directionOk
      ? `The index reads ${input.indexDirection}, which is the ${input.optionSide} side.`
      : `Refused: the index reads ${input.indexDirection}, which permits ${permittedSide ?? 'no side'}, but the decision is ${input.optionSide}.`,
  );

  // ---- The CALIBRATED confidence floor -----------------------------------
  //
  // `applyCalibration` clamps at the platform's own 70 whatever the profile
  // asked for and whatever the bucket learned, so a stored calibration can
  // make this bucket HARDER to trade and can never make it easier than the
  // platform bar. See `execution-calibration.ts`.
  const effectiveFloor = applyCalibration(input.minConfidence, input.calibrationAdjustment);
  const confidenceOk = input.confidence >= effectiveFloor;
  push(
    'confidence-floor',
    confidenceOk,
    input.calibrationAdjustment === 0
      ? `${input.confidence}% against this profile's ${input.minConfidence}% floor.`
      : `${input.confidence}% against an effective ${effectiveFloor}% floor — this profile's ${input.minConfidence}% ` +
        `${input.calibrationAdjustment > 0 ? 'raised' : 'lowered'} by ${Math.abs(input.calibrationAdjustment)} point(s) of learned calibration ` +
        `(never below the platform's ${PLATFORM_CONFIDENCE_FLOOR}%).`,
  );

  const positionsOk = input.openPositions < input.maxOpenPositions;
  push(
    'max-open-positions',
    positionsOk,
    `${input.openPositions} open against a ${input.maxOpenPositions} limit.`,
  );

  const ordersOk = input.ordersToday < input.maxOrdersPerDay;
  push(
    'max-orders-per-day',
    ordersOk,
    `${input.ordersToday} placed today against a ${input.maxOrdersPerDay} limit.`,
  );

  // Compared as a signed number against a negative bound, deliberately: writing
  // this as `Math.abs(pnl) < max` would stop the loop after a good day too.
  const lossOk = input.realizedPnlToday > -Math.abs(input.maxLossPerDay);
  push(
    'daily-loss-limit',
    lossOk,
    lossOk
      ? `Realized ${formatInr(input.realizedPnlToday)} today, inside the ${formatInr(-Math.abs(input.maxLossPerDay))} floor.`
      : `Realized ${formatInr(input.realizedPnlToday)} today, at or past the ${formatInr(-Math.abs(input.maxLossPerDay))} floor. Trading is stopped for the day.`,
  );

  // ---- The day's GIVE-BACK, which the loss floor cannot see ---------------
  //
  // Sits immediately after the loss limit because operators read them as one
  // idea and they are not: the floor is absolute ("never below -25,000"), this
  // is relative ("never hand back 30% of the best the day has been"). A session
  // that peaked at +50,000 and is now +5,000 has lost 45,000 of real money with
  // realized P&L still positive, so `daily-loss-limit` passed on every pass.
  const drawdownBreached = breachesDrawdown(input.drawdown, input.maxDrawdownPct);
  push(
    'daily-drawdown',
    !drawdownBreached,
    input.maxDrawdownPct == null
      ? 'No drawdown limit is configured for this profile.'
      : input.drawdown.drawdownPct == null
        ? `Drawdown could not be measured (no usable opening equity); the ${input.maxDrawdownPct}% limit was not applied.`
        : `${formatInr(input.drawdown.drawdown)} given back from a ${formatInr(input.drawdown.peak)} peak ` +
          `(${input.drawdown.drawdownPct.toFixed(2)}% of opening equity) against a ${input.maxDrawdownPct}% limit.`,
  );

  // ---- A sizeable position could actually be planned ---------------------
  //
  // `planRisk` refuses when one lot does not fit inside the allocation ceiling
  // or the risk budget. That is a POLICY refusal with an explanation, not an
  // error — and it is checked here so it lands in the rejection breakdown
  // beside every other reason nothing traded.
  push(
    input.riskPlanCheckId ?? 'risk-plan',
    input.riskPlanOk,
    input.riskPlanOk
      ? 'A position was sized inside the capital allocation and risk budget.'
      : (input.riskPlanReason ?? 'No position could be sized inside the configured limits.'),
  );

  // A soft pre-check only. `OrderService` computes the authoritative simulated
  // margin and rejects on it; this exists so an obviously unaffordable intent
  // is refused as a POLICY decision with an explanation, rather than becoming a
  // REJECTED order row that looks like an OMS fault in the console.
  const affordable = input.estimatedCost <= input.availableCash;
  push(
    'affordable',
    affordable,
    `Estimated ${formatInr(input.estimatedCost)} against ${formatInr(input.availableCash)} available.`,
  );

  // ---- The COMBINED commitment, not just this one position ---------------
  //
  // `capitalAllocationPct` bounds one position and is checked inside
  // `planRisk`. Nothing bounded their sum once `maxOpenPositions` rose above 1
  // — three positions at a 20% allocation each commit 60% of the account while
  // every individual check passes. Includes the proposed position, because the
  // question is whether the account would be over-committed after this fill.
  const exposureBreached = breachesExposure(input.exposure, input.maxPortfolioExposurePct);
  push(
    'portfolio-exposure',
    !exposureBreached,
    input.maxPortfolioExposurePct == null
      ? 'No portfolio exposure limit is configured for this profile.'
      : input.exposure.exposurePct == null
        ? `Exposure could not be measured (no usable wallet equity); the ${input.maxPortfolioExposurePct}% limit was not applied.`
        : `${formatInr(input.exposure.totalExposure)} committed after this fill ` +
          `(${formatInr(input.exposure.openExposure)} already open + ${formatInr(input.exposure.proposedExposure)} proposed) ` +
          `= ${input.exposure.exposurePct.toFixed(2)}% of equity, against a ${input.maxPortfolioExposurePct}% limit.`,
  );

  const failed = checks.find((c) => !c.passed);
  return {
    allowed: !failed,
    checks,
    reason: failed ? failed.detail : null,
    failedCheckId: failed ? failed.id : null,
    effectiveConfidenceFloor: effectiveFloor,
  };
}

function formatIstMinute(minuteOfDay: number): string {
  const h = Math.floor(minuteOfDay / 60);
  const m = minuteOfDay % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} IST`;
}

function formatInr(n: number): string {
  const sign = n < 0 ? '-' : '';
  return `${sign}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`;
}
