-- Phase 1: Add posItemId and posSource to MenuItem for reliable POS sync
-- Also adds syncIntervalMinutes to POSConfig for future flexibility

ALTER TABLE "MenuItem"
  ADD COLUMN IF NOT EXISTS "posItemId"   TEXT,
  ADD COLUMN IF NOT EXISTS "posSource"   TEXT;

-- Index for fast upsert-by-posItemId lookups
CREATE INDEX IF NOT EXISTS "MenuItem_clientId_posItemId_idx"
  ON "MenuItem" ("clientId", "posItemId");

-- Allow configuring how often auto-sync fires (in minutes, 0 = midnight-only)
ALTER TABLE "POSConfig"
  ADD COLUMN IF NOT EXISTS "syncIntervalMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "webhookEnabled"      BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "lastAutoSyncAt"      TIMESTAMP(3);
