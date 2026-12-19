-- Health history: the inference API probe's status.
--
-- Additive only and idempotent: existing rows get `unknown` (no data) via the
-- NOT NULL DEFAULT, so the status page shows old days as no data rather than an
-- outage. The API's `/health` sampler supplies `ok`, `down` or `unknown` on new
-- rows.
ALTER TABLE "health_checks" ADD COLUMN IF NOT EXISTS "inference_status" TEXT NOT NULL DEFAULT 'unknown';
