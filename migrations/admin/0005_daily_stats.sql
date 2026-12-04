-- Daily service statistics for the operator (docs/09 §5): one row per UTC day, built by the hourly cron of postun-admin
-- from the aggregate service metrics (Analytics Engine dataset postun_metrics) plus counts of this database's own
-- session_events and problem_reports. Aggregates only: no principal, account, grant or client ids, no Telegram data.
-- `data` is a JSON object (schema daily-v1, apps/admin/src/stats.ts). Retention 400 days (hourly cron).
CREATE TABLE daily_stats (
  day        TEXT PRIMARY KEY,                   -- UTC day, YYYY-MM-DD
  data       TEXT NOT NULL,                      -- JSON, schema daily-v1
  final      INTEGER NOT NULL DEFAULT 0,         -- 1 once the day is over and recomputed after its end
  updated_at INTEGER NOT NULL                    -- epoch ms
) STRICT;
