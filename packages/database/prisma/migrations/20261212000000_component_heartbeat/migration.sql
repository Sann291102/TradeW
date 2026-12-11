-- Phase 2: agent registry runtime telemetry. Additive only: one new table.
CREATE TABLE "ComponentHeartbeat" (
    "id" TEXT NOT NULL,
    "componentId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "process" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'cycle',
    "detail" TEXT,
    "meta" JSONB,
    "beatCount" INTEGER NOT NULL DEFAULT 1,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "firstBeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastBeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComponentHeartbeat_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ComponentHeartbeat_componentId_instanceId_key" ON "ComponentHeartbeat"("componentId", "instanceId");
CREATE INDEX "ComponentHeartbeat_componentId_lastBeatAt_idx" ON "ComponentHeartbeat"("componentId", "lastBeatAt");
CREATE INDEX "ComponentHeartbeat_process_lastBeatAt_idx" ON "ComponentHeartbeat"("process", "lastBeatAt");
