import { createScheduledController } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { db, makeEnv } from './helpers';

describe('hourly cron purge', () => {
  it('drops audit rows older than 30 days, expired login states and dead sessions only', async () => {
    const now = Date.now();
    const day = 24 * 3600_000;
    const a = db.prepare('INSERT INTO admin_audit (ts, actor_subject, action_code, target_opaque_id, outcome) VALUES (?, ?, ?, ?, ?)');
    await db.batch([a.bind(now - 31 * day, 's', 'old', null, 'ok'), a.bind(now - 29 * day, 's', 'new', null, 'ok')]);
    const l = db.prepare('INSERT INTO login_states (state_hash, binding_hash, nonce, code_verifier, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)');
    await db.batch([l.bind('a', 'b', 'n', 'v', now - 1e6, now - 1000), l.bind('c', 'b', 'n', 'v', now, now + 1e5)]);
    const k = db.prepare('INSERT INTO consumed_login_states (state_hash, expires_at) VALUES (?, ?)');
    await db.batch([k.bind('old', now - 1000), k.bind('live', now + 1e5)]);
    const s = db.prepare('INSERT INTO admin_sessions (id_hash, subject, issuer, roles, mfa, created_at, last_seen, last_revalidated, csrf_secret) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)');
    await db.batch([s.bind('dead', 'u', 'i', '[]', now - 2 * 3600_000, now - 3600_000, now, 'x'), s.bind('live', 'u', 'i', '[]', now, now, now, 'x')]);
    const rep = db.prepare("INSERT INTO problem_reports (id, created_at, principal_ref, category, summary) VALUES (?, ?, 'ref_BBBBBBBBBBBBBBBBBBBB', 'other', 'a synthetic problem')");
    await db.batch([rep.bind('PR-OLD00001', now - 91 * day), rep.bind('PR-NEW00001', now - 89 * day)]);
    const ev = db.prepare("INSERT INTO session_events (at, principal_ref, account_ref, event, opens) VALUES (?, 'ref_BBBBBBBBBBBBBBBBBBBB', '11111111-1111-4111-8111-111111111111', 'session_ended', 3)");
    await db.batch([ev.bind(now - 181 * day), ev.bind(now - 179 * day)]);
    await worker.scheduled(createScheduledController(), makeEnv());
    expect((await db.prepare('SELECT at FROM session_events').all()).results).toEqual([{ at: now - 179 * day }]); // session events: 180 days
    expect((await db.prepare('SELECT action_code FROM admin_audit').all()).results).toEqual([{ action_code: 'new' }]);
    expect((await db.prepare('SELECT state_hash FROM login_states').all()).results).toEqual([{ state_hash: 'c' }]);
    expect((await db.prepare('SELECT state_hash FROM consumed_login_states').all()).results).toEqual([{ state_hash: 'live' }]);
    expect((await db.prepare('SELECT id_hash FROM admin_sessions').all()).results).toEqual([{ id_hash: 'live' }]);
    expect((await db.prepare('SELECT id FROM problem_reports').all()).results).toEqual([{ id: 'PR-NEW00001' }]); // reports: 90 days
  });
});
