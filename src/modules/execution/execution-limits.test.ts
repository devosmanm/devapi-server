import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppOptions } from '../../app.js';
import {
  createSafeHttpClient,
  type ResolveFn,
} from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';

const looseClient = createSafeHttpClient({ policy: TEST_POLICY });
const appWith = (settings: AppOptions['executionSettings'] = {}, extra: AppOptions = {}) =>
  createApp({ httpClient: looseClient, executionSettings: settings, ...extra });

const servers: TestServer[] = [];
async function serve(...args: Parameters<typeof startServer>): Promise<TestServer> {
  const server = await startServer(...args);
  servers.push(server);
  return server;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

type Session = { browser: ReturnType<typeof request.agent>; base: string };
async function signIn(app: Parameters<typeof request.agent>[0]): Promise<Session> {
  const browser = request.agent(app).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('limits'), password: TEST_PASSWORD });
  if (registered.status !== 201)
    throw new Error(`Test setup: register failed ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  return { browser, base: `/api/v1/workspaces/${workspaces.body.data[0].id}` };
}
const send = (user: Session, url: string, config: object = {}, method = 'GET') =>
  user.browser.post(`${user.base}/executions`).send({
    request: {
      method,
      urlTemplate: url,
      config: { queryParams: [], headers: [], body: { type: 'none' }, ...config },
    },
  });
const slowServer = (ms: number) =>
  serve((_req, res) => {
    setTimeout(() => res.end('done'), ms);
  });

describe('upstream HTTP statuses are preserved and distinct from transport errors', () => {
  it('returns 4xx and 5xx exactly as the server sent them, as responses', async () => {
    const target = await serve((req, res) => {
      const status = Number(req.url?.split('/')[1]);
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(`status ${status}`);
    });
    const user = await signIn(appWith());

    for (const status of [400, 401, 403, 404, 429, 500, 502, 503, 504]) {
      const res = await send(user, `http://127.0.0.1:${target.port}/${status}`);
      expect(res.status, `our API for upstream ${status}`).toBe(200);
      expect(res.body.data.outcome, String(status)).toBe('response');
      expect(res.body.data.response.statusCode, String(status)).toBe(status);
      expect(res.body.data.response.bodyText).toBe(`status ${status}`);
      expect(res.body.data.transportError).toBeUndefined();
    }
  }, 120_000);

  it('tells a blocked destination, DNS, refused connection and timeout apart from each other and from a response', async () => {
    const closed = await startServer((_req, res) => res.end());
    const closedPort = closed.port;
    await closed.close();
    const hanging = await serve(() => {
      /* never answers */
    });
    const nxdomain: ResolveFn = async () => {
      throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    };
    const dnsApp = createApp({
      httpClient: createSafeHttpClient({ policy: TEST_POLICY, resolve: nxdomain }),
    });
    const strictApp = createApp(); // the shipped client, default ports

    const loose = await signIn(appWith());
    const viaDns = await signIn(dnsApp);
    const strict = await signIn(strictApp);

    const results = {
      refused: await send(loose, `http://127.0.0.1:${closedPort}/`),
      timeout: await send(loose, `http://127.0.0.1:${hanging.port}/`, { timeoutMs: 300 }),
      dns: await send(viaDns, 'http://no-such-host.example.test/'),
      blocked: await send(strict, 'http://169.254.169.254/latest/meta-data/'),
    };
    const codes = Object.fromEntries(
      Object.entries(results).map(([name, res]) => [name, res.body.data.transportError?.code]),
    );
    expect(codes).toEqual({
      refused: 'CONNECTION_REFUSED',
      timeout: 'TIMEOUT',
      dns: 'DNS_FAILED',
      blocked: 'BLOCKED_DESTINATION',
    });
    for (const res of Object.values(results)) {
      expect(res.status).toBe(200);
      expect(res.body.data.outcome).toBe('transport_error');
      expect(res.body.data.response).toBeUndefined(); // there is no status code to show
    }
  }, 120_000);
});

describe('bodies are refused on GET and HEAD', () => {
  it.each(['GET', 'HEAD'])('refuses a body on %s and sends nothing', async (method) => {
    const target = await serve((_req, res) => res.end('x'));
    const user = await signIn(appWith());
    const res = await send(
      user,
      `http://127.0.0.1:${target.port}/`,
      { body: { type: 'json', content: '{"a":1}' } },
      method,
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].field).toBe('config.body');
    expect(target.requestCount()).toBe(0);
  });
});

describe('concurrency limits come from configuration', () => {
  it('enforces the per-user limit that was configured', async () => {
    const target = await slowServer(1200);
    const user = await signIn(appWith({ maxConcurrentPerUser: 2 }));
    const url = `http://127.0.0.1:${target.port}/`;
    const results = await Promise.all([send(user, url), send(user, url), send(user, url)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 429]);
    expect(results.find((r) => r.status === 429)?.body.error.code).toBe('RATE_LIMITED');
  }, 60_000);

  it('enforces the server-wide limit across different users', async () => {
    const target = await slowServer(1200);
    const app = appWith({ maxConcurrentPerUser: 5, maxConcurrentGlobal: 2 });
    const a = await signIn(app);
    const b = await signIn(app);
    const url = `http://127.0.0.1:${target.port}/`;
    // Three at once from two different users: neither is over their own limit, but the server is full.
    const results = await Promise.all([send(a, url), send(a, url), send(b, url)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 429]);
  }, 60_000);

  it('divides the limits between server processes so the whole deployment stays within them', async () => {
    const target = await slowServer(1200);
    // Four allowed per user across two processes: this process enforces its share, two.
    const user = await signIn(appWith({ maxConcurrentPerUser: 4, instanceCount: 2 }));
    const url = `http://127.0.0.1:${target.port}/`;
    const results = await Promise.all([send(user, url), send(user, url), send(user, url)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 429]);
  }, 60_000);

  it('frees the slot after every kind of failure, so none can leak and lock a user out', async () => {
    const closed = await startServer((_req, res) => res.end());
    const closedPort = closed.port;
    await closed.close();
    const hanging = await serve(() => {
      /* never answers */
    });
    const ok = await serve((_req, res) => res.end('fine'));
    const user = await signIn(appWith({ maxConcurrentPerUser: 1 }));

    // Each of these fails in a different place...
    expect((await send(user, '')).status).toBe(422); // rejected while preparing
    expect(
      (await send(user, `http://127.0.0.1:${closedPort}/`)).body.data.transportError.code,
    ).toBe('CONNECTION_REFUSED');
    expect(
      (await send(user, `http://127.0.0.1:${hanging.port}/`, { timeoutMs: 300 })).body.data
        .transportError.code,
    ).toBe('TIMEOUT');
    // ...and the single slot is still free every time.
    const fine = await send(user, `http://127.0.0.1:${ok.port}/`);
    expect(fine.status).toBe(200);
    expect(fine.body.data.response.bodyText).toBe('fine');
  }, 120_000);
});

describe('the per-minute rate limit comes from configuration', () => {
  it('limits each user separately, and refuses calls past the limit', async () => {
    const target = await serve((_req, res) => res.end('x'));
    const app = appWith({ rateLimitPerMinute: 3 });
    const a = await signIn(app);
    const b = await signIn(app);
    const url = `http://127.0.0.1:${target.port}/`;

    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await send(a, url)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect((await send(a, url)).body.error.code).toBe('RATE_LIMITED');

    // Another user from the same address is not affected.
    expect((await send(b, url)).status).toBe(200);
  }, 120_000);

  it('divides the rate between processes as well', async () => {
    const target = await serve((_req, res) => res.end('x'));
    // 6 per minute across 2 processes: this process allows 3.
    const user = await signIn(appWith({ rateLimitPerMinute: 6, instanceCount: 2 }));
    const url = `http://127.0.0.1:${target.port}/`;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await send(user, url)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  }, 120_000);
});

describe('time, size and redirect limits come from configuration', () => {
  it('caps a request timeout at the configured maximum, whatever the request asks for', async () => {
    const hanging = await serve(() => {
      /* never answers */
    });
    const user = await signIn(appWith({ maxTimeoutMs: 300 }));
    const started = Date.now();
    const res = await send(user, `http://127.0.0.1:${hanging.port}/`, { timeoutMs: 60_000 });
    expect(res.body.data.transportError.code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(8_000); // nowhere near 60 seconds
  }, 60_000);

  it('uses the configured default timeout when the request sets none', async () => {
    const hanging = await serve(() => {
      /* never answers */
    });
    const user = await signIn(appWith({ defaultTimeoutMs: 250, maxTimeoutMs: 5_000 }));
    const res = await send(user, `http://127.0.0.1:${hanging.port}/`);
    expect(res.body.data.transportError.code).toBe('TIMEOUT');
  }, 60_000);

  it('truncates a response at the configured size', async () => {
    const target = await serve((_req, res) => res.end('z'.repeat(5000)));
    const user = await signIn(appWith({ maxResponseBytes: 1000 }));
    const res = await send(user, `http://127.0.0.1:${target.port}/`);
    expect(res.body.data.response).toMatchObject({ bodyTruncated: true, sizeBytes: 1000 });
    expect(res.body.data.response.bodyText).toHaveLength(1000);
  }, 60_000);

  it('follows only as many redirects as configured', async () => {
    const target = await serve((req, res) => {
      const step = Number(req.url?.slice(1) || '0');
      if (step < 2) {
        res.writeHead(302, { Location: `/${step + 1}` });
        res.end();
      } else {
        res.end('arrived');
      }
    });
    const url = `http://127.0.0.1:${target.port}/0`;
    const twoAllowed = await signIn(appWith({ maxRedirects: 2 }));
    const oneAllowed = await signIn(appWith({ maxRedirects: 1 }));
    const noneAllowed = await signIn(appWith({ maxRedirects: 0 }));

    expect((await send(twoAllowed, url)).body.data.response.bodyText).toBe('arrived');
    expect((await send(oneAllowed, url)).body.data.transportError.code).toBe('REDIRECT_LIMIT');
    expect((await send(noneAllowed, url)).body.data.transportError.code).toBe('REDIRECT_LIMIT');
  }, 120_000);
});

describe('destination ports', () => {
  it('refuses a port that is not on the allow list, and an allowed port does not open private addresses', async () => {
    const internal = await serve((_req, res) => res.end('INTERNAL'));
    // The shipped client with the default allow list: the random test port is simply not allowed.
    const defaults = await signIn(createApp());
    const notListed = await send(defaults, `http://127.0.0.1:${internal.port}/`);
    expect(notListed.body.data.transportError.code).toBe('BLOCKED_DESTINATION');

    // Even with that port on the list, the address rules still refuse loopback.
    const listed = await signIn(
      createApp({ executionSettings: { allowedPorts: [internal.port] } }),
    );
    const stillBlocked = await send(listed, `http://127.0.0.1:${internal.port}/`);
    expect(stillBlocked.body.data.transportError.code).toBe('BLOCKED_DESTINATION');

    expect(internal.requestCount()).toBe(0);
    expect(JSON.stringify([notListed.body, stillBlocked.body])).not.toContain('INTERNAL');
  }, 60_000);
});
