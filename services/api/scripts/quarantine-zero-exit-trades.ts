/**
 * Find — and only on an explicit flag, correct — trades closed at a price of
 * zero.
 *
 * ── WHY THIS SCRIPT EXISTS ────────────────────────────────────────────────
 *
 * `autonomous-position-manager.service.ts` used to treat an ABSENT quote as a
 * price. Dhan encodes "no value in this packet" as 0.0, and `getPrice` surfaces
 * that as an ordinary `ltp: 0` rather than throwing, so a zero reached the exit
 * comparisons. For a long, `0 <= currentStop` is true, so the position was read
 * as stopped out, marked out at zero, and the entire premium booked as a loss.
 *
 * That code path is now guarded. This script deals with the rows it already
 * wrote, which are still carried in the account's realised P&L and still
 * flatter — in the wrong direction — every performance number computed from it.
 *
 * ── WHY IT DOES NOT SIMPLY RECOMPUTE ──────────────────────────────────────
 *
 * There is no honest exit price to substitute. The quote was absent at the
 * moment of the exit, which is the whole defect; inventing one now (the high
 * water mark, the last known price, the entry) would replace a wrong number
 * with a different wrong number and make the account harder to reason about,
 * not easier.
 *
 * So the correction is a QUARANTINE, not a recalculation:
 *
 *   · `exitPrice`   -> null   (unknown, because it genuinely is)
 *   · `realizedPnl` -> null   (not computable from an unknown exit)
 *   · `realizedR`   -> null   (same)
 *
 * The scan also lists rows whose exit price is ALREADY null — both the ones
 * a previous run quarantined and the ones
 * `autonomous-position-manager.service.ts` now writes when it finds the
 * account already flat and refuses to invent an exit price. Both are rows
 * whose outcome is unknown and which need reconciling against the order book,
 * which is exactly what this script is for. Re-applying to them is a no-op.
 *
 * `exitReason` is deliberately left as recorded. It is a closed enum, and
 * inventing a value for it is a schema change that belongs in a migration and
 * a review, not in a correction script. The null exit price already identifies
 * these rows unambiguously, and this script re-finds them on every run.
 *
 * A null is a statement that the value is unknown, which is true and which
 * every downstream aggregate can handle. A fabricated number is a statement
 * that is false.
 *
 * ── USAGE ─────────────────────────────────────────────────────────────────
 *
 *   npx ts-node -T services/api/scripts/quarantine-zero-exit-trades.ts
 *       Reports what it would change. Writes nothing. This is the default and
 *       the only mode that runs without an argument.
 *
 *   npx ts-node -T services/api/scripts/quarantine-zero-exit-trades.ts --apply
 *       Performs the quarantine, inside one transaction.
 *
 * Read the dry-run output before passing --apply. It prints every affected row
 * with its symbol, entry fill, recorded P&L and exit instant, so the decision
 * is made against the actual data rather than this docstring's description of
 * it.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
  // A CLOSED position whose exit price is zero or null. Zero is the original
  // defect. Null is a row already quarantined, or one the position manager
  // closed without a price because the account was already flat; listing both
  // is what makes a re-run idempotent and visibly so.
  //
  // The null arm has to be spelled out: Prisma's `lte: 0` does NOT match NULL,
  // so the comparison alone silently found only the zeros and the claim about
  // re-finding them was false.
  //
  // EXCEPT a worthless expiry, which this script would otherwise destroy.
  //
  // Since the expiry reconciliation landed, a zero exit price can also be a
  // REAL measurement: an option that expired out of the money is cash-settled
  // at its true intrinsic value of zero, on an IOC order, and the full-premium
  // loss is booked correctly. Those rows look identical to the original defect
  // on exit price alone, and nulling them would erase a loss the wallet
  // actually took — turning a correct record into an unknown, which is this
  // script's own failure mode in reverse.
  //
  // `exitReason = 'EXPIRY'` with a non-null P&L is that case: the settlement
  // path is the only one that reaches zero from a measurement.
  //
  // The exception is written as POSITIVE arms rather than the obvious
  // `NOT: { exitReason: 'EXPIRY', exitPrice: 0, realizedPnl: { not: null } }`,
  // because `exitReason` is nullable and SQL's three-valued logic turns that
  // `NOT` against the script. On a row with a NULL reason the inner comparison
  // is NULL, the conjunction is NULL, and `NOT NULL` is NULL — so the row is
  // filtered OUT of the scan. A zero-priced row with a booked loss and no
  // recorded reason is precisely the defect this script exists to find, and it
  // would have been the one row it could never see. #59 fixed a null-matching
  // bug of the same family here; this is the same trap in the other direction.
  //
  // Each arm below is true-or-false, never NULL, so every row is classified:
  // a missing reason counts as "not a measured expiry" and is scanned.
  const affected = await prisma.autonomousTrade.findMany({
    where: {
      positionStatus: 'CLOSED',
      AND: [
        { OR: [{ exitPrice: { lte: 0 } }, { exitPrice: null }] },
        {
          OR: [
            { exitReason: null },
            { exitReason: { not: 'EXPIRY' } },
            { exitPrice: null },
            { exitPrice: { not: 0 } },
            { realizedPnl: null },
          ],
        },
      ],
    },
    orderBy: { exitAt: 'asc' },
  });

  if (affected.length === 0) {
    console.log('No trade is recorded as closed at a non-positive price. Nothing to do.');
    return;
  }

  console.log(`${affected.length} trade(s) closed at a non-positive exit price:\n`);
  let pnlTotal = 0;
  for (const t of affected) {
    const pnl = t.realizedPnl == null ? 0 : Number(t.realizedPnl);
    pnlTotal += pnl;
    console.log(
      [
        `  ${t.tradedSymbol}`,
        `entry ${t.actualFillPrice ?? t.plannedEntry}`,
        `exit ${t.exitPrice}`,
        `reason ${t.exitReason}`,
        `P&L ${t.realizedPnl}`,
        `at ${t.exitAt?.toISOString() ?? '—'}`,
        `qty ${t.filledQuantity ?? t.quantity}`,
      ].join('  ·  '),
    );
  }
  console.log(
    `\nRecorded P&L across these rows: ${pnlTotal}. ` +
      `None of it is a real outcome — each exit was priced at nothing because the quote was absent.`,
  );

  if (!APPLY) {
    console.log('\nDRY RUN. Nothing was written. Re-run with --apply to quarantine these rows.');
    return;
  }

  // One transaction: a partial quarantine would leave the account in a state
  // that is neither the old wrong answer nor the new honest one.
  const ids = affected.map((t) => t.id);
  const result = await prisma.$transaction(async (tx) =>
    tx.autonomousTrade.updateMany({
      where: { id: { in: ids } },
      data: { exitPrice: null, realizedPnl: null, realizedR: null },
    }),
  );
  console.log(`\nQuarantined ${result.count} row(s). exitPrice, realizedPnl and realizedR are now null.`);
  console.log(
    'The wallet balance is NOT adjusted here: that is a separate decision about the account, ' +
      'and it should be made deliberately rather than as a side effect of correcting trade records.',
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
