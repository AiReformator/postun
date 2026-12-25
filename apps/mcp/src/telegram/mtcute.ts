/**
 * Real MTProto adapter built on mtcute. A client is created for each operation from the
 * decrypted session, connected, used and destroyed: no persistent outgoing socket.
 * Never log SDK errors, message text, QR URLs or session strings.
 */
import { Long, tl } from '@mtcute/core';
import type { Dialog, Document, Message, Peer, Photo, TelegramTransport } from '@mtcute/core';
import { LogManager } from '@mtcute/core/utils.js';
import { MemoryStorage, networkMiddlewares, TelegramClient, WebCryptoProvider, WebPlatform, WebSocketTransport } from '@mtcute/web';
import { PostunError } from '@postun/contracts';
// Workers forbid compiling WASM from bytes at runtime; a statically imported module is allowed.
import wasmModule from '../../../../node_modules/@mtcute/wasm/mtcute.wasm';
import type {
  ChannelDto, DialogDto, LinkHooks, LinkResult, LinkRun, MediaInfoDto, MediaStream, MessageDto, Page, ProxyFailure, SeenAs, TelegramAdapter, TelegramSession
} from './adapter';
import { isPeerRef } from './adapter';
import { encodeDialogOffset, encodeSearchOffset, parseDialogOffset, parseSearchOffset } from './cursors';
import { mapTelegramError } from './errors';
import { parseProxyUrl, PROXY_ANSWER_TIMEOUT_MS, PROXY_RETRY_AFTER_MS, ProxyError, WorkersMtProxyTransport, type Dial } from './proxy';

const ALIGN = 4096;

/**
 * `link`: the QR-login client keeps MTProto updates flowing (but without the high-level UpdatesManager), because
 * signInQr detects the scan through `updateLoginToken`; with `disableUpdates: true` the scan is only noticed when
 * the ~30 s login token is re-exported. Data sessions keep updates disabled.
 */
/**
 * Flood handling of the data client. mtcute's default would sleep up to 10 s and retry up to 5 times, hiding
 * FLOOD_WAIT from Postun and hammering Telegram. Here only short waits are slept through and at most once; anything
 * longer surfaces as RATE_LIMITED, which the Durable Object stores as a per-account cooldown.
 */
export interface FloodOptions {
  /** Longest FLOOD_WAIT slept through inside a call, in seconds. */
  autoSleepSeconds: number;
  /** Retries after such a short wait. */
  maxRetries: number;
}

export const FLOOD_DEFAULTS: Readonly<FloodOptions> = { autoSleepSeconds: 8, maxRetries: 1 };

function boundedInt(raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return def;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : def;
}

/** Initial tunable guesses; invalid values fall back to the defaults. */
export function floodOptionsFromEnv(env: { FLOOD_AUTO_SLEEP_SECONDS?: string; FLOOD_AUTO_RETRIES?: string }): FloodOptions {
  return {
    autoSleepSeconds: boundedInt(env.FLOOD_AUTO_SLEEP_SECONDS, FLOOD_DEFAULTS.autoSleepSeconds, 0, 60),
    maxRetries: boundedInt(env.FLOOD_AUTO_RETRIES, FLOOD_DEFAULTS.maxRetries, 0, 5)
  };
}

export function floodMiddlewares(f: FloodOptions): ReturnType<typeof networkMiddlewares.basic> {
  return networkMiddlewares.basic({
    floodWaiter: { maxWait: f.autoSleepSeconds * 1000, maxRetries: f.maxRetries, store: false, onBeforeWait: () => undefined }
  });
}

/** The optional proxy route. `url` is a secret. */
export interface ProxyOptions {
  url: string;
  /** Go direct when the proxy does not work; false: fail the call instead. */
  fallback: boolean;
  /** Tests only. */
  dial?: Dial;
}

export function proxyOptionsFromEnv(env: { MTPROXY_URL?: string; MTPROXY_FALLBACK?: string }): ProxyOptions | null {
  const url = env.MTPROXY_URL?.trim();
  return url ? { url, fallback: env.MTPROXY_FALLBACK?.trim() !== 'off' } : null;
}

/** Per isolate: until when the proxy is considered down. Exported for tests. */
export const proxyBreaker = { downUntil: 0 };

function makeClient(apiId: number, apiHash: string, link: boolean, flood: FloodOptions, transport: TelegramTransport): TelegramClient {
  return new TelegramClient({
    network: { middlewares: floodMiddlewares(flood) },
    apiId,
    apiHash,
    storage: new MemoryStorage(),
    crypto: new WebCryptoProvider({ wasmInput: wasmModule }),
    transport,
    logLevel: 0,
    ...(link ? { disableUpdates: false, updates: false as const } : { disableUpdates: true })
  });
}

// ---- peer references: "<u|g|c>:<id>:<accessHash>" so a fresh in-memory storage can address the peer ----

function encodePeer(p: tl.TypeInputPeer): string | null {
  switch (p._) {
    case 'inputPeerUser':
      return `u:${p.userId}:${p.accessHash.toString()}`;
    case 'inputPeerChat':
      return `g:${p.chatId}:0`;
    case 'inputPeerChannel':
      return `c:${p.channelId}:${p.accessHash.toString()}`;
    default:
      return null;
  }
}

function decodePeer(ref: string): tl.TypeInputPeer {
  if (!isPeerRef(ref)) throw new PostunError('INVALID_INPUT');
  const [k, id, hash] = ref.split(':') as [string, string, string];
  const n = Number(id);
  if (!Number.isSafeInteger(n)) throw new PostunError('INVALID_INPUT');
  if (k === 'u') return { _: 'inputPeerUser', userId: n, accessHash: Long.fromString(hash) };
  if (k === 'g') return { _: 'inputPeerChat', chatId: n };
  return { _: 'inputPeerChannel', channelId: n, accessHash: Long.fromString(hash) };
}

function peerOf(p: Peer): { id: string; kind: DialogDto['kind'] } | null {
  const id = encodePeer(p.inputPeer);
  if (!id) return null;
  if (p.type === 'user') return { id, kind: 'user' };
  return { id, kind: p.chatType === 'channel' ? 'channel' : 'group' };
}

function mapMedia(m: Message): MediaInfoDto | null {
  const media = m.media;
  if (!media) return null;
  switch (media.type) {
    case 'photo':
      return { kind: 'photo', fileName: null, mimeType: 'image/jpeg', size: media.fileSize ?? null };
    case 'document':
    case 'video':
    case 'audio':
    case 'voice':
      return { kind: media.type, fileName: media.fileName, mimeType: media.mimeType, size: media.fileSize ?? null };
    default:
      return { kind: 'other', fileName: null, mimeType: null, size: null };
  }
}

function mapMessage(m: Message, fallbackPeer: string | null): MessageDto {
  const sender = ((): Peer | null => {
    try {
      return m.sender;
    } catch {
      return null;
    }
  })();
  let peerId = fallbackPeer;
  if (!peerId) {
    try {
      peerId = encodePeer(m.chat.inputPeer);
    } catch {
      peerId = null;
    }
  }
  return {
    id: m.id,
    peerId: peerId ?? '',
    date: m.date.toISOString(),
    senderId: sender ? String(sender.id) : null,
    senderName: sender ? sender.displayName : null,
    text: m.text.slice(0, 4096),
    replyToId: m.replyToMessage?.id ?? null,
    media: mapMedia(m)
  };
}

function boundedNumber(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new PostunError('INVALID_CURSOR');
  return n;
}

/** Exported for tests. */
export class MtcuteSession implements TelegramSession {
  constructor(private readonly tg: TelegramClient, private readonly initial: string, readonly proxyFailure?: ProxyFailure) {}

  async listDialogs(limit: number, offset: string | null, archived = false): Promise<Page<DialogDto>> {
    // Telegram keeps archived chats in a separate folder (folder 1); mtcute's default 'exclude' reads only folder 0.
    const folder = archived ? ('only' as const) : ('exclude' as const);
    const o = parseDialogOffset(offset);
    const items: DialogDto[] = [];
    const push = (d: Dialog) => {
      const p = peerOf(d.peer);
      if (!p) return;
      items.push({
        peerId: p.id,
        kind: p.kind,
        title: d.peer.displayName,
        username: d.peer.username,
        unread: d.unreadCount,
        lastMessageDate: d.lastMessage ? d.lastMessage.date.toISOString() : null
      });
    };
    // Pinned dialogs come ahead of date order and only with an empty offset, so a date anchor taken from a pinned
    // dialog would skip chats. The first page therefore returns the whole pinned block (one extra RPC, first page only),
    // and every page of the date-ordered list excludes pinned dialogs.
    if (!o) for await (const d of this.tg.iterDialogs({ pinned: 'only', archived: folder })) push(d);
    // One messages.getDialogs RPC per page (chunkSize = limit), anchored at Telegram's own offset: no re-iteration.
    const page: Dialog[] = [];
    for await (const d of this.tg.iterDialogs({
      limit,
      chunkSize: limit,
      pinned: 'exclude',
      archived: folder,
      // mtcute treats a numeric offsetDate as milliseconds (normalizeDate divides by 1000); pass a Date so the
      // Telegram offset is the dialog's real unix time, not a 1970 date that returns an empty page.
      ...(o ? { offsetDate: new Date(o.date * 1000), offsetId: o.id, offsetPeer: decodePeer(o.peer) } : {})
    })) {
      page.push(d);
      push(d);
    }
    if (page.length < limit) return { items, next: null };
    // Anchor on the last dialog that has a date and an encodable peer (Saved Messages and similar cannot be
    // encoded). Walking back may repeat a few dialogs on the next page, but never skips any.
    for (let i = page.length - 1; i >= 0; i--) {
      const d = page[i] as Dialog;
      const peer = encodePeer(d.peer.inputPeer);
      const date = d.lastMessage ? d.lastMessage.raw.date : 0;
      if (peer && date > 0) return { items, next: encodeDialogOffset({ date, id: d.raw.topMessage, peer }) };
    }
    return { items, next: null };
  }

  async getHistory(q: { peerId: string; limit: number; offset: string | null; fromDate: number | null; toDate: number | null }): Promise<Page<MessageDto>> {
    const before = boundedNumber(q.offset);
    const res = await this.tg.getHistory(decodePeer(q.peerId), {
      limit: q.limit,
      offset: before !== null ? { id: before, date: 0 } : q.toDate !== null ? { id: 0, date: q.toDate } : undefined
    });
    const items: MessageDto[] = [];
    let cut = false;
    for (const m of res) {
      if (q.fromDate !== null && m.date.getTime() / 1000 < q.fromDate) {
        cut = true;
        break;
      }
      if (q.toDate !== null && m.date.getTime() / 1000 > q.toDate) continue;
      items.push(mapMessage(m, q.peerId));
    }
    const last = items[items.length - 1];
    return { items, next: !cut && last && res.length >= q.limit ? String(last.id) : null };
  }

  async searchMessages(q: { peerId: string | null; query: string; limit: number; offset: string | null }): Promise<Page<MessageDto>> {
    if (q.peerId) {
      const pos = boundedNumber(q.offset);
      const res = await this.tg.searchMessages({ chatId: decodePeer(q.peerId), query: q.query, limit: q.limit, offset: pos ?? undefined });
      const items = [...res].map((m) => mapMessage(m, q.peerId));
      const last = items[items.length - 1];
      return { items, next: last && res.length >= q.limit ? String(last.id) : null };
    }
    // Global search: one messages.searchGlobal RPC per page with Telegram's own offset (rate, peer, id).
    const o = parseSearchOffset(q.offset);
    const res = await this.tg.searchGlobal({
      query: q.query,
      limit: q.limit,
      ...(o ? { offset: { rate: o.rate, id: o.id, peer: decodePeer(o.peer) } } : {})
    });
    const items = [...res].map((m) => mapMessage(m, null));
    const next = res.next;
    const nextPeer = next ? encodePeer(next.peer) : null;
    if (items.length < q.limit || !next || !nextPeer) return { items, next: null };
    return { items, next: encodeSearchOffset({ rate: next.rate, id: next.id, peer: nextPeer }) };
  }

  async searchChannels(q: { query: string; limit: number }): Promise<ChannelDto[]> {
    const res = await this.tg.call({ _: 'contacts.search', q: q.query, limit: q.limit });
    const out: ChannelDto[] = [];
    for (const c of res.chats) {
      if (c._ !== 'channel' || !c.broadcast || !c.username || !c.accessHash) continue;
      out.push({ peerId: `c:${c.id}:${c.accessHash.toString()}`, title: c.title, username: c.username });
      if (out.length >= q.limit) break;
    }
    return out;
  }

  async getChannelPosts(q: { peerId: string; limit: number; offset: string | null }): Promise<Page<MessageDto>> {
    // Defence in depth: the resolved chat must be a broadcast channel, not a megagroup / supergroup / gigagroup.
    const chat = await this.tg.getChat(decodePeer(q.peerId));
    if (chat.chatType !== 'channel') throw new PostunError('FORBIDDEN');
    return this.getHistory({ ...q, fromDate: null, toDate: null });
  }

  private async media(peerId: string, messageId: number): Promise<Message | null> {
    const [m] = await this.tg.getMessages(decodePeer(peerId), [messageId]);
    return m ?? null;
  }

  async getMediaInfo(peerId: string, messageId: number): Promise<MediaInfoDto | null> {
    const m = await this.media(peerId, messageId);
    return m ? mapMedia(m) : null;
  }

  async openMediaStream(peerId: string, messageId: number, range: { start: number; end: number }): Promise<MediaStream> {
    const m = await this.media(peerId, messageId);
    const media = m?.media;
    const downloadable = ['photo', 'document', 'video', 'audio', 'voice', 'sticker'];
    if (!media || !downloadable.includes(media.type)) throw new PostunError('NOT_FOUND');
    const info = mapMedia(m);
    if (!info || info.size === null || range.end >= info.size) throw new PostunError('NOT_FOUND');
    const alignedStart = range.start - (range.start % ALIGN);
    let skip = range.start - alignedStart;
    let remaining = range.end - range.start + 1;
    const upstream = this.tg.downloadAsStream(media as Photo | Document, {
      fileSize: info.size,
      offset: alignedStart,
      limit: range.end - alignedStart + 1,
      highWaterMark: 1024 * 1024
    });
    const reader = upstream.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (remaining > 0) {
            const { done, value } = await reader.read();
            if (done) throw new PostunError('UPSTREAM_UNAVAILABLE');
            let chunk = value;
            if (skip > 0) {
              const s = Math.min(skip, chunk.length);
              skip -= s;
              chunk = chunk.subarray(s);
              if (chunk.length === 0) continue;
            }
            if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
            remaining -= chunk.length;
            controller.enqueue(chunk);
            if (remaining === 0) {
              await reader.cancel().catch(() => undefined);
              controller.close();
            }
            return;
          }
        } catch (e) {
          controller.error(mapTelegramError(e));
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
      }
    });
    return {
      stream,
      size: info.size,
      mimeType: info.mimeType,
      fileName: info.fileName,
      cancel: async () => {
        await reader.cancel().catch(() => undefined);
      }
    };
  }

  async ping(): Promise<void> {
    await this.tg.getMe();
  }

  async seenAs(): Promise<SeenAs | null> {
    const r = await this.tg.call({ _: 'account.getAuthorizations' });
    const cur = r.authorizations.find((a) => a.current);
    return cur ? { ip: cur.ip, country: cur.country } : null;
  }

  async close(): Promise<string | null> {
    let updated: string | null = null;
    try {
      const now = await this.tg.exportSession();
      if (now !== this.initial) updated = now;
    } catch {
      updated = null;
    }
    await this.tg.destroy().catch(() => undefined);
    return updated;
  }
}

interface Opened {
  tg: TelegramClient;
  proxyFailure?: ProxyFailure;
}

export class MtcuteAdapter implements TelegramAdapter {
  constructor(
    private readonly apiId: number,
    private readonly apiHash: string,
    private readonly flood: FloodOptions = FLOOD_DEFAULTS,
    private readonly proxy: ProxyOptions | null = null
  ) {}

  /**
   * A connected client, through the proxy when one is configured and works, otherwise direct. The route is chosen once
   * per client and kept for all its connections: one Telegram key must not be used from two addresses at the same time
   * (AUTH_KEY_DUPLICATED). Only a proxy that does not work leads to the direct route; Telegram's own errors never do.
   */
  private async openClient(session: string | null, link = false): Promise<Opened> {
    let proxyFailure: ProxyFailure | undefined;
    if (this.proxy) {
      if (Date.now() >= proxyBreaker.downUntil) {
        try {
          return { tg: await this.viaProxy(this.proxy, session, link) };
        } catch (e) {
          if (!(e instanceof ProxyError)) throw e;
          proxyFailure = e.reason;
          proxyBreaker.downUntil = Date.now() + PROXY_RETRY_AFTER_MS;
        }
      }
      if (!this.proxy.fallback) throw new PostunError('UPSTREAM_UNAVAILABLE');
    }
    const tg = makeClient(this.apiId, this.apiHash, link, this.flood, new WebSocketTransport());
    try {
      if (session !== null) await tg.importSession(session, true);
      await tg.connect();
    } catch (e) {
      await tg.destroy().catch(() => undefined);
      throw e;
    }
    return proxyFailure ? { tg, proxyFailure } : { tg };
  }

  private async viaProxy(proxy: ProxyOptions, session: string | null, link: boolean): Promise<TelegramClient> {
    const endpoint = parseProxyUrl(proxy.url);
    if (!endpoint) throw new ProxyError('proxy_config');
    let transport: WorkersMtProxyTransport;
    try {
      transport = new WorkersMtProxyTransport(endpoint, proxy.dial); // throws on a secret mtcute does not support
      const crypto = new WebCryptoProvider({ wasmInput: wasmModule });
      await crypto.initialize();
      const log = new LogManager('postun', new WebPlatform());
      log.level = 0;
      transport.setup(crypto, log);
    } catch {
      throw new ProxyError('proxy_config');
    }
    await transport.prepare();
    const tg = makeClient(this.apiId, this.apiHash, link, this.flood, transport);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (session !== null) await tg.importSession(session, true);
      // A connected proxy may still have no way to Telegram: ask Telegram something that needs no authorisation. Any
      // answer, also an error from Telegram, proves the route; the operation itself then deals with such an error.
      const answered = tg.connect().then(() => tg.call({ _: 'help.getNearestDc' })).then(() => true, (e: unknown) => e instanceof tl.RpcError);
      const silent = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), PROXY_ANSWER_TIMEOUT_MS);
      });
      if (!(await Promise.race([answered, silent]))) throw new ProxyError('proxy_no_answer');
      return tg;
    } catch (e) {
      await tg.destroy().catch(() => undefined);
      throw e;
    } finally {
      clearTimeout(timer);
      transport.dispose();
    }
  }

  startQrLink(hooks: LinkHooks): LinkRun {
    const ac = new AbortController();
    const done = (async (): Promise<LinkResult> => {
      const { tg } = await this.openClient(null, true);
      try {
        const user = await tg.signInQr({
          onUrlUpdated: (url, expires) => hooks.onQr(url, expires),
          password: () => hooks.requestPassword(),
          invalidPasswordCallback: () => hooks.onPasswordInvalid(),
          abortSignal: ac.signal
        });
        if (!Number.isSafeInteger(user.id)) throw new PostunError('INTERNAL');
        return { telegramId: String(user.id), firstName: user.firstName, session: await tg.exportSession() };
      } finally {
        await tg.destroy().catch(() => undefined);
      }
    })();
    return { done, cancel: () => ac.abort() };
  }

  async open(session: string): Promise<TelegramSession> {
    try {
      const { tg, proxyFailure } = await this.openClient(session);
      return new MtcuteSession(tg, session, proxyFailure);
    } catch (e) {
      throw mapTelegramError(e);
    }
  }

  async logOut(session: string): Promise<void> {
    let tg: TelegramClient | undefined;
    try {
      ({ tg } = await this.openClient(session));
      await tg.logOut();
    } catch (e) {
      // An already dead authorisation is the outcome we want.
      if (mapTelegramError(e).code !== 'ACCOUNT_NOT_ACTIVE') throw mapTelegramError(e);
    } finally {
      await tg?.destroy().catch(() => undefined);
    }
  }
}
