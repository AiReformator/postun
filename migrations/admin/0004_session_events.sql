-- Operator's copy of the connection journal (docs/09): why and when Telegram sessions end, so the service team can
-- analyse them and tune the service. Technical events only, closed vocabulary plus three numbers; opaque refs; no
-- message text, chats, queries, file names or Telegram free text. Written only through ProjectionSink.submitSessionEvent
-- (service binding); read by the operator. Retention 180 days (hourly cron) and removal with a deleted profile.
CREATE TABLE session_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,                 -- epoch ms of the event
  principal_ref TEXT NOT NULL,                   -- opaque owner id (same as projections.principal_ref)
  account_ref  TEXT NOT NULL,                    -- Postun account id
  event        TEXT NOT NULL,                    -- SESSION_EVENT_KINDS
  code         TEXT,                             -- SESSION_ERROR_CODES (Telegram error name), if any
  source       TEXT,                             -- tool name, health_check, link or relink
  age_s        INTEGER,                          -- seconds since the session was linked or relinked
  idle_s       INTEGER,                          -- seconds since the session last worked before the event
  opens        INTEGER NOT NULL DEFAULT 0,       -- Telegram connections opened since link or relink
  UNIQUE (account_ref, at, event)
) STRICT;
CREATE INDEX idx_session_events_at ON session_events (at);
CREATE INDEX idx_session_events_principal ON session_events (principal_ref, at);
