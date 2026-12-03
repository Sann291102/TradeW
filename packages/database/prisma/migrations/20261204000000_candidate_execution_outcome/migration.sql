-- Why an accepted candidate did not become an order.
--
-- Until now this existed ONLY as a log line in `brain-observer.service.ts`,
-- which is why the admin console could not answer "why is the brain not
-- trading?" -- `ExecutionEvaluationLog` is written by Path A alone, and Path
-- B's in-memory decision never left the process.
--
-- All four columns are nullable and no existing row is touched: a null means
-- execution was never attempted (the candidate was rejected at the scan
-- stage) or it succeeded.
ALTER TABLE "AutonomousCandidate" ADD COLUMN "executionRefusal" TEXT;
ALTER TABLE "AutonomousCandidate" ADD COLUMN "executionDetail" TEXT;
ALTER TABLE "AutonomousCandidate" ADD COLUMN "executionChecks" JSONB;
ALTER TABLE "AutonomousCandidate" ADD COLUMN "executionCheckedAt" TIMESTAMP(3);

-- The index the console's "why not trading" bucket query runs: group by
-- refusal over a time window.
CREATE INDEX "AutonomousCandidate_executionRefusal_executionCheckedAt_idx"
  ON "AutonomousCandidate"("executionRefusal", "executionCheckedAt");
