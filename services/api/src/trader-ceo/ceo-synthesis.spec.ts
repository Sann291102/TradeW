import { describe, expect, it } from 'vitest';
import {
  CEO_VERSION,
  LAYER_A_MAX_AGE_MS,
  LAYER_B_WINDOW_MS,
  ceoMode,
  synthesize,
  vetoRefusal,
  type CeoInputs,
  type LayerAInput,
  type LayerBInput,
} from './ceo-synthesis';

const NOW = new Date('2026-12-10T05:30:00.000Z');

const base = (o: Partial<CeoInputs> = {}): CeoInputs => ({
  now: NOW,
  strategy: { candidateId: 'c1', symbol: 'NIFTY', setupId: 'orb', setupName: 'Opening range break', direction: 'long', quality: 80, plannedRR: 2.5, accepted: true, hasPlan: true },
  layerB: null,
  layerA: null,
  layerAAbsence: 'no-run',
  history: null,
  calibration: null,
  controls: { halted: false, reason: null, engineEnabled: false },
  ...o,
});

const layerB = (o: Partial<LayerBInput> = {}): LayerBInput => ({
  rowId: 'eval-1',
  at: new Date(NOW.getTime() - 20_000),
  outcome: 'INTENT_CREATED',
  verdict: 'executable',
  executable: true,
  confidence: 78,
  indexDirection: 'bullish',
  marketState: 'EXECUTION',
  strategyId: 's1',
  strategyName: 'Trend pullback',
  reason: 'ok',
  ...o,
});

const layerA = (o: Partial<LayerAInput> = {}): LayerAInput => ({
  runId: 'run-1',
  finishedAt: new Date(NOW.getTime() - 60_000),
  leadingStance: 'bullish',
  confidence: 0.74,
  surfaced: true,
  silenceReason: null,
  corroboratingAgents: 3,
  conflicts: 0,
  ...o,
});

describe('ceoMode', () => {
  it('defaults to shadow, and only an explicit value turns it active or off', () => {
    expect(ceoMode({})).toBe('shadow');
    expect(ceoMode({ TRADER_CEO_MODE: 'ACTIVE' })).toBe('active');
    expect(ceoMode({ TRADER_CEO_MODE: 'off' })).toBe('off');
    expect(ceoMode({ TRADER_CEO_MODE: 'yes please' })).toBe('shadow');
  });
});

describe('synthesize', () => {
  it('TRADEs an accepted setup that every present contributor supports', () => {
    const d = synthesize(base({ layerB: layerB(), layerA: layerA(), layerAAbsence: null }));
    expect(d).toMatchObject({ verdict: 'TRADE', supporting: 2, opposing: 0, version: CEO_VERSION });
    expect(d.reasons[0]).toContain('corroborated by 2');
    expect(d.reasons).toContain('No order follows: the paper engine is off.');
  });

  it('never counts an absent contributor as agreement', () => {
    const d = synthesize(base());
    expect(d.verdict).toBe('TRADE');
    expect(d.supporting).toBe(0);
    expect(d.reasons[0]).toContain('uncorroborated');
    expect(d.contributors.filter((c) => !c.present).map((c) => c.id)).toEqual(['layer-b', 'layer-a', 'historical-memory', 'calibration']);
    expect(d.summary).toContain('absent: layer-b, layer-a, historical-memory, calibration');
  });

  it('WAITs when a confident contributor reads the other way, and records the conflict', () => {
    const d = synthesize(base({ layerB: layerB({ indexDirection: 'bearish', executable: false, confidence: 70 }) }));
    expect(d.verdict).toBe('WAIT');
    expect(d.conflicts).toEqual([expect.objectContaining({ between: ['strategy-core', 'layer-b'], resolution: 'veto' })]);
  });

  it('notes, but does not act on, an opposing read below the veto bar', () => {
    const d = synthesize(base({ layerA: layerA({ leadingStance: 'bearish', confidence: 0.4 }), layerAAbsence: null }));
    expect(d.verdict).toBe('TRADE');
    expect(d.conflicts[0].resolution).toBe('noted');
    expect(d.reasons.some((r) => r.startsWith('Noted, below the veto bar'))).toBe(true);
  });

  it('WAITs on a confident risk-elevated desk', () => {
    const d = synthesize(base({ layerA: layerA({ leadingStance: 'risk-elevated', confidence: 0.8 }), layerAAbsence: null }));
    expect(d.verdict).toBe('WAIT');
    expect(d.contributors.find((c) => c.id === 'layer-a')?.stance).toBe('risk');
  });

  it('treats stale or future Layer B rows and stale Layer A runs as absent', () => {
    const stale = synthesize(base({ layerB: layerB({ at: new Date(NOW.getTime() - LAYER_B_WINDOW_MS - 1) }) }));
    expect(stale.contributors.find((c) => c.id === 'layer-b')).toMatchObject({ present: false, stance: 'absent', sourceId: 'eval-1' });
    const future = synthesize(base({ layerB: layerB({ at: new Date(NOW.getTime() + 5_000), indexDirection: 'bearish', confidence: 99 }) }));
    expect(future.verdict).toBe('TRADE');
    const oldA = synthesize(base({ layerA: layerA({ finishedAt: new Date(NOW.getTime() - LAYER_A_MAX_AGE_MS - 1), leadingStance: 'bearish', confidence: 0.99 }), layerAAbsence: null }));
    expect(oldA.verdict).toBe('TRADE');
  });

  it('says why Layer A is absent', () => {
    expect(synthesize(base({ layerAAbsence: 'unreachable' })).contributors.find((c) => c.id === 'layer-a')?.detail).toContain('did not answer');
    expect(synthesize(base({ layerAAbsence: 'unconfigured' })).contributors.find((c) => c.id === 'layer-a')?.detail).toContain('no Sentinel URL');
  });

  it('is HALTED when the operator halted entries, and fails closed when the halt cannot be read', () => {
    expect(synthesize(base({ layerB: layerB(), controls: { halted: true, reason: 'news day', engineEnabled: true } })).verdict).toBe('HALTED');
    const unknown = synthesize(base({ controls: { halted: null, reason: null, engineEnabled: true } }));
    expect(unknown.verdict).toBe('HALTED');
    expect(unknown.reasons[0]).toContain('fail closed');
  });

  it('REJECTs a candidate without a complete accepted plan', () => {
    expect(synthesize(base({ strategy: { ...base().strategy, hasPlan: false } })).verdict).toBe('REJECT');
    expect(synthesize(base({ strategy: { ...base().strategy, accepted: false } })).verdict).toBe('REJECT');
  });

  it('reports a negative history as a risk note without vetoing on it', () => {
    const d = synthesize(base({ history: { windowDays: 90, resolved: 40, targetHits: 10, stopHits: 28, expired: 2, avgR: -0.3 } }));
    expect(d.verdict).toBe('TRADE');
    expect(d.risk.notes[0]).toContain('Negative record');
    const small = synthesize(base({ history: { windowDays: 90, resolved: 5, targetHits: 0, stopHits: 5, expired: 0, avgR: -1 } }));
    expect(small.contributors.find((c) => c.id === 'historical-memory')?.detail).toContain('Too few to weigh');
  });

  it('is deterministic', () => {
    const i = base({ layerB: layerB(), layerA: layerA(), layerAAbsence: null });
    expect(synthesize(i)).toEqual(synthesize(i));
  });
});

describe('vetoRefusal', () => {
  it('lets only TRADE through and names every other outcome', () => {
    expect(vetoRefusal('TRADE')).toBeNull();
    expect(vetoRefusal('WAIT')).toBe('ceo-wait');
    expect(vetoRefusal('HALTED')).toBe('ceo-halted');
    expect(vetoRefusal(null)).toBe('ceo-unavailable');
  });
});
