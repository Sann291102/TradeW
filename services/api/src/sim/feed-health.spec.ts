/**
 * Telling the three look-alike feed faults apart.
 *
 * All three used to present as "no market data", and distinguishing them took
 * two timed `curl`s by hand. They need three different actions, so the
 * classification is pinned here rather than left to a reader of the log.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyFeedHealth, type FeedHealthInput } from './feed-health';
import { FeedHealthService } from './feed-health.service';
import type { MarketPriceService } from './market-price.service';
import type { LeaderElectionService } from '../common/leader-election';

const NOW = new Date('2026-12-04T05:00:00.000Z'); // 10:30 IST, a Friday — session open

const BASE: FeedHealthInput = {
  now: NOW,
  bridgeReachable: true,
  feedStatus: 'connected',
  feedReason: null,
  quotedAt: new Date(NOW.getTime() - 400),
  maxQuoteAgeMs: 15_000,
  credentialHealthy: true,
  credentialFault: null,
};

const read = (over: Partial<FeedHealthInput> = {}) => classifyFeedHealth({ ...BASE, ...over });

describe('classifyFeedHealth', () => {
  it('is ticking when the socket is up and a tick just arrived', () => {
    const r = read();
    expect(r.health).toBe('ticking');
    expect(r.ageMs).toBe(400);
  });

  it('is unreachable when the bridge itself did not answer', () => {
    // The bridge process, not Dhan. Fixed by starting something, so it must
    // not be reported as a broker problem.
    const r = read({ bridgeReachable: false });
    expect(r.health).toBe('unreachable');
    expect(r.detail).toContain('not Dhan');
    expect(r.feedStatus).toBeNull();
  });

  it('is disconnected when the bridge answers that its socket is down', () => {
    const r = read({ feedStatus: 'reconnecting', feedReason: 'code=1006' });
    expect(r.health).toBe('disconnected');
    expect(r.detail).toContain('reconnecting');
    expect(r.detail).toContain('code=1006');
  });

  it.each(['idle', 'connecting', 'reconnecting', 'stopped', 'error'])(
    'treats "%s" as disconnected — only "connected" is connected',
    (status) => {
      expect(read({ feedStatus: status }).health).toBe('disconnected');
    },
  );

  it('is silent when the socket is up and the tick is past the allowance', () => {
    // The 2026-08-17 shape: answering in ~30 ms, streaming a tick map, every
    // tick from before the token expired.
    const r = read({ quotedAt: new Date(NOW.getTime() - 60_000) });
    expect(r.health).toBe('silent');
    expect(r.detail).toContain('nothing is coming down it');
  });

  it('is silent, not healthy, when no tick carries a timestamp', () => {
    // Reading "could not measure" as "fine" is how a monitoring gap becomes an
    // outage — the same reasoning `assessFreshness` applies.
    const r = read({ quotedAt: null });
    expect(r.health).toBe('silent');
    expect(r.ageMs).toBeNull();
  });

  it('is ticking exactly AT the allowance, and silent one ms past it', () => {
    expect(read({ quotedAt: new Date(NOW.getTime() - 15_000) }).health).toBe('ticking');
    expect(read({ quotedAt: new Date(NOW.getTime() - 15_001) }).health).toBe('silent');
  });

  it('clamps a tick stamped in the future to zero rather than reporting a negative age', () => {
    expect(read({ quotedAt: new Date(NOW.getTime() + 5_000) }).ageMs).toBe(0);
  });

  describe('a dead credential is an explanation, not a fifth state', () => {
    it('names it alongside silence', () => {
      const r = read({ quotedAt: null, credentialHealthy: false, credentialFault: 'DH-901 invalid token' });
      expect(r.health).toBe('silent');
      expect(r.credentialSuspect).toBe(true);
      expect(r.detail).toContain('DH-901 invalid token');
    });

    it('does not claim the socket is down when it is up', () => {
      // Saying "disconnected" here would send the operator to the wrong fault.
      expect(read({ quotedAt: null, credentialHealthy: false }).health).toBe('silent');
    });

    it('is not suspected when the bridge never answered', () => {
      // Nothing was learned about the credential, so nothing is asserted.
      expect(read({ bridgeReachable: false, credentialHealthy: false }).credentialSuspect).toBe(false);
    });
  });
});

/** The alert half: when is a true state worth interrupting somebody over? */
function alertHarness(health: string, over: { grace?: number } = {}) {
  process.env.FEED_HEALTH_STARTUP_GRACE_MS = String(over.grace ?? 0);
  const marketPrice = {
    feedHealth: vi.fn(async () => ({
      health,
      detail: 'stub detail',
      ageMs: 1,
      quotedAt: null,
      feedStatus: null,
      credentialSuspect: false,
    })),
  } as unknown as MarketPriceService;
  const leader = { register: vi.fn(), isLeader: () => true } as unknown as LeaderElectionService;

  const service = new FeedHealthService(marketPrice, leader);
  const errors: string[] = [];
  const logs: string[] = [];
  Object.defineProperty(service, 'logger', {
    value: { error: (m: string) => errors.push(m), log: (m: string) => logs.push(m), warn: () => {} },
    configurable: true,
  });
  return { service, marketPrice, errors, logs };
}

const OPEN_SESSION = NOW; // 10:30 IST, Friday
const AFTER_CLOSE = new Date('2026-12-04T11:00:00.000Z'); // 16:30 IST
const WEEKEND = new Date('2026-12-06T05:00:00.000Z'); // Sunday, 10:30 IST

beforeEach(() => {
  delete process.env.FEED_HEALTH_STARTUP_GRACE_MS;
  vi.clearAllMocks();
});

describe('the staleness alert', () => {
  it('reports a dead feed during an open session', async () => {
    const h = alertHarness('silent');
    await h.service.check(OPEN_SESSION);

    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toContain('MARKET FEED SILENT');
  });

  it('says nothing when the feed is healthy', async () => {
    const h = alertHarness('ticking');
    await h.service.check(OPEN_SESSION);

    expect(h.errors).toHaveLength(0);
  });

  it('says nothing after the close, when silence is the normal condition', async () => {
    const h = alertHarness('silent');
    await h.service.check(AFTER_CLOSE);

    expect(h.errors).toHaveLength(0);
  });

  it('says nothing at the weekend', async () => {
    // Alerting on `unreachable` unconditionally would fire every night the
    // machine is off, which is most of them.
    const h = alertHarness('unreachable');
    await h.service.check(WEEKEND);

    expect(h.errors).toHaveLength(0);
  });

  it('fires once per episode, not once per poll', async () => {
    const h = alertHarness('silent');
    await h.service.check(OPEN_SESSION);
    await h.service.check(OPEN_SESSION);
    await h.service.check(OPEN_SESSION);

    expect(h.errors).toHaveLength(1);
  });

  it('speaks again when the CAUSE changes mid-episode', async () => {
    // Silent becoming disconnected is new information about what to fix.
    const h = alertHarness('silent');
    await h.service.check(OPEN_SESSION);
    vi.mocked(h.marketPrice.feedHealth).mockResolvedValue({
      health: 'disconnected', detail: 'socket down', ageMs: null,
      quotedAt: null, feedStatus: 'error', credentialSuspect: false,
    });
    await h.service.check(OPEN_SESSION);

    expect(h.errors).toHaveLength(2);
    expect(h.errors[1]).toContain('DISCONNECTED');
  });

  it('reports the recovery, with how long it lasted', async () => {
    const h = alertHarness('silent');
    await h.service.check(OPEN_SESSION);
    vi.mocked(h.marketPrice.feedHealth).mockResolvedValue({
      health: 'ticking', detail: 'fine', ageMs: 1,
      quotedAt: null, feedStatus: 'connected', credentialSuspect: false,
    });
    await h.service.check(new Date(OPEN_SESSION.getTime() + 45_000));

    expect(h.logs.some((m) => m.includes('recovered to ticking') && m.includes('45s'))).toBe(true);
  });

  it('can report again after recovering', async () => {
    const h = alertHarness('silent');
    await h.service.check(OPEN_SESSION);
    vi.mocked(h.marketPrice.feedHealth).mockResolvedValue({
      health: 'ticking', detail: 'fine', ageMs: 1, quotedAt: null, feedStatus: 'connected', credentialSuspect: false,
    });
    await h.service.check(OPEN_SESSION);
    vi.mocked(h.marketPrice.feedHealth).mockResolvedValue({
      health: 'silent', detail: 'again', ageMs: null, quotedAt: null, feedStatus: 'connected', credentialSuspect: false,
    });
    await h.service.check(OPEN_SESSION);

    expect(h.errors).toHaveLength(2);
  });

  it('holds its tongue during the startup grace', async () => {
    // A restart passes through disconnected and silent on its way to healthy.
    const h = alertHarness('disconnected', { grace: 600_000 });
    await h.service.check(OPEN_SESSION);

    expect(h.errors).toHaveLength(0);
  });

  it('asks for the ALERT allowance, not the trade gate’s', async () => {
    // Two minutes, not fifteen seconds. A late tick in a quiet minute is not
    // an outage, and the two thresholds answer different questions.
    const h = alertHarness('ticking');
    await h.service.check(OPEN_SESSION);

    expect(vi.mocked(h.marketPrice.feedHealth).mock.calls[0]![1]).toBe(120_000);
  });

  it('keeps the last reading for the console even when it says nothing', async () => {
    const h = alertHarness('ticking');
    await h.service.check(OPEN_SESSION);

    const status = h.service.status(OPEN_SESSION);
    expect(status.read?.health).toBe('ticking');
    expect(status.alerting).toBeNull();
    expect(status.sessionOpen).toBe(true);
  });

  it('reports the session as shut outside its hours', async () => {
    const h = alertHarness('ticking');
    expect(h.service.status(AFTER_CLOSE).sessionOpen).toBe(false);
    expect(h.service.status(WEEKEND).sessionOpen).toBe(false);
  });
});
