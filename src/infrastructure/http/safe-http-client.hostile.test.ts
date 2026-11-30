import net from 'node:net';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createSafeHttpClient, type HttpLimits } from './safe-http-client.js';
import { startServer, TEST_LIMITS, TEST_POLICY, type TestServer } from './test-support.js';

// Servers that behave badly on purpose. All of them listen on this machine only.

const servers: TestServer[] = [];
const rawServers: net.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  for (const raw of rawServers.splice(0)) raw.close();
});

const client = createSafeHttpClient({ policy: TEST_POLICY });
const get = (url: string, limits: Partial<HttpLimits> = {}) =>
  client.execute({ method: 'GET', url, headers: {}, body: null }, { ...TEST_LIMITS, ...limits });

async function rawServer(onConnection: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer(onConnection);
  rawServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

describe('request line and header injection through the URL', () => {
  it('cannot inject a header or a second request through the path', async () => {
    const seen: { url?: string | undefined; headers: Record<string, unknown> }[] = [];
    const server = await startServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      res.end('ok');
    });
    servers.push(server);

    for (const path of [
      '/a%0D%0AX-Injected:%20yes',
      '/a\r\nX-Injected: yes',
      '/a\nX-Injected: yes',
      '/a b\tc',
      '/?q=1%0D%0AX-Injected:%20yes',
    ]) {
      const result = await get(`http://127.0.0.1:${server.port}${path}`);
      expect(result.ok, path).toBe(true);
    }
    expect(server.requestCount()).toBe(5); // exactly one request each, never a smuggled second one
    for (const request of seen) {
      expect(request.headers['x-injected']).toBeUndefined();
      expect(request.url).not.toMatch(/[\r\n]/);
    }
  });
});

describe('servers that try to exhaust time or memory', () => {
  it('refuses a response whose headers are far too large', async () => {
    const port = await rawServer((socket) => {
      socket.on('error', () => undefined);
      socket.write(`HTTP/1.1 200 OK\r\nX-Big: ${'a'.repeat(200_000)}\r\n\r\nbody`);
      socket.end();
    });
    const result = await get(`http://127.0.0.1:${port}/`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_RESPONSE');
  });

  it('refuses a response with an enormous number of headers', async () => {
    const port = await rawServer((socket) => {
      socket.on('error', () => undefined);
      const headers = Array.from({ length: 20_000 }, (_, i) => `X-H${i}: v`).join('\r\n');
      socket.write(`HTTP/1.1 200 OK\r\n${headers}\r\n\r\nbody`);
      socket.end();
    });
    const result = await get(`http://127.0.0.1:${port}/`);
    expect(result.ok).toBe(false);
  });

  it('stops a server that drips its headers one byte at a time (slowloris)', async () => {
    let timer: NodeJS.Timeout | undefined;
    const port = await rawServer((socket) => {
      socket.on('error', () => undefined);
      const head = 'HTTP/1.1 200 OK\r\nX-Slow: ';
      let i = 0;
      timer = setInterval(() => {
        if (socket.destroyed) return clearInterval(timer);
        socket.write(head[i % head.length] as string);
        i += 1;
      }, 30);
      socket.on('close', () => clearInterval(timer));
    });
    const started = Date.now();
    const result = await get(`http://127.0.0.1:${port}/`, { timeoutMs: 400 });
    clearInterval(timer);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('stops waiting for a server that accepts the connection but never completes a TLS handshake', async () => {
    const port = await rawServer((socket) => {
      socket.on('error', () => undefined);
      // accept and say nothing at all
    });
    const started = Date.now();
    const result = await get(`https://127.0.0.1:${port}/`, { timeoutMs: 400 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('does not hold on to a redirect response that has an enormous body', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(302, { Location: '/done' });
      res.end(Buffer.alloc(20 * 1024 * 1024, 'x'));
    });
    servers.push(server);
    const result = await get(`http://127.0.0.1:${server.port}/`, { maxRedirects: 1 });
    // The redirect body is thrown away; the follow-up is the same server answering the redirect again.
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('REDIRECT_LIMIT');
  });
});

describe('every supported compression is bounded by the DECOMPRESSED size', () => {
  const bombs: [string, () => Buffer][] = [
    ['gzip', () => zlib.gzipSync(Buffer.alloc(60 * 1024 * 1024))],
    ['deflate', () => zlib.deflateSync(Buffer.alloc(60 * 1024 * 1024))],
    ['br', () => zlib.brotliCompressSync(Buffer.alloc(60 * 1024 * 1024))],
  ];

  it.each(bombs)('cuts a %s bomb at the limit', async (encoding, makeBomb) => {
    const bomb = makeBomb();
    expect(bomb.length).toBeLessThan(500_000); // tiny on the wire
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': encoding });
      res.end(bomb);
    });
    servers.push(server);
    const started = Date.now();
    const result = await get(`http://127.0.0.1:${server.port}/`, { maxResponseBytes: 512 * 1024 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.bodyTruncated).toBe(true);
    expect(result.response.body.length).toBe(512 * 1024);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('cuts a stack of two layers, and refuses three', async () => {
    const twice = zlib.gzipSync(zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024)));
    const stacked = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip, gzip' });
      res.end(twice);
    });
    servers.push(stacked);
    const cut = await get(`http://127.0.0.1:${stacked.port}/`, { maxResponseBytes: 256 * 1024 });
    expect(cut.ok && cut.response.bodyTruncated).toBe(true);

    const thrice = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip, gzip, gzip' });
      res.end('x');
    });
    servers.push(thrice);
    const refused = await get(`http://127.0.0.1:${thrice.port}/`);
    expect(!refused.ok && refused.error.code).toBe('UNSUPPORTED_ENCODING');
  });

  it('refuses a server that claims an encoding it does not use', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'br' });
      res.end('this is plain text, not brotli');
    });
    servers.push(server);
    const result = await get(`http://127.0.0.1:${server.port}/`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_RESPONSE');
  });
});
