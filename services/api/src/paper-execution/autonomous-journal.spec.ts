/**
 * The brain's real trades, in the shape the learning cycle reads.
 *
 * The learning pipeline has been analysing `ExecutionJournal`, which is Path
 * A's and empty, while every completed trade sits in `AutonomousTrade`. These
 * tests pin the mapping — and above all the EXCLUSIONS, because the way to
 * corrupt a learning cycle is to feed it an outcome nobody measured.
 */

import { describe, expect, it } from 'vitest';
import {
  buildAutonomousJournal,
  classifyAutonomousTrade,
  resultOf,
  toAutonomousRecord,
  type AutonomousTradeRead,
} from './autonomous-journal';

const trade = (over: Partial<AutonomousTradeRead> = {}): AutonomousTradeRead => ({
  id: 't1',
  positionStatus: 'CLOSED',
  plannedEntry: 100,
  initialStop: 90,
  initialTarget: 130,
  initialRisk: 10,
  initialReward: 30,
  actualFillPrice: 100,
  filledQuantity: 50,
  quantity: 50,
  exitPrice: 120,
  exitReason: 'TARGET',
  realizedPnl: 1_000,
  realizedR: 2,
  mfePrice: 130,
  maePrice: 95,
  holdingSeconds: 3_600,
  entryAt: new Date('2026-12-01T04:00:00Z'),
  candidate: {
    setupId: 'trend-momentum',
    setupName: 'Trend momentum',
    setupVersion: '1.0.0',
    regime: 'TREND',
    bias: 'bullish',
    quality: 78,
  },
  ...over,
});

describe('which trades may be learned from', () => {
  it('accepts a closed trade with a priced exit and a recorded P&L', () => {
    expect(classifyAutonomousTrade(trade())).toBe('analysable');
  });

  it('EXCLUDES a zero exit price even though its P&L was booked', () => {
    // The fault that makes this the most important test in the file. The
    // fictitious exits were not null — the exit was priced at zero, a
    // full-premium loss was computed from it, and the wallet carries it. A
    // filter on "no realizedPnl" lets them straight through into the metrics
    // and teaches the cycle that a setup loses everything, when in truth
    // nobody knows what it did.
    const row = trade({ exitPrice: 0, realizedPnl: -154_000, realizedR: -1 });
    expect(classifyAutonomousTrade(row)).toBe('exit-not-priced');
  });

  it('excludes a negative exit price', () => {
    expect(classifyAutonomousTrade(trade({ exitPrice: -5 }))).toBe('exit-not-priced');
  });

  it('excludes a closed trade whose exit was never priced at all', () => {
    // What the position manager now writes when it refuses to invent a price.
    expect(classifyAutonomousTrade(trade({ exitPrice: null, realizedPnl: null }))).toBe('exit-not-priced');
  });

  it('excludes a closed trade with a price but no P&L', () => {
    expect(classifyAutonomousTrade(trade({ realizedPnl: null }))).toBe('exit-not-priced');
  });

  it.each(['OPEN', 'PENDING', 'FAILED'])('treats %s as not-closed, not as an unknown exit', (status) => {
    // A third population. An open trade has no outcome YET, which is a
    // different fact from an outcome nobody measured, and merging the two
    // would overstate how much data was thrown away.
    expect(classifyAutonomousTrade(trade({ positionStatus: status, exitPrice: null, realizedPnl: null }))).toBe(
      'not-closed',
    );
  });

  it('excludes a non-finite P&L', () => {
    expect(classifyAutonomousTrade(trade({ realizedPnl: Number.NaN }))).toBe('exit-not-priced');
  });
});

describe('resultOf', () => {
  it('uses the SAME three strings Path A writes', () => {
    // `learning-cycle` counts 'WIN' and 'LOSS' by exact string, so a fourth
    // spelling — 'BREAKEVEN', say — would silently count as neither.
    expect(resultOf(1)).toBe('WIN');
    expect(resultOf(-1)).toBe('LOSS');
    expect(resultOf(0)).toBe('SCRATCH');
  });
});

describe('toAutonomousRecord', () => {
  it('recomputes mfeR to exactly the brain’s own per-unit R', () => {
    // The denominator equivalence the whole reuse rests on. The brain divides
    // a price move by a price distance; `computeExcursions` divides money by
    // money. Passing `initialRisk * quantity` makes the quantity cancel. If
    // this drifts, every excursion figure is wrong by the lot size and the
    // two paths' R values stop being comparable.
    const record = toAutonomousRecord(trade({ mfePrice: 130, initialRisk: 10, quantity: 50, filledQuantity: 50 }));
    expect(record.mfeR).toBe(3); // (130 - 100) / 10
  });

  it('is unaffected by the lot size, which is the point', () => {
    const small = toAutonomousRecord(trade({ filledQuantity: 25, quantity: 25 }));
    const large = toAutonomousRecord(trade({ filledQuantity: 500, quantity: 500 }));
    expect(small.mfeR).toBe(large.mfeR);
    expect(small.maeR).toBe(large.maeR);
  });

  it('carries the brain’s quality score as the confidence', () => {
    // The executor's own substitution: `evaluatePolicy` is fed
    // `confidence: candidate.quality` and refuses below
    // `profile.minConfidence`. Mapping it any other way would make the
    // learning surface and the executor disagree about what gates the brain.
    expect(toAutonomousRecord(trade({ candidate: { ...trade().candidate, quality: 64 } })).confidence).toBe(64);
  });

  it('measures entry slippage as paid-minus-planned', () => {
    // Positive means it paid up, which is Path A's sign convention.
    expect(toAutonomousRecord(trade({ actualFillPrice: 103 })).entrySlippage).toBe(3);
    expect(toAutonomousRecord(trade({ actualFillPrice: 97 })).entrySlippage).toBe(-3);
  });

  it('reports give-back as a fraction, and as null when the trade never went favourable', () => {
    // "Gave back none of nothing" is not perfect efficiency. Path A's
    // definition, reused rather than re-derived.
    const gaveBack = toAutonomousRecord(trade({ mfePrice: 130, exitPrice: 110, realizedR: 1 }));
    expect(gaveBack.giveBackPct).toBeGreaterThan(0);
    expect(gaveBack.giveBackPct).toBeLessThanOrEqual(1);
    expect(toAutonomousRecord(trade({ mfePrice: 100 })).giveBackPct).toBeNull();
  });

  it('keeps the setup as the strategy, and the regime', () => {
    const record = toAutonomousRecord(trade());
    expect(record.strategyId).toBe('trend-momentum');
    expect(record.strategyName).toBe('Trend momentum');
    expect(record.strategyVersion).toBe('1.0.0');
    expect(record.regime).toBe('TREND');
  });

  it('names an absent exit reason rather than leaving it blank', () => {
    expect(toAutonomousRecord(trade({ exitReason: null })).exitReason).toBe('UNKNOWN');
  });

  it('falls back to the planned entry when no fill price was recorded', () => {
    const record = toAutonomousRecord(trade({ actualFillPrice: null }));
    expect(record.entrySlippage).toBe(0);
  });
});

describe('buildAutonomousJournal', () => {
  it('maps only the analysable rows and counts the rest', () => {
    const journal = buildAutonomousJournal([
      trade({ id: 'good' }),
      trade({ id: 'zero', exitPrice: 0, realizedPnl: -9_999 }),
      trade({ id: 'open', positionStatus: 'OPEN', exitPrice: null, realizedPnl: null }),
    ]);
    expect(journal.records.map((r) => r.id)).toEqual(['good']);
    expect(journal.analysable).toBe(1);
    expect(journal.exitNotPriced).toBe(1);
    expect(journal.notClosed).toBe(1);
  });

  it('says what it left out, so the metrics can be judged', () => {
    // A silent exclusion is indistinguishable from no exclusion. The note
    // goes into the cycle report an operator reads.
    const journal = buildAutonomousJournal([trade({ exitPrice: 0, realizedPnl: -1 })]);
    expect(journal.note).toContain('EXCLUDED');
    expect(journal.note).toContain('never priced');
    expect(journal.note).toContain('quarantine-zero-exit-trades');
  });

  it('distinguishes the two exclusions in what it says', () => {
    const journal = buildAutonomousJournal([trade({ positionStatus: 'OPEN' })]);
    expect(journal.note).toContain('not yet closed');
    expect(journal.note).toContain('not the same as an unknown one');
  });

  it('says nothing when every row was usable', () => {
    expect(buildAutonomousJournal([trade()]).note).toBe('');
  });

  it('orders the records oldest first, because the holdout split trusts the order', () => {
    // `splitHoldout` takes the chronology from the array order. An
    // out-of-sample holdout built from an unordered array is not out of
    // sample, so this is a correctness property and not presentation.
    const journal = buildAutonomousJournal([
      trade({ id: 'c', entryAt: new Date('2026-12-03T04:00:00Z') }),
      trade({ id: 'a', entryAt: new Date('2026-12-01T04:00:00Z') }),
      trade({ id: 'b', entryAt: new Date('2026-12-02T04:00:00Z') }),
    ]);
    expect(journal.records.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('is empty, and silent, for a profile that has never traded', () => {
    const journal = buildAutonomousJournal([]);
    expect(journal.records).toEqual([]);
    expect(journal.note).toBe('');
  });
});
