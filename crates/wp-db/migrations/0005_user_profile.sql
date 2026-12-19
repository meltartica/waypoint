-- Login handle and server-defined profile avatar.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users(username);
