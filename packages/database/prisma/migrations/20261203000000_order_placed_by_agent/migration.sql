-- Which agent placed an order, by name. NULL means a human placed it.
--
-- Additive and nullable on purpose: every existing row predates the column and
-- a backfill would have to guess which path produced each order, which is worse
-- than an explicit NULL. Orders from the Sentinel paper-execution loop remain
-- identifiable through "executionIntentId"/"exitOfIntentId" regardless.
ALTER TABLE "Order" ADD COLUMN "placedByAgent" TEXT;

-- Supports the only query this column exists to serve: what did this agent do,
-- most recent first.
CREATE INDEX "Order_placedByAgent_placedAt_idx" ON "Order"("placedByAgent", "placedAt");
