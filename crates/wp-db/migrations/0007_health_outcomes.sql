-- Per-minute request-outcome health stored with each service sample.
ALTER TABLE health_checks ADD COLUMN IF NOT EXISTS outcome_status TEXT NOT NULL DEFAULT 'unknown';
