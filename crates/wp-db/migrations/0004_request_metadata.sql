-- Request metadata: sanitized request/response headers and coarse client location.
-- Additive and idempotent, so applying it to an existing database is safe.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS request_headers JSONB;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS response_headers JSONB;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS client_location TEXT;
