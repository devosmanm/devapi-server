import { afterEach, describe, expect, it } from 'vitest';
import { createSafeHttpClient, type ResolveFn } from './safe-http-client.js';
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

const client = createSafeHttpClient({ policy: TEST_POLICY });
const get = (
  url: string,
  extra: { method?: string; headers?: Record<string, string>; body?: Buffer } = {},
) =>
  client.execute(
    {
      method: extra.method ?? 'GET',
      url,
      headers: extra.headers ?? {},
      body: extra.body ?? null,
    },
    TEST_LIMITS,
  );

type Seen = {
  method?: string | undefined;
  url?: string | undefined;
  headers: Record<string, unknown>;
  body: string;
};

/** A server that records the last request it saw and answers 200 with it echoed back. */
async function recordingServer(): Promise<{ server: TestServer; seen: () => Seen | undefined }> {
  let last: Seen | undefined;
  const server = await serve(async (req, res) => {
    last = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: (await readRequestBody(req)).toString(),
    };
    res.end('final');
  });
  return { server, seen: () => last };
}

describe('following redirects', () => {
  it('follows a redirect and records each hop without query strings', async () => {
    const final = await recordingServer();
    const first = await serve((_req, res) => {
      res.writeHead(301, { Location: `http://127.0.0.1:${final.server.port}/new?token=SECRET` });
      res.end();
    });
    const result = await get(`http://127.0.0.1:${first.port}/old?api_key=SECRET`);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.body.toString()).toBe('final');
    expect(result.redirects).toEqual([
      { statusCode: 301, url: `http://127.0.0.1:${first.port}/old` },
    ]);
    expect(result.response.finalUrl).toBe(`http://127.0.0.1:${final.server.port}/new`);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('resolves a relative Location against the current URL', async () => {
    const seen: string[] = [];
    const server = await serve((req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/a/start') {
        res.writeHead(302, { Location: '../b/done' });
        res.end();
      } else {
        res.end('ok');
      }
    });
    const result = await get(`http://127.0.0.1:${server.port}/a/start`);
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['/a/start', '/b/done']);
  });

  it('allows the configured number of redirects and refuses one more', async () => {
    const server = await serve((req, res) => {
      const step = Number(req.url?.slice(1) ?? '0');
      if (step < Number(req.headers['x-total'])) {
        res.writeHead(302, { Location: `/${step + 1}` });
        res.end();
      } else {
        res.end('arrived');
      }
    });
    const url = `http://127.0.0.1:${server.port}/0`;
    const three = await get(url, { headers: { 'X-Total': '3' } });
    const four = await get(url, { headers: { 'X-Total': '4' } });

    expect(three.ok && three.response.body.toString()).toBe('arrived');
    expect(three.redirects).toHaveLength(3);
    expect(!four.ok && four.error.code).toBe('REDIRECT_LIMIT');
  });

  it('stops a redirect loop', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(302, { Location: '/' });
      res.end();
    });
    const result = await get(`http://127.0.0.1:${server.port}/`);
    expect(!result.ok && result.error.code).toBe('REDIRECT_LIMIT');
    expect(server.requestCount()).toBe(4); // the first request plus three redirects, then stop
  });

  it('returns a 3xx without a Location header as an ordinary response', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(302);
      res.end('no location here');
    });
    const result = await get(`http://127.0.0.1:${server.port}/`);
    expect(result.ok && result.response.statusCode).toBe(302);
  });
});

describe('method and body across redirects', () => {
  async function redirectingTo(status: number) {
    const final = await recordingServer();
    const first = await serve(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(status, { Location: `http://127.0.0.1:${final.server.port}/target` });
      res.end();
    });
    return { first, final };
  }

  it.each([301, 302])('turns a POST into a GET without a body on %i', async (status) => {
    const { first, final } = await redirectingTo(status);
    await get(`http://127.0.0.1:${first.port}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{"a":1}'),
    });
    const seen = final.seen();
    expect(seen?.method).toBe('GET');
    expect(seen?.body).toBe('');
    expect(seen?.headers['content-type']).toBeUndefined();
    expect(seen?.headers['content-length']).toBeUndefined();
  });

  it('turns a PUT into a GET on 303, but leaves HEAD as HEAD', async () => {
    const put = await redirectingTo(303);
    await get(`http://127.0.0.1:${put.first.port}/`, { method: 'PUT', body: Buffer.from('x') });
    expect(put.final.seen()?.method).toBe('GET');

    const head = await redirectingTo(303);
    await get(`http://127.0.0.1:${head.first.port}/`, { method: 'HEAD' });
    expect(head.final.seen()?.method).toBe('HEAD');
  });

  it.each([307, 308])('keeps the method and body on %i', async (status) => {
    const { first, final } = await redirectingTo(status);
    await get(`http://127.0.0.1:${first.port}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: Buffer.from('keep me'),
    });
    const seen = final.seen();
    expect(seen?.method).toBe('POST');
    expect(seen?.body).toBe('keep me');
    expect(seen?.headers['content-type']).toBe('text/plain');
  });

  it('keeps a GET as a GET on 301', async () => {
    const { first, final } = await redirectingTo(301);
    await get(`http://127.0.0.1:${first.port}/`);
    expect(final.seen()?.method).toBe('GET');
  });
});

describe('every credential header stays with its origin', () => {
  it.each([
    'Authorization',
    'Cookie',
    'Proxy-Authorization',
    'X-API-Key',
    'x-auth-token',
    'X-ACCESS-TOKEN',
  ])('removes %s when a redirect goes to another origin', async (header) => {
    const other = await recordingServer();
    const first = await serve((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${other.server.port}/` });
      res.end();
    });
    await get(`http://127.0.0.1:${first.port}/`, {
      headers: { [header]: 'SECRET-VALUE', 'X-Trace': 'keep' },
    });
    const received = other.seen()?.headers ?? {};
    expect(received[header.toLowerCase()], header).toBeUndefined();
    expect(JSON.stringify(received)).not.toContain('SECRET-VALUE');
    expect(received['x-trace']).toBe('keep');
  });

  it.each(['X-API-Key', 'x-auth-token', 'X-ACCESS-TOKEN'])(
    'keeps %s when the redirect stays on the same origin',
    async (header) => {
      let last: Record<string, unknown> = {};
      const server = await serve((req, res) => {
        if (req.url === '/start') {
          res.writeHead(302, { Location: '/next' });
          res.end();
        } else {
          last = req.headers;
          res.end('ok');
        }
      });
      await get(`http://127.0.0.1:${server.port}/start`, { headers: { [header]: 'SECRET-VALUE' } });
      expect(last[header.toLowerCase()]).toBe('SECRET-VALUE');
    },
  );
});

describe('credentials across redirects', () => {
  const credentials = { Authorization: 'Bearer abc', Cookie: 'sid=1', 'X-Trace': 'keep' };

  it('keeps credentials when the redirect stays on the same origin', async () => {
    let last: Record<string, unknown> = {};
    const server = await serve((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/next' });
        res.end();
      } else {
        last = req.headers;
        res.end('ok');
      }
    });
    await get(`http://127.0.0.1:${server.port}/start`, { headers: credentials });
    expect(last['authorization']).toBe('Bearer abc');
    expect(last['cookie']).toBe('sid=1');
  });

  it('removes Authorization and Cookie when the redirect goes to another origin', async () => {
    const other = await recordingServer();
    const first = await serve((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${other.server.port}/` });
      res.end();
    });
    await get(`http://127.0.0.1:${first.port}/`, { headers: credentials });
    const headers = other.seen()?.headers ?? {};
    expect(headers['authorization']).toBeUndefined();
    expect(headers['cookie']).toBeUndefined();
    expect(headers['x-trace']).toBe('keep'); // ordinary headers still travel
  });
});

describe('redirects to destinations that are not allowed', () => {
  async function redirectsTo(location: string) {
    const first = await serve((_req, res) => {
      res.writeHead(302, { Location: location });
      res.end();
    });
    return get(`http://127.0.0.1:${first.port}/`);
  }

  it.each([
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    'http://[::1]/',
    'http://10.0.0.5/admin',
    'http://192.168.1.1/',
    'http://localhost/',
    'http://167772165/', // 10.0.0.5 disguised as one decimal number
    'file:///etc/passwd',
    'ftp://example.com/x',
    'http://user:pass@example.com/',
  ])('refuses a redirect to %s', async (location) => {
    const result = await redirectsTo(location);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('REDIRECT_BLOCKED');
  });

  it('never contacts an internal server that a redirect points at', async () => {
    let internal: TestServer;
    try {
      internal = await serve((_req, res) => res.end('INTERNAL SECRET'), '127.0.0.2');
    } catch {
      return; // this machine cannot bind 127.0.0.2; the checks above still apply
    }
    const result = await redirectsTo(`http://127.0.0.2:${internal.port}/secret`);
    expect(!result.ok && result.error.code).toBe('REDIRECT_BLOCKED');
    expect(internal.requestCount()).toBe(0);
  });

  it('refuses a redirect to a host name that resolves to an internal address', async () => {
    const resolve: ResolveFn = async (hostname) =>
      hostname === 'internal.example.test'
        ? [{ address: '10.1.2.3', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    const strictish = createSafeHttpClient({ policy: TEST_POLICY, resolve });
    const first = await serve((_req, res) => {
      res.writeHead(302, { Location: 'http://internal.example.test/' });
      res.end();
    });
    const result = await strictish.execute(
      { method: 'GET', url: `http://start.example.test:${first.port}/`, headers: {}, body: null },
      TEST_LIMITS,
    );
    expect(!result.ok && result.error.code).toBe('REDIRECT_BLOCKED');
  });
});
