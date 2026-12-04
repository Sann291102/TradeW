/**
 * Why a trade was taken, written down at the moment it was taken.
 *
 * Two properties matter more than the wording, and both are asserted:
 *
 *  1. **It states the facts that drove the decision, and no outcome.** The
 *     sentence is composed BEFORE the order is placed, so it cannot know how
 *     the trade went — and must never read as though it did.
 *  2. **The option translation is spelled out.** A bearish index read is a
 *     LONG put, so the stored direction is long while the view is down.
 *     Storing the index direction once made the position manager read a long
 *     put as a short and exit on the tick it opened; a reason that glosses
 *     over the translation invites the same confusion in a human reader.
 */

import { describe, expect, it } from 'vitest';
import { PREMIUM_RR_FLOOR } from '@tradew/strategy-core';
import { composeTradeReason, type TradeReasonInput } from './trade-reason';

const input = (over: Partial<TradeReasonInput> = {}): TradeReasonInput => ({
  setupId: 'agent-trend-momentum',
  setupName: 'Trend momentum',
  quality: 78,
  symbol: 'NIFTY',
  regime: 'trending',
  bias: 'bullish',
  indexDirection: 'long',
  tradedSymbol: 'NIFTY:20261208:25800:CE',
  optionType: 'CE',
  entry: 120.5,
  stop: 108,
  target: 158,
  rewardRisk: 3.04,
  rewardRiskFloor: 2,
  lots: 5,
  lotSize: 75,
  // Round, illustrative figures. The real ones are a fixed percentage of the
  // paper wallet's equity, so putting them in a public repository would
  // publish the account's size by arithmetic.
  riskAmount: 4500,
  riskBudget: 9000,
  ...over,
});

describe('what the reason says', () => {
  it('names the setup, its quality, the regime and the bias', () => {
    const r = composeTradeReason(input());
    expect(r).toContain('Trend momentum');
    expect(r).toContain('agent-trend-momentum');
    expect(r).toContain('78/100');
    expect(r).toContain('trending');
    expect(r).toContain('bullish');
  });

  it('gives the plan and the reward:risk WITH the floor it had to clear', () => {
    // The floor is named so a reader can check it was cleared rather than
    // trust that it was. The owner set the premium floor to 2.0.
    const r = composeTradeReason(input());
    expect(r).toContain('enter 120.5');
    expect(r).toContain('stop 108');
    expect(r).toContain('target 158');
    expect(r).toContain('3.04 reward:risk');
    expect(r).toContain('floor of 2');
  });

  it('shows the sizing as units risked against the budget it came from', () => {
    const r = composeTradeReason(input());
    expect(r).toContain('5 lot(s) × 75 = 375 units');
    expect(r).toContain('risking 4500');
    expect(r).toContain('9000 budget');
  });

  it('says NOTHING about how the trade went, because it cannot know', () => {
    // Composed before the order is placed. A reason that reads as though the
    // result were known is a reason written at the wrong time.
    const r = composeTradeReason(input()).toLowerCase();
    for (const word of ['won', 'lost', 'profit', 'loss', 'exited', 'stopped out', 'realised', 'realized']) {
      expect(r).not.toContain(word);
    }
  });
});

describe('how the index view became a contract', () => {
  it('spells out that a BEARISH read is a LONG put', () => {
    // The translation that has already caused one real defect. A reader who
    // sees `direction: long` on a bearish trade needs this sentence.
    const r = composeTradeReason(
      input({ bias: 'bearish', optionType: 'PE', tradedSymbol: 'NIFTY:20261208:25750:PE' }),
    );
    expect(r).toContain('bearish read');
    expect(r).toContain('long PUT');
    expect(r).toContain('LONG in premium space');
    expect(r).toContain('view is down');
  });

  it('spells out that a bullish read is a long call', () => {
    expect(composeTradeReason(input())).toContain('long CALL');
  });

  it('says a future was traded directly, with no translation claimed', () => {
    const r = composeTradeReason(
      input({ symbol: 'GOLD', optionType: null, tradedSymbol: 'GOLD', rewardRiskFloor: null }),
    );
    expect(r).toContain('Traded directly as GOLD');
    expect(r).not.toContain('PUT');
    expect(r).not.toContain('CALL');
    // No premium floor applies to a future, so none is claimed.
    expect(r).not.toContain('floor');
  });
});

describe('the floor the reason names must be the floor that was enforced', () => {
  it('names PREMIUM_RR_FLOOR, which is what translateToPremium applies by default', () => {
    // The reason is written once and never rewritten, so a floor stated here
    // that nothing actually enforced would be a permanent falsehood in the
    // record. `translateToPremium` applies `input.minRR ?? PREMIUM_RR_FLOOR`
    // and no production caller passes `minRR` — this pins the constant the
    // executor quotes to the one the check uses, so introducing an override
    // or changing the default breaks here rather than silently making every
    // future reason wrong.
    expect(PREMIUM_RR_FLOOR).toBe(2);
    expect(composeTradeReason(input({ rewardRiskFloor: PREMIUM_RR_FLOOR }))).toContain('floor of 2');
  });
});

describe('when a fact is missing', () => {
  it('falls back to the setup id rather than printing an empty name', () => {
    expect(composeTradeReason(input({ setupName: null }))).toContain('agent-trend-momentum (agent-trend-momentum)');
    expect(composeTradeReason(input({ setupName: '  ' }))).toContain('agent-trend-momentum (agent-trend-momentum)');
  });

  it('says the regime was unclassified rather than inventing one', () => {
    const r = composeTradeReason(input({ regime: null }));
    expect(r).toContain('an unclassified regime');
  });

  it('says no bias was stated rather than guessing from the direction', () => {
    // The direction is known, so a bias could be inferred from it. It is not:
    // an inferred fact in a record of what was decided is a fabrication, and
    // this sentence is read as a record.
    const r = composeTradeReason(input({ bias: null }));
    expect(r).toContain('no stated bias');
  });

  it('does not crash or print NaN on a non-finite number', () => {
    const r = composeTradeReason(input({ rewardRisk: Number.NaN, riskAmount: Number.POSITIVE_INFINITY }));
    expect(r).not.toContain('NaN');
    expect(r).not.toContain('Infinity');
    expect(r).toContain('?');
  });
});
