-- Where Telegram sees Postun's connection for a session (docs/09): the country Telegram reports for the session's own
-- connection (a Cloudflare data centre, not the owner) and how often its network address changed since link or relink.
-- The address itself is never stored. Null/0 for events written before this migration.
ALTER TABLE session_events ADD COLUMN country TEXT;
ALTER TABLE session_events ADD COLUMN ip_changes INTEGER NOT NULL DEFAULT 0;
