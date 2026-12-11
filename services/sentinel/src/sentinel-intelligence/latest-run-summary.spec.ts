import { describe, expect, it } from 'vitest';
import { MAX_LATEST_SYMBOLS, parseSymbols, summarizeRun } from './latest-run-summary';
import type { ReasoningRun } from './types';

const run = {
  runId: 'r1',
  startedAt: '2026-12-10T05:29:58.000Z',
  finishedAt: '2026-12-10T05:30:00.000Z',
  durationMs: 2000,
  understood: {},
  plan: {},
  corpus: { documents: 1, chunks: 1, concepts: 1, indexedAt: null },
  verdicts: [
    { agent: 'market-intelligence', stance: 'bullish', confidence: 0.8, abstained: false, headline: 'Higher highs on the 15m', evidence: [] },
    { agent: 'risk-intelligence', stance: 'no-read', confidence: 0, abstained: true, headline: 'x'.repeat(500), evidence: [] },
  ],
  synthesis: {
    surfaced: false,
    observation: null,
    silenceReason: 'corroboration below 2',
    confidence: 0.55,
    threshold: 0.7,
    corroboratingAgents: 1,
    requiredCorroboration: 2,
    leadingStance: 'bullish',
    corroboration: [],
    conflicts: [{ kind: 'direction', between: ['market-intelligence', 'options-chain-intelligence'], detail: 'd', resolution: 'neutralised', favoured: null, penalty: 0.1 }],
    validationFailures: [],
    livePerformance: null,
  },
} as unknown as ReasoningRun;

describe('summarizeRun', () => {
  it('keeps the stance, gates, conflicts and per-agent verdicts, and nothing heavy', () => {
    const s = summarizeRun(run)!;
    expect(s).toMatchObject({
      runId: 'r1',
      finishedAt: '2026-12-10T05:30:00.000Z',
      leadingStance: 'bullish',
      confidence: 0.55,
      surfaced: false,
      silenceReason: 'corroboration below 2',
      corroboratingAgents: 1,
      conflicts: [{ kind: 'direction', between: ['market-intelligence', 'options-chain-intelligence'], resolution: 'neutralised' }],
    });
    expect(s.verdicts[1]).toMatchObject({ agent: 'risk-intelligence', abstained: true });
    expect(s.verdicts[1].headline).toHaveLength(240);
    expect(JSON.stringify(s)).not.toContain('evidence');
  });

  it('reports no run as null, never as a neutral finding', () => {
    expect(summarizeRun(null)).toBeNull();
  });
});

describe('parseSymbols', () => {
  it('upper-cases, de-duplicates, drops junk and bounds the list', () => {
    expect(parseSymbols('nifty, BANKNIFTY,nifty,,M&M,<script>')).toEqual(['NIFTY', 'BANKNIFTY', 'M&M']);
    expect(parseSymbols(undefined)).toEqual([]);
    expect(parseSymbols(Array.from({ length: 40 }, (_, i) => `S${i}`).join(','))).toHaveLength(MAX_LATEST_SYMBOLS);
  });
});
