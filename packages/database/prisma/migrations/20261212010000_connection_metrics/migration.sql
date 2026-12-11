-- AI organization, Phase 3: connection monitoring. Additive only.

-- CreateTable
CREATE TABLE "ConnectionEdgeMetric" (
    "id" TEXT NOT NULL,
    "edgeId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "process" TEXT NOT NULL,
    "observedFrom" TEXT NOT NULL DEFAULT 'out',
    "windowStart" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "successes" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "latencyMsSum" BIGINT NOT NULL DEFAULT 0,
    "latencyMsMax" INTEGER NOT NULL DEFAULT 0,
    "lastSuccessAt" TIMESTAMP(3),
    "lastErrorAt" TIMESTAMP(3),
    "lastError" TEXT,
    "freshnessMs" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConnectionEdgeMetric_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConnectionStatusEvent" (
    "id" TEXT NOT NULL,
    "edgeId" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConnectionStatusEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ConnectionEdgeMetric_edgeId_windowStart_idx" ON "ConnectionEdgeMetric"("edgeId", "windowStart");

-- CreateIndex
CREATE INDEX "ConnectionEdgeMetric_windowStart_idx" ON "ConnectionEdgeMetric"("windowStart");

-- CreateIndex
CREATE UNIQUE INDEX "ConnectionEdgeMetric_edgeId_instanceId_observedFrom_windowS_key" ON "ConnectionEdgeMetric"("edgeId", "instanceId", "observedFrom", "windowStart");

-- CreateIndex
CREATE INDEX "ConnectionStatusEvent_edgeId_at_idx" ON "ConnectionStatusEvent"("edgeId", "at");

-- CreateIndex
CREATE INDEX "ConnectionStatusEvent_at_idx" ON "ConnectionStatusEvent"("at");
