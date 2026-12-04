import { createScheduledController } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { buildDay, daySql, FINAL_AFTER_MS, refreshDailyStats, type DailyStats, type FetchFn } from '../src/stats';
import { dailyTable } from '../src/views';
import { db, makeEnv } from './helpers';

const ACCOUNT = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TOKEN = 'synthetic-analytics-token-0123456789';
const DAY_MS = 24 * 3600_000;
const statsEnv = (over = {}) => makeEnv({ ANALYTICS_ACCOUNT_ID: ACCOUNT, ANALYTICS_TOKEN: TOKEN, ...over });

/** Fake Analytics Engine SQL API: answers by statement kind, records every request. */
function fakeAe(over: Partial<Record<'calls' | 'latency' | 'oauth' | 'snapshot', unknown[]>> = {}, status = 200) {
  const seen: { url: string; auth: string | null; sql: string }[] = [];
  const data = {
    calls: [
      { tool: 'get_history', outcome: 'ok', reason: '', calls: '10', ms: '1500', day_first: '2', month_first: '1' },
      { tool: 'search_messages', outcome: 'RATE_LIMITED', reason: 'FLOOD_WAIT', calls: '3', ms: '300', day_first: '1', month_first: '0' },
      { tool: 'evil<script>', outcome: 'whatever', reason: 'lower case <b>', calls: '1', ms: '10', day_first: '0', month_first: '0' }
    ],
    latency: [{ p50: '120', p95: '480.44' }],
    oauth: [
      { step: 'consent_shown', outcome: 'ok', n: '4' },
      { step: 'consent_approved', outcome: 'ok', n: '3' },
      { step: 'token_code', outcome: 'invalid_grant', n: '1' },
      { step: 'nope', outcome: '<x>', n: '2' }
    ],
    snapshot: [{ double1: '5', double2: '4', double3: '0', double4: '1', double5: '1', double6: '4', double7: '0', double8: '4', double9: '6', double10: '3', double11: '0', double12: '2' }],
    ...over
  };
  const fn: FetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const sql = String(init.body);
    seen.push({ url, auth: new Headers(init.headers).get('authorization'), sql });
    if (status !== 200) return new Response('{}', { status });
    const kind = sql.includes("'oauth_step'") ? 'oauth' : sql.includes("'control_snapshot'") ? 'snapshot' : sql.includes('quantileExactWeighted') ? 'latency' : 'calls';
    return Response.json({ meta: [], data: data[kind], rows: data[kind].length });
  });
  return { fn, seen };
}

afterEach(() => vi.restoreAllMocks());

describe('daily statistics (docs/09 §5)', () => {
  it('builds one day from the SQL API and local journals, keeping only known labels', async () => {
    const day = '2026-11-30';
    const at = Date.parse(`${day}T10:00:00Z`);
    const ev = db.prepare("INSERT INTO session_events (at, principal_ref, account_ref, event, code, opens) VALUES (?, 'ref_BBBBBBBBBBBBBBBBBBBB', ?, ?, ?, 1)");
    await db.batch([
      ev.bind(at, '11111111-1111-4111-8111-111111111111', 'session_ended', 'AUTH_KEY_UNREGISTERED'),
      ev.bind(at + 1, '11111111-1111-4111-8111-111111111111', 'relinked', null),
      ev.bind(at - DAY_MS, '11111111-1111-4111-8111-111111111111', 'relinked', null) // the day before: not counted
    ]);
    await db.prepare("INSERT INTO problem_reports (id, created_at, principal_ref, category, summary) VALUES ('PR-AAAA0001', ?, 'ref_BBBBBBBBBBBBBBBBBBBB', 'other', 'a synthetic problem')").bind(at).run();
    const ae = fakeAe();
    const s = await buildDay(statsEnv(), day, ae.fn);
    expect(s).toMatchObject({
      schema: 'daily-v1',
      day,
      metrics: true,
      users: { active: 3, firstInMonth: 1 },
      calls: { total: 14, ok: 10, errors: 4, avgMs: 129.3, p50Ms: 120, p95Ms: 480.4, errorCodes: { RATE_LIMITED: 3, other: 1 }, reasons: { FLOOD_WAIT: 3 } },
      oauth: { consent_shown: { ok: 4 }, consent_approved: { ok: 3 }, token_code: { invalid_grant: 1 }, other: { other: 2 } },
      snapshot: { principals_total: 5, principals_created_24h: 1, grants_active: 6, web_sessions_live: 2 },
      sessions: { 'session_ended:AUTH_KEY_UNREGISTERED': 1, relinked: 1 },
      reports: 1
    });
    expect(s.calls?.byTool).toEqual({ get_history: { calls: 10, errors: 0 }, search_messages: { calls: 3, errors: 3 }, other: { calls: 1, errors: 1 } });
    expect(JSON.stringify(s)).not.toMatch(/evil|script|whatever|lower|nope|<x>/);
    expect(ae.seen).toHaveLength(4);
    for (const r of ae.seen) {
      expect(r.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`);
      expect(r.auth).toBe(`Bearer ${TOKEN}`);
      expect(r.sql).toContain("timestamp >= toDateTime('2026-11-30 00:00:00') AND timestamp < toDateTime('2026-12-01 00:00:00')");
      expect(r.sql).toMatch(/FORMAT JSON$/);
    }
  });

  it('refuses a malformed day instead of inlining it into SQL', () => {
    expect(() => daySql("2026-11-30') OR 1=1 --")).toThrow();
  });

  it('without a token keeps local counts only and never calls the API', async () => {
    const ae = fakeAe();
    const s = await buildDay(makeEnv(), '2026-11-30', ae.fn);
    expect(s).toMatchObject({ metrics: false, users: null, calls: null, oauth: null, snapshot: null, sessions: {}, reports: 0 });
    expect(ae.fn).not.toHaveBeenCalled();
    const placeholder = await buildDay(statsEnv({ ANALYTICS_ACCOUNT_ID: 'REPLACE_WITH_ACCOUNT_ID' }), '2026-11-30', ae.fn);
    expect(placeholder.metrics).toBe(false);
    expect(ae.fn).not.toHaveBeenCalled();
  });

  it('an API failure keeps local counts, does not finalize, and never replaces a row that has metrics', async () => {
    const now = Date.parse('2026-12-02T05:00:00Z');
    await refreshDailyStats(statsEnv(), now, fakeAe().fn);
    const before = await db.prepare('SELECT day, final, data FROM daily_stats ORDER BY day').all<{ day: string; final: number; data: string }>();
    expect(before.results.map((r) => [r.day, r.final])).toEqual([['2026-12-01', 1], ['2026-12-02', 0]]);
    await refreshDailyStats(statsEnv(), now + 3600_000, fakeAe({}, 500).fn);
    const after = await db.prepare("SELECT data FROM daily_stats WHERE day = '2026-12-02'").first<{ data: string }>();
    expect((JSON.parse(after!.data) as DailyStats).metrics).toBe(true); // today kept its earlier metrics
  });

  it('finalizes yesterday only after the grace period and then stops rebuilding it', async () => {
    const early = Date.parse('2026-12-02T00:00:00Z') + FINAL_AFTER_MS - 60_000;
    await refreshDailyStats(statsEnv(), early, fakeAe().fn);
    expect(await db.prepare("SELECT final FROM daily_stats WHERE day = '2026-12-01'").first()).toEqual({ final: 0 });
    await refreshDailyStats(statsEnv(), early + 120_000, fakeAe().fn);
    expect(await db.prepare("SELECT final FROM daily_stats WHERE day = '2026-12-01'").first()).toEqual({ final: 1 });
    const ae = fakeAe();
    await refreshDailyStats(statsEnv(), early + 3600_000, ae.fn);
    expect(ae.seen.every((r) => r.sql.includes("'2026-12-02 00:00:00') AND timestamp < toDateTime('2026-12-03"))).toBe(true); // only today
  });

  it('drops rows past 400 days', async () => {
    const now = Date.parse('2026-12-02T05:00:00Z');
    const ins = db.prepare("INSERT INTO daily_stats (day, data, final, updated_at) VALUES (?, '{}', 1, 0)");
    await db.batch([ins.bind('2025-10-01'), ins.bind('2025-12-01')]);
    await refreshDailyStats(makeEnv(), now, fakeAe().fn);
    const days = (await db.prepare('SELECT day FROM daily_stats ORDER BY day').all<{ day: string }>()).results.map((r) => r.day);
    expect(days).not.toContain('2025-10-01');
    expect(days).toContain('2025-12-01');
  });

  it('the hourly cron survives a stats failure after the purge', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(worker.scheduled(createScheduledController(), statsEnv())).resolves.toBeUndefined();
    const today = new Date().toISOString().slice(0, 10);
    const row = await db.prepare('SELECT data FROM daily_stats WHERE day = ?').bind(today).first<{ data: string }>();
    expect((JSON.parse(row!.data) as DailyStats).metrics).toBe(false);
  });

  it('renders the dashboard table with dashes for missing metrics', () => {
    expect(dailyTable([])).toContain('ещё не собрана');
    const html = dailyTable([
      { schema: 'daily-v1', day: '2026-12-02', metrics: false, users: null, calls: null, oauth: null, snapshot: null, sessions: { 'session_ended:AUTH_KEY_UNREGISTERED': 2 }, reports: 1 }
    ]);
    expect(html).toContain('<td>2026-12-02</td><td>—</td><td>—</td>');
    expect(html).toContain('<td>2</td><td>1</td><td class="mu">без метрик</td>');
  });
});
