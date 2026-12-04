/**
 * Raise (or lower) the per-day order cap on the paper profiles.
 *
 *   npm run agents:order-cap -w @tradew/api                        # show current values
 *   npm run agents:order-cap -w @tradew/api -- --limit 100 --apply # write it
 *
 * ── WHY THIS IS A SCRIPT AND NOT A CONSOLE FIELD ───────────────────────────
 *
 * `POST /admin/execution/profiles` can set `maxOrdersPerDay`, but it is an
 * UPSERT over the whole policy: `execution-profile.service.ts` builds `data`
 * with `strategyId: input.strategyId ?? null` and `strategyName ?? null`
 * unconditionally, so a body carrying only the cap would silently clear the
 * profile's strategy binding. The console has no narrower edit — the orders
 * page renders the cap read-only, as `intentsToday/maxOrdersPerDay`.
 *
 * Re-running `seed-autonomous-agents.ts` is not the answer either: its
 * `update: data` would also overwrite `minConfidence` and `trailStepPoints`,
 * which are exactly the two columns `ExecutionLearningService` writes back
 * when an operator promotes an improvement (`execution-learning.service.ts`).
 * Seeding again would throw away whatever the agents had learned.
 *
 * So this touches ONE column and records an audit row for it.
 *
 * ── WHAT THIS DOES NOT DO ──────────────────────────────────────────────────
 *
 * It does not remove the gate. `max-orders-per-day` still runs on every
 * evaluate pass in `execution-policy.ts`; this only changes the number it
 * compares against. The other brakes are untouched and still bind:
 * `maxOpenPositions` (and the per-symbol concurrency guard behind it),
 * `maxLossPerDay`, `maxDrawdownPct`, `maxPortfolioExposurePct`, and the
 * `squareOffMinute` cutoff that closes entries for the day.
 *
 * A finite ceiling is kept on purpose. The cap's remaining job is not to ration
 * good trades — it is the circuit breaker that stops a loop which has started
 * re-entering the same setup from doing it a thousand times before anyone
 * looks. `--limit 0` is refused for that reason.
 *
 * ── RAISING THIS ALONE MAY NOT PRODUCE A SINGLE TRADE ──────────────────────
 *
 * `ordersToday` counts every `AutonomousTrade` row created today, FAILED rows
 * included (`gatherFacts`). And the executor creates that row BEFORE calling
 * `placeOrder`. So while any write to `Order` is failing — as it is whenever
 * `20261203000000_order_placed_by_agent` has not been applied — each attempt
 * leaves a FAILED row that still consumes a slot. On 2026-12-04 that is
 * exactly what used up a cap of 6 before midday. Apply the migrations first;
 * the cap is the second step, never the first.
 *
 * No restart is needed: `AutonomousExecutionService` reads `maxOrdersPerDay`
 * off the profile row on every pass.
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(__dirname, '../../../.env') });

import { PrismaService } from '../src/prisma/prisma.service';
import { istParts } from '../src/paper-execution/execution-identity';

/**
 * High enough that it is not expected to bind in a normal session, low enough
 * to still stop a runaway. Deliberately NOT derived from an observed trade
 * rate: at the time of writing the brain had never completed an entry, so
 * there is no measured rate to derive one from, and a number presented as
 * evidence-based when it is a judgement call is worse than an honest
 * judgement call. Override it with `--limit`.
 */
const DEFAULT_LIMIT = 100;

/**
 * Start of the IST day, derived the SAME way `AutonomousExecutionService`
 * derives it — `istParts` plus the +05:30 literal, copied from
 * `gatherFacts`. Deliberately not re-implemented: a day boundary that differed
 * from the executor's by even an hour would make this script report a
 * "placed today" count the gate does not agree with, and the whole point of
 * printing it is to show the owner the number the gate will compare.
 */
function istDayStart(now: Date): Date {
  return new Date(`${istParts(now).dayKey}T00:00:00.000+05:30`);
}

function parseLimit(argv: string[]): number | null {
  const i = argv.indexOf('--limit');
  if (i === -1) return null;
  const raw = argv[i + 1];
  if (raw == null) throw new Error('--limit needs a value, e.g. --limit 100');
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`--limit must be a whole number, got "${raw}".`);
  // Mirrors the DTO's own `@Min(1)`. Zero would not mean "unlimited" to the
  // gate — `ordersToday < 0` is false on the first pass, so it would stop the
  // agents entirely, which is the opposite of what anyone reaching for it wants.
  if (n < 1) {
    throw new Error(
      `--limit must be at least 1. A cap of ${n} would refuse EVERY order, not permit unlimited ones: ` +
        'the gate asks `ordersToday < maxOrdersPerDay`.',
    );
  }
  return n;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const requested = parseLimit(process.argv);
  const limit = requested ?? DEFAULT_LIMIT;

  const prisma = new PrismaService();
  await prisma.$connect();

  const profiles = await prisma.executionProfile.findMany({
    where: { environment: 'PAPER' },
    select: {
      id: true, name: true, agent: true, symbol: true, enabled: true,
      maxOrdersPerDay: true, maxOpenPositions: true, maxLossPerDay: true,
      squareOffMinute: true,
      // Printed because "I see no trades in any account" is usually this:
      // `placeOrder` books to the profile's `accountUserId`, and
      // `seed-autonomous-agents.ts` binds synthetic `*@agents.tradew.local`
      // accounts (SYSTEM_PAPER) unless it was run with an email, which binds a
      // real person instead (USER_PAPER). A SYSTEM_PAPER trade will never
      // appear on the operator's own portfolio page — only in the admin
      // console. Showing the binding here saves guessing which it is.
      accountScope: true,
      account: { select: { email: true } },
    },
    orderBy: { name: 'asc' },
  });

  const dayStart = istDayStart(new Date());
  // Counted with NO profile filter, deliberately: that is how
  // `AutonomousExecutionService.gatherFacts` counts it, so this reports the
  // number the gate will actually compare — not a per-profile number that
  // would read lower than reality.
  const placedToday = await prisma.autonomousTrade.count({ where: { createdAt: { gte: dayStart } } });

  console.log(`\n${profiles.length} PAPER profile(s) · ${placedToday} autonomous order(s) placed since IST midnight\n`);
  for (const p of profiles) {
    const binding = placedToday >= p.maxOrdersPerDay ? '  <- CAP REACHED, refusing entries' : '';
    console.log(`  ${p.enabled ? '[ARMED]' : '[  off ]'} ${p.name}  (${p.agent} / ${p.symbol})`);
    console.log(`      trades into ${p.account?.email ?? '(unbound)'}  [${p.accountScope}]`);
    console.log(
      `      maxOrdersPerDay ${p.maxOrdersPerDay}${binding}\n` +
        `      maxOpenPositions ${p.maxOpenPositions}  ·  maxLossPerDay ₹${Number(p.maxLossPerDay).toLocaleString('en-IN')}` +
        `  ·  square-off minute ${p.squareOffMinute}`,
    );
  }

  if (!apply) {
    console.log(`\nDry run. Re-run with --apply to set maxOrdersPerDay to ${limit} on all ${profiles.length} profile(s).`);
    console.log('The gate itself stays: maxOpenPositions, maxLossPerDay and the square-off cutoff are unchanged');
    console.log('and still bind. Takes effect on the next evaluate pass — no restart needed.\n');
    await prisma.$disconnect();
    return;
  }

  const before = profiles.map((p) => ({ name: p.name, from: p.maxOrdersPerDay }));
  const updated = await prisma.executionProfile.updateMany({
    where: { environment: 'PAPER' },
    data: { maxOrdersPerDay: limit },
  });

  // A policy bound changed outside the audited console route, so it records
  // itself. Without this the only trace would be the new value, with nothing
  // to say who changed it or what it was.
  await prisma.auditEvent.create({
    data: {
      eventType: 'execution.profile.order_cap_changed',
      metadata: {
        to: limit,
        profilesUpdated: updated.count,
        from: before,
        via: 'scripts/set-agent-order-cap.ts',
      },
    },
  });

  console.log(`\nApplied to ${updated.count} profile(s): maxOrdersPerDay -> ${limit}.`);
  for (const b of before) console.log(`      ${b.name}: ${b.from} -> ${limit}`);
  console.log('\nRecorded as execution.profile.order_cap_changed in AuditEvent.');
  console.log('Live on the next evaluate pass — the policy reads the profile row every time.\n');

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
