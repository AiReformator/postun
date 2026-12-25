import { z } from 'zod';
import { SESSION_ERROR_CODES, type SessionErrorCode } from './errors';
import { SCOPES } from './scopes';

export const GrantPropsSchema = z.object({
  principalId: z.uuid(),
  grantId: z.uuid(),
  accounts: z.array(z.uuid()).max(10),
  scopes: z.array(z.enum(SCOPES)),
  grantVersion: z.number().int().nonnegative()
});
/** Props stored by the OAuth library with each grant: opaque references only, never MTProto sessions. */
export type GrantProps = z.infer<typeof GrantPropsSchema>;

/** 'ended': Telegram ended the session; the account keeps its id and grants and can be reconnected with a new QR login. */
export const AccountStatusSchema = z.enum(['pending', 'active', 'ended', 'revocation_pending', 'disconnected']);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

export interface LinkedAccountView {
  accountId: string;
  status: AccountStatus;
  label: string; // user-chosen or masked label; never the phone number
  createdAt: string;
  /** Only for status 'ended': when Telegram ended the session and, if known, the closed-vocabulary reason. */
  endedAt?: string;
  endedCode?: SessionErrorCode;
}

/**
 * Connection journal (docs/03 section 4). Technical events about one account's Telegram session, from a closed
 * vocabulary. Never message text, peers, search queries, file names, Telegram free text or identifiers of other people.
 */
/**
 * `egress_changed` is operator-only (never in the owner's journal): the periodic health check saw Telegram report this
 * session from a different network address than last time (docs/09). `proxy_fallback` is operator-only too: the configured
 * MTProxy did not work and the session went direct; `source` then holds the reason (proxy_config, proxy_connect,
 * proxy_no_answer).
 */
export const SESSION_EVENT_KINDS = ['linked', 'session_ended', 'key_duplicate', 'relinked', 'relink_refused', 'egress_changed', 'proxy_fallback'] as const;
export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

/** What triggered the event: an AI tool call (by tool name), the periodic health check, or the link flow. */
export type SessionEventSource = 'health_check' | 'link' | 'relink' | (string & {});

/**
 * The operator's copy of a connection-journal event (docs/09). What the service team reads to find out why sessions end
 * and to tune the service: the same closed vocabulary as the journal plus three numbers that explain it. Opaque refs
 * only (the same principalRef as the admin projection, the Postun account id); never message text, chats, queries,
 * file names or Telegram free text.
 */
export const SESSION_EVENT_RETENTION_DAYS = 180;
export const OperatorSessionEventSchema = z.strictObject({
  principalRef: z.string().min(16).max(64),
  accountRef: z.uuid(),
  event: z.enum(SESSION_EVENT_KINDS),
  code: z.enum(SESSION_ERROR_CODES).nullable(),
  source: z.string().regex(/^[a-z_]{2,40}$/).nullable(),
  /** Epoch ms of the event. */
  at: z.number().int().positive(),
  /** Seconds since the session was linked or relinked: how long this Telegram key lived. */
  ageSeconds: z.number().int().min(0).nullable(),
  /** Seconds since this account's session last worked, before the event: the key died within this window. */
  idleSeconds: z.number().int().min(0).nullable(),
  /** Telegram connections opened for this account since it was linked or relinked: how much connection churn the key saw. */
  opens: z.number().int().min(0),
  /**
   * The country Telegram last reported for this session's own connection (account.getAuthorizations, `current`), as
   * Telegram names it. This is where Postun's servers connect from, not where the owner is. Null until first seen.
   */
  country: z.string().regex(/^[\p{L} .'(),-]{2,56}$/u).nullable(),
  /** How many times the health check saw that network address change since link or relink. The address itself is never stored. */
  ipChanges: z.number().int().min(0)
});
export type OperatorSessionEvent = z.infer<typeof OperatorSessionEventSchema>;

export interface AccountEventView {
  at: string; // ISO time
  event: SessionEventKind;
  code: SessionErrorCode | null;
  /** Tool name, 'health_check', 'link' or 'relink'. */
  source: SessionEventSource | null;
}

export interface UsageView {
  month: string;
  successCount: number;
  outBytes: number;
  monthlySuccessLimit: number;
  /** UTC day and its successful operations; dailySuccessLimit null = no daily limit. */
  day: string;
  daySuccessCount: number;
  dailySuccessLimit: number | null;
}

/** Fixed-schema aggregate projection sent to the Admin Worker (docs/02 §2). */
export const AdminProjectionSchema = z.object({
  principalRef: z.string().min(16).max(64), // HMAC/opaque, never a raw Telegram id
  revision: z.number().int().nonnegative(),
  linkedAccounts: z.number().int().min(0).max(100),
  status: z.enum(['active', 'suspended', 'deleted']),
  plan: z.literal('beta_free'),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  successCount: z.number().int().nonnegative(),
  outBytes: z.number().int().nonnegative()
});
export type AdminProjection = z.infer<typeof AdminProjectionSchema>;
