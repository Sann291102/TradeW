-- Add 'billing' NotificationCategory, atomic dedupeKey on Notification, and invoice URLs on BillingOrder.
ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'billing';

ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "dedupeKey" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Notification_userId_dedupeKey_key" ON "Notification"("userId", "dedupeKey");
CREATE INDEX IF NOT EXISTS "Notification_createdAt_idx" ON "Notification"("createdAt");

ALTER TABLE "BillingOrder" ADD COLUMN IF NOT EXISTS "hostedInvoiceUrl" TEXT;
ALTER TABLE "BillingOrder" ADD COLUMN IF NOT EXISTS "invoicePdf" TEXT;
