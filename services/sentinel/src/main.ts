import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';

// Root .env is the single source of truth for the monorepo (consolidated
// 2026-08-04 — see .env.example at the repo root). `override: true` because
// dotenv otherwise leaves any already-set process.env value alone (even an
// empty one) — this dev host pre-sets SERVICE_TOKEN to '' before this process
// starts, which silently defeated ServiceTokenGuard until this was added.
loadEnv({ path: resolve(__dirname, '../../../.env'), override: true });

import { NestFactory } from '@nestjs/core';
import { forwardingSinkFromEnv, installFetchObserver, setTelemetrySink } from '@tradew/ai-core';
import { AppModule } from './app.module';

/**
 * Forward this process's agent telemetry to the API, which persists it.
 *
 * Until this existed Sentinel installed no sink, so every run, transition and
 * LLM call its agents emitted was dropped and the console drew them as idle.
 * Needs TELEMETRY_INGEST_URL (no default — see `forwardingSinkFromEnv`) and
 * the SERVICE_TOKEN this process already validates inbound calls with.
 */
function installTelemetryForwarding() {
  let lastWarnAt = 0;
  const sink = forwardingSinkFromEnv('sentinel', 'SERVICE_TOKEN', process.env, {
    onError: (message) => {
      // One line a minute at most: an API restart must not flood this log.
      if (Date.now() - lastWarnAt < 60_000) return;
      lastWarnAt = Date.now();
      console.warn(`[telemetry] ${message}`);
    },
  });
  if (!sink) {
    console.log('[telemetry] TELEMETRY_INGEST_URL not set — Sentinel agent telemetry is not forwarded.');
    return null;
  }
  setTelemetrySink(sink);
  sink.start();
  // Its outbound calls to other TradeW processes, as connection metrics.
  installFetchObserver('sentinel');
  return sink;
}

async function bootstrap() {
  const telemetry = installTelemetryForwarding();
  const app = await NestFactory.create(AppModule);
  // Best-effort flush of whatever is buffered when the process is asked to stop.
  if (telemetry) for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void telemetry.stop());
  // SIGTERM must run the module destructors, not skip them: the market watch,
  // adaptive calibration and the ingestion queue all hold interval timers and
  // in-flight work that should stop cleanly on a deploy rather than being cut
  // mid-sweep.
  app.enableShutdownHooks();
  // Local-dev only: lets the Terminal app (localhost:3000) call this service
  // directly from the browser. In staging/production the service stays
  // internal — only services/api reaches it — so cross-origin never applies.
  app.enableCors({
    origin: (process.env.CORS_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000').split(','),
    allowedHeaders: ['content-type', 'x-service-token'],
  });
  const port = Number(process.env.SENTINEL_PORT || process.env.PORT || 4010);
  // internal service: bind to localhost by default; container/K8s deployments
  // override with HOST=0.0.0.0 behind the private network boundary
  await app.listen(port, process.env.HOST || '127.0.0.1');
  console.log(`Sentinel (internal) listening on ${process.env.HOST || '127.0.0.1'}:${port}`);
}
bootstrap();
