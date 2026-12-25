/**
 * SessionAndQuotaDO: one SQLite Durable Object per principal.
 * Owns: encrypted Telegram session envelopes, authoritative grant/deny state, suspension,
 * monthly quota counters, idempotency keys, download intents and the QR link flow.
 * The principal id comes only from validated token props or from VaultControl arguments.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  AdminProjectionSchema, OperatorSessionEventSchema, fromBase64Url, fromUtf8, hmac, HTTP_STATUS, isSessionErrorCode, jsonResponse, normalizeScopes, openSession, PostunError, ProblemReportSchema,
  randomToken, REPORT_RETENTION_DAYS, REPORT_REVIEW_HOURS, REPORT_SUMMARY_MIN, REPORTS_PER_DAY, retainedDays, retainedMonths, rewrapSession, sealSession, scrubReportText,
  SESSION_EVENT_KINDS, sha256, timingSafeEqual, toBase64Url, toSafeError, TOOL_SCOPE, utcDay, utcMonth, utf8,
  type AccountEventView, type ErrorCode, type GrantRecord, type LinkState, type SafeError, type SessionEnvelope, type ReportCategory, type SessionErrorCode, type SessionEventKind, type ToolName,
  type UsageView
} from '@postun/contracts';
import { signFileCapability } from '../capability';
import type { Config, Keys } from '../config';
import { loadConfig, loadKeys } from '../config';
import type { Env } from '../env';
import { CAPABILITY_TTL_MS, CHUNK_BYTES, fileHeaders, MAX_TRANSFERS_PER_PRINCIPAL, parseRange, safeContentType, safeDisposition, TRANSFER_STEP_BYTES } from '../files';
import { TOOL_INPUT } from '../schemas';
import type { LinkRun, SeenAs, TelegramAdapter, TelegramSession } from '../telegram/adapter';
import { selectAdapter } from '../telegram/adapter';
import { getHelp, HELP_SITE } from '../help';
import { isSessionEnded, mapTelegramError, sessionEnded } from '../telegram/errors';
import { assertFeatureEnabled, parseToolArgs, preflightCursor, runTool, type JsonValue, type NonTelegramTool } from '../tools';
import { addMessages, admit, limitsView, messageBudgetWait, parsePacing, type CallKind, type PacingState } from './limiter';
import { KeyedLocks } from './locks';
import { SCHEMA } from './schema';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_TTL_MS = 15 * 60 * 1000;
const LINK_TTL_MS = 5 * 60 * 1000;
const LOCK_WAIT_MS = 30_000;
/**
 * Longest a tool call may spend waiting inside Postun (pacing queue, a short Telegram cooldown, the account lock) before
 * the AI client gets a "paused" answer instead. ChatGPT drops a tools/call after about 60 s and progress notifications do
 * not extend that. The Telegram phase starts no later than this budget and then takes connect + request + at most one
 * mtcute flood sleep (FLOOD_AUTO_SLEEP_SECONDS) + one retry, so the whole call normally ends well under 60 s.
 */
const CALL_WAIT_BUDGET_MS = 25_000;
const REVOCATION_GIVE_UP_MS = 7 * 24 * 60 * 60 * 1000;
const ALARM_PERIOD_MS = 30 * 60 * 1000;
const SWEEP_PERIOD_MS = 6 * 60 * 60 * 1000;
const MAX_REVOKE_BACKOFF_MS = 6 * 60 * 60 * 1000;
const MAX_LIVE_INTENTS = 50;
/** Connection journal limits (docs/03 section 4): newest events per account, and the longest any event is kept. */
const MAX_EVENTS_PER_ACCOUNT = 100;
const EVENT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const EVENTS_DEFAULT_LIMIT = 50;
/**
 * A cheap "who am I" request per account about every sweep period, so a session Telegram ended is noticed (and shown as
 * ended) before the next AI call stumbles on it. Not more often than this, even if the alarm fires early.
 */
const HEALTH_CHECK_PERIOD_MS = SWEEP_PERIOD_MS - ALARM_PERIOD_MS;
/** At most one proxy_fallback event per account in this time. */
const PROXY_EVENT_PERIOD_MS = 3_600_000;
/** After AUTH_KEY_DUPLICATED the key may already be dead: check it soon instead of waiting for the next AI call. */
const DUPLICATE_RECHECK_MS = 2 * 60 * 1000;
/** Tools whose results are lists of messages; their size is counted against the hourly message budget. */
const MESSAGE_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>(['get_history', 'get_channel_posts', 'search_messages']);
const FLOOD_HINT = 'Telegram asked this account to pause requests. Wait retryAfterSeconds, then repeat the same call (same cursor).';
const COOLDOWN_STALE_MS = 25 * 60 * 60 * 1000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/**
 * Idempotency semantics (docs/03 section 6, docs/05 Q-02). A committed operation_id may be replayed against Telegram
 * (results are never stored) for at most FREE_REPLAYS further calls within the TTL; those are not counted again.
 * Every replay beyond that is a fresh, counted operation, and a replay is never free once the monthly quota is
 * exhausted. So one key can never produce unlimited uncounted work.
 */
const FREE_REPLAYS = 1;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ToolCallRequest {
  principalId: string;
  grantId: string;
  grantVersion: number;
  scopes: string[];
  accounts: string[];
  tool: ToolName;
  args: Record<string, unknown>;
}

/** Parsed arguments of report_problem (schemas.ts); user_confirmed is enforced by the schema (z.literal(true)). */
interface ReportArgs {
  category: ReportCategory;
  summary: string;
  tool?: ToolName;
  error_code?: ErrorCode;
  error_reason?: string;
  account_id?: string;
  client?: string;
}

/** `json` is the serialised result: keeps the RPC type shallow and the payload opaque to the transport. */
export type ToolOutcome =
  | { ok: true; json: string; usage?: FirstUse }
  | ({ ok: false } & SafeError);

/** For aggregate service metrics only: whether a counted call was this principal's first in the UTC day / month. */
export interface FirstUse {
  firstOfDay: boolean;
  firstOfMonth: boolean;
}

interface AccountRow extends Record<string, SqlStorageValue> {
  account_id: string;
  status: string;
  label: string;
  envelope: string | null;
  created_at: number;
  status_at: number;
  /** Not null: Telegram ended this active account's session; reads are refused until the owner reconnects it. */
  ended_at: number | null;
}

/** An account whose Telegram session ended: still 'active' in storage (so its id and grants stay), but unusable. */
function isEnded(acc: AccountRow | null | undefined): boolean {
  return acc?.status === 'active' && acc.ended_at !== null && acc.ended_at !== undefined;
}

interface GrantRow extends Record<string, SqlStorageValue> {
  grant_id: string;
  accounts: string;
  scopes: string;
  version: number;
  denied: number;
}
interface IntentRow extends Record<string, SqlStorageValue> {
  intent_id: string;
  token_hash: string;
  grant_id: string;
  account_id: string;
  peer_id: string;
  message_id: number;
  size: number;
  expires_at: number;
}

interface Reservation {
  counted: boolean;
  month: string;
  day: string;
  op: string | null;
}

interface LinkRec {
  state: LinkState;
  run: LinkRun | null;
  waiter: ((password: string) => void) | null;
  invalid: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export class SessionAndQuotaDO extends DurableObject<Env> {
  private readonly locks = new KeyedLocks();
  private readonly reserved = new Map<string, number>();
  private readonly reservedDay = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private readonly links = new Map<string, LinkRec>();
  private readonly transfers = new Map<string, string>(); // transfer key -> account id
  private principal: string | null = null;
  private alarmAt: number | null = null;
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Schema is created lazily on first real use, so an object that is only addressed (never bound) stays empty.
  }

  // ------------------------------------------------------------------ storage helpers

  private migrate(): void {
    for (const stmt of SCHEMA) this.ctx.storage.sql.exec(stmt);
    try {
      this.ctx.storage.sql.exec('ALTER TABLE idem ADD COLUMN replays INTEGER NOT NULL DEFAULT 0');
    } catch {
      // column already present (new schema or already migrated)
    }
    try {
      // Set when Telegram ended the session of an otherwise active account (see noteEnded); cleared by a reconnect.
      this.ctx.storage.sql.exec('ALTER TABLE accounts ADD COLUMN ended_at INTEGER');
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e; // only "already present" is expected
    }
    try {
      // Which Telegram error ended the session (closed vocabulary, see SESSION_ERROR_CODES); null for rows ended before this existed.
      this.ctx.storage.sql.exec('ALTER TABLE accounts ADD COLUMN ended_code TEXT');
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;
    }
    this.schemaReady = true;
  }
  private ensureSchema(): void {
    if (!this.schemaReady) this.migrate();
  }
  /** True when this object was ever initialised; does not create anything. */
  private hasSchema(): boolean {
    if (this.schemaReady) return true;
    return this.ctx.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
  }
  private q<T extends Record<string, SqlStorageValue>>(sql: string, ...b: SqlStorageValue[]): T[] {
    this.ensureSchema();
    return this.ctx.storage.sql.exec<T>(sql, ...b).toArray();
  }
  private run(sql: string, ...b: SqlStorageValue[]): void {
    this.ensureSchema();
    this.ctx.storage.sql.exec(sql, ...b);
  }
  private getMeta(k: string): string | null {
    return this.q<{ v: string }>('SELECT v FROM meta WHERE k = ?', k)[0]?.v ?? null;
  }
  private setMeta(k: string, v: string): void {
    this.run('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }
  private account(id: string): AccountRow | null {
    return this.q<AccountRow>('SELECT account_id, status, label, envelope, created_at, status_at, ended_at FROM accounts WHERE account_id = ?', id)[0] ?? null;
  }
  private grant(id: string): GrantRow | null {
    return this.q<GrantRow>('SELECT grant_id, accounts, scopes, version, denied FROM grants WHERE grant_id = ?', id)[0] ?? null;
  }

  /** Binds this object to one principal on first use; a different principal is refused. */
  private bind(principalId: string): void {
    if (!UUID_RE.test(principalId)) throw new PostunError('INVALID_INPUT');
    this.principal ??= this.getMeta('principal');
    if (this.principal === null) {
      this.setMeta('principal', principalId);
      this.principal = principalId;
    } else if (this.principal !== principalId) {
      throw new PostunError('FORBIDDEN');
    }
    if (this.getMeta('deleted') === '1') throw new PostunError('FORBIDDEN');
  }

  /** Same binding rule, but a deleted principal is allowed through (only deletePrincipal retries use it). */
  private bindAllowDeleted(principalId: string): void {
    if (!UUID_RE.test(principalId)) throw new PostunError('INVALID_INPUT');
    this.principal ??= this.getMeta('principal');
    if (this.principal === null) {
      this.setMeta('principal', principalId);
      this.principal = principalId;
    } else if (this.principal !== principalId) {
      throw new PostunError('FORBIDDEN');
    }
  }

  private ensureAlarm(delayMs: number = ALARM_PERIOD_MS): void {
    const at = Date.now() + delayMs;
    if (this.alarmAt !== null && this.alarmAt <= at) return; // an earlier alarm is already armed
    this.alarmAt = at;
    void this.ctx.storage.setAlarm(at);
  }

  // ------------------------------------------------------------------ projection

  private nextRevision(): number {
    const rev = Math.max(Number(this.getMeta('revision') ?? '0') + 1, Date.now());
    this.setMeta('revision', String(rev));
    return rev;
  }

  /** Best-effort aggregate projection for the Admin Worker. Never blocks or fails the caller. */
  private emitProjection(): void {
    const sink = this.env.ADMIN_SINK;
    if (!sink || !this.principal) return;
    try {
      const month = utcMonth();
      const u = this.q<{ success_count: number; out_bytes: number }>('SELECT success_count, out_bytes FROM usage WHERE month = ?', month)[0];
      const linked = this.q<{ n: number }>("SELECT COUNT(*) AS n FROM accounts WHERE status = 'active' AND ended_at IS NULL")[0]?.n ?? 0;
      const status = this.getMeta('deleted') === '1' ? 'deleted' : this.getMeta('suspended') === '1' ? 'suspended' : 'active';
      const p = AdminProjectionSchema.parse({
        principalRef: this.principal,
        revision: this.nextRevision(),
        linkedAccounts: Math.min(linked, 100),
        status,
        plan: 'beta_free',
        month,
        successCount: u?.success_count ?? 0,
        outBytes: u?.out_bytes ?? 0
      });
      this.ctx.waitUntil(
        Promise.resolve()
          .then(() => sink.upsert(p))
          .then(
            () => undefined,
            () => undefined
          )
      );
    } catch {
      // projection is advisory; swallow without logging content
    }
  }

  // ------------------------------------------------------------------ crypto helpers

  private async seal(accountId: string, payload: { s: string; tid: string }, keys: Keys): Promise<string> {
    const bytes = utf8(JSON.stringify(payload));
    try {
      return JSON.stringify(await sealSession(bytes, { principalId: this.principal ?? '', accountId }, keys.kek, keys.kekVersion));
    } finally {
      bytes.fill(0);
    }
  }

  private async unseal(accountId: string, envelope: string, keys: Keys): Promise<{ s: string; tid: string }> {
    const plain = await openSession(JSON.parse(envelope) as SessionEnvelope, { principalId: this.principal ?? '', accountId }, keys.keks);
    try {
      const p = JSON.parse(fromUtf8(plain)) as { s: string; tid: string };
      if (typeof p.s !== 'string' || typeof p.tid !== 'string') throw new Error('bad payload');
      return p;
    } finally {
      plain.fill(0);
    }
  }

  /**
   * KEK rotation: an envelope under an older (still configured) KEK version is rewrapped to the current one,
   * so removing SESSION_KEK_PREVIOUS later cannot strand it. Failure is non-fatal.
   */
  private async rewrapIfStale(accountId: string, envelope: string, keys: Keys): Promise<void> {
    try {
      const parsed = JSON.parse(envelope) as SessionEnvelope;
      if (parsed.kv === keys.kekVersion || !keys.keks.has(parsed.kv)) return;
      const next = await rewrapSession(parsed, { principalId: this.principal ?? '', accountId }, keys.keks, keys.kek, keys.kekVersion);
      this.run('UPDATE accounts SET envelope = ? WHERE account_id = ? AND envelope = ?', JSON.stringify(next), accountId, envelope);
    } catch {
      // keep the old envelope; it is still readable while the previous KEK is configured
    }
  }

  // ------------------------------------------------------------------ authorisation + quota

  private authorize(
    a: { principalId: string; grantId: string; grantVersion: number; scopes: readonly string[]; accounts: readonly string[]; tool: ToolName; accountId: string | null }
  ): GrantRow {
    this.bind(a.principalId);
    if (this.getMeta('suspended') === '1') throw new PostunError('FORBIDDEN');
    const g = this.grant(a.grantId);
    if (!g) throw new PostunError('FORBIDDEN');
    if (g.denied === 1) throw new PostunError('GRANT_REVOKED');
    if (g.version < a.grantVersion) throw new PostunError('FORBIDDEN');
    const need = TOOL_SCOPE[a.tool];
    const grantScopes = JSON.parse(g.scopes) as string[];
    if (!a.scopes.includes(need) || !grantScopes.includes(need)) throw new PostunError('FORBIDDEN');
    if (a.accountId !== null) {
      const grantAccounts = JSON.parse(g.accounts) as string[];
      if (!a.accounts.includes(a.accountId) || !grantAccounts.includes(a.accountId)) throw new PostunError('ACCOUNT_NOT_IN_GRANT');
      const acc = this.account(a.accountId);
      if (isEnded(acc)) throw sessionEnded();
      if (!acc || acc.status !== 'active' || !acc.envelope) throw new PostunError('ACCOUNT_NOT_ACTIVE');
    }
    return g;
  }

  private usageRow(month: string): { success_count: number; out_bytes: number } {
    const r = this.q<{ success_count: number; out_bytes: number }>('SELECT success_count, out_bytes FROM usage WHERE month = ?', month)[0];
    if (r) return r;
    this.run('INSERT INTO usage(month, success_count, out_bytes, revision) VALUES(?, 0, 0, 0)', month);
    return { success_count: 0, out_bytes: 0 };
  }

  private dayCount(day: string): number {
    return this.q<{ success_count: number }>('SELECT success_count FROM usage_day WHERE day = ?', day)[0]?.success_count ?? 0;
  }

  /** Which limit (if any) is reached, counting in-flight reservations. Monthly wins when both are. */
  private overQuota(cfg: Config, month: string, day: string): PostunError | null {
    if (this.usageRow(month).success_count + (this.reserved.get(month) ?? 0) >= cfg.quota.monthlySuccessLimit) {
      return new PostunError('QUOTA_EXCEEDED', undefined, {
        reason: 'MONTHLY_QUOTA',
        message: 'Monthly beta quota exhausted',
        hint: 'The monthly allowance of successful calls is used up. It renews at the start of the next UTC month.'
      });
    }
    const daily = cfg.quota.dailySuccessLimit;
    if (daily !== null && this.dayCount(day) + (this.reservedDay.get(day) ?? 0) >= daily) {
      return new PostunError('QUOTA_EXCEEDED', undefined, {
        reason: 'DAILY_QUOTA',
        message: 'Daily beta quota exhausted',
        hint: 'The daily allowance of successful calls is used up. It renews at 00:00 UTC.'
      });
    }
    return null;
  }

  /** Synchronous (no await inside): the check and the reservation are one atomic step. */
  private reserve(cfg: Config, op: string | null, reqHash: string | null): Reservation {
    const now = Date.now();
    const month = utcMonth(new Date(now));
    const day = utcDay(new Date(now));
    let carriedReplays = 0;
    let carriedExpiry = now + IDEMPOTENCY_TTL_MS;
    if (op !== null) {
      const row = this.q<{ state: string; req_hash: string; expires_at: number; replays: number }>(
        'SELECT state, req_hash, expires_at, replays FROM idem WHERE operation_id = ?', op
      )[0];
      if (row && row.expires_at > now) {
        if (row.req_hash !== reqHash) {
          throw new PostunError('CONFLICT', undefined, {
            hint: 'This operation_id was already used with different arguments. Use a new operation_id for a different request.'
          });
        }
        if (row.state === 'committed') {
          // A replay never bypasses the quota, even though it is not counted again.
          const over = this.overQuota(cfg, month, day);
          if (over) throw over;
          if (row.replays < FREE_REPLAYS) {
            this.run('UPDATE idem SET replays = replays + 1 WHERE operation_id = ?', op);
            return { counted: false, month, day, op };
          }
          // Free replays used up: this call is a fresh counted operation under the same key (keeps the replay count and expiry).
          carriedReplays = row.replays;
          carriedExpiry = row.expires_at;
        } else if (this.inflight.has(op)) {
          // The same request is still running: a pause, the repeat replays its result once it is done.
          throw new PostunError('CONFLICT', undefined, { reason: 'ACCOUNT_BUSY' });
        }
        // else: stale 'reserved' row from before a restart: take it over
      }
      if (row) this.run('DELETE FROM idem WHERE operation_id = ?', op);
    }
    const overNow = this.overQuota(cfg, month, day);
    if (overNow) throw overNow;
    this.reserved.set(month, (this.reserved.get(month) ?? 0) + 1);
    this.reservedDay.set(day, (this.reservedDay.get(day) ?? 0) + 1);
    if (op !== null) {
      this.run(
        "INSERT INTO idem(operation_id, month, state, req_hash, expires_at, replays) VALUES(?, ?, 'reserved', ?, ?, ?)",
        op, month, reqHash ?? '', carriedExpiry, carriedReplays
      );
      this.inflight.add(op);
      this.ensureAlarm();
    }
    return { counted: true, month, day, op };
  }

  private dropHeld(r: Reservation): void {
    if (!r.counted) return;
    this.reserved.set(r.month, Math.max(0, (this.reserved.get(r.month) ?? 1) - 1));
    this.reservedDay.set(r.day, Math.max(0, (this.reservedDay.get(r.day) ?? 1) - 1));
    if (r.op !== null) this.inflight.delete(r.op);
  }

  private commit(r: Reservation): FirstUse | undefined {
    if (!r.counted) return undefined;
    let first: FirstUse = { firstOfDay: false, firstOfMonth: false };
    this.ctx.storage.transactionSync(() => {
      first = { firstOfDay: this.dayCount(r.day) === 0, firstOfMonth: this.usageRow(r.month).success_count === 0 };
      this.run('UPDATE usage SET success_count = success_count + 1, revision = ? WHERE month = ?', this.nextRevision(), r.month);
      this.run('INSERT INTO usage_day(day, success_count) VALUES(?, 1) ON CONFLICT(day) DO UPDATE SET success_count = success_count + 1', r.day);
      if (r.op !== null) this.run("UPDATE idem SET state = 'committed' WHERE operation_id = ?", r.op);
    });
    this.dropHeld(r);
    this.emitProjection();
    return first;
  }

  private release(r: Reservation): void {
    if (!r.counted) return;
    if (r.op !== null) this.run("DELETE FROM idem WHERE operation_id = ? AND state = 'reserved'", r.op);
    this.dropHeld(r);
  }

  private addBytes(n: number): void {
    const month = utcMonth();
    this.usageRow(month);
    this.run('UPDATE usage SET out_bytes = out_bytes + ?, revision = ? WHERE month = ?', n, this.nextRevision(), month);
  }

  // ------------------------------------------------------------------ pacing and flood cooldown

  private pacingRow(accountId: string): { state: PacingState; cooldownUntil: number } {
    const r = this.q<{ state: string; cooldown_until: number }>('SELECT state, cooldown_until FROM pacing WHERE account_id = ?', accountId)[0];
    return { state: parsePacing(r?.state ?? null), cooldownUntil: r?.cooldown_until ?? 0 };
  }

  private savePacing(accountId: string, state: PacingState, now: number): void {
    this.run(
      `INSERT INTO pacing(account_id, state, cooldown_until, updated_at) VALUES(?, ?, 0, ?)
       ON CONFLICT(account_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      accountId, JSON.stringify(state), now
    );
    this.ensureAlarm();
  }

  /** Refuses before any client is opened while a Telegram FLOOD_WAIT cooldown is stored for the account. */
  private assertNoCooldown(accountId: string, now: number): void {
    const until = this.pacingRow(accountId).cooldownUntil;
    if (until > now) throw new PostunError('RATE_LIMITED', Math.max(1, Math.ceil((until - now) / 1000)), { reason: 'FLOOD_WAIT', hint: FLOOD_HINT });
  }

  /**
   * Sits out a short stored cooldown inside the call (up to the pacing queue budget), so the AI client sees a slower
   * answer instead of a pause it has to handle; a longer cooldown is still refused before any client is opened.
   */
  private async waitOutCooldown(accountId: string, cfg: Config, deadline: number): Promise<void> {
    const now = Date.now();
    const until = this.pacingRow(accountId).cooldownUntil;
    if (until > now && until - now <= Math.min(cfg.pacing.maxSmoothMs, deadline - now)) await sleep(until - now);
    this.assertNoCooldown(accountId, Date.now());
  }

  /** Persists a Telegram flood wait (plus a safety margin) so the next calls do not reconnect and hit Telegram again. */
  private noteFlood(accountId: string, e: unknown, cfg: Config): void {
    if (!(e instanceof PostunError) || e.code !== 'RATE_LIMITED' || e.reason !== 'FLOOD_WAIT') return;
    const now = Date.now();
    const until = now + ((e.retryAfterSeconds ?? 1) + cfg.pacing.floodMarginSeconds) * 1000;
    this.run(
      `INSERT INTO pacing(account_id, state, cooldown_until, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET cooldown_until = MAX(cooldown_until, excluded.cooldown_until), updated_at = excluded.updated_at`,
      accountId, JSON.stringify(parsePacing(null)), until, now
    );
    this.ensureAlarm();
  }

  /** Local pacing for one Telegram-touching call. Returns a queueing delay (at most min(maxSmoothMs, budgetMs)) or throws. */
  private admitCall(accountId: string, tool: ToolName, kind: CallKind, cfg: Config, now: number, budgetMs = cfg.pacing.maxSmoothMs): number {
    const { state } = this.pacingRow(accountId);
    if (MESSAGE_TOOLS.has(tool)) {
      const wait = messageBudgetWait(state, cfg.pacing, now);
      if (wait !== null) {
        throw new PostunError('RATE_LIMITED', wait, {
          reason: 'MESSAGE_BUDGET',
          hint: 'Postun paces how many messages one account returns per hour. Wait retryAfterSeconds, then repeat the same call (same cursor).'
        });
      }
    }
    const a = admit(state, { ...cfg.pacing, maxSmoothMs: Math.min(cfg.pacing.maxSmoothMs, budgetMs) }, kind, now);
    if (!a.ok) {
      const hints = {
        LOCAL_PACING: 'Postun spaces out calls for this account. Wait retryAfterSeconds, then repeat the same call; make calls one after another, not in parallel.',
        HOURLY_CAP: 'Postun\'s hourly call pacing for this account is reached. Wait retryAfterSeconds, then repeat the same call.',
        LOOKUP_CAP: 'Postun spaces out global searches (search_channels, search_messages without peer), about one per second. Wait retryAfterSeconds, then repeat the same call; run searches one after another, not in parallel. Searching inside one chat (peer) is not spaced out.',
        MESSAGE_BUDGET: 'Postun paces how many messages one account returns per hour. Wait retryAfterSeconds, then repeat the same call.'
      } as const;
      const hint =
        a.reason === 'LOOKUP_CAP' && a.retryAfterSeconds > 120
          ? 'Postun\'s daily allowance of global searches for this account is used up (Postun\'s own limit, not Telegram). Searching inside one chat (peer) is not counted.'
          : hints[a.reason];
      throw new PostunError('RATE_LIMITED', a.retryAfterSeconds, { reason: a.reason, hint });
    }
    this.savePacing(accountId, a.state, now);
    return a.delayMs;
  }

  /** Counts the messages a successful call returned and builds the limits object for its result. */
  private finishCall(accountId: string, tool: ToolName, kind: CallKind, data: JsonValue, cfg: Config): JsonValue {
    const now = Date.now();
    let { state } = this.pacingRow(accountId);
    const msgs = MESSAGE_TOOLS.has(tool) && data !== null && typeof data === 'object' && !Array.isArray(data) ? data.messages : undefined;
    if (Array.isArray(msgs) && msgs.length > 0) {
      state = addMessages(state, msgs.length, now);
      this.savePacing(accountId, state, now);
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
    return { ...data, limits: limitsView(state, cfg.pacing, now, kind, MESSAGE_TOOLS.has(tool)) as unknown as JsonValue };
  }

  // ------------------------------------------------------------------ MCP tool execution

  async callTool(req: ToolCallRequest): Promise<ToolOutcome> {
    try {
      const { data, usage } = await this.callToolInner(req);
      return usage ? { ok: true, json: JSON.stringify(data), usage } : { ok: true, json: JSON.stringify(data) };
    } catch (e) {
      const s = toSafeError(e);
      return { ok: false, ...s };
    }
  }

  private async callToolInner(req: ToolCallRequest): Promise<{ data: JsonValue; usage?: FirstUse }> {
    const cfg = loadConfig(this.env);
    const keys = await loadKeys(this.env);
    if (!(req.tool in TOOL_INPUT)) throw new PostunError('INVALID_INPUT');
    const args = parseToolArgs(req.tool, req.args) as { account_id?: string; operation_id?: string };
    const noTelegram = req.tool === 'list_accounts' || req.tool === 'get_help' || req.tool === 'report_problem';
    const accountId = noTelegram ? null : (args.account_id ?? null);
    const auth = { ...req, accountId };
    const op = args.operation_id ?? null;

    if (req.tool === 'list_accounts') {
      const g = this.authorize(auth);
      return { data: this.listAccounts(g, req.accounts) };
    }
    // Support tools: no Telegram, no pacing, no quota; authorised like list_accounts (accounts:read, live grant).
    if (req.tool === 'get_help') {
      this.authorize(auth);
      return { data: getHelp((args as { topic?: Parameters<typeof getHelp>[0] }).topic) as JsonValue };
    }
    if (req.tool === 'report_problem') {
      const g = this.authorize(auth);
      return { data: await this.reportProblem(req, g, args as unknown as ReportArgs) };
    }
    assertFeatureEnabled(req.tool, cfg);

    let reqHash: string | null = null;
    if (op !== null) {
      const { operation_id: _op, ...rest } = args;
      reqHash = toBase64Url(await hmac(keys.cursor, 'idem-v1', req.tool, accountId ?? '', stableJson(rest)));
    }

    // Authorise and reserve in one synchronous step, before any upstream I/O.
    const grant = this.authorize(auth);
    const reservation = this.reserve(cfg, op, reqHash);
    let committed = false;
    try {
      const accId = accountId as string;
      // Refusals below happen before any Telegram client is opened; the reservation is released in `finally`.
      const deadline = Date.now() + CALL_WAIT_BUDGET_MS;
      await this.waitOutCooldown(accId, cfg, deadline);
      await preflightCursor({ principalId: req.principalId, accountId: accId, cursorKey: keys.cursor }, req.tool, req.args);
      const kind: CallKind = req.tool === 'search_channels' || (req.tool === 'search_messages' && (args as { peer?: string }).peer === undefined) ? 'lookup' : 'normal';
      // The pacing queue may use what is left of the call's wait budget, never more than PACING_MAX_SMOOTH_MS.
      const delayMs = this.admitCall(accId, req.tool, kind, cfg, Date.now(), Math.max(0, deadline - Date.now()));
      if (delayMs > 0) await sleep(delayMs);
      // Calls for one account run one at a time; a call that cannot get its turn within the budget is told to repeat.
      const unlock = await this.locks.acquire(accId, Math.min(LOCK_WAIT_MS, Math.max(1000, deadline - Date.now())));
      let data: JsonValue;
      try {
        // Deny / suspend / disconnect may have happened while we waited.
        this.authorize(auth);
        await this.waitOutCooldown(accId, cfg, deadline); // a call queued behind a flooded one must not reconnect early
        try {
          data = await this.withSession(accId, keys, req.tool, async (session) => {
            try {
              return await runTool(
                {
                  principalId: req.principalId,
                  accountId: accId,
                  session,
                  cursorKey: keys.cursor,
                  cfg,
                  globalSearchAllowed: this.chatAllowlist(grant) === null,
                  issueMedia: (peerId, messageId, size) => this.issueIntent(grant.grant_id, accId, peerId, messageId, size, keys)
                },
                req.tool as Exclude<ToolName, NonTelegramTool>,
                req.args
              );
            } catch (e) {
              throw mapTelegramError(e);
            }
          });
        } catch (e) {
          this.noteFlood(accId, e, cfg);
          throw e;
        }
      } finally {
        unlock();
      }
      data = this.finishCall(accId, req.tool, kind, data, cfg);
      const usage = this.commit(reservation);
      committed = true;
      return usage ? { data, usage } : { data };
    } finally {
      if (!committed) this.release(reservation);
    }
  }

  /**
   * report_problem: one short, user-confirmed report to the operator (docs/03 section 4). Only a closed vocabulary plus
   * the scrubbed summary leaves this object; the admin store is reached through the ADMIN_SINK service binding, so this
   * Worker never reads reports back. Limited per owner and day; the day's count is metadata, wiped with the profile.
   */
  private async reportProblem(req: ToolCallRequest, g: GrantRow, a: ReportArgs): Promise<JsonValue> {
    const sink = this.env.ADMIN_SINK;
    if (!sink) throw new PostunError('UPSTREAM_UNAVAILABLE');
    if (a.account_id !== undefined && !((JSON.parse(g.accounts) as string[]).includes(a.account_id) && req.accounts.includes(a.account_id))) {
      throw new PostunError('ACCOUNT_NOT_IN_GRANT');
    }
    const summary = scrubReportText(a.summary);
    if (summary.length < REPORT_SUMMARY_MIN) throw new PostunError('INVALID_INPUT');
    const day = utcDay();
    const [d, n] = (this.getMeta('reports') ?? '').split(':');
    const used = d === day ? Number(n) || 0 : 0;
    if (used >= REPORTS_PER_DAY) {
      throw new PostunError('QUOTA_EXCEEDED', undefined, {
        reason: 'DAILY_QUOTA',
        message: 'Report limit reached for today',
        hint: `At most ${REPORTS_PER_DAY} problem reports per day. The earlier ones are already queued; ask the user to try again tomorrow, or to write to Telegram @postun_org.`
      });
    }
    // Count first so parallel calls cannot slip past the limit; give the slot back if the store refuses.
    this.setMeta('reports', `${day}:${used + 1}`);
    let receipt;
    try {
      receipt = await sink.submitReport(
        ProblemReportSchema.parse({
          principalRef: req.principalId,
          category: a.category,
          tool: a.tool ?? null,
          errorCode: a.error_code ?? null,
          errorReason: a.error_reason ?? null,
          accountRef: a.account_id ?? null,
          client: a.client ?? null,
          summary
        })
      );
    } catch {
      this.setMeta('reports', `${day}:${used}`);
      throw new PostunError('UPSTREAM_UNAVAILABLE', undefined, {
        hint: 'The report could not be stored right now. Ask the user to try again later, or to write to Telegram @postun_org.'
      });
    }
    return {
      status: 'received',
      ticket: receipt.ticket,
      receivedAt: receipt.receivedAt,
      review: `New reports are read at least once a day; Postun aims to answer or publish guidance within ${REPORT_REVIEW_HOURS} hours (beta, no guarantee). Postun cannot contact the user directly.`,
      stored: {
        category: a.category,
        summary,
        ...(a.tool ? { tool: a.tool } : {}),
        ...(a.error_code ? { error_code: a.error_code } : {}),
        ...(a.error_reason ? { error_reason: a.error_reason } : {}),
        ...(a.account_id ? { account_id: a.account_id } : {}),
        ...(a.client ? { client: a.client } : {}),
        kept_days: REPORT_RETENTION_DAYS
      },
      next: [
        `Tell the user the ticket id (${receipt.ticket}) and that it was sent.`,
        `Tell the user to check ${HELP_SITE} in a day or two: fixes and new guidance are published there.`
      ]
    };
  }

  /** Grants carry no per-chat allowlist in the beta; when one exists, global search must be refused. */
  private chatAllowlist(_g: GrantRow): string[] | null {
    return null;
  }

  private listAccounts(g: GrantRow, tokenAccounts: readonly string[]): JsonValue {
    const allowed = new Set((JSON.parse(g.accounts) as string[]).filter((a) => tokenAccounts.includes(a)));
    const rows = this.q<AccountRow>('SELECT account_id, status, label, envelope, created_at, status_at, ended_at FROM accounts ORDER BY created_at');
    return {
      accounts: rows
        .filter((r) => allowed.has(r.account_id) && r.status !== 'disconnected')
        .map((r) => ({ accountId: r.account_id, label: r.label, status: isEnded(r) ? 'ended' : r.status, createdAt: new Date(r.created_at).toISOString() }))
    };
  }

  /**
   * Opens the decrypted session for one operation; re-seals only if the SDK changed it. `source` (a tool name or
   * 'health_check') is recorded in the connection journal if this operation finds the session ended or duplicated.
   */
  private async withSession<T>(accountId: string, keys: Keys, source: string, fn: (s: TelegramSession) => Promise<T>): Promise<T> {
    const acc = this.account(accountId);
    if (isEnded(acc)) throw sessionEnded();
    if (!acc?.envelope || acc.status !== 'active') throw new PostunError('ACCOUNT_NOT_ACTIVE');
    let payload: { s: string; tid: string };
    try {
      payload = await this.unseal(accountId, acc.envelope, keys);
    } catch {
      // Undecryptable (e.g. the KEK version was removed): refuse use, never treat it as revoked.
      throw new PostunError('ACCOUNT_NOT_ACTIVE');
    }
    await this.rewrapIfStale(accountId, acc.envelope, keys);
    // The envelope this call uses: a rewrap above may just have replaced the stored one (same session, new KEK).
    const used = this.account(accountId)?.envelope ?? acc.envelope;
    const adapter = await selectAdapter(this.env);
    let session: TelegramSession;
    this.bumpOpens(accountId); // counts every attempt to connect, also the one that finds the session ended
    try {
      session = await adapter.open(payload.s);
    } catch (e) {
      throw this.noteEnded(accountId, used, mapTelegramError(e), source);
    }
    this.noteProxyFailure(accountId, session);
    try {
      const out = await fn(session);
      this.markWorked(accountId);
      return out;
    } catch (e) {
      throw this.noteEnded(accountId, used, e, source);
    } finally {
      await this.finishSession(accountId, session, payload.tid, keys);
    }
  }

  /**
   * Telegram said the session is gone (terminated in Telegram, or expired): mark the account ended so every client
   * and the dashboard see it and the owner can reconnect it. The envelope is kept: it holds the Telegram user id that a
   * reconnect must match, and the dead session in it can no longer be used by anyone. Returns the error for rethrow.
   * Also writes the connection journal: why the session ended (closed-vocabulary Telegram error) and, for a duplicated
   * key, that it happened, with a prompt health check, because Telegram may have invalidated the key.
   */
  private noteEnded<E>(accountId: string, envelope: string, err: E, source: string): E {
    const code = err instanceof PostunError ? err.sessionError : undefined;
    if (isSessionEnded(err)) {
      const acc = this.account(accountId);
      // Only the session this call used: a call that started before a reconnect must not end the new session.
      if (acc && acc.status === 'active' && acc.ended_at === null && acc.envelope === envelope) {
        this.run(
          "UPDATE accounts SET ended_at = ?, ended_code = ? WHERE account_id = ? AND status = 'active' AND ended_at IS NULL AND envelope = ?",
          Date.now(), code ?? null, accountId, envelope
        );
        this.recordEvent(accountId, 'session_ended', code ?? null, source);
      }
      this.emitProjection();
    } else if (code === 'AUTH_KEY_DUPLICATED') {
      this.recordEvent(accountId, 'key_duplicate', code, source);
      this.setMeta(`probe:${accountId}`, '0'); // due now
      this.ensureAlarm(DUPLICATE_RECHECK_MS);
    }
    return err;
  }

  // ------------------------------------------------------------------ connection journal

  /**
   * Appends one event to the connection journal. Fixed vocabulary only (see SESSION_EVENT_KINDS, SESSION_ERROR_CODES);
   * `source` is a tool name or one of 'health_check' / 'link' / 'relink', never user content. Never throws: the journal
   * must not break the operation it describes.
   */
  private recordEvent(accountId: string, event: SessionEventKind, code: SessionErrorCode | null, source: string | null): void {
    const at = Date.now();
    try {
      this.run('INSERT INTO account_events(account_id, at, event, code, source) VALUES(?, ?, ?, ?, ?)', accountId, at, event, code, source);
      this.run(
        'DELETE FROM account_events WHERE account_id = ? AND id NOT IN (SELECT id FROM account_events WHERE account_id = ? ORDER BY id DESC LIMIT ?)',
        accountId, accountId, MAX_EVENTS_PER_ACCOUNT
      );
    } catch {
      // advisory: swallow without logging
    }
    this.emitOperatorEvent(accountId, event, code, source, at);
  }

  // ------------------------------------------------------------------ operator diagnostics (docs/09)

  /** One Telegram connection opened for this account (counted since the last link or relink). */
  private bumpOpens(accountId: string): void {
    try {
      this.setMeta(`opens:${accountId}`, String(Number(this.getMeta(`opens:${accountId}`) ?? '0') + 1));
    } catch {
      // advisory
    }
  }

  /** The session just worked. Written at most once a minute: a window of a minute is precise enough for "when did it die". */
  private markWorked(accountId: string): void {
    try {
      const now = Date.now();
      if (now - Number(this.getMeta(`ok:${accountId}`) ?? '0') >= 60_000) this.setMeta(`ok:${accountId}`, String(now));
    } catch {
      // advisory
    }
  }

  /**
   * The operator's copy of a journal event, with three numbers that explain it: how long the key lived (age), how long it
   * had been idle before the event (the key died inside that window) and how many Telegram connections it saw (churn).
   * Closed vocabulary and numbers only. Best effort: two attempts, never blocks or fails the operation it describes.
   */
  private emitOperatorEvent(accountId: string, event: SessionEventKind, code: SessionErrorCode | null, source: string | null, at: number): void {
    try {
      const sink = this.env.ADMIN_SINK;
      this.principal ??= this.getMeta('principal');
      if (!sink || !this.principal) return;
      const linkedAt = Number(this.getMeta(`linkat:${accountId}`) ?? '0') || this.account(accountId)?.created_at || 0;
      const workedAt = Number(this.getMeta(`ok:${accountId}`) ?? '0');
      const secs = (from: number) => (from > 0 ? Math.max(0, Math.floor((at - from) / 1000)) : null);
      const parsed = OperatorSessionEventSchema.safeParse({
        principalRef: this.principal,
        accountRef: accountId,
        event,
        code,
        source: source !== null && /^[a-z_]{2,40}$/.test(source) ? source : null,
        at,
        ageSeconds: event === 'linked' || event === 'relinked' ? 0 : secs(linkedAt),
        idleSeconds: secs(workedAt),
        opens: Number(this.getMeta(`opens:${accountId}`) ?? '0'),
        country: this.getMeta(`seenc:${accountId}`) || null,
        ipChanges: Number(this.getMeta(`ipchg:${accountId}`) ?? '0')
      });
      if (event === 'linked' || event === 'relinked') {
        this.setMeta(`linkat:${accountId}`, String(at));
        this.setMeta(`ok:${accountId}`, String(at));
        this.setMeta(`opens:${accountId}`, '0');
        // A new key starts a new count; the first health check after it records where Telegram sees it.
        this.setMeta(`ipchg:${accountId}`, '0');
        this.run('DELETE FROM meta WHERE k IN (?, ?)', `seen:${accountId}`, `seenc:${accountId}`);
      }
      if (!parsed.success) return;
      const e = parsed.data;
      this.ctx.waitUntil(
        (async () => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              await sink.submitSessionEvent(e);
              return;
            } catch {
              // try once more, then give up without logging
            }
          }
        })()
      );
    } catch {
      // advisory
    }
  }

  /**
   * Where Telegram sees this session's connection (docs/09): keeps only a short hash of the address and the country
   * Telegram names. A changed address bumps the change count and sends one operator-only `egress_changed` event (also the
   * first time after link or relink, as a baseline). Never in the owner's journal; never throws.
   */
  private async noteEgress(accountId: string, seen: SeenAs): Promise<void> {
    try {
      const country = OperatorSessionEventSchema.shape.country.safeParse(seen.country).success ? seen.country : '';
      const tag = toBase64Url(await sha256(`${accountId}|${seen.ip}`)).slice(0, 16);
      const prev = this.getMeta(`seen:${accountId}`);
      this.setMeta(`seenc:${accountId}`, country);
      if (prev === tag) return;
      this.setMeta(`seen:${accountId}`, tag);
      if (prev !== null) this.setMeta(`ipchg:${accountId}`, String(Number(this.getMeta(`ipchg:${accountId}`) ?? '0') + 1));
      this.emitOperatorEvent(accountId, 'egress_changed', null, 'health_check', Date.now());
    } catch {
      // advisory
    }
  }

  /** The proxy failed and this session went direct: one operator-only `proxy_fallback` event per account and hour. Never throws. */
  private noteProxyFailure(accountId: string, session: TelegramSession): void {
    try {
      if (!session.proxyFailure) return;
      const now = Date.now();
      if (now - Number(this.getMeta(`pxfb:${accountId}`) ?? '0') < PROXY_EVENT_PERIOD_MS) return;
      this.setMeta(`pxfb:${accountId}`, String(now));
      this.emitOperatorEvent(accountId, 'proxy_fallback', null, session.proxyFailure, now);
    } catch {
      // advisory
    }
  }

  private purgeEvents(accountId: string): void {
    try {
      this.run('DELETE FROM account_events WHERE account_id = ?', accountId);
      this.run(
        'DELETE FROM meta WHERE k IN (?, ?, ?, ?, ?, ?, ?, ?)',
        `probe:${accountId}`, `opens:${accountId}`, `ok:${accountId}`, `linkat:${accountId}`, `seen:${accountId}`, `seenc:${accountId}`, `ipchg:${accountId}`, `pxfb:${accountId}`
      );
    } catch {
      // advisory
    }
  }

  /** Accounts whose Telegram session ended, with when and (if recorded) why. */
  async endedDetails(principalId: string): Promise<{ accountId: string; endedAt: number; code: SessionErrorCode | null }[]> {
    this.bind(principalId);
    return this.q<{ account_id: string; ended_at: number; ended_code: string | null }>(
      "SELECT account_id, ended_at, ended_code FROM accounts WHERE status = 'active' AND ended_at IS NOT NULL ORDER BY created_at"
    ).map((r) => ({ accountId: r.account_id, endedAt: r.ended_at, code: isSessionErrorCode(r.ended_code) ? r.ended_code : null }));
  }

  /** Newest-first connection journal of one account. Unknown or disconnected accounts have none. */
  async accountEvents(principalId: string, accountId: string, limit: number = EVENTS_DEFAULT_LIMIT): Promise<AccountEventView[]> {
    this.bind(principalId);
    if (!UUID_RE.test(accountId)) throw new PostunError('INVALID_INPUT');
    const n = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), MAX_EVENTS_PER_ACCOUNT) : EVENTS_DEFAULT_LIMIT;
    const kinds: readonly string[] = SESSION_EVENT_KINDS;
    return this.q<{ at: number; event: string; code: string | null; source: string | null }>(
      'SELECT at, event, code, source FROM account_events WHERE account_id = ? ORDER BY id DESC LIMIT ?',
      accountId, n
    )
      .filter((r) => kinds.includes(r.event))
      .map((r) => ({
        at: new Date(r.at).toISOString(),
        event: r.event as SessionEventKind,
        code: isSessionErrorCode(r.code) ? r.code : null,
        source: r.source
      }));
  }

  private async finishSession(accountId: string, session: TelegramSession, tid: string, keys: Keys): Promise<void> {
    const updated = await session.close().catch(() => null);
    if (updated !== null) {
      const env = await this.seal(accountId, { s: updated, tid }, keys);
      this.run("UPDATE accounts SET envelope = ? WHERE account_id = ? AND status = 'active' AND ended_at IS NULL", env, accountId);
    }
  }

  // ------------------------------------------------------------------ download intents and streaming

  private async issueIntent(grantId: string, accountId: string, peerId: string, messageId: number, size: number, keys: Keys): Promise<{ intentId: string; capability: string; expiresAt: string }> {
    const now = Date.now();
    this.run('DELETE FROM transfers WHERE expires_at <= ?', now);
    if ((this.q<{ n: number }>('SELECT COUNT(*) AS n FROM transfers')[0]?.n ?? 0) >= MAX_LIVE_INTENTS) throw new PostunError('RATE_LIMITED', 60);
    const intentId = randomToken(16);
    const secret = randomToken(32);
    const hash = toBase64Url(await sha256(secret));
    const expires = now + CAPABILITY_TTL_MS;
    this.run(
      'INSERT INTO transfers(intent_id, token_hash, grant_id, account_id, peer_id, message_id, size, expires_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      intentId, hash, grantId, accountId, peerId, messageId, size, expires
    );
    this.ensureAlarm();
    return { intentId, capability: await signFileCapability(keys.cursor, this.principal ?? '', intentId, secret), expiresAt: new Date(expires).toISOString() };
  }

  /** Re-checks everything that can revoke a transfer. Throws a PostunError when it must stop. */
  private assertTransferAllowed(row: IntentRow, cfg: Config, pendingBytes = 0): void {
    if (this.getMeta('deleted') === '1' || this.getMeta('suspended') === '1') throw new PostunError('FORBIDDEN');
    const g = this.grant(row.grant_id);
    if (!g) throw new PostunError('FORBIDDEN');
    if (g.denied === 1) throw new PostunError('GRANT_REVOKED');
    if (!(JSON.parse(g.scopes) as string[]).includes(TOOL_SCOPE.get_media)) throw new PostunError('FORBIDDEN');
    if (!(JSON.parse(g.accounts) as string[]).includes(row.account_id)) throw new PostunError('ACCOUNT_NOT_IN_GRANT');
    const acc = this.account(row.account_id);
    if (isEnded(acc)) throw sessionEnded();
    if (!acc || acc.status !== 'active' || !acc.envelope) throw new PostunError('ACCOUNT_NOT_ACTIVE');
    if (cfg.quota.monthlyByteLimit !== null && this.usageRow(utcMonth()).out_bytes + pendingBytes >= cfg.quota.monthlyByteLimit) throw new PostunError('QUOTA_EXCEEDED');
  }

  private fileError(e: unknown): Response {
    const s = toSafeError(e);
    return jsonResponse({ error: { code: s.code, message: s.message } }, HTTP_STATUS[s.code], s.retryAfterSeconds ? { 'retry-after': String(s.retryAfterSeconds) } : {});
  }

  /** GET /files/:intentId. The capability is verified against its hash; every chunk re-checks the grant. */
  async openFile(principalId: string, intentId: string, secret: string, rangeHeader: string | null): Promise<Response> {
    const transferKey = crypto.randomUUID();
    let unlock: (() => void) | null = null;
    let session: TelegramSession | null = null;
    let tid = '';
    let keys: Keys | null = null;
    let accountId = '';
    let released = false;
    // Bytes sent but not yet written to the usage row (flushed in TRANSFER_STEP_BYTES steps and on close/error/cancel).
    let unaccounted = 0;
    const flushBytes = (): void => {
      if (unaccounted <= 0) return;
      const n = unaccounted;
      unaccounted = 0;
      try {
        this.addBytes(n);
      } catch (e) {
        unaccounted += n; // keep the bytes for the next flush instead of losing them
        throw e;
      }
    };
    const cleanup = async (): Promise<void> => {
      if (released) return;
      released = true;
      this.transfers.delete(transferKey);
      try {
        flushBytes();
      } catch {
        // ignore
      }
      try {
        if (session && keys) await this.finishSession(accountId, session, tid, keys);
      } catch {
        // ignore
      }
      unlock?.();
      this.emitProjection();
    };
    try {
      const cfg = loadConfig(this.env);
      keys = await loadKeys(this.env);
      // An object that was never bound has nothing to serve: answer without creating any schema.
      if (!this.hasSchema()) throw new PostunError('NOT_FOUND');
      this.principal ??= this.getMeta('principal');
      if (this.getMeta('deleted') === '1') throw new PostunError('FORBIDDEN');
      if (!UUID_RE.test(principalId) || this.principal !== principalId || !/^[A-Za-z0-9_-]{16,64}$/.test(intentId) || !/^[A-Za-z0-9_-]{32,64}$/.test(secret)) {
        throw new PostunError('NOT_FOUND');
      }
      const row = this.q<IntentRow>('SELECT intent_id, token_hash, grant_id, account_id, peer_id, message_id, size, expires_at FROM transfers WHERE intent_id = ?', intentId)[0];
      if (!row || row.expires_at <= Date.now()) throw new PostunError('NOT_FOUND');
      const presented = await sha256(secret);
      if (!timingSafeEqual(presented, fromBase64Url(row.token_hash))) throw new PostunError('UNAUTHENTICATED');
      this.assertTransferAllowed(row, cfg);

      const range = parseRange(rangeHeader, row.size);
      if (!range.ok) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${row.size}`, 'cache-control': 'no-store' } });
      }
      if (this.transfers.size >= MAX_TRANSFERS_PER_PRINCIPAL || [...this.transfers.values()].includes(row.account_id)) throw new PostunError('CONFLICT');
      this.transfers.set(transferKey, row.account_id);
      accountId = row.account_id;
      unlock = await this.locks.acquire(accountId, LOCK_WAIT_MS);
      this.assertTransferAllowed(row, cfg);
      this.assertNoCooldown(accountId, Date.now()); // a flooded account must not reconnect for a download either
      const floodAccount = accountId;
      const noteFlood = (err: unknown) => this.noteFlood(floodAccount, err, cfg);

      const acc = this.account(accountId);
      const payload = await this.unseal(accountId, acc?.envelope ?? '', keys);
      tid = payload.tid;
      const adapter: TelegramAdapter = await selectAdapter(this.env);
      try {
        session = await adapter.open(payload.s);
      } catch (e) {
        throw this.noteEnded(floodAccount, acc?.envelope ?? '', mapTelegramError(e), 'file_download');
      }
      this.noteProxyFailure(floodAccount, session);
      let media;
      try {
        media = await session.openMediaStream(row.peer_id, row.message_id, { start: range.start, end: range.end });
      } catch (e) {
        // Media errors can come from a secondary data centre; only opening the main session decides that it ended.
        const mapped = mapTelegramError(e);
        noteFlood(mapped);
        throw mapped;
      }
      if (media.size !== row.size) {
        await media.cancel();
        throw new PostunError('NOT_FOUND');
      }
      const expected = range.end - range.start + 1;
      const reader = media.stream.getReader();
      let delivered = 0;
      let pending: Uint8Array | null = null;
      // The grant was verified just above; it is re-checked every TRANSFER_STEP_BYTES (and the bytes are accounted in the
      // same step), not on every 128-256 KB chunk: a 512 MB file costs about 64 SQL writes instead of thousands.
      let sinceCheck = 0;
      const check = () => {
        if (sinceCheck >= TRANSFER_STEP_BYTES) {
          this.assertTransferAllowed(row, cfg, unaccounted);
          flushBytes();
          sinceCheck = 0;
        }
      };
      const count = (n: number) => {
        unaccounted += n;
        sinceCheck += n;
      };
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              check();
              if (!pending) {
                const r = await reader.read();
                if (r.done) {
                  if (delivered !== expected) throw new PostunError('UPSTREAM_UNAVAILABLE');
                  controller.close();
                  await cleanup();
                  return;
                }
                pending = r.value;
              }
              const part = pending.subarray(0, Math.min(CHUNK_BYTES, expected - delivered));
              pending = part.length < pending.length ? pending.subarray(part.length) : null;
              delivered += part.length;
              count(part.length);
              controller.enqueue(part);
              if (delivered >= expected && !pending) {
                controller.close();
                await media.cancel();
                await cleanup();
              }
            } catch (e) {
              const err = e instanceof PostunError ? e : mapTelegramError(e);
              noteFlood(err);
              controller.error(err);
              await media.cancel().catch(() => undefined);
              await cleanup();
            }
          },
          async cancel() {
            await media.cancel().catch(() => undefined);
            await cleanup();
          }
        },
        new CountQueuingStrategy({ highWaterMark: 1 })
      );
      const headers = fileHeaders({
        contentType: safeContentType(media.mimeType),
        disposition: safeDisposition(media.fileName),
        length: expected,
        ...(range.partial ? { range: { start: range.start, end: range.end, size: row.size } } : {})
      });
      return new Response(body, { status: range.partial ? 206 : 200, headers });
    } catch (e) {
      await cleanup();
      return this.fileError(e);
    }
  }

  // ------------------------------------------------------------------ VaultControl: link flow

  private setLinkState(rec: LinkRec, state: LinkState): void {
    if (rec.state.state === 'failed' || rec.state.state === 'authorized') return; // terminal states are final
    rec.state = state;
    for (const l of [...rec.listeners]) l();
  }

  private stateOf(rec: LinkRec): LinkState {
    return rec.state;
  }

  private waitChange(rec: LinkRec, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        rec.listeners.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      rec.listeners.add(done);
    });
  }

  async startLink(principalId: string, accountId: string): Promise<LinkState> {
    this.bind(principalId);
    if (!UUID_RE.test(accountId)) throw new PostunError('INVALID_INPUT');
    const keys = await loadKeys(this.env);
    loadConfig(this.env);
    const acc = this.account(accountId);
    if (acc && (acc.status === 'active' || acc.status === 'revocation_pending')) throw new PostunError('CONFLICT');
    const existing = this.links.get(accountId);
    if (existing && existing.state.state !== 'failed') return existing.state;
    if (acc?.status === 'pending' && acc.envelope) return this.linkStatus(principalId, accountId);

    const adapter = await selectAdapter(this.env);
    const now = Date.now();
    this.run(
      "INSERT INTO accounts(account_id, status, label, envelope, created_at, status_at) VALUES(?, 'pending', '', NULL, ?, ?) ON CONFLICT(account_id) DO UPDATE SET status = 'pending', envelope = NULL, ended_at = NULL, created_at = excluded.created_at, status_at = excluded.status_at",
      accountId, now, now
    );
    this.ensureAlarm();
    const rec: LinkRec = { state: { state: 'unknown' }, run: null, waiter: null, invalid: 0, listeners: new Set(), timer: null };
    this.links.set(accountId, rec);
    const fail = (code: Extract<LinkState, { state: 'failed' }>['code']) => {
      if (rec.state.state === 'authorized' || rec.state.state === 'failed') return;
      this.run("DELETE FROM accounts WHERE account_id = ? AND status = 'pending' AND envelope IS NULL", accountId);
      this.setLinkState(rec, { state: 'failed', code });
    };
    rec.run = adapter.startQrLink({
      onQr: (url, exp) => this.setLinkState(rec, { state: 'waiting_scan', qrUrl: url, expiresAt: exp.toISOString() }),
      requestPassword: () =>
        new Promise<string>((resolve) => {
          rec.waiter = resolve;
          this.setLinkState(rec, { state: 'need_password', hint: null, invalidAttempts: rec.invalid });
        }),
      onPasswordInvalid: () => {
        rec.invalid++;
        if (rec.invalid >= 5) {
          fail('PASSWORD_INVALID');
          rec.run?.cancel();
        }
      }
    });
    rec.timer = setTimeout(() => {
      fail('EXPIRED');
      rec.run?.cancel();
    }, LINK_TTL_MS);
    const finished = rec.run.done.then(
      async (r) => {
        try {
          const envelope = await this.seal(accountId, { s: r.session, tid: r.telegramId }, keys);
          const initial = Array.from(r.firstName.trim())[0]?.toUpperCase() ?? 'T';
          this.run("UPDATE accounts SET envelope = ?, label = ? WHERE account_id = ? AND status = 'pending'", envelope, `${initial}•••`, accountId);
          this.setLinkState(rec, { state: 'authorized', telegramId: r.telegramId, label: `${initial}•••` });
        } catch {
          fail('UPSTREAM');
        }
      },
      (e: unknown) => {
        const m = mapTelegramError(e);
        fail(m.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : rec.state.state === 'failed' ? 'CANCELLED' : 'UPSTREAM');
      }
    ).finally(() => {
      if (rec.timer) clearTimeout(rec.timer);
      rec.waiter = null;
    });
    this.ctx.waitUntil(finished);
    if (this.stateOf(rec).state === 'unknown') await this.waitChange(rec, 15_000);
    if (this.stateOf(rec).state === 'unknown') {
      fail('UPSTREAM');
      rec.run.cancel();
    }
    return rec.state;
  }

  async linkStatus(principalId: string, accountId: string): Promise<LinkState> {
    this.bind(principalId);
    if (!UUID_RE.test(accountId)) throw new PostunError('INVALID_INPUT');
    const rec = this.links.get(accountId);
    if (rec && rec.state.state !== 'authorized') return rec.state;
    const acc = this.account(accountId);
    if (!acc || acc.status === 'disconnected') return rec?.state ?? { state: 'unknown' };
    // An ended account is not authorized until a reconnect replaced its session (a reconnect no longer running = EXPIRED).
    if (isEnded(acc)) return { state: 'failed', code: 'EXPIRED' };
    if (acc.envelope && (acc.status === 'pending' || acc.status === 'active')) {
      try {
        const p = await this.unseal(accountId, acc.envelope, await loadKeys(this.env));
        return { state: 'authorized', telegramId: p.tid, label: acc.label };
      } catch {
        return { state: 'failed', code: 'UPSTREAM' };
      }
    }
    if (acc.status === 'pending') return { state: 'failed', code: 'EXPIRED' };
    return { state: 'unknown' };
  }

  async submitPassword(principalId: string, accountId: string, password: string): Promise<LinkState> {
    this.bind(principalId);
    const rec = this.links.get(accountId);
    if (!rec || rec.state.state !== 'need_password' || !rec.waiter || typeof password !== 'string' || password.length === 0 || password.length > 256) {
      return this.linkStatus(principalId, accountId);
    }
    const resolve = rec.waiter;
    rec.waiter = null;
    resolve(password);
    await this.waitChange(rec, 10_000);
    const st = this.stateOf(rec);
    return st.state === 'authorized' ? this.linkStatus(principalId, accountId) : st;
  }

  /** Accounts whose Telegram session ended; the dashboard shows them and offers a reconnect. */
  async endedAccounts(principalId: string): Promise<string[]> {
    this.bind(principalId);
    return this.q<{ account_id: string }>("SELECT account_id FROM accounts WHERE status = 'active' AND ended_at IS NOT NULL ORDER BY created_at").map((r) => r.account_id);
  }

  /**
   * Reconnects an account whose session ended, keeping its id (and so every grant that names it). A new QR login runs
   * like a first link, but the result replaces the old session only if it is the same Telegram user as before; another
   * user gets NOT_ALLOWED and the new authorisation is logged out, so a grant can never move to someone else's chats.
   * Progress is read with linkStatus and the 2FA password goes through submitPassword, as for a first link.
   */
  async startRelink(principalId: string, accountId: string): Promise<LinkState> {
    this.bind(principalId);
    if (!UUID_RE.test(accountId)) throw new PostunError('INVALID_INPUT');
    const keys = await loadKeys(this.env);
    loadConfig(this.env);
    const acc = this.account(accountId);
    if (!acc) throw new PostunError('NOT_FOUND');
    if (!isEnded(acc) || !acc.envelope) throw new PostunError('CONFLICT');
    const existing = this.links.get(accountId);
    if (existing && existing.state.state !== 'failed' && existing.state.state !== 'authorized') return existing.state;
    let previousTid: string;
    try {
      previousTid = (await this.unseal(accountId, acc.envelope, keys)).tid;
    } catch {
      throw new PostunError('ACCOUNT_NOT_ACTIVE'); // undecryptable: never guess whose account this is
    }

    const adapter = await selectAdapter(this.env);
    this.ensureAlarm();
    const rec: LinkRec = { state: { state: 'unknown' }, run: null, waiter: null, invalid: 0, listeners: new Set(), timer: null };
    this.links.set(accountId, rec);
    const fail = (code: Extract<LinkState, { state: 'failed' }>['code']) => {
      if (rec.state.state === 'authorized' || rec.state.state === 'failed') return;
      this.setLinkState(rec, { state: 'failed', code }); // the account stays ended with its old envelope
    };
    rec.run = adapter.startQrLink({
      onQr: (url, exp) => this.setLinkState(rec, { state: 'waiting_scan', qrUrl: url, expiresAt: exp.toISOString() }),
      requestPassword: () =>
        new Promise<string>((resolve) => {
          rec.waiter = resolve;
          this.setLinkState(rec, { state: 'need_password', hint: null, invalidAttempts: rec.invalid });
        }),
      onPasswordInvalid: () => {
        rec.invalid++;
        if (rec.invalid >= 5) {
          fail('PASSWORD_INVALID');
          rec.run?.cancel();
        }
      }
    });
    rec.timer = setTimeout(() => {
      fail('EXPIRED');
      rec.run?.cancel();
    }, LINK_TTL_MS);
    const finished = rec.run.done.then(
      async (r) => {
        try {
          if (r.telegramId !== previousTid) {
            // A different Telegram user scanned the code: refuse, and do not leave that new authorisation behind.
            await adapter.logOut(r.session).catch(() => undefined);
            this.recordEvent(accountId, 'relink_refused', null, 'relink');
            fail('NOT_ALLOWED');
            return;
          }
          const envelope = await this.seal(accountId, { s: r.session, tid: r.telegramId }, keys);
          const initial = Array.from(r.firstName.trim())[0]?.toUpperCase() ?? 'T';
          this.run(
            "UPDATE accounts SET envelope = ?, label = ?, ended_at = NULL, ended_code = NULL, status_at = ? WHERE account_id = ? AND status = 'active' AND ended_at IS NOT NULL",
            envelope, `${initial}•••`, Date.now(), accountId
          );
          const now = this.account(accountId);
          if (now?.status !== 'active' || now.ended_at !== null) {
            await adapter.logOut(r.session).catch(() => undefined); // disconnected meanwhile: drop the new session
            fail('CANCELLED');
            return;
          }
          this.recordEvent(accountId, 'relinked', null, 'relink');
          this.setLinkState(rec, { state: 'authorized', telegramId: r.telegramId, label: `${initial}•••` });
          this.emitProjection();
        } catch {
          fail('UPSTREAM');
        }
      },
      (e: unknown) => {
        const m = mapTelegramError(e);
        fail(m.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : rec.state.state === 'failed' ? 'CANCELLED' : 'UPSTREAM');
      }
    ).finally(() => {
      if (rec.timer) clearTimeout(rec.timer);
      rec.waiter = null;
    });
    this.ctx.waitUntil(finished);
    if (this.stateOf(rec).state === 'unknown') await this.waitChange(rec, 15_000);
    if (this.stateOf(rec).state === 'unknown') {
      fail('UPSTREAM');
      rec.run.cancel();
    }
    return rec.state;
  }

  async activateAccount(principalId: string, accountId: string): Promise<{ ok: true }> {
    this.bind(principalId);
    this.ensureAlarm(SWEEP_PERIOD_MS); // periodic KEK rotation sweep
    const acc = this.account(accountId);
    if (!acc) throw new PostunError('NOT_FOUND');
    if (acc.status === 'active') return { ok: true };
    if (acc.status !== 'pending' || !acc.envelope) throw new PostunError('ACCOUNT_NOT_ACTIVE');
    this.run("UPDATE accounts SET status = 'active', ended_at = NULL, ended_code = NULL, status_at = ? WHERE account_id = ?", Date.now(), accountId);
    this.recordEvent(accountId, 'linked', null, 'link');
    this.links.delete(accountId);
    this.emitProjection();
    return { ok: true };
  }

  async disconnectAccount(principalId: string, accountId: string): Promise<{ telegramLoggedOut: boolean }> {
    this.bind(principalId);
    if (!UUID_RE.test(accountId)) throw new PostunError('INVALID_INPUT');
    const rec = this.links.get(accountId);
    rec?.run?.cancel();
    this.links.delete(accountId);
    const before = this.account(accountId);
    if (!before || before.status === 'disconnected') return { telegramLoggedOut: false };
    // Not usable from this moment: running calls and transfers see it at their next check,
    // which also frees the account lock that the logout below has to wait for.
    this.run('DELETE FROM transfers WHERE account_id = ?', accountId);
    this.run('DELETE FROM pacing WHERE account_id = ?', accountId);
    if (before.envelope) this.run("UPDATE accounts SET status = 'revocation_pending', status_at = ? WHERE account_id = ?", Date.now(), accountId);
    const unlock = await this.locks.acquire(accountId, LOCK_WAIT_MS);
    try {
      const acc = this.account(accountId);
      if (!acc || acc.status === 'disconnected') return { telegramLoggedOut: false };
      if (!acc.envelope) {
        this.run("UPDATE accounts SET status = 'disconnected', status_at = ? WHERE account_id = ?", Date.now(), accountId);
        this.purgeEvents(accountId);
        return { telegramLoggedOut: false };
      }
      const out = await this.tryLogout(accountId, acc.envelope);
      this.emitProjection();
      if (!out) this.ensureAlarm();
      return { telegramLoggedOut: out };
    } finally {
      unlock();
    }
  }

  /** Keeps the original status_at of an already pending account so the give-up deadline is not pushed out. */
  private markRevocationPending(accountId: string): void {
    this.run(
      "UPDATE accounts SET status = 'revocation_pending', status_at = CASE WHEN status = 'revocation_pending' THEN status_at ELSE ? END WHERE account_id = ? AND envelope IS NOT NULL",
      Date.now(), accountId
    );
  }

  /** Logs out on Telegram and drops the envelope. false = Telegram unreachable, envelope kept for retry. */
  private async tryLogout(accountId: string, envelope: string): Promise<boolean> {
    let session: string;
    try {
      session = (await this.unseal(accountId, envelope, await loadKeys(this.env))).s;
    } catch {
      // Undecryptable now (KEK version missing / config) does NOT mean revoked: the authorisation may still be live
      // on Telegram. Keep the envelope as revocation_pending (use is refused) and retry until the give-up deadline.
      this.markRevocationPending(accountId);
      return false;
    }
    try {
      await (await selectAdapter(this.env)).logOut(session);
    } catch {
      this.markRevocationPending(accountId);
      return false;
    }
    this.run("UPDATE accounts SET envelope = NULL, status = 'disconnected', status_at = ? WHERE account_id = ?", Date.now(), accountId);
    this.purgeEvents(accountId);
    return true;
  }

  // ------------------------------------------------------------------ VaultControl: grants, suspension, deletion

  async putGrant(principalId: string, grant: GrantRecord): Promise<{ ok: true }> {
    this.bind(principalId);
    if (!UUID_RE.test(grant.grantId) || !grant.accounts.every((a) => UUID_RE.test(a)) || !Number.isSafeInteger(grant.version) || grant.version < 0) {
      throw new PostunError('INVALID_INPUT');
    }
    const scopes = normalizeScopes(grant.scopes);
    // Deny is sticky: a denied grant is never resurrected; a lower version never overwrites a newer one.
    this.run(
      `INSERT INTO grants(grant_id, accounts, scopes, version, denied, denied_at) VALUES(?, ?, ?, ?, 0, NULL)
       ON CONFLICT(grant_id) DO UPDATE SET accounts = excluded.accounts, scopes = excluded.scopes, version = excluded.version
       WHERE grants.denied = 0 AND excluded.version >= grants.version`,
      grant.grantId, JSON.stringify(grant.accounts), JSON.stringify(scopes), grant.version
    );
    return { ok: true };
  }

  async denyGrant(principalId: string, grantId: string): Promise<{ ok: true }> {
    this.bind(principalId);
    if (!UUID_RE.test(grantId)) throw new PostunError('INVALID_INPUT');
    // Deny state is written first; downloads and calls observe it at their next check.
    this.run(
      `INSERT INTO grants(grant_id, accounts, scopes, version, denied, denied_at) VALUES(?, '[]', '[]', 0, 1, ?)
       ON CONFLICT(grant_id) DO UPDATE SET denied = 1, denied_at = COALESCE(grants.denied_at, excluded.denied_at)`,
      grantId, Date.now()
    );
    this.run('DELETE FROM transfers WHERE grant_id = ?', grantId);
    return { ok: true };
  }

  async setSuspended(principalId: string, suspended: boolean): Promise<{ ok: true }> {
    this.bind(principalId);
    this.setMeta('suspended', suspended ? '1' : '0');
    this.emitProjection();
    return { ok: true };
  }

  /**
   * Profile deletion (docs/03 section 3). The principal is marked deleted first: no MCP call, link, transfer or
   * grant can succeed from then on. Every Telegram session is logged out; an envelope whose logout fails is the only
   * handle to revoke a live authorisation, so it alone survives as revocation_pending and the alarm retries with
   * backoff until logout succeeds or REVOCATION_GIVE_UP_MS passes. Everything else is wiped immediately.
   */
  async deletePrincipal(principalId: string): Promise<{ ok: true; revocationPending: boolean }> {
    this.bindAllowDeleted(principalId);
    this.setMeta('deleted', '1'); // every new operation is refused from here on
    for (const rec of this.links.values()) rec.run?.cancel();
    this.links.clear();
    this.run('DELETE FROM transfers');
    const rows = this.q<AccountRow>('SELECT account_id, status, label, envelope, created_at, status_at FROM accounts WHERE envelope IS NOT NULL');
    // Not usable from this moment, and in-flight work cannot re-seal over it.
    for (const r of rows) this.markRevocationPending(r.account_id);
    await Promise.allSettled(
      rows.map(async (r) => {
        const unlock = await this.locks.acquire(r.account_id, 5000).catch(() => null);
        if (!unlock) return; // busy: stays pending, the alarm retries
        try {
          const cur = this.account(r.account_id);
          if (cur?.envelope) await this.tryLogout(r.account_id, cur.envelope);
        } finally {
          unlock();
        }
      })
    );
    const pending = this.hasPendingEnvelopes();
    if (pending) {
      this.wipeExceptEnvelopes();
      this.ensureAlarm(ALARM_PERIOD_MS);
    } else {
      await this.finalizeDeletion();
    }
    this.emitProjection();
    return { ok: true, revocationPending: pending };
  }

  private hasPendingEnvelopes(): boolean {
    return (this.q<{ n: number }>('SELECT COUNT(*) AS n FROM accounts WHERE envelope IS NOT NULL')[0]?.n ?? 0) > 0;
  }

  /** Drops all user data except the envelopes that still need a Telegram logout (and the deleted tombstone). */
  private wipeExceptEnvelopes(): void {
    this.ctx.storage.transactionSync(() => {
      this.run('DELETE FROM grants');
      this.run('DELETE FROM usage');
      this.run('DELETE FROM usage_day');
      this.run('DELETE FROM idem');
      this.run('DELETE FROM transfers');
      this.run('DELETE FROM pacing');
      this.run('DELETE FROM account_events');
      this.run('DELETE FROM accounts WHERE envelope IS NULL');
      this.run("UPDATE accounts SET label = '' WHERE envelope IS NOT NULL");
      this.run("DELETE FROM meta WHERE k NOT IN ('principal', 'deleted', 'revision', 'revoke_attempts')");
    });
  }

  /** Full wipe leaving a tombstone without user data: keeps the object bound to this principal and refusing work. */
  private async finalizeDeletion(): Promise<void> {
    const principal = this.principal;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.alarmAt = null;
    this.schemaReady = false;
    this.migrate();
    if (principal) this.setMeta('principal', principal);
    this.setMeta('deleted', '1');
  }

  async getUsage(principalId: string): Promise<UsageView> {
    this.bind(principalId);
    const cfg = loadConfig(this.env);
    const month = utcMonth();
    const day = utcDay();
    const u = this.usageRow(month);
    return {
      month, successCount: u.success_count, outBytes: u.out_bytes, monthlySuccessLimit: cfg.quota.monthlySuccessLimit,
      day, daySuccessCount: this.dayCount(day), dailySuccessLimit: cfg.quota.dailySuccessLimit
    };
  }

  // ------------------------------------------------------------------ health check

  /**
   * One cheap authenticated request per usable account per period ("who am I": no chat content is read), so a session
   * Telegram has ended is marked ended, and journaled with its reason, before an AI call stumbles on it. Runs under the
   * account lock like every other use of the session, so it can never overlap a call; an account in a Telegram cooldown
   * is skipped. Any failure other than "session ended" / "key duplicated" is ignored: the next period tries again.
   */
  private async healthChecks(keys: Keys, now: number): Promise<void> {
    this.principal ??= this.getMeta('principal');
    if (this.principal === null) return;
    const rows = this.q<AccountRow>(
      "SELECT account_id, status, label, envelope, created_at, status_at, ended_at FROM accounts WHERE status = 'active' AND ended_at IS NULL AND envelope IS NOT NULL ORDER BY created_at"
    );
    for (const r of rows) {
      const last = Number(this.getMeta(`probe:${r.account_id}`) ?? '0');
      if (Number.isFinite(last) && now - last < HEALTH_CHECK_PERIOD_MS) continue;
      const cooling = (this.q<{ cooldown_until: number }>('SELECT cooldown_until FROM pacing WHERE account_id = ?', r.account_id)[0]?.cooldown_until ?? 0) > now;
      if (cooling) continue;
      const unlock = await this.locks.acquire(r.account_id, 5000).catch(() => null);
      if (!unlock) continue; // busy with a real call: that call finds out by itself
      try {
        this.setMeta(`probe:${r.account_id}`, String(now));
        let seen = null as SeenAs | null; // assigned in the callback; the cast keeps TS from narrowing it to null
        await this.withSession(r.account_id, keys, 'health_check', async (session) => {
          try {
            await session.ping();
          } catch (e) {
            throw mapTelegramError(e);
          }
          // Same connection, after the key proved valid; a failure here is diagnostics only and never ends the session.
          seen = await session.seenAs().catch(() => null);
        });
        if (seen) await this.noteEgress(r.account_id, seen);
      } catch {
        // noteEnded has already marked and journaled an ended or duplicated session; anything else is transient
      } finally {
        unlock();
      }
    }
  }

  // ------------------------------------------------------------------ retention

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    const now = Date.now();
    this.run('DELETE FROM idem WHERE expires_at <= ?', now);
    this.run('DELETE FROM transfers WHERE expires_at <= ?', now);
    this.run('DELETE FROM pacing WHERE cooldown_until <= ? AND updated_at <= ?', now, now - COOLDOWN_STALE_MS);
    this.run('DELETE FROM account_events WHERE at < ?', now - EVENT_RETENTION_MS);
    this.run("DELETE FROM accounts WHERE status = 'pending' AND envelope IS NULL AND created_at <= ?", now - PENDING_TTL_MS);
    const keep = retainedMonths(new Date(now));
    this.run(`DELETE FROM usage WHERE month NOT IN (${keep.map(() => '?').join(',')})`, ...keep);
    const keepDays = retainedDays(new Date(now));
    this.run(`DELETE FROM usage_day WHERE day NOT IN (${keepDays.map(() => '?').join(',')})`, ...keepDays);
    for (const [id, rec] of this.links) {
      if (rec.state.state === 'failed') this.links.delete(id);
    }
    // KEK rotation sweep: move envelopes still under an older (configured) KEK to the current one.
    const keys = await loadKeys(this.env).catch(() => null);
    if (keys) {
      for (const r of this.q<AccountRow>('SELECT account_id, status, label, envelope, created_at, status_at FROM accounts WHERE envelope IS NOT NULL')) {
        let kv: string;
        try {
          kv = (JSON.parse(r.envelope as string) as SessionEnvelope).kv;
        } catch {
          continue;
        }
        if (kv === keys.kekVersion || !keys.keks.has(kv)) continue;
        const unlock = await this.locks.acquire(r.account_id, 5000).catch(() => null);
        if (!unlock) continue;
        try {
          const cur = this.account(r.account_id);
          if (cur?.envelope) await this.rewrapIfStale(r.account_id, cur.envelope, keys);
        } finally {
          unlock();
        }
      }
    }
    for (const r of this.q<AccountRow>("SELECT account_id, status, label, envelope, created_at, status_at FROM accounts WHERE status = 'revocation_pending'")) {
      if (!r.envelope) continue;
      const unlock = await this.locks.acquire(r.account_id, 5000).catch(() => null);
      if (!unlock) continue;
      try {
        const cur = this.account(r.account_id);
        if (!cur?.envelope) continue;
        const ok = await this.tryLogout(r.account_id, cur.envelope);
        if (!ok && r.status_at + REVOCATION_GIVE_UP_MS <= now) {
          this.run("UPDATE accounts SET envelope = NULL, status = 'disconnected', status_at = ? WHERE account_id = ?", now, r.account_id);
          this.purgeEvents(r.account_id);
        }
      } finally {
        unlock();
      }
    }
    const deleted = this.getMeta('deleted') === '1';
    if (deleted && !this.hasPendingEnvelopes()) {
      await this.finalizeDeletion();
      return;
    }
    if (!deleted && keys && this.getMeta('suspended') !== '1') await this.healthChecks(keys, now);
    const revoking = (this.q<{ n: number }>("SELECT COUNT(*) AS n FROM accounts WHERE status = 'revocation_pending'")[0]?.n ?? 0) > 0;
    if (revoking) {
      // Exponential backoff between logout retries, capped.
      const attempts = Math.min(Number(this.getMeta('revoke_attempts') ?? '0') + 1, 16);
      this.setMeta('revoke_attempts', String(attempts));
      this.ensureAlarm(Math.min(ALARM_PERIOD_MS * 2 ** (attempts - 1), MAX_REVOKE_BACKOFF_MS));
      return;
    }
    if (this.getMeta('revoke_attempts') !== null) this.run("DELETE FROM meta WHERE k = 'revoke_attempts'");
    const open =
      (this.q<{ n: number }>(
        "SELECT (SELECT COUNT(*) FROM idem) + (SELECT COUNT(*) FROM transfers) + (SELECT COUNT(*) FROM accounts WHERE status = 'pending') AS n"
      )[0]?.n ?? 0) > 0;
    if (open) this.ensureAlarm();
    else if (!deleted && this.hasPendingEnvelopes()) this.ensureAlarm(SWEEP_PERIOD_MS);
  }
}
