import net from 'node:net';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSafeHttpClient,
  type HttpLimits,
  type HttpRequestInput,
  type ResolveFn,
} from './safe-http-client.js';
import {
  readRequestBody,
  startServer,
  TEST_LIMITS,
  TEST_POLICY,
  type TestServer,
} from './test-support.js';

const servers: TestServer[] = [];
async function serve(...args: Parameters<typeof startServer>): Promise<TestServer> {
  const server = await startServer(...args);
  servers.push(server);
  return server;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function runWith(client = createSafeHttpClient({ policy: TEST_POLICY })) {
  return (
    input: Partial<HttpRequestInput> & { url: string },
    limits: Partial<HttpLimits> = {},
    signal?: AbortSignal,
  ) =>
    client.execute(
      { method: 'GET', headers: {}, body: null, ...input },
      { ...TEST_LIMITS, ...limits },
      signal,
    );
}
const run = runWith();
const headerOf = (headers: { name: string; value: string }[], name: string) =>
  headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value);

describe('basic requests', () => {
  it('returns status, headers and body, and a sanitized final URL', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(201, { 'Content-Type': 'application/json', 'X-Custom': 'yes' });
      res.end('{"ok":true}');
    });
    const result = await run({ url: `http://127.0.0.1:${server.port}/items?api_key=SECRET#frag` });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.statusCode).toBe(201);
    expect(result.response.statusText).toBe('Created');
    expect(result.response.body.toString()).toBe('{"ok":true}');
    expect(headerOf(result.response.headers, 'x-custom')).toEqual(['yes']);
    expect(result.response.sizeBytes).toBe(11);
    expect(result.response.bodyTruncated).toBe(false);
    // The query string (it may hold a secret) is never part of what is reported back.
    expect(result.response.finalUrl).toBe(`http://127.0.0.1:${server.port}/items`);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('treats HTTP 4xx and 5xx as responses, not as transport errors', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('down');
    });
    const result = await run({ url: `http://127.0.0.1:${server.port}/` });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response.statusCode).toBe(503);
  });

  it('sends the method, headers and body, plus safe defaults', async () => {
    const server = await serve(async (req, res) => {
      const body = await readRequestBody(req);
      res.end(JSON.stringify({ method: req.method, headers: req.headers, body: body.toString() }));
    });
    const result = await run({
      method: 'POST',
      url: `http://127.0.0.1:${server.port}/submit`,
      headers: { 'Content-Type': 'application/json', 'X-Trace': 'abc' },
      body: Buffer.from('{"name":"Ada"}'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const echoed = JSON.parse(result.response.body.toString());
    expect(echoed.method).toBe('POST');
    expect(echoed.body).toBe('{"name":"Ada"}');
    expect(echoed.headers['x-trace']).toBe('abc');
    expect(echoed.headers['content-length']).toBe('14');
    expect(echoed.headers['connection']).toBe('close');
    expect(echoed.headers['accept-encoding']).toBe('gzip, deflate, br');
    expect(echoed.headers['user-agent']).toBe('DevAPI-Studio/1.0');
  });

  it('lets the caller override User-Agent and Accept but not the connection handling', async () => {
    const server = await serve((req, res) => res.end(JSON.stringify(req.headers)));
    const result = await run({
      url: `http://127.0.0.1:${server.port}/`,
      headers: { 'User-Agent': 'my-tool/2', Accept: 'text/plain', Connection: 'keep-alive' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const echoed = JSON.parse(result.response.body.toString());
    expect(echoed['user-agent']).toBe('my-tool/2');
    expect(echoed['accept']).toBe('text/plain');
    expect(echoed['connection']).toBe('close');
  });

  it('supports HEAD and 204 responses with no body', async () => {
    const server = await serve((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Length': '1234' });
        res.end();
      } else {
        res.writeHead(204);
        res.end();
      }
    });
    const head = await run({ method: 'HEAD', url: `http://127.0.0.1:${server.port}/` });
    const noContent = await run({ method: 'DELETE', url: `http://127.0.0.1:${server.port}/` });
    expect(head.ok && head.response.body.length).toBe(0);
    expect(noContent.ok && noContent.response.statusCode).toBe(204);
  });

  it('keeps repeated response headers separate and drops hop-by-hop headers', async () => {
    const server = await serve((_req, res) => {
      res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; Path=/']);
      res.end('x');
    });
    const result = await run({ url: `http://127.0.0.1:${server.port}/` });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(headerOf(result.response.headers, 'set-cookie')).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    expect(headerOf(result.response.headers, 'connection')).toEqual([]);
    expect(headerOf(result.response.headers, 'transfer-encoding')).toEqual([]);
  });
});

describe('connecting by host name', () => {
  it('keeps the original host name in the Host header and resolves exactly once', async () => {
    const server = await serve((req, res) => res.end(String(req.headers.host)));
    const lookups: string[] = [];
    const resolve: ResolveFn = async (hostname) => {
      lookups.push(hostname);
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const client = runWith(createSafeHttpClient({ policy: TEST_POLICY, resolve }));
    const result = await client({ url: `http://api.example.test:${server.port}/` });

    expect(result.ok && result.response.body.toString()).toBe(`api.example.test:${server.port}`);
    expect(lookups).toEqual(['api.example.test']);
  });

  it('reports DNS failures, including an empty answer, as DNS_FAILED', async () => {
    const failing: ResolveFn = async () => {
      throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
    };
    const empty: ResolveFn = async () => [];
    for (const resolve of [failing, empty]) {
      const client = runWith(createSafeHttpClient({ policy: TEST_POLICY, resolve }));
      const result = await client({ url: 'http://missing.example.test:8080/' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('DNS_FAILED');
    }
  });

  it('reports a refused connection', async () => {
    const server = await startServer((_req, res) => res.end());
    const { port } = server;
    await server.close();
    const result = await run({ url: `http://127.0.0.1:${port}/` });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CONNECTION_REFUSED');
  });
});

describe('response size limit', () => {
  it('keeps exactly the limit and flags truncation when there is more', async () => {
    const server = await serve((_req, res) => res.end(Buffer.alloc(100_000, 'a')));
    const result = await run(
      { url: `http://127.0.0.1:${server.port}/` },
      { maxResponseBytes: 40_000 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.body.length).toBe(40_000);
    expect(result.response.bodyTruncated).toBe(true);
    expect(result.response.sizeBytes).toBe(40_000);
  });

  it('does not flag truncation when the body is exactly the limit', async () => {
    const server = await serve((_req, res) => res.end(Buffer.alloc(5_000, 'a')));
    const result = await run(
      { url: `http://127.0.0.1:${server.port}/` },
      { maxResponseBytes: 5_000 },
    );
    expect(result.ok && result.response.bodyTruncated).toBe(false);
    expect(result.ok && result.response.body.length).toBe(5_000);
  });

  it('stops reading an endless response instead of buffering it', async () => {
    let timer: NodeJS.Timeout | undefined;
    const server = await serve((_req, res) => {
      res.writeHead(200);
      timer = setInterval(() => res.write(Buffer.alloc(16_384, 'z')), 1);
      res.on('close', () => clearInterval(timer));
    });
    const result = await run(
      { url: `http://127.0.0.1:${server.port}/` },
      { maxResponseBytes: 100_000 },
    );
    clearInterval(timer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.bodyTruncated).toBe(true);
    expect(result.response.body.length).toBe(100_000);
  });
});

describe('compression', () => {
  const payload = Buffer.from('{"message":"hello compressed world"}');
  const encodings = [
    ['gzip', (b: Buffer) => zlib.gzipSync(b)],
    ['deflate', (b: Buffer) => zlib.deflateSync(b)],
    ['br', (b: Buffer) => zlib.brotliCompressSync(b)],
  ] as const;

  it.each(encodings)('decodes %s responses', async (name, compress) => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': name });
      res.end(compress(payload));
    });
    const result = await run({ url: `http://127.0.0.1:${server.port}/` });
    expect(result.ok && result.response.body.toString()).toBe(payload.toString());
  });

  it('applies the size limit to the DECOMPRESSED data (compression bomb)', async () => {
    // 50 MB of zeros compresses to a few dozen kilobytes.
    const bomb = zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(200_000);
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(bomb);
    });
    const result = await run(
      { url: `http://127.0.0.1:${server.port}/` },
      { maxResponseBytes: 1024 * 1024 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.bodyTruncated).toBe(true);
    expect(result.response.body.length).toBe(1024 * 1024);
  });

  it('rejects corrupt compressed data and unsupported encodings', async () => {
    const corrupt = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(Buffer.from('this is not gzip data at all'));
    });
    const unsupported = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'zstd' });
      res.end('whatever');
    });
    const layered = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip, gzip, gzip' });
      res.end('x');
    });
    const a = await run({ url: `http://127.0.0.1:${corrupt.port}/` });
    const b = await run({ url: `http://127.0.0.1:${unsupported.port}/` });
    const c = await run({ url: `http://127.0.0.1:${layered.port}/` });
    expect(!a.ok && a.error.code).toBe('INVALID_RESPONSE');
    expect(!b.ok && b.error.code).toBe('UNSUPPORTED_ENCODING');
    expect(!c.ok && c.error.code).toBe('UNSUPPORTED_ENCODING');
  });
});

describe('timeouts and cancellation', () => {
  it('stops waiting for a server that never answers', async () => {
    const server = await serve(() => {
      /* never responds */
    });
    const started = Date.now();
    const result = await run({ url: `http://127.0.0.1:${server.port}/` }, { timeoutMs: 300 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('applies one overall deadline even when the server keeps sending slowly', async () => {
    let timer: NodeJS.Timeout | undefined;
    const server = await serve((_req, res) => {
      res.writeHead(200);
      timer = setInterval(() => res.write('.'), 40);
      res.on('close', () => clearInterval(timer));
    });
    const started = Date.now();
    const result = await run({ url: `http://127.0.0.1:${server.port}/` }, { timeoutMs: 400 });
    clearInterval(timer);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('can be cancelled by the caller', async () => {
    const server = await serve(() => {
      /* never responds */
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const result = await run({ url: `http://127.0.0.1:${server.port}/` }, {}, controller.signal);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('ABORTED');
  });

  it('does not send anything when already cancelled', async () => {
    const server = await serve((_req, res) => res.end('x'));
    const controller = new AbortController();
    controller.abort();
    const result = await run({ url: `http://127.0.0.1:${server.port}/` }, {}, controller.signal);
    expect(!result.ok && result.error.code).toBe('ABORTED');
    expect(server.requestCount()).toBe(0);
  });

  it('counts time spent following redirects against the same deadline', async () => {
    const slow = await serve(() => {
      /* never responds */
    });
    const first = await serve((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${slow.port}/` });
      res.end();
    });
    const result = await run({ url: `http://127.0.0.1:${first.port}/` }, { timeoutMs: 300 });
    expect(!result.ok && result.error.code).toBe('TIMEOUT');
  });
});

describe('broken servers', () => {
  it('reports a connection that is cut in the middle of a response', async () => {
    const server = await serve((req, res) => {
      res.writeHead(200, { 'Content-Length': '1000' });
      res.write('partial');
      setTimeout(() => req.socket.destroy(), 20);
    });
    const result = await run({ url: `http://127.0.0.1:${server.port}/` });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CONNECTION_RESET');
  });

  it('reports a reply that is not HTTP', async () => {
    const raw = net.createServer((socket) => {
      socket.end('this is definitely not http\r\n\r\n');
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
    const { port } = raw.address() as net.AddressInfo;
    const result = await run({ url: `http://127.0.0.1:${port}/` });
    raw.close();
    expect(!result.ok && result.error.code).toBe('INVALID_RESPONSE');
  });

  it('refuses a header value that could inject another header', async () => {
    const server = await serve((_req, res) => res.end('x'));
    const result = await run({
      url: `http://127.0.0.1:${server.port}/`,
      headers: { 'X-Test': 'value\r\nInjected: yes' },
    });
    expect(!result.ok && result.error.code).toBe('INVALID_REQUEST');
    expect(server.requestCount()).toBe(0);
  });

  it('never leaks internal details in error messages', async () => {
    const server = await startServer((_req, res) => res.end());
    const { port } = server;
    await server.close();
    const result = await run({ url: `http://127.0.0.1:${port}/secret-path?token=abc` });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = JSON.stringify(result.error);
    expect(text).not.toMatch(/127\.0\.0\.1|secret-path|token|ECONNREFUSED|stack|\/Users|D:\\/i);
  });
});
