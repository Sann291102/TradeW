-- Why a trade was taken, and who decided it.
--
-- Every existing column on "AutonomousTrade" records WHAT was traded. Nothing
-- recorded why, or what wrote the row -- so a row created by
-- `scripts/verify-trade-lifecycle.ts` to prove the lifecycle works was
-- indistinguishable from a trade an agent decided on. `brain:report` had to
-- tell them apart by matching a setup NAME, and the learning cycle could not
-- tell them apart at all: two fixture rows sit in its dataset and move the
-- measured expectancy from +0.02R to +0.05R at the current sample size.
--
-- Both columns are nullable and NO EXISTING ROW IS TOUCHED. That is deliberate
-- and it is the point:
--
--   * `origin` gets no default. A blanket 'agent' would have relabelled the two
--     verification rows as agent decisions -- inventing provenance, which is
--     the exact failure this column exists to prevent. Null means "written
--     before this was recorded", which is true.
--
--   * `decisionReason` is never backfilled. A reason assembled afterwards from
--     the stored columns is a reconstruction, and it reads identically to one
--     that was actually recorded at the time. A historical row keeps null
--     rather than receiving a plausible explanation nobody gave.
--
-- To correct the known verification rows, run
-- `scripts/label-trade-origins.ts --apply` AFTER this migration. It is a
-- deliberate, audited, one-time act that writes an AuditEvent -- not a silent
-- default in a schema.
ALTER TABLE "AutonomousTrade" ADD COLUMN "origin" TEXT;
ALTER TABLE "AutonomousTrade" ADD COLUMN "decisionReason" TEXT;

-- The report's "which of these were real decisions" question, over a window.
CREATE INDEX "AutonomousTrade_origin_createdAt_idx"
  ON "AutonomousTrade"("origin", "createdAt");
