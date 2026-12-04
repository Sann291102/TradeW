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
  direction: 'long',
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
    const row = trade({ exitPrice: 0, realizedPnl: -5_000, realizedR: -1 });
    expect(classifyAutonomousTrade(row)).toBe('exit-not-priced');
  });

  it('ACCEPTS a worthless expiry settled at zero, because that is a measurement', () => {
    // The inverse of the test above, and just as important. An option that
    // expired worthless was cash-settled at its real intrinsic value of zero:
    // the money genuinely went, and the wallet is down the full premium.
    // Excluding it would understate the brain's losses by exactly the trades
    // that went to zero — the same error as booking a fiction, pointing the
    // other way, and it biases the metrics towards looking healthy.
    const row = trade({ exitPrice: 0, exitReason: 'EXPIRY', realizedPnl: -5_000, realizedR: -1 });
    expect(classifyAutonomousTrade(row)).toBe('analysable');
    expect(toAutonomousRecord(row).result).toBe('LOSS');
  });

  it('still excludes a zero priced under any OTHER exit reason', () => {
    // Only the settlement path reaches zero from a measurement. Everything
    // else that lands on zero did so because the quote was absent.
    for (const reason of ['TARGET', 'STOP', 'SQUARE_OFF', 'TRAIL', null]) {
      expect(classifyAutonomousTrade(trade({ exitPrice: 0, exitReason: reason, realizedPnl: -5_000 }))).toBe(
        'exit-not-priced',
      );
    }
  });

  it('excludes an EXPIRY at zero that has no P&L to go with it', () => {
    // `recordUnknownExit` writes the reason but nulls the figures. Nothing was
    // measured, so the reason alone must not promote it to analysable.
    expect(classifyAutonomousTrade(trade({ exitPrice: 0, exitReason: 'EXPIRY', realizedPnl: null }))).toBe(
      'exit-not-priced',
    );
  });

  it('excludes a position that is not long, rather than inverting its excursions', () => {
    // `computeExcursions` and `analysePostTrade` are long-only. Every option
    // trade is long — a bearish read is a long PUT — so this should never fire
    // in practice, but running a short through them would silently invert mfe
    // and mae rather than fail.
    const row = trade({ direction: 'short' });
    expect(classifyAutonomousTrade(row)).toBe('not-long');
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

  it.each(['OPEN', 'PENDING'])('treats %s as not-closed, not as an unknown exit', (status) => {
    // A third population. An open trade has no outcome YET, which is a
    // different fact from an outcome nobody measured, and merging the two
    // would overstate how much data was thrown away.
    expect(classifyAutonomousTrade(trade({ positionStatus: status, exitPrice: null, realizedPnl: null }))).toBe(
      'not-closed',
    );
  });

  it('separates an order that NEVER HAPPENED from a trade that has not finished', () => {
    // The distinction this whole population exists for. On 2026-12-04 six
    // rows reached `positionStatus: 'FAILED'` because the OMS rejected the
    // order — the `placedByAgent` column was missing from the database — and
    // the executor writes the row before it places the order. Bucketed with
    // OPEN, the only thing the cycle could say about that day was "6 trade(s)
    // not yet closed", on a day with zero open positions and six dead rows
    // that will never close.
    //
    // A rejected order says nothing about the setup that proposed it. Counted
    // as a loss it would train the brain away from a strategy that has never
    // traded; counted as pending it hides an infrastructure fault behind a
    // sentence about patience.
    const row = trade({
      positionStatus: 'FAILED',
      actualFillPrice: null,
      filledQuantity: null,
      exitPrice: null,
      realizedPnl: null,
      exitReason: 'order rejected: The column placedByAgent does not exist in the current database.',
    });
    expect(classifyAutonomousTrade(row)).toBe('execution-failed');
  });

  it('keeps a FAILED row that carries a fill OUT of the execution-failure bucket', () => {
    // Money moved while the status says it did not. That is a bug in the
    // writer, and labelling it "the order never happened" would hide a real
    // position behind a reassuring word.
    //
    // It therefore lands in 'not-closed', and this test PINS A KNOWN WRONG
    // ANSWER: the report will call it a trade that has not finished yet. That
    // is deliberate, not satisfactory. Inventing a third verdict for a row
    // that contradicts itself is how a fabricated outcome reaches a learning
    // set, so it is left where somebody must come and look. Only
    // scripts/trade-failure-forensics.ts names it, as INCONSISTENT. If this
    // assertion is ever changed to a bucket of its own, that is an
    // improvement and not a regression.
    const row = trade({
      positionStatus: 'FAILED',
      actualFillPrice: 100,
      filledQuantity: 50,
      exitPrice: null,
      realizedPnl: null,
    });
    expect(classifyAutonomousTrade(row)).toBe('not-closed');
    expect(buildAutonomousJournal([row]).note).toContain('not yet closed');
  });

  it.each([
    ['a price with no quantity', { actualFillPrice: 100, filledQuantity: null }],
    ['a quantity with no price', { actualFillPrice: null, filledQuantity: 50 }],
    ['a zero quantity', { actualFillPrice: 100, filledQuantity: 0 }],
  ])('treats %s on a FAILED row as no fill at all', (_label, fill) => {
    // Either column alone is satisfiable without a trade: the quantity is
    // written before the fill is known on some paths, and a price can sit
    // beside a zero quantity. Only both together mean a position exists.
    expect(classifyAutonomousTrade(trade({ positionStatus: 'FAILED', ...fill }))).toBe('execution-failed');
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

  it('counts a rejected order apart, and names it as an order that never happened', () => {
    const journal = buildAutonomousJournal([
      trade({ id: 'good' }),
      trade({ id: 'rejected', positionStatus: 'FAILED', actualFillPrice: null, filledQuantity: null }),
      trade({ id: 'open', positionStatus: 'OPEN', exitPrice: null, realizedPnl: null }),
    ]);
    // The point of the separation: the rejected row is NOT in notClosed, so
    // the report cannot describe a dead row as one that has not finished yet.
    expect(journal.executionFailed).toBe(1);
    expect(journal.notClosed).toBe(1);
    expect(journal.records.map((r) => r.id)).toEqual(['good']);
    expect(journal.note).toContain('never reached the market');
    expect(journal.note).toContain('not evidence about the setup');
    expect(journal.note).toContain('trade-failure-forensics');
  });

  it('says nothing when every row was usable', () => {
    expect(buildAutonomousJournal([trade()]).note).toBe('');
  });

  it('counts and explains a non-long row, and says it should be impossible', () => {
    const journal = buildAutonomousJournal([trade({ direction: 'short' })]);
    expect(journal.notLong).toBe(1);
    expect(journal.records).toEqual([]);
    expect(journal.note).toContain('long-only');
    expect(journal.note).toContain('should be zero');
  });

  it('keeps a worthless expiry in the records while excluding a fictitious zero', () => {
    // Both rows have exitPrice 0. The reason is the only thing separating a
    // real total loss from a missing measurement.
    const journal = buildAutonomousJournal([
      trade({ id: 'expired', exitPrice: 0, exitReason: 'EXPIRY', realizedPnl: -5_000 }),
      trade({ id: 'fiction', exitPrice: 0, exitReason: 'STOP', realizedPnl: -5_000 }),
    ]);
    expect(journal.records.map((r) => r.id)).toEqual(['expired']);
    expect(journal.exitNotPriced).toBe(1);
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
