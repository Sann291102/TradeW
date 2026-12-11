import { Injectable, Logger } from '@nestjs/common';
import type { LayerAAbsence, LayerAInput } from './ceo-synthesis';

/** Layer A is one input among several; the CEO never waits long for it. */
export const LAYER_A_TIMEOUT_MS = 2_000;

export interface LayerAReading {
  runs: Map<string, LayerAInput>;
  /** Why a symbol has no run, when the whole read failed; null when the read worked. */
  failure: Exclude<LayerAAbsence, 'no-run'> | null;
}

interface WireRun {
  runId: string;
  finishedAt: string;
  leadingStance: LayerAInput['leadingStance'];
  confidence: number;
  surfaced: boolean;
  silenceReason: string | null;
  corroboratingAgents: number;
  conflicts: unknown[];
}

/** Parse Sentinel's `GET /intelligence/latest` body; malformed entries are dropped, not guessed. */
export function parseLatest(body: unknown): Map<string, LayerAInput> {
  const out = new Map<string, LayerAInput>();
  const runs = (body as { runs?: Record<string, WireRun | null> } | null)?.runs;
  if (!runs || typeof runs !== 'object') return out;
  for (const [symbol, r] of Object.entries(runs)) {
    if (!r || typeof r.runId !== 'string' || typeof r.confidence !== 'number') continue;
    const finishedAt = new Date(r.finishedAt);
    if (Number.isNaN(finishedAt.getTime())) continue;
    out.set(symbol.toUpperCase(), {
      runId: r.runId,
      finishedAt,
      leadingStance: r.leadingStance,
      confidence: r.confidence,
      surfaced: r.surfaced === true,
      silenceReason: r.silenceReason ?? null,
      corroboratingAgents: Number(r.corroboratingAgents) || 0,
      conflicts: Array.isArray(r.conflicts) ? r.conflicts.length : 0,
    });
  }
  return out;
}

/**
 * Reads Layer A's latest cached run per symbol from Sentinel. One request per
 * deliberation, a short timeout, and it NEVER throws: an unreachable or
 * unconfigured Sentinel makes Layer A absent, which the CEO records as such.
 *
 * The route is a cache read on Sentinel's side (see
 * services/sentinel/src/sentinel-intelligence/latest-run-summary.ts), so this
 * call triggers no model and no reasoning.
 */
@Injectable()
export class LayerAClient {
  private readonly logger = new Logger(LayerAClient.name);
  private lastWarnAt = 0;

  async latest(symbols: string[]): Promise<LayerAReading> {
    const token = process.env.SENTINEL_SERVICE_TOKEN ?? '';
    const base = (process.env.SENTINEL_SERVICE_URL ?? 'http://localhost:4010').replace(/\/$/, '');
    if (!token) return { runs: new Map(), failure: 'unconfigured' };
    if (symbols.length === 0) return { runs: new Map(), failure: null };
    try {
      const res = await fetch(`${base}/intelligence/latest?symbols=${encodeURIComponent(symbols.join(','))}`, {
        headers: { 'x-service-token': token },
        signal: AbortSignal.timeout(LAYER_A_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.warn(`Sentinel answered ${res.status} to the Layer A read`);
        return { runs: new Map(), failure: 'unreachable' };
      }
      return { runs: parseLatest(await res.json()), failure: null };
    } catch (err) {
      this.warn(`Layer A read failed: ${err instanceof Error ? err.message : String(err)}`);
      return { runs: new Map(), failure: 'unreachable' };
    }
  }

  private warn(message: string): void {
    if (Date.now() - this.lastWarnAt < 5 * 60_000) return;
    this.lastWarnAt = Date.now();
    this.logger.warn(`${message}; Layer A is recorded as absent (further failures this 5 min not logged).`);
  }
}
