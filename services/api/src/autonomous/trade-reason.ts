/**
 * One readable sentence saying why a trade was taken.
 *
 * ## Why a row needs this at all
 *
 * `AutonomousTrade` records what was traded in exhaustive detail — the index
 * plan, the premium translation, the sizing steps, the fill assumptions. None
 * of it says *why*, and none of it says *who decided*. So a row written by
 * `scripts/verify-trade-lifecycle.ts` to prove the lifecycle works was
 * indistinguishable from a trade the brain reasoned its way into: the report
 * had to separate them by matching a setup NAME, and the learning cycle could
 * not separate them at all.
 *
 * ## Composed at the decision, never afterwards
 *
 * Every fact in the sentence is one the executor already holds at the moment
 * it claims the trade. Nothing is looked up later and nothing is inferred.
 *
 * That constraint is the whole design. A reason assembled afterwards from the
 * stored columns would read exactly like one recorded at the time, and there
 * would be no way to tell a reconstruction from a record. So this runs once,
 * at creation, and a row that predates it keeps `null` rather than receiving a
 * plausible explanation nobody actually gave.
 *
 * ## It states, it does not justify
 *
 * The sentence reports the facts that drove the decision. It does not argue
 * that the trade was a good idea, and it must never be written to read as
 * though the outcome were known — it is composed before the order is placed,
 * so it cannot be.
 */

/** Where a trade row came from. Recorded, never guessed. */
export type TradeOrigin =
  /** The autonomous brain decided this trade. */
  | 'agent'
  /** A verification script wrote it to prove a path works. Not a decision. */
  | 'verification'
  /** Reconstructed after the fact by a repair script. */
  | 'backfill';

export interface TradeReasonInput {
  setupId: string;
  setupName: string | null;
  /** 0–100, the brain's own confidence in the setup. */
  quality: number;
  /** The analysed instrument — NIFTY, GOLD. Not the contract. */
  symbol: string;
  regime: string | null;
  bias: string | null;
  /** The INDEX-space direction the strategy read. */
  indexDirection: string;
  /** The contract actually traded. */
  tradedSymbol: string;
  /** 'CE', 'PE', or null for a directly-traded instrument such as a future. */
  optionType: string | null;
  /** The tradable plan — premium space for options, price for futures. */
  entry: number;
  stop: number;
  target: number;
  rewardRisk: number;
  /** The floor the reward:risk had to clear, for the reader to check it did. */
  rewardRiskFloor: number | null;
  lots: number;
  lotSize: number;
  /** Currency amount this trade puts at risk to its stop. */
  riskAmount: number;
  /** The budget that risk came out of. */
  riskBudget: number;
}

const num = (v: number, dp = 2): string =>
  Number.isFinite(v) ? v.toFixed(dp).replace(/\.0+$/, '') : '?';

/**
 * How the index view became a contract.
 *
 * Worth a clause of its own because it is the step that misleads a reader: a
 * BEARISH index read is expressed as a LONG put, so the stored `direction` is
 * long while the view is down. Storing the index direction here once made the
 * position manager read a long put as a short and exit on the tick it opened,
 * so spelling the translation out is not decoration.
 */
function expression(input: TradeReasonInput): string {
  if (input.optionType === 'CE') {
    return `Expressed by BUYING ${input.tradedSymbol}: a bullish read on ${input.symbol} is a long CALL`;
  }
  if (input.optionType === 'PE') {
    return (
      `Expressed by BUYING ${input.tradedSymbol}: a bearish read on ${input.symbol} is a long PUT, ` +
      `so the position is LONG in premium space even though the view is down`
    );
  }
  return `Traded directly as ${input.tradedSymbol}, ${input.indexDirection}`;
}

export function composeTradeReason(input: TradeReasonInput): string {
  const name = input.setupName && input.setupName.trim().length > 0 ? input.setupName : input.setupId;
  const regime = input.regime && input.regime.trim().length > 0 ? input.regime : 'an unclassified';
  const bias = input.bias && input.bias.trim().length > 0 ? input.bias : 'no stated';

  const parts: string[] = [
    `${name} (${input.setupId}) fired on ${input.symbol} at quality ${num(input.quality, 0)}/100, ` +
      `in ${regime} regime with a ${bias} bias.`,
    `${expression(input)}.`,
    `Plan: enter ${num(input.entry)}, stop ${num(input.stop)}, target ${num(input.target)} — ` +
      `${num(input.rewardRisk, 2)} reward:risk` +
      // Named so a reader can check the floor was cleared rather than trust it.
      (input.rewardRiskFloor == null
        ? '.'
        : `, against a floor of ${num(input.rewardRiskFloor, 2)}.`),
    `${input.lots} lot(s) × ${input.lotSize} = ${input.lots * input.lotSize} units, ` +
      `risking ${num(input.riskAmount)} of a ${num(input.riskBudget)} budget.`,
  ];

  return parts.join(' ');
}
