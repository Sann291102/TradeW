/**
 * "Was this a losing trade, or did the order never happen?"
 *
 *   npm run trades:forensics -w @tradew/api            # every non-terminal row
 *   npm run trades:forensics -w @tradew/api -- --today # today (IST) only
 *   npm run trades:forensics -w @tradew/api -- --all   # every row, any status
 *
 * ## Why this exists
 *
 * `brain:report` answers "what has the brain learned", and to do that it
 * filters to `OPEN` and `CLOSED` — the rows with an outcome. That is correct
 * for a learning dataset and it makes an entire population INVISIBLE: on
 * 2026-12-04 the brain held 19 `AutonomousTrade` rows, of which 0 were open
 * and 13 closed. The other six were in no reported state at all, and nothing
 * in the system would say what had happened to them.
 *
 * Those six also consumed the whole day's trading budget, because
 * `gatherFacts` counts `ordersToday` as every row created since IST midnight
 * regardless of status. Six rows nobody could see refused 62 later candidates.
 *
 * ## The distinction it exists to draw
 *
 * An order the OMS rejected is NOT a losing strategy trade. Conflating the two
 * poisons every aggregate a learning cycle computes: a broker outage becomes
 * evidence against a setup, and the strategy gets "improved" away from
 * something that never traded. So every row is classified into one of:
 *
 *   EXECUTION-FAILURE   the decision may have been fine; the order did not
 *                       happen. Must never enter strategy statistics.
 *   TRADING-OUTCOME     the order filled and the market decided. Learnable.
 *   AWAITING-FILL       submitted, not yet filled. Neither, yet.
 *   INCONSISTENT        the row contradicts itself. Always a bug, never data.
 *
 * Read-only. It writes nothing, proposes nothing and changes no status — the
 * brief that prompted it was explicit that the rows must be understood rather
 * than tidied away.
 */
import { config as loadEnv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Which `.env` to read, and why the working directory comes FIRST.
 *
 * Every other script here resolves `__dirname/../../../.env` — the repo root
 * relative to the file. Run normally, from the repo root, that is the same
 * file `process.cwd()` finds, so the order below changes nothing.
 *
 * It matters when the script is run against a DIFFERENT checkout than the one
 * it lives in, which is the case this script is most needed in: a diagnosis of
 * the running stack, from a worktree. Worktrees in this repo carry their own
 * `.env` pointing at an isolated test stack (ports 3200/4200/5436), so
 * `__dirname` first would silently diagnose an empty test database and report
 * "nothing to report" about a stack with six failed trades in it. That is a
 * confident wrong answer, which is worse than an error.
 *
 * An exported `DATABASE_URL` beats both — `dotenv` does not overwrite a
 * variable that is already set, so an explicit one always wins.
 */
for (const candidate of [resolve(process.cwd(), '.env'), resolve(__dirname, '../../../.env')]) {
  if (existsSync(candidate)) {
    loadEnv({ path: candidate });
    break;
  }
}

import { PrismaClient } from '@prisma/client';

const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

/** Rows in these states have an outcome; everything else is what we hunt. */
const TERMINAL = new Set(['OPEN', 'CLOSED']);

type Classification = 'EXECUTION-FAILURE' | 'TRADING-OUTCOME' | 'AWAITING-FILL' | 'INCONSISTENT';

interface ClassifiedRow {
  classification: Classification;
  because: string;
}

/**
 * Classify from the row's own columns, never from a status string alone.
 *
 * `positionStatus` is a label the writer chose; `entryOrderId`,
 * `actualFillPrice` and `filledQuantity` are facts about whether an order
 * exists and filled. Where they disagree the row is INCONSISTENT, which is
 * reported rather than resolved — a guess here is how a fabricated outcome
 * gets into a learning set.
 */
function classify(t: {
  positionStatus: string;
  orderStatus: string;
  entryOrderId: string | null;
  actualFillPrice: unknown;
  filledQuantity: number | null;
  exitReason: string | null;
  realizedPnl: unknown;
}): ClassifiedRow {
  const hasOrder = t.entryOrderId != null;
  const filled = t.filledQuantity != null && t.filledQuantity > 0 && t.actualFillPrice != null;

  if (t.positionStatus === 'CLOSED') {
    if (!filled) {
      return {
        classification: 'INCONSISTENT',
        because: 'CLOSED, but no fill is recorded — an exit was booked against a position that never opened.',
      };
    }
    return { classification: 'TRADING-OUTCOME', because: 'Filled and closed; the market decided this one.' };
  }

  if (t.positionStatus === 'OPEN') {
    return filled
      ? { classification: 'TRADING-OUTCOME', because: 'Filled and still open; outcome pending, not failed.' }
      : {
          classification: 'INCONSISTENT',
          because: 'OPEN without a recorded fill — the position manager will try to manage a position that does not exist.',
        };
  }

  // Everything below is a non-terminal row: FAILED, PENDING, or a value this
  // script has not seen before. Deliberately not an exhaustive switch on known
  // strings — an unknown status must be reported, not silently bucketed.
  if (filled) {
    return {
      classification: 'INCONSISTENT',
      because: `positionStatus ${t.positionStatus} but a fill IS recorded — real money moved and the row says it did not.`,
    };
  }
  if (hasOrder) {
    return {
      classification: 'AWAITING-FILL',
      because: `An order exists (${t.entryOrderId}) with no fill yet; orderStatus ${t.orderStatus}.`,
    };
  }
  return {
    classification: 'EXECUTION-FAILURE',
    because:
      'No order id and no fill: the order was never accepted by the OMS, so nothing about the strategy can be inferred from this row.',
  };
}

/** Start of the IST day, as `gatherFacts` derives it. */
function istDayStart(now: Date): Date {
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const key = `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${String(ist.getUTCDate()).padStart(2, '0')}`;
  return new Date(`${key}T00:00:00.000+05:30`);
}

const n = (v: unknown): string => (v == null ? '—' : String(Number(v)));
const ts = (d: Date | null): string => (d == null ? '—' : d.toISOString().replace('T', ' ').slice(0, 19));

async function main(): Promise<void> {
  const todayOnly = process.argv.includes('--today');
  const all = process.argv.includes('--all');

  const prisma = new PrismaClient();
  await prisma.$connect();

  const dayStart = istDayStart(new Date());
  const trades = await prisma.autonomousTrade.findMany({
    where: todayOnly ? { createdAt: { gte: dayStart } } : {},
    orderBy: { createdAt: 'asc' },
  });

  const population = all ? trades : trades.filter((t) => !TERMINAL.has(t.positionStatus));

  console.log(`\n${BOLD}TRADE FAILURE FORENSICS${RESET}`);
  console.log('='.repeat(78));
  const byStatus = new Map<string, number>();
  for (const t of trades) byStatus.set(t.positionStatus, (byStatus.get(t.positionStatus) ?? 0) + 1);
  console.log(
    `  ${trades.length} row(s)${todayOnly ? ' created today (IST)' : ' in total'} — ` +
      [...byStatus.entries()].map(([k, v]) => `${v} ${k}`).join(', '),
  );
  console.log(`  ${DIM}Showing ${population.length}: ${all ? 'every row' : 'rows that are neither OPEN nor CLOSED'}${RESET}`);

  // The reason these rows matter beyond their own story.
  const createdToday = trades.filter((t) => t.createdAt >= dayStart);
  const failedToday = createdToday.filter((t) => !TERMINAL.has(t.positionStatus));
  if (createdToday.length > 0) {
    console.log(
      `\n  ${BOLD}Daily cap${RESET}: ${createdToday.length} row(s) created today count toward maxOrdersPerDay, ` +
        `of which ${BOLD}${failedToday.length} never reached a terminal state${RESET}.`,
    );
    console.log(`  ${DIM}gatherFacts counts rows, not fills — so a failed order still spends the day's budget.${RESET}`);
  }

  if (population.length === 0) {
    console.log('\n  Nothing to report in this population.\n');
    await prisma.$disconnect();
    return;
  }

  const tally = new Map<Classification, number>();

  for (const t of population) {
    const verdict = classify(t);
    tally.set(verdict.classification, (tally.get(verdict.classification) ?? 0) + 1);

    // The order, if one was ever written. Fetched per row rather than joined so
    // that a dangling `entryOrderId` — an id pointing at nothing — is visible
    // as such instead of silently dropping the row from an inner join.
    const order = t.entryOrderId
      ? await prisma.order.findUnique({
          where: { id: t.entryOrderId },
          select: { id: true, status: true, filledQuantity: true, avgFillPrice: true, placedByAgent: true, placedAt: true },
        })
      : null;

    console.log(`\n${'─'.repeat(78)}`);
    console.log(`${BOLD}${t.symbol} → ${t.tradedSymbol}${RESET}   ${DIM}${t.id}${RESET}`);
    console.log(`  ${BOLD}${verdict.classification}${RESET} — ${verdict.because}`);
    console.log(`  created ${ts(t.createdAt)}   entryAt ${ts(t.entryAt)}   candidate ${t.candidateId}`);
    console.log(`  positionStatus ${t.positionStatus}   orderStatus ${t.orderStatus}   direction ${t.direction}`);
    console.log(`  planned entry ${n(t.plannedEntry)}  stop ${n(t.initialStop)}  target ${n(t.initialTarget)}  RR ${n(t.plannedRR)}`);
    console.log(`  lots ${t.lots} x lotSize ${t.lotSize} = qty ${t.quantity}   wallet equity ${n(t.walletEquity)}`);
    console.log(`  fill: price ${n(t.actualFillPrice)}  qty ${t.filledQuantity ?? '—'}`);
    console.log(`  exit: price ${n(t.exitPrice)}  at ${ts(t.exitAt)}  pnl ${n(t.realizedPnl)}  charges ${n(t.charges)}`);
    console.log(`  exitReason: ${t.exitReason ?? '(none)'}`);

    if (t.entryOrderId == null) {
      console.log(`  ${BOLD}Order: NONE${RESET} — entryOrderId is null, so no Order row was ever created for this trade.`);
    } else if (order == null) {
      console.log(`  ${BOLD}Order: DANGLING${RESET} — entryOrderId ${t.entryOrderId} points at no Order row.`);
    } else {
      console.log(
        `  Order ${order.id}: status ${order.status}, filled ${order.filledQuantity}, ` +
          `avg ${n(order.avgFillPrice)}, placedByAgent ${order.placedByAgent ?? '(null — reads as human-placed)'}, ` +
          `placedAt ${ts(order.placedAt)}`,
      );
    }
  }

  console.log(`\n${'='.repeat(78)}`);
  console.log(`${BOLD}VERDICTS${RESET}`);
  for (const [k, v] of [...tally.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${v}  ${k}`);
  const execFailures = tally.get('EXECUTION-FAILURE') ?? 0;
  if (execFailures > 0) {
    console.log(
      `\n  ${execFailures} row(s) are execution failures. They must be excluded from every strategy\n` +
        `  statistic: an order that never happened is not evidence about a setup.`,
    );
  }
  if ((tally.get('INCONSISTENT') ?? 0) > 0) {
    console.log(`\n  ${BOLD}INCONSISTENT rows are bugs, not data.${RESET} Each one is a column disagreeing with another.`);
  }
  console.log('');

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
