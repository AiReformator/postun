import { CONTROL_SNAPSHOT_FIELDS, ERROR_CODES, OAUTH_OUTCOMES, OAUTH_STEPS, SESSION_ERROR_CODES, SESSION_EVENT_KINDS, TOOLS } from '@postun/contracts';
import type { Env } from './env';

/**
 * Daily service statistics for the operator (docs/09 §5). The hourly cron reads the aggregate service metrics from the
 * Analytics Engine SQL API (dataset postun_metrics, written by postun-mcp and postun-auth) and counts this database's own
 * session_events and problem_reports, then keeps one row per UTC day in daily_stats. The daily review routine and the
 * dashboard read that table, so neither needs the analytics token.
 *
 * Aggregates only: the metrics never carry ids (docs/03, "Service metrics"), and every label read back is checked
 * against the closed vocabularies below, so nothing outside them can reach the table or the page.
 */
export const DAILY_SCHEMA = 'daily-v1';
export const DAILY_RETENTION_DAYS = 400;
const DATASET = 'postun_metrics';
const DAY_MS = 24 * 3600_000;
/** A finished day is recomputed until this long after its end, so late metric points are counted. */
export const FINAL_AFTER_MS = 2 * 3600_000;
const ACCOUNT_RE = /^[0-9a-f]{32}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const REASON_RE = /^[A-Z_]{1,32}$/;
const HTTP_OUTCOME_RE = /^http_[1-5][0-9]{2}$/;

type Counts = Record<string, number>;

export interface DailyStats {
  schema: typeof DAILY_SCHEMA;
  day: string;
  /** false when the analytics token is not configured or the SQL API failed; the local counts are still filled. */
  metrics: boolean;
  /** Distinct users with at least one counted tool call that day, and how many of them were first in the month. */
  users: { active: number; firstInMonth: number } | null;
  calls: {
    total: number;
    ok: number;
    errors: number;
    avgMs: number;
    p50Ms: number;
    p95Ms: number;
    byTool: Record<string, { calls: number; errors: number }>;
    errorCodes: Counts;
    reasons: Counts;
  } | null;
  /** OAuth connection steps of AI clients: step -> outcome -> count. */
  oauth: Record<string, Counts> | null;
  /** The last hourly control-plane snapshot of the day (CONTROL_SNAPSHOT_FIELDS). */
  snapshot: Record<string, number> | null;
  /** Connection journal events of the day: "event" or "event:CODE" -> count. */
  sessions: Counts;
  /** Problem reports received that day. */
  reports: number;
}

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

const num = (v: unknown): number => {
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) && x >= 0 ? x : 0;
};
const round = (v: number): number => Math.round(v * 10) / 10;
const add = (c: Counts, k: string, n: number): void => {
  if (n > 0) c[k] = (c[k] ?? 0) + n;
};
const tool = (v: unknown): string => ((TOOLS as readonly unknown[]).includes(v) ? (v as string) : 'other');
const toolOutcome = (v: unknown): string => (v === 'ok' || (typeof v === 'string' && Object.hasOwn(ERROR_CODES, v)) ? (v as string) : 'other');
const reason = (v: unknown): string => (typeof v === 'string' && REASON_RE.test(v) ? v : '');
const oauthStep = (v: unknown): string => ((OAUTH_STEPS as readonly unknown[]).includes(v) ? (v as string) : 'other');
const oauthOutcome = (v: unknown): string =>
  (OAUTH_OUTCOMES as readonly unknown[]).includes(v) || (typeof v === 'string' && HTTP_OUTCOME_RE.test(v)) ? (v as string) : 'other';

export const utcDay = (t: number): string => new Date(t).toISOString().slice(0, 10);
const dayStart = (day: string): number => Date.parse(`${day}T00:00:00Z`);

/** Analytics settings, or null when the account id or token is missing (then only local counts are kept). */
export function analyticsConfig(env: Env): { account: string; token: string } | null {
  const account = env.ANALYTICS_ACCOUNT_ID?.trim().toLowerCase() ?? '';
  const token = env.ANALYTICS_TOKEN?.trim() ?? '';
  return ACCOUNT_RE.test(account) && token.length >= 20 ? { account, token } : null;
}

class MetricsUnavailable extends Error {}

async function aeQuery(cfg: { account: string; token: string }, sql: string, fetchFn: FetchFn): Promise<Record<string, unknown>[]> {
  const r = await fetchFn(`https://api.cloudflare.com/client/v4/accounts/${cfg.account}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'text/plain' },
    body: `${sql} FORMAT JSON`
  });
  if (!r.ok) throw new MetricsUnavailable(`http_${r.status}`);
  const j = (await r.json().catch(() => null)) as { data?: unknown } | null;
  if (!j || !Array.isArray(j.data)) throw new MetricsUnavailable('bad_body');
  return j.data.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
}

/** The SQL statements for one UTC day. `day` is validated, so it is safe to inline. */
export function daySql(day: string): { calls: string; latency: string; oauth: string; snapshot: string } {
  if (!DAY_RE.test(day)) throw new Error('invalid day');
  const next = utcDay(dayStart(day) + DAY_MS);
  const w = `timestamp >= toDateTime('${day} 00:00:00') AND timestamp < toDateTime('${next} 00:00:00')`;
  const doubles = CONTROL_SNAPSHOT_FIELDS.map((_, i) => `double${i + 1}`).join(', ');
  return {
    calls: `SELECT blob2 AS tool, blob3 AS outcome, blob4 AS reason, SUM(_sample_interval) AS calls, SUM(_sample_interval * double2) AS ms, SUM(_sample_interval * double3) AS day_first, SUM(_sample_interval * double4) AS month_first FROM ${DATASET} WHERE index1 = 'mcp_call' AND blob1 = 'v1' AND ${w} GROUP BY tool, outcome, reason`,
    latency: `SELECT quantileExactWeighted(0.5)(double2, _sample_interval) AS p50, quantileExactWeighted(0.95)(double2, _sample_interval) AS p95 FROM ${DATASET} WHERE index1 = 'mcp_call' AND blob1 = 'v1' AND blob3 = 'ok' AND ${w}`,
    oauth: `SELECT blob2 AS step, blob3 AS outcome, SUM(_sample_interval) AS n FROM ${DATASET} WHERE index1 = 'oauth_step' AND blob1 = 'v1' AND ${w} GROUP BY step, outcome`,
    snapshot: `SELECT ${doubles} FROM ${DATASET} WHERE index1 = 'control_snapshot' AND blob1 = 'v1' AND ${w} ORDER BY timestamp DESC LIMIT 1`
  };
}

async function metricsFor(cfg: { account: string; token: string }, day: string, fetchFn: FetchFn): Promise<Pick<DailyStats, 'users' | 'calls' | 'oauth' | 'snapshot'>> {
  const q = daySql(day);
  const [callRows, latRows, oauthRows, snapRows] = await Promise.all([
    aeQuery(cfg, q.calls, fetchFn),
    aeQuery(cfg, q.latency, fetchFn),
    aeQuery(cfg, q.oauth, fetchFn),
    aeQuery(cfg, q.snapshot, fetchFn)
  ]);
  const calls: NonNullable<DailyStats['calls']> = { total: 0, ok: 0, errors: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, byTool: {}, errorCodes: {}, reasons: {} };
  const users = { active: 0, firstInMonth: 0 };
  let ms = 0;
  for (const r of callRows) {
    const n = num(r.calls);
    const t = tool(r.tool);
    const o = toolOutcome(r.outcome);
    calls.total += n;
    ms += num(r.ms);
    users.active += num(r.day_first);
    users.firstInMonth += num(r.month_first);
    const bt = (calls.byTool[t] ??= { calls: 0, errors: 0 });
    bt.calls += n;
    if (o === 'ok') calls.ok += n;
    else {
      calls.errors += n;
      bt.errors += n;
      add(calls.errorCodes, o, n);
    }
    const rs = reason(r.reason);
    if (rs) add(calls.reasons, rs, n);
  }
  calls.avgMs = calls.total ? round(ms / calls.total) : 0;
  calls.p50Ms = round(num(latRows[0]?.p50));
  calls.p95Ms = round(num(latRows[0]?.p95));
  const oauth: Record<string, Counts> = {};
  for (const r of oauthRows) add((oauth[oauthStep(r.step)] ??= {}), oauthOutcome(r.outcome), num(r.n));
  const s = snapRows[0];
  const snapshot = s ? Object.fromEntries(CONTROL_SNAPSHOT_FIELDS.map((f, i) => [f, num(s[`double${i + 1}`])])) : null;
  return { users, calls, oauth, snapshot };
}

async function localFor(db: D1Database, day: string): Promise<Pick<DailyStats, 'sessions' | 'reports'>> {
  const from = dayStart(day);
  const to = from + DAY_MS;
  const [ev, rep] = await db.batch([
    db.prepare('SELECT event, code, COUNT(*) AS n FROM session_events WHERE at >= ? AND at < ? GROUP BY event, code').bind(from, to),
    db.prepare('SELECT COUNT(*) AS n FROM problem_reports WHERE created_at >= ? AND created_at < ?').bind(from, to)
  ]);
  const sessions: Counts = {};
  for (const r of (ev?.results ?? []) as { event: unknown; code: unknown; n: unknown }[]) {
    if (!(SESSION_EVENT_KINDS as readonly unknown[]).includes(r.event)) continue;
    const code = (SESSION_ERROR_CODES as readonly unknown[]).includes(r.code) ? `:${r.code as string}` : '';
    add(sessions, `${r.event as string}${code}`, num(r.n));
  }
  return { sessions, reports: num((rep?.results?.[0] as { n?: unknown } | undefined)?.n) };
}

/** Builds the statistics of one UTC day. Analytics failures leave `metrics: false`; local counts never depend on them. */
export async function buildDay(env: Env, day: string, fetchFn: FetchFn): Promise<DailyStats> {
  const local = await localFor(env.ADMIN_DB, day);
  const cfg = analyticsConfig(env);
  let m: Pick<DailyStats, 'users' | 'calls' | 'oauth' | 'snapshot'> = { users: null, calls: null, oauth: null, snapshot: null };
  let metrics = false;
  if (cfg) {
    try {
      m = await metricsFor(cfg, day, fetchFn);
      metrics = true;
    } catch {
      // The SQL API is optional input: keep the local counts and try again next hour.
    }
  }
  return { schema: DAILY_SCHEMA, day, metrics, ...m, ...local };
}

/**
 * Hourly: refreshes today and every unfinished earlier day of the last week, then drops rows past retention. A day is
 * marked final once it was rebuilt at least FINAL_AFTER_MS after its end with metrics. A failed analytics read never
 * replaces a row that already has metrics.
 */
export async function refreshDailyStats(env: Env, now: number, fetchFn: FetchFn = (u, i) => fetch(u, i)): Promise<void> {
  const db = env.ADMIN_DB;
  const today = utcDay(now);
  const open = await db
    .prepare('SELECT day FROM daily_stats WHERE final = 0 AND day >= ? AND day < ?')
    .bind(utcDay(now - 7 * DAY_MS), today)
    .all<{ day: string }>();
  const days = new Set([utcDay(now - DAY_MS), ...open.results.map((r) => r.day), today]);
  for (const day of [...days].sort()) {
    const existing = await db.prepare('SELECT final, data FROM daily_stats WHERE day = ?').bind(day).first<{ final: number; data: string }>();
    if (existing?.final === 1) continue;
    const s = await buildDay(env, day, fetchFn);
    if (!s.metrics && existing && (JSON.parse(existing.data) as { metrics?: boolean }).metrics) continue;
    // Only a day read with metrics after its end is final; others are retried while they are within the last week.
    const final = s.metrics && now >= dayStart(day) + DAY_MS + FINAL_AFTER_MS ? 1 : 0;
    await db
      .prepare('INSERT INTO daily_stats (day, data, final, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (day) DO UPDATE SET data = excluded.data, final = excluded.final, updated_at = excluded.updated_at')
      .bind(day, JSON.stringify(s), final, now)
      .run();
  }
  await db.prepare('DELETE FROM daily_stats WHERE day < ?').bind(utcDay(now - DAILY_RETENTION_DAYS * DAY_MS)).run();
}
