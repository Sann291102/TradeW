/**
 * Record the provenance of trade rows written before `origin` existed.
 *
 *   npm run trades:label-origins -w @tradew/api              # dry run
 *   npm run trades:label-origins -w @tradew/api -- --apply
 *
 * ## Why this is a script and not a default in the migration
 *
 * `AutonomousTrade.origin` was added nullable with NO default, which looks
 * like an omission and is the opposite. A blanket `'agent'` would have
 * relabelled the rows written by `scripts/verify-trade-lifecycle.ts` as agent
 * decisions — inventing provenance, which is the precise failure the column
 * exists to prevent. Null means "written before this was recorded", and that
 * is true of every historical row.
 *
 * Correcting them is therefore a deliberate, audited act rather than a silent
 * schema default: it runs when someone decides to run it, it says what it will
 * do before it does anything, and it writes an `AuditEvent` so the change is
 * attributable afterwards.
 *
 * ## What it will and will not infer
 *
 * It labels ONLY rows whose candidate carries a setup id that is known not to
 * be a strategy — at present `lifecycle-proof`, written by the lifecycle
 * verification script. Everything else keeps `origin: null`.
 *
 * It does NOT label the remainder `'agent'`. That would be a guess dressed as
 * a record: a row with a plausible setup id may still have come from a
 * backfill or an experiment nobody remembers. An unlabelled row is honest
 * about being unlabelled, and `brain:report` says when it has had to infer
 * provenance from a name instead of reading it.
 *
 * It never writes `decisionReason`. A reason composed now from stored columns
 * is a reconstruction and reads identically to one recorded at the decision;
 * there would be no way to tell them apart afterwards. Historical rows keep
 * null.
 */
import { config as loadEnv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Working directory first, so running this from a worktree against the stack's
// own checkout diagnoses that stack rather than an empty test database.
for (const candidate of [resolve(process.cwd(), '.env'), resolve(__dirname, '../../../.env')]) {
  if (existsSync(candidate)) {
    loadEnv({ path: candidate });
    break;
  }
}

import { PrismaClient } from '@prisma/client';

const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

/**
 * Setup ids that are not strategies, and what wrote them.
 *
 * Deliberately a short, explicit list rather than a pattern. A pattern would
 * one day match a real strategy whose name happened to contain "proof" or
 * "test", and relabel a genuine decision as a fixture.
 */
const KNOWN_NON_AGENT: Record<string, 'verification' | 'backfill'> = {
  'lifecycle-proof': 'verification',
};

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  await prisma.$connect();

  const unlabelled = await prisma.autonomousTrade.findMany({
    where: { origin: null },
    select: {
      id: true,
      tradedSymbol: true,
      positionStatus: true,
      createdAt: true,
      candidate: { select: { setupId: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  console.log(`\n${BOLD}TRADE ORIGIN LABELLING${RESET}  ${DIM}${apply ? 'APPLY' : 'dry run'}${RESET}`);
  console.log('='.repeat(72));
  console.log(`  ${unlabelled.length} row(s) have no recorded origin.`);

  const toLabel = unlabelled
    .map((t) => ({ row: t, origin: KNOWN_NON_AGENT[t.candidate.setupId] }))
    .filter((x): x is { row: (typeof unlabelled)[number]; origin: 'verification' | 'backfill' } => x.origin != null);

  if (toLabel.length === 0) {
    console.log(`  Nothing matches a known non-agent setup id. No row will be changed.\n`);
    await prisma.$disconnect();
    return;
  }

  console.log(`\n  ${BOLD}Would set${RESET}:`);
  for (const { row, origin } of toLabel) {
    console.log(
      `    ${row.tradedSymbol.padEnd(28)} ${row.candidate.setupId.padEnd(20)} → origin '${origin}'  ` +
        `${DIM}${row.positionStatus}, created ${row.createdAt.toISOString().slice(0, 19)}${RESET}`,
    );
  }
  const staying = unlabelled.length - toLabel.length;
  if (staying > 0) {
    console.log(
      `\n  ${staying} row(s) keep origin null. They are NOT assumed to be agent decisions: a plausible\n` +
        `  setup id is not evidence of provenance, and an unlabelled row is honest about being unlabelled.`,
    );
  }

  if (!apply) {
    console.log(`\n  ${YELLOW}Dry run — nothing was written.${RESET} Re-run with --apply.\n`);
    await prisma.$disconnect();
    return;
  }

  // One transaction, with the audit record written inside it: a labelling that
  // happened without a trace of who did it is the problem this column exists
  // to solve, reappearing one level up.
  await prisma.$transaction(async (tx) => {
    for (const { row, origin } of toLabel) {
      await tx.autonomousTrade.update({ where: { id: row.id }, data: { origin } });
    }
    await tx.auditEvent.create({
      data: {
        eventType: 'autonomous.trade.origin_labelled',
        metadata: {
          labelled: toLabel.map(({ row, origin }) => ({
            tradeId: row.id,
            setupId: row.candidate.setupId,
            origin,
          })),
          leftNull: staying,
          reason:
            'Recording provenance for rows written before AutonomousTrade.origin existed. ' +
            'Only setup ids known not to be strategies were labelled; the rest keep null rather ' +
            'than being assumed to be agent decisions.',
        } as never,
      },
    });
  });

  console.log(`\n  Labelled ${toLabel.length} row(s). An AuditEvent records what changed and why.\n`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
