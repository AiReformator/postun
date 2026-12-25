import { describe, expect, it, beforeEach } from 'vitest';
import { ConnectionClosedError } from '@fuman/net';
import { MtcuteAdapter, proxyBreaker, proxyOptionsFromEnv } from '../src/telegram/mtcute';
import { parseProxyUrl, ProxyError, WorkersMtProxyTransport, WorkersTcpConnection, type RawSocket } from '../src/telegram/proxy';

// Synthetic values only: a random-looking test secret, a reserved domain and a documentation address.
const RAW = '00112233445566778899aabbccddeeff';
const DOMAIN = [...new TextEncoder().encode('example.org')].map((b) => b.toString(16).padStart(2, '0')).join('');
const SECRET = `ee${RAW}${DOMAIN}`;
const LINK = `tg://proxy?server=192.0.2.10&port=8443&secret=${SECRET}`;
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const concat = (...a: Uint8Array[]) => Uint8Array.from(a.flatMap((x) => [...x]));

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data as BufferSource));
}

/** An in-memory peer: `onData` sees what the client writes and may answer. */
function fakeSocket(onData: (b: Uint8Array, reply: (r: Uint8Array) => void) => void | Promise<void>, opened: Promise<unknown> = Promise.resolve()) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const state = { closed: false, end: () => ctl.close(), push: (b: Uint8Array) => ctl.enqueue(b) };
  const socket: RawSocket = {
    readable: new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) }),
    writable: new WritableStream<Uint8Array>({ write: (b) => onData(b, (r) => ctl.enqueue(r)) }),
    opened,
    close: async () => {
      if (state.closed) return;
      state.closed = true;
      try { ctl.close(); } catch { /* already closed */ }
    }
  };
  return { socket, state };
}

/** Answers the Fake TLS hello as an MTProxy that knows `secret`; `split` sends the answer in small pieces. */
function fakeTlsServer(secret: Uint8Array, split = 1000) {
  const seen = { helloOk: false, after: [] as Uint8Array[] };
  const s = fakeSocket(async (data, reply) => {
    if (seen.helloOk) return void seen.after.push(data);
    const zeroed = data.slice();
    zeroed.fill(0, 11, 43);
    const mac = await hmac(secret, zeroed);
    seen.helloOk = mac.slice(0, 28).every((b, i) => b === data[11 + i]);
    const body = new Uint8Array(100).fill(7);
    const hello = concat(bytes('160303007a'), new Uint8Array(122));
    const res = concat(hello, bytes('140303000101'), bytes('170303'), Uint8Array.of(0, body.length), body);
    res.set(await hmac(secret, concat(data.slice(11, 43), res)), 11);
    for (let i = 0; i < res.length; i += split) reply(res.slice(i, i + split));
  });
  return { ...s, seen };
}

const cryptoStub = {
  randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  hmacSha256: (data: Uint8Array, key: Uint8Array) => hmac(key, data)
};
function transportTo(socket: RawSocket) {
  const ep = parseProxyUrl(LINK);
  if (!ep) throw new Error('link');
  const dials = { n: 0 };
  const t = new WorkersMtProxyTransport(ep, () => (dials.n++, socket));
  t.setup(cryptoStub as never, { create: () => ({ debug: () => undefined }) } as never);
  return { t, dials };
}

beforeEach(() => {
  proxyBreaker.downUntil = 0;
});

describe('proxy link', () => {
  it('accepts tg:// and t.me links', () => {
    const want = { host: '192.0.2.10', port: 8443, secret: SECRET };
    expect(parseProxyUrl(LINK)).toEqual(want);
    expect(parseProxyUrl(` ${LINK.replace('tg://proxy', 'https://t.me/proxy')}\n`)).toEqual(want);
  });
  it.each([
    '', 'nonsense', `tg://webproxy?server=a.example&secret=${SECRET}`, `https://example.org/proxy?server=a&port=1&secret=${SECRET}`,
    `tg://proxy?server=a.example&port=0&secret=${SECRET}`, `tg://proxy?server=a.example&port=70000&secret=${SECRET}`,
    'tg://proxy?server=a.example&port=443&secret=short', `tg://proxy?server=a%20b&port=443&secret=${SECRET}`
  ])('rejects %j', (v) => expect(parseProxyUrl(v)).toBeNull());
  it('is off without the secret; fallback is on unless switched off', () => {
    expect(proxyOptionsFromEnv({})).toBeNull();
    expect(proxyOptionsFromEnv({ MTPROXY_URL: ' ' })).toBeNull();
    expect(proxyOptionsFromEnv({ MTPROXY_URL: LINK })).toEqual({ url: LINK, fallback: true });
    expect(proxyOptionsFromEnv({ MTPROXY_URL: LINK, MTPROXY_FALLBACK: 'off' })?.fallback).toBe(false);
  });
});

describe('Workers TCP connection', () => {
  const ep = { address: '192.0.2.10', port: 8443 };
  it('keeps what does not fit and reports the end as a closed connection', async () => {
    const { socket, state } = fakeSocket(() => undefined);
    const c = new WorkersTcpConnection(socket, ep);
    state.push(Uint8Array.of(1, 2, 3));
    state.end();
    const buf = new Uint8Array(2);
    expect(await c.read(buf)).toBe(2);
    expect([...buf]).toEqual([1, 2]);
    expect(await c.read(buf)).toBe(1);
    expect(buf[0]).toBe(3);
    await expect(c.read(buf)).rejects.toBeInstanceOf(ConnectionClosedError);
  });
  it('close() ends a pending read and refuses writes', async () => {
    const { socket, state } = fakeSocket(() => undefined);
    const c = new WorkersTcpConnection(socket, ep);
    const pending = c.read(new Uint8Array(4));
    c.close();
    await expect(pending).rejects.toBeInstanceOf(ConnectionClosedError);
    await expect(c.write(Uint8Array.of(1))).rejects.toBeInstanceOf(ConnectionClosedError);
    expect(state.closed).toBe(true);
  });
});

describe('Fake TLS over the Workers connection', () => {
  it('completes the handshake, also from small pieces, and hands the same connection to the first connect()', async () => {
    const srv = fakeTlsServer(bytes(RAW), 3);
    const { t, dials } = transportTo(srv.socket);
    await t.prepare(2000);
    expect(srv.seen.helloOk).toBe(true);
    const conn = await t.connect({ id: 2 } as never, new AbortController().signal);
    expect(dials.n).toBe(1);
    await conn.write(Uint8Array.of(9));
    expect(srv.seen.after.at(-1)).toEqual(Uint8Array.of(9));
  });
  it('refuses a server that does not know the secret, and closes the socket', async () => {
    const srv = fakeTlsServer(bytes(RAW.replace('00', '01')));
    const { t } = transportTo(srv.socket);
    await expect(t.prepare(2000)).rejects.toMatchObject({ reason: 'proxy_connect' });
    expect(srv.state.closed).toBe(true);
  });
  it('gives up on a socket that never opens or never answers', async () => {
    for (const opened of [new Promise(() => undefined), Promise.resolve()]) {
      const { socket, state } = fakeSocket(() => undefined, opened);
      const { t } = transportTo(socket);
      const err = await t.prepare(50).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProxyError);
      expect(String(err)).not.toContain('192.0.2.10');
      expect(state.closed).toBe(true);
    }
  });
});

describe('route choice', () => {
  const refuse = () => {
    const opened = Promise.reject(new Error('refused 192.0.2.10'));
    opened.catch(() => undefined);
    return fakeSocket(() => undefined, opened).socket;
  };
  // An invalid session string stops the direct route before any network traffic.
  it('a dead proxy trips the breaker, the call goes on directly, and the next call does not dial it again', async () => {
    let dials = 0;
    const a = new MtcuteAdapter(12345, '0'.repeat(32), undefined, { url: LINK, fallback: true, dial: () => (dials++, refuse()) });
    await expect(a.open('not-a-session')).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(dials).toBe(1);
    expect(proxyBreaker.downUntil).toBeGreaterThan(Date.now());
    await expect(a.open('not-a-session')).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(dials).toBe(1);
  });
  it('with fallback off the call fails as unavailable and never leaks the proxy', async () => {
    const a = new MtcuteAdapter(12345, '0'.repeat(32), undefined, { url: LINK, fallback: false, dial: refuse });
    const e = (await a.open('not-a-session').catch((x: unknown) => x)) as Error & { code: string };
    expect(e.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(JSON.stringify(e) + String(e)).not.toMatch(/192\.0\.2\.10|00112233/);
  });
  it('an error that is not the proxy\'s neither trips the breaker nor changes the route', async () => {
    const srv = fakeTlsServer(bytes(RAW));
    const a = new MtcuteAdapter(12345, '0'.repeat(32), undefined, { url: LINK, fallback: true, dial: () => srv.socket });
    await expect(a.open('not-a-session')).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(srv.seen.helloOk).toBe(true);
    expect(proxyBreaker.downUntil).toBe(0);
    expect(srv.state.closed).toBe(true); // the unused prepared connection is dropped
  });
});
