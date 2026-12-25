/**
 * Optional MTProxy route to Telegram (docs/02 §6c). The obfuscation and Fake TLS code is mtcute's own
 * (BaseMtProxyTransport); this file only adds the TCP connection of the Workers runtime and the link parser.
 * The proxy link is a secret (MTPROXY_URL): never log it, never put it into an error.
 */
import { connect as connectSocket } from 'cloudflare:sockets';
import { ConnectionClosedError, type ITcpConnection, type TcpEndpoint } from '@fuman/net';
import { BaseMtProxyTransport, type ITelegramConnection } from '@mtcute/core';
import type { BasicDcOption } from '@mtcute/core/utils.js';
import type { ProxyFailure } from './adapter';

/** TCP connect plus the Fake TLS handshake. */
export const PROXY_CONNECT_TIMEOUT_MS = 5_000;
/** From the handshake to Telegram's first answer: a proxy may accept us and still have no way to Telegram. */
export const PROXY_ANSWER_TIMEOUT_MS = 8_000;
/** After a failure this isolate goes direct for a while instead of making every call wait for the proxy. */
export const PROXY_RETRY_AFTER_MS = 10 * 60_000;

/** The proxy did not work. Carries only a closed-vocabulary reason, never the host, the secret or a network message. */
export class ProxyError extends Error {
  constructor(readonly reason: ProxyFailure) {
    super('Telegram proxy unavailable');
    this.name = 'ProxyError';
  }
}

export interface ProxyEndpoint {
  host: string;
  port: number;
  secret: string;
}

/** Accepts `tg://proxy?...` and `https://t.me/proxy?...`; null for anything else (also for WEB proxy links). */
export function parseProxyUrl(raw: string): ProxyEndpoint | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const isTg = u.protocol === 'tg:' && (u.host === 'proxy' || u.pathname.replace(/^\/+/, '') === 'proxy');
  const isWeb = u.protocol === 'https:' && (u.host === 't.me' || u.host === 'telegram.me') && u.pathname === '/proxy';
  if (!isTg && !isWeb) return null;
  const host = u.searchParams.get('server') ?? '';
  const port = Number(u.searchParams.get('port'));
  // A literal '+' of base64 arrives as a space.
  const secret = (u.searchParams.get('secret') ?? '').replace(/ /g, '+');
  if (!/^[a-z0-9.:-]{1,253}$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!/^[a-z0-9+/_=-]{16,512}$/i.test(secret)) return null;
  return { host, port, secret };
}

/** The part of a Workers `Socket` used here. */
export interface RawSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  close(): Promise<void>;
}
export type Dial = (endpoint: TcpEndpoint) => RawSocket;

const dialWorkers: Dial = (e) => connectSocket({ hostname: e.address, port: e.port }, { secureTransport: 'off', allowHalfOpen: false }) as unknown as RawSocket;

/** Workers TCP socket as a @fuman/net connection. Pull based, so a slow reader slows the sender down. */
export class WorkersTcpConnection implements ITcpConnection {
  readonly localAddress = null;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private rest: Uint8Array | null = null;
  private closed = false;

  constructor(private readonly socket: RawSocket, readonly remoteAddress: TcpEndpoint) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    // Their failures surface through read() and write(); without this they would be unhandled rejections.
    this.reader.closed.catch(() => undefined);
    this.writer.closed.catch(() => undefined);
  }

  async read(into: Uint8Array): Promise<number> {
    while (!this.rest) {
      if (this.closed) throw new ConnectionClosedError();
      let r: ReadableStreamReadResult<Uint8Array>;
      try {
        r = await this.reader.read();
      } catch {
        throw new ConnectionClosedError();
      }
      if (r.done) throw new ConnectionClosedError();
      if (r.value.length > 0) this.rest = r.value;
    }
    const n = Math.min(this.rest.length, into.length);
    into.set(this.rest.subarray(0, n));
    this.rest = n < this.rest.length ? this.rest.subarray(n) : null;
    return n;
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.closed) throw new ConnectionClosedError();
    if (bytes.length === 0) return;
    try {
      // Copied: the runtime may take over the buffer, and mtcute reuses its own.
      await this.writer.write(bytes.slice());
    } catch {
      throw new ConnectionClosedError();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rest = null;
    void this.socket.close().catch(() => undefined);
  }

  // The Workers runtime exposes neither option.
  setNoDelay(): void {}
  setKeepAlive(): void {}
}

export class WorkersMtProxyTransport extends BaseMtProxyTransport {
  private ready: ITelegramConnection | null = null;
  /** TCP connections whose handshake is still running, by the signal of that attempt. */
  private readonly opening = new WeakMap<AbortSignal, ITcpConnection>();

  constructor(endpoint: ProxyEndpoint, private readonly dial: Dial = dialWorkers) {
    super(endpoint);
  }

  async _connectTcp(endpoint: TcpEndpoint, abortSignal: AbortSignal): Promise<ITcpConnection> {
    abortSignal.throwIfAborted();
    const socket = this.dial(endpoint);
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new ConnectionClosedError());
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([socket.opened, aborted]);
    } catch (e) {
      void socket.close().catch(() => undefined);
      throw e;
    } finally {
      abortSignal.removeEventListener('abort', onAbort);
    }
    const conn = new WorkersTcpConnection(socket, endpoint);
    this.opening.set(abortSignal, conn);
    return conn;
  }

  /** mtcute closes the socket when the handshake is aborted, but not when it fails: a leaked socket would stay open. */
  private async open(dc: BasicDcOption | undefined, abortSignal: AbortSignal): Promise<ITelegramConnection> {
    const attempt = AbortSignal.any([abortSignal]);
    try {
      return await super.connect(dc as BasicDcOption, attempt);
    } catch (e) {
      void this.opening.get(attempt)?.close();
      throw e;
    }
  }

  /**
   * Connects once before a client exists and keeps the connection for the client's first connect(): it tells whether the
   * proxy is there without a second connection. The data centre is chosen later, by the packet codec.
   */
  async prepare(timeoutMs = PROXY_CONNECT_TIMEOUT_MS): Promise<void> {
    try {
      this.ready = await this.open(undefined, AbortSignal.timeout(timeoutMs));
    } catch {
      throw new ProxyError('proxy_connect');
    }
  }

  override async connect(dc: BasicDcOption, abortSignal: AbortSignal): Promise<ITelegramConnection> {
    const ready = this.ready;
    if (ready) {
      this.ready = null;
      return ready;
    }
    return this.open(dc, abortSignal);
  }

  /** Drops a prepared connection that no client took. */
  dispose(): void {
    void this.ready?.close();
    this.ready = null;
  }
}
