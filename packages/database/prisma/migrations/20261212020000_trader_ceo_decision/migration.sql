-- Trader CEO decisions (services/api/src/trader-ceo). Additive: one new table,
-- no foreign keys, nothing existing altered.
-- CreateTable
CREATE TABLE "TraderCeoDecision" (
    "id" TEXT NOT NULL,
    "subjectKey" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "candidateId" TEXT,
    "intentId" TEXT,
    "scanId" TEXT,
    "symbol" TEXT NOT NULL,
    "venue" TEXT,
    "setupId" TEXT,
    "setupName" TEXT,
    "direction" TEXT,
    "verdict" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "engineEnabled" BOOLEAN NOT NULL,
    "summary" TEXT NOT NULL,
    "reasons" JSONB NOT NULL,
    "contributors" JSONB NOT NULL,
    "conflicts" JSONB NOT NULL,
    "risk" JSONB NOT NULL,
    "supporting" INTEGER NOT NULL,
    "opposing" INTEGER NOT NULL,
    "ceoVersion" TEXT NOT NULL,
    "brainVersion" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TraderCeoDecision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TraderCeoDecision_subjectKey_key" ON "TraderCeoDecision"("subjectKey");


-- CreateIndex
CREATE INDEX "TraderCeoDecision_decidedAt_idx" ON "TraderCeoDecision"("decidedAt");


-- CreateIndex
CREATE INDEX "TraderCeoDecision_symbol_decidedAt_idx" ON "TraderCeoDecision"("symbol", "decidedAt");


-- CreateIndex
CREATE INDEX "TraderCeoDecision_verdict_decidedAt_idx" ON "TraderCeoDecision"("verdict", "decidedAt");


-- CreateIndex
CREATE INDEX "TraderCeoDecision_candidateId_idx" ON "TraderCeoDecision"("candidateId");


-- CreateIndex
CREATE INDEX "TraderCeoDecision_scanId_idx" ON "TraderCeoDecision"("scanId");



