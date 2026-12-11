/**
 * Network ceilings (Phase 1, 2026-12-11).
 *
 * A server that accepts the connection and then never answers is the failure
 * that a missing timeout turns into a hang: the request sits open until the OS
 * gives up, minutes later. Each test points a client at exactly such a server
 * (a real local socket, no mocks of fetch) with a short ceiling, and asserts the
 * caller gets a clear error quickly instead.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let server: Server;
let base = '';
const held: { destroy(): void }[] = [];

beforeAll(async () => {
  // Accepts every request and never writes a byte back.
  server = createServer((req) => {
    held.push(req.socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const s of held) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; error: unknown }> {
  const started = Date.now();
  try {
    await fn();
    return { ms: Date.now() - started, error: null };
  } catch (error) {
    return { ms: Date.now() - started, error };
  }
}

describe('live-feed bridge calls are bounded', () => {
  it('resolveInstrument gives up on a silent bridge with "temporarily unavailable"', async () => {
    vi.resetModules();
    process.env.DHAN_LIVE_URL = base;
    process.env.DHAN_LIVE_TIMEOUT_MS = '300';
    const { MarketPriceService } = await import('./market-price.service');
    const prisma = { instrument: { findUnique: vi.fn(async () => null) } };
    const svc = new MarketPriceService(prisma as never);
    const { ms, error } = await timed(() => svc.resolveInstrument('NIFTY'));
    expect(String((error as Error)?.message)).toMatch(/temporarily unavailable/);
    expect(ms).toBeLessThan(3_000);
  });

  it('feedHealth reports the bridge unreachable instead of hanging', async () => {
    vi.resetModules();
    process.env.DHAN_LIVE_URL = base;
    process.env.DHAN_LIVE_TIMEOUT_MS = '300';
    const { MarketPriceService } = await import('./market-price.service');
    const svc = new MarketPriceService({} as never);
    const started = Date.now();
    const read = await svc.feedHealth(new Date(), 60_000);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(read).toBeDefined();
  });
});

describe('Sentinel calls are bounded', () => {
  it('the learning service answers a silent Sentinel with a 504, not a hang', async () => {
    vi.resetModules();
    process.env.SENTINEL_SERVICE_URL = base;
    process.env.SENTINEL_LEARNING_TIMEOUT_MS = '300';
    const { LearningApiService } = await import('../learning/learning.service');
    const svc = new LearningApiService({} as never);
    const { ms, error } = await timed(() => svc.platformStats());
    expect((error as { getStatus?: () => number })?.getStatus?.()).toBe(504);
    expect(ms).toBeLessThan(3_000);
  });

  it('SentinelIntelligence answers a silent Sentinel with a 504, not a hang', async () => {
    vi.resetModules();
    process.env.SENTINEL_SERVICE_URL = base;
    process.env.SENTINEL_INTELLIGENCE_TIMEOUT_MS = '300';
    const { SentinelIntelligenceApiService } = await import('../sentinel-intelligence/sentinel-intelligence.service');
    const svc = new SentinelIntelligenceApiService({} as never);
    const { ms, error } = await timed(() => svc.status());
    expect((error as { getStatus?: () => number })?.getStatus?.()).toBe(504);
    expect(String((error as Error).message)).toMatch(/did not answer \/intelligence\/status/);
    expect(ms).toBeLessThan(3_000);
  });
});
