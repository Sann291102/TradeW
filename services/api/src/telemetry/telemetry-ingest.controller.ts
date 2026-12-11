import { Body, Controller, Headers, HttpCode, Logger, Post, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { timingSafeEqual } from 'node:crypto';
import { COMPONENTS, TELEMETRY_INGEST_PATH, connectionById, recordEdge, type TelemetryBatch } from '@tradew/ai-core';
import { TelemetryService } from './telemetry.service';

const MIN_TOKEN_LENGTH = 24;
/** Ceiling per kind per batch. The forwarder caps at 2 000; this is the server's own limit. */
const MAX_PER_KIND = 5_000;

/**
 * Which token may speak for which sender.
 *
 * Each remote process already holds one of these secrets for its existing
 * service-to-service calls, so no new secret is introduced. On a machine where
 * they are all the same value (the owner's local `.env` today), a sender is
 * still confined to the identities that value is allowed to claim — it simply
 * cannot be told apart from the others by its token alone, which is a fact the
 * deployment should fix by giving each service its own token, not something
 * this code can paper over.
 */
const TOKEN_SOURCES: Array<{ env: string; sources: string[] }> = [
  { env: 'SENTINEL_SERVICE_TOKEN', sources: ['sentinel'] },
  // services/sentinel and services/tradew-ai both validate inbound calls
  // against SERVICE_TOKEN, so that is the secret each of them holds.
  { env: 'SERVICE_TOKEN', sources: ['sentinel', 'tradew-ai'] },
  { env: 'SENTINEL_PY_SERVICE_TOKEN', sources: ['sentinel-py'] },
];

/** The `system` each sender may write AgentRun / AgentActivity / AiCallLog rows under. */
const SYSTEMS_BY_SOURCE: Record<string, string[]> = {
  sentinel: ['sentinel'],
  'tradew-ai': ['tradew-ai'],
  'sentinel-py': ['sentinel-py'],
};

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Exported for the spec. */
export function sourcesForToken(token: string | undefined, env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>();
  const supplied = token ?? '';
  if (supplied.length < MIN_TOKEN_LENGTH) return allowed;
  for (const { env: name, sources } of TOKEN_SOURCES) {
    const expected = (env[name] ?? '').trim();
    if (expected.length >= MIN_TOKEN_LENGTH && safeEqual(supplied, expected)) sources.forEach((s) => allowed.add(s));
  }
  return allowed;
}

/**
 * Keep only what `source` is allowed to report: runs and activity under its
 * own system, heartbeats for components the registry places in its process.
 * Exported for the spec.
 */
/**
 * A sender may report only connections it is the CALLER of — its own
 * outbound traffic, listed or `unlisted`. What arrives at the API is recorded
 * by the API itself.
 */
export function edgeBelongsTo(edgeId: string, source: string): boolean {
  const spec = connectionById(edgeId);
  if (spec) return spec.fromProcess === source && spec.transport !== 'telemetry';
  return edgeId.startsWith(`${source}->`) && edgeId.endsWith(':unlisted');
}

export function sanitizeBatch(source: string, batch: Partial<TelemetryBatch>): { batch: TelemetryBatch; rejected: number } {
  const systems = new Set(SYSTEMS_BY_SOURCE[source] ?? []);
  const components = new Set(COMPONENTS.filter((c) => c.process === source).map((c) => c.id));
  let rejected = 0;
  const keep = <T>(items: unknown, ok: (item: T) => boolean): T[] => {
    if (!Array.isArray(items)) return [];
    const out: T[] = [];
    for (const item of items.slice(0, MAX_PER_KIND)) {
      if (item && typeof item === 'object' && ok(item as T)) out.push(item as T);
      else rejected++;
    }
    rejected += Math.max(0, items.length - MAX_PER_KIND);
    return out;
  };
  const isStr = (v: unknown, max = 200) => typeof v === 'string' && v.length > 0 && v.length <= max;
  const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  // Built first and returned after: `rejected` is counted by the filters
  // below, so reading it before they run would always report 0.
  const clean: TelemetryBatch = {
      source,
      instanceId: isStr(batch.instanceId, 80) ? String(batch.instanceId) : 'unknown',
      sentAt: isNum(batch.sentAt) ? Number(batch.sentAt) : Date.now(),
      dropped: isNum(batch.dropped) ? Math.max(0, Number(batch.dropped)) : 0,
      runStarts: keep(batch.runStarts, (e: TelemetryBatch['runStarts'][number]) => isStr(e.runId, 80) && systems.has(e.system) && isStr(e.trigger, 60) && isNum(e.at)),
      runEnds: keep(batch.runEnds, (e: TelemetryBatch['runEnds'][number]) => isStr(e.runId, 80) && (e.status === 'ok' || e.status === 'error') && isNum(e.at) && isNum(e.durationMs)),
      activity: keep(batch.activity, (e: TelemetryBatch['activity'][number]) => isStr(e.runId, 80) && systems.has(e.system) && isStr(e.agent, 80) && isStr(e.state, 20) && isNum(e.at)),
      aiCalls: keep(batch.aiCalls, (e: TelemetryBatch['aiCalls'][number]) => systems.has(e.system) && isStr(e.agent, 80) && isStr(e.provider, 60) && isStr(e.model, 120) && isNum(e.latencyMs)),
      heartbeats: keep(batch.heartbeats, (e: TelemetryBatch['heartbeats'][number]) =>
        components.has(e.componentId) && ['ok', 'degraded', 'error', 'disabled'].includes(e.status) && isNum(e.at)),
      edges: keep(batch.edges, (e: TelemetryBatch['edges'][number]) =>
        isStr(e.edgeId, 160) &&
        edgeBelongsTo(e.edgeId, source) &&
        isNum(e.windowStart) &&
        [e.attempts, e.successes, e.failures, e.latencyMsSum, e.latencyMsMax].every((n) => isNum(n) && n >= 0 && n < 1e9) &&
        e.attempts === e.successes + e.failures),
  };
  return { batch: clean, rejected };
}

/**
 * Ingress for telemetry forwarded by Sentinel, the TradeW AI assistant and
 * sentinel-py. Not a public route: service-token authenticated, excluded from
 * Swagger and from the request log (telemetry about telemetry would amplify
 * itself every two seconds per process).
 */
@Controller()
export class TelemetryIngestController {
  private readonly logger = new Logger(TelemetryIngestController.name);
  private lastRefusalLogAt = 0;

  constructor(private readonly telemetry: TelemetryService) {}

  @ApiExcludeEndpoint()
  @SkipThrottle({ global: true, route: true })
  @Post(TELEMETRY_INGEST_PATH.replace(/^\//, ''))
  @HttpCode(202)
  ingest(@Headers('x-service-token') token: string | undefined, @Body() body: Partial<TelemetryBatch>) {
    const claimed = typeof body?.source === 'string' ? body.source : '';
    const allowed = sourcesForToken(token);
    const link = connectionById(`${claimed}->api:telemetry`);
    if (!allowed.has(claimed)) {
      // Counted for the console ("sentinel's batches are being refused"), but
      // never recorded as link traffic: an unauthenticated request must not
      // be able to turn a link red.
      if (link) this.telemetry.noteRejectedBatch(claimed);
      // One line, no token material. A sender with the right token claiming
      // the wrong identity is refused exactly like a wrong token.
      // The route is reachable from the internet through the /api proxy (as
      // the sentinel-py notify ingress is), so the line is rate-limited: a
      // prober must not be able to flood the log.
      if (Date.now() - this.lastRefusalLogAt > 60_000) {
        this.lastRefusalLogAt = Date.now();
        this.logger.warn(`telemetry ingest refused for claimed source "${claimed.slice(0, 40)}" (further refusals this minute not logged)`);
      }
      throw new UnauthorizedException('Invalid service token for this source');
    }
    const { batch, rejected } = sanitizeBatch(claimed, body);
    const { accepted } = this.telemetry.ingest(claimed, batch, SYSTEMS_BY_SOURCE[claimed] ?? []);
    if (link) recordEdge(link.id, { ok: true, observedFrom: 'in' });
    return { accepted, rejected };
  }
}
