import { describe, expect, it, vi } from 'vitest';
import {
  AUTONOMOUS_AGENT,
  NON_SCHEDULER_AGENTS,
  classifyAgentOwnership,
} from './execution-ownership';
import { PaperExecutionService } from './paper-execution.service';
import type { PrismaService } from '../prisma/prisma.service';

describe('classifyAgentOwnership', () => {
  it('serves the scheduler’s own agents', () => {
    for (const agent of ['sentinel-alpha', 'sentinel-beta', 'sentinel-gamma']) {
      expect(classifyAgentOwnership(agent)).toEqual({
        schedulerServes: true,
        claimedBy: null,
        orphanedByCasing: false,
      });
    }
  });

  it('does not serve a profile Path B owns', () => {
    expect(classifyAgentOwnership(AUTONOMOUS_AGENT)).toEqual({
      schedulerServes: false,
      claimedBy: AUTONOMOUS_AGENT,
      orphanedByCasing: false,
    });
  });

  it('still serves an unrecognised agent, so a typo refuses loudly rather than vanishing', () => {
    // The smaller change — skip everything outside the allowlist — would turn a
    // mistyped agent from a visible refusal into permanent silence.
    const read = classifyAgentOwnership('sentinel-delat');
    expect(read.schedulerServes).toBe(true);
    expect(read.claimedBy).toBeNull();
  });

  it('is total: the empty string is an answer, not a throw', () => {
    expect(classifyAgentOwnership('').schedulerServes).toBe(true);
  });

  describe('the casing trap', () => {
    // Path B selects `where: { agent: AUTONOMOUS_AGENT }` and Prisma compares
    // case-sensitively, so a nearly-right agent string is owned by NOBODY.
    it('refuses to run something that only looks like another executor’s', () => {
      expect(classifyAgentOwnership('Autonomous-Brain').schedulerServes).toBe(false);
    });

    it('marks it as orphaned, so the caller can say nobody owns it', () => {
      const read = classifyAgentOwnership('AUTONOMOUS-BRAIN');
      expect(read.orphanedByCasing).toBe(true);
      expect(read.claimedBy).toBe(AUTONOMOUS_AGENT);
    });

    it('treats surrounding whitespace the same way', () => {
      expect(classifyAgentOwnership('  autonomous-brain  ')).toEqual({
        schedulerServes: false,
        claimedBy: AUTONOMOUS_AGENT,
        orphanedByCasing: true,
      });
    });

    it('does not report an exact match as orphaned', () => {
      expect(classifyAgentOwnership(AUTONOMOUS_AGENT).orphanedByCasing).toBe(false);
    });
  });

  it('claims exactly one agent today, and says which', () => {
    // A guard on the shape of the list rather than its length alone: adding a
    // third executor should be a deliberate edit here, not a silent widening.
    expect(NON_SCHEDULER_AGENTS).toEqual(['autonomous-brain']);
  });
});

/**
 * The sweep, with `runProfile` stubbed.
 *
 * `runAllEnabled` touches only `this.prisma`, `this.logger` and
 * `this.runProfile`, so the remaining constructor dependencies are genuinely
 * unused on this path and are passed as nulls rather than mocked — a mock of
 * something the code under test never calls is a claim about behaviour that is
 * not being tested.
 */
function sweepHarness(profiles: { id: string; name: string; agent: string }[]) {
  const prisma = {
    executionProfile: { findMany: vi.fn(async () => profiles) },
  } as unknown as PrismaService;

  const service = new PaperExecutionService(
    prisma,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
  );

  const ran: string[] = [];
  vi.spyOn(service, 'runProfile').mockImplementation(async (profileId: string) => {
    ran.push(profileId);
    return {
      outcome: 'skipped-market-closed',
      profileId,
      profileName: profileId,
      reason: 'stub',
      intentId: null,
      orderId: null,
      verdict: null,
      checks: [],
    };
  });

  const logged: string[] = [];
  const errored: string[] = [];
  // `logger` is a private readonly field; the sweep's only observable
  // behaviour besides which profiles it runs is what it says, so it is
  // captured rather than silenced.
  Object.defineProperty(service, 'logger', {
    value: {
      log: (m: string) => logged.push(m),
      error: (m: string) => errored.push(m),
      warn: () => {},
    },
    configurable: true,
  });

  return { service, ran, logged, errored, prisma };
}

const SENTINEL = { id: 'p-alpha', name: 'NIFTY alpha', agent: 'sentinel-alpha' };
const BRAIN = { id: 'p-brain', name: 'NIFTY brain', agent: AUTONOMOUS_AGENT };

describe('the scheduler sweep only runs profiles it owns', () => {
  it('does not spend a pass on a profile Path B owns', async () => {
    const h = sweepHarness([SENTINEL, BRAIN]);
    const results = await h.service.runAllEnabled(new Date());

    expect(h.ran).toEqual(['p-alpha']);
    // And produces no result row for it either — a skipped profile is not a
    // refusal, so it must not appear as one in the pass summary.
    expect(results.map((r) => r.profileId)).toEqual(['p-alpha']);
  });

  it('still runs every profile it does own', async () => {
    const h = sweepHarness([
      SENTINEL,
      { id: 'p-beta', name: 'BANKNIFTY beta', agent: 'sentinel-beta' },
      BRAIN,
    ]);
    await h.service.runAllEnabled(new Date());

    expect(h.ran).toEqual(['p-alpha', 'p-beta']);
  });

  it('selects the agent column, because ownership cannot be decided without it', async () => {
    const h = sweepHarness([SENTINEL]);
    await h.service.runAllEnabled(new Date());

    const call = vi.mocked(h.prisma.executionProfile.findMany).mock.calls[0]![0] as {
      select: Record<string, boolean>;
    };
    expect(call.select.agent).toBe(true);
  });

  it('says once per process that it skipped, not once per tick', async () => {
    // The skip is true on all 2,880 ticks of a session. Logging it per tick
    // would move the noise from the database to the log rather than remove it.
    const h = sweepHarness([BRAIN]);
    await h.service.runAllEnabled(new Date());
    await h.service.runAllEnabled(new Date());
    await h.service.runAllEnabled(new Date());

    expect(h.logged.filter((m) => m.includes('owned by'))).toHaveLength(1);
    expect(h.logged[0]).toContain(AUTONOMOUS_AGENT);
  });

  it('logs an ERROR for a profile no executor will run', async () => {
    // Path B misses it on casing; this loop skips it. Nobody trades it, and
    // that must not be quiet.
    const h = sweepHarness([{ id: 'p-odd', name: 'odd', agent: 'Autonomous-Brain' }]);
    await h.service.runAllEnabled(new Date());

    expect(h.ran).toEqual([]);
    expect(h.errored).toHaveLength(1);
    expect(h.errored[0]).toContain('NO executor will run this profile');
  });

  it('reports the orphan once as well', async () => {
    const h = sweepHarness([{ id: 'p-odd', name: 'odd', agent: 'Autonomous-Brain' }]);
    await h.service.runAllEnabled(new Date());
    await h.service.runAllEnabled(new Date());

    expect(h.errored).toHaveLength(1);
  });

  it('keeps running an unrecognised agent, so it is refused in the open', async () => {
    const h = sweepHarness([{ id: 'p-typo', name: 'typo', agent: 'sentinel-alhpa' }]);
    await h.service.runAllEnabled(new Date());

    expect(h.ran).toEqual(['p-typo']);
    expect(h.logged).toEqual([]);
  });
});
