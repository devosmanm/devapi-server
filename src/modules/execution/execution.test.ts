import { inspect } from 'node:util';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  readRequestBody,
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import { logger } from '../../infrastructure/logging/logger.js';
import {
  app as strictApp,
  APP_ORIGIN,
  cleanupTestData,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../tests/helpers.js';

// Two copies of the application over the same database:
//  - strictApp: exactly as shipped. It refuses private and local destinations.
//  - looseApp: the same code, but its HTTP client also allows 127.0.0.1, so the tests can talk to
//    servers started on this machine. It is built in code here; no setting can do this at runtime.
const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });
const disabledApp = createApp({
  httpClient: createSafeHttpClient({ policy: TEST_POLICY }),
  executionEnabled: false,
});

const servers: TestServer[] = [];
async function serve(...args: Parameters<typeof startServer>): Promise<TestServer> {
  const server = await startServer(...args);
  servers.push(server);
  return server;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
afterAll(cleanupTestData);

type Session = { browser: ReturnType<typeof request.agent>; base: string; workspaceId: string };

async function signIn(target: Parameters<typeof request.agent>[0]): Promise<Session> {
  const browser = request.agent(target).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('exec'), password: TEST_PASSWORD });
  if (registered.status !== 201)
    throw new Error(`Test setup: register failed ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  const workspaceId = workspaces.body.data[0].id as string;
  return { browser, base: `/api/v1/workspaces/${workspaceId}`, workspaceId };
}

const snapshot = (url: string, extra: Record<string, unknown> = {}) => ({
  request: {
    method: 'GET',
    urlTemplate: url,
    config: { queryParams: [], headers: [], body: { type: 'none' } },
    ...extra,
  },
});

describe('executing a request', () => {
  it('requires a signed-in workspace member', async () => {
    const owner = await signIn(looseApp);
    const stranger = await signIn(looseApp);
    const target = await serve((_req, res) => res.end('x'));
    const body = snapshot(`http://127.0.0.1:${target.port}/`);

    const anonymous = await request(looseApp)
      .post(`${owner.base}/executions`)
      .set('Origin', APP_ORIGIN)
      .send(body);
    expect(anonymous.status).toBe(401);

    const wrongWorkspace = await stranger.browser.post(`${owner.base}/executions`).send(body);
    expect(wrongWorkspace.status).toBe(404);
    expect(target.requestCount()).toBe(0);
  });

  it('sends what is in the editor and returns an inspectable result', async () => {
    const target = await serve(async (req, res) => {
      const received = await readRequestBody(req);
      res.writeHead(201, { 'Content-Type': 'application/json', 'X-Reply': 'yes' });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          body: received.toString(),
        }),
      );
    });
    const user = await signIn(looseApp);

    const res = await user.browser.post(`${user.base}/executions`).send({
      request: {
        method: 'POST',
        urlTemplate: `http://127.0.0.1:${target.port}/users?existing=1`,
        config: {
          queryParams: [
            { key: 'page', value: '2', enabled: true },
            { key: 'skip', value: 'me', enabled: false },
          ],
          headers: [{ key: 'Authorization', value: 'Bearer typed-token', enabled: true }],
          body: { type: 'json', content: '{"name":"Ada"}' },
        },
      },
    });

    expect(res.status).toBe(200);
    const result = res.body.data;
    expect(result.outcome).toBe('response');
    expect(result.response.statusCode).toBe(201);
    expect(result.response.statusText).toBe('Created');
    expect(result.response.contentType).toBe('application/json');
    expect(result.response.bodyIsBinary).toBe(false);
    expect(result.response.bodyTruncated).toBe(false);
    expect(result.response.headers).toContainEqual({ name: 'X-Reply', value: 'yes' });
    expect(result.response.finalUrl).toBe(`http://127.0.0.1:${target.port}/users`);
    expect(JSON.parse(result.response.bodyText)).toEqual({
      method: 'POST',
      url: '/users?existing=1&page=2',
      auth: 'Bearer typed-token',
      body: '{"name":"Ada"}',
    });
    expect(result.redirects).toEqual([]);
  });

  it('reports an HTTP error status as a response, not as a failure', async () => {
    const target = await serve((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('no such thing');
    });
    const user = await signIn(looseApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/missing`));

    expect(res.status).toBe(200);
    expect(res.body.data.outcome).toBe('response');
    expect(res.body.data.response.statusCode).toBe(404);
    expect(res.body.data.transportError).toBeUndefined();
  });

  it('reports "no answer" cases as transport errors with a safe message', async () => {
    const closed = await startServer((_req, res) => res.end());
    const { port } = closed;
    await closed.close();
    const user = await signIn(looseApp);

    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${port}/secret-path?token=abc`));

    expect(res.status).toBe(200);
    expect(res.body.data.outcome).toBe('transport_error');
    expect(res.body.data.transportError.code).toBe('CONNECTION_REFUSED');
    expect(res.body.data.response).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/secret-path|token=abc|ECONNREFUSED|stack/i);
  });

  it('does not send binary content to the browser as text', async () => {
    const target = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    });
    const user = await signIn(looseApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/logo.png`));
    expect(res.body.data.response).toMatchObject({
      bodyIsBinary: true,
      bodyText: null,
      sizeBytes: 6,
    });
  });

  it('returns HTML as data (text), never as something the browser would render', async () => {
    const target = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<script>alert(1)</script>');
    });
    const user = await signIn(looseApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.data.response.bodyText).toBe('<script>alert(1)</script>');
  });

  it('keeps Set-Cookie headers in the result, with the cookie values redacted', async () => {
    const target = await serve((_req, res) => {
      res.setHeader('Set-Cookie', ['a=1; HttpOnly', 'b=2']);
      res.end('ok');
    });
    const user = await signIn(looseApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));
    const cookies = res.body.data.response.headers.filter(
      (h: { name: string }) => h.name.toLowerCase() === 'set-cookie',
    );
    // Names and attributes stay; the values never leave the server (see response-redaction.test.ts).
    expect(cookies.map((c: { value: string }) => c.value)).toEqual([
      'a=[REDACTED]; HttpOnly',
      'b=[REDACTED]',
    ]);
  });
});

describe('saved requests', () => {
  it('executes a saved request by id, and only for its own workspace', async () => {
    const target = await serve((_req, res) => res.end('saved ok'));
    const alice = await signIn(looseApp);
    const bob = await signIn(looseApp);

    const collection = await alice.browser.post(`${alice.base}/collections`).send({ name: 'C' });
    const saved = await alice.browser.post(`${alice.base}/requests`).send({
      collectionId: collection.body.data.id,
      name: 'Saved',
      urlTemplate: `http://127.0.0.1:${target.port}/saved`,
    });
    const requestId = saved.body.data.id as string;

    const own = await alice.browser.post(`${alice.base}/executions`).send({ requestId });
    expect(own.status).toBe(200);
    expect(own.body.data.response.bodyText).toBe('saved ok');

    // Bob cannot run Alice's request, through his own workspace or hers.
    const viaOwn = await bob.browser.post(`${bob.base}/executions`).send({ requestId });
    const viaHers = await bob.browser.post(`${alice.base}/executions`).send({ requestId });
    expect(viaOwn.status).toBe(404);
    expect(viaHers.status).toBe(404);
    expect(target.requestCount()).toBe(1); // only Alice's own run reached the target
  });
});

describe('input checks', () => {
  async function post(body: unknown) {
    const user = await signIn(looseApp);
    return user.browser.post(`${user.base}/executions`).send(body as object);
  }

  it('explains every problem with the request, tied to a field', async () => {
    const res = await post({
      request: {
        method: 'GET',
        urlTemplate: '',
        config: {
          queryParams: [],
          headers: [
            { key: 'Bad Name', value: 'x', enabled: true },
            { key: 'X-Ok', value: 'a\r\nInjected: 1', enabled: true },
          ],
          body: { type: 'json', content: '{}' },
        },
      },
    });
    expect(res.status).toBe(422);
    const fields = res.body.error.details.map((d: { field: string }) => d.field).sort();
    expect(fields).toEqual([
      'config.body',
      'config.headers.0.key',
      'config.headers.1.value',
      'urlTemplate',
    ]);
  });

  it('refuses requests that use variables, naming them', async () => {
    const res = await post(snapshot('{{baseUrl}}/users'));
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].message).toContain('baseUrl');
  });

  it.each([
    ['an unknown method', snapshot('https://a.test/', { method: 'FETCH' })],
    [
      'a transport option the client must not control',
      { request: { ...snapshot('https://a.test/').request, proxy: 'http://evil' } },
    ],
    [
      'an agent setting',
      { request: { ...snapshot('https://a.test/').request, agent: { keepAlive: true } } },
    ],
    [
      'a redirect setting',
      { request: { ...snapshot('https://a.test/').request, followRedirects: 50 } },
    ],
    ['a dns setting', { request: { ...snapshot('https://a.test/').request, dns: '10.0.0.1' } }],
    ['a workspace id in the body', { workspaceId: 'x', ...snapshot('https://a.test/') }],
    [
      'a saved id together with unknown extra fields',
      {
        requestId: '00000000-0000-4000-8000-000000000000',
        ...snapshot('https://a.test/'),
        proxy: 'http://evil',
      },
    ],
    ['a saved id that is not a UUID', { requestId: 'not-a-uuid' }],
    [
      'a snapshot naming a request id that is not a UUID',
      { requestId: '123', ...snapshot('https://a.test/') },
    ],
    ['an empty body', {}],
    [
      'an auth block in the config',
      snapshot('https://a.test/', { config: { auth: { token: 'x' } } }),
    ],
  ])('rejects %s', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('accepts a snapshot that names the saved request it came from, and answers 404 when there is none', async () => {
    // Naming the saved request is how masked credentials are matched to the stored ones. A request
    // that does not exist (or is not in this workspace) is simply "not found".
    const res = await post({
      requestId: '00000000-0000-4000-8000-000000000000',
      ...snapshot('https://a.test/'),
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('limits', () => {
  it('stops waiting after the request timeout', async () => {
    const target = await serve(() => {
      /* never answers */
    });
    const user = await signIn(looseApp);
    const res = await user.browser.post(`${user.base}/executions`).send(
      snapshot(`http://127.0.0.1:${target.port}/`, {
        config: { queryParams: [], headers: [], body: { type: 'none' }, timeoutMs: 300 },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body.data.transportError.code).toBe('TIMEOUT');
  });

  it('truncates a response over 10 MB and says so', async () => {
    const target = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(Buffer.alloc(11 * 1024 * 1024, 'a'));
    });
    const user = await signIn(looseApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/big`));

    expect(res.body.data.response.bodyTruncated).toBe(true);
    expect(res.body.data.response.sizeBytes).toBe(10 * 1024 * 1024);
    expect(res.body.data.response.bodyText.length).toBe(10 * 1024 * 1024);
  });

  it('allows five at once per user and refuses the sixth', async () => {
    const target = await serve((_req, res) => {
      setTimeout(() => res.end('slow'), 1200);
    });
    const user = await signIn(looseApp);
    const send = () =>
      user.browser
        .post(`${user.base}/executions`)
        .send(snapshot(`http://127.0.0.1:${target.port}/`));

    const results = await Promise.all(Array.from({ length: 6 }, send));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(results.find((r) => r.status === 429)?.body.error.code).toBe('RATE_LIMITED');

    // A slot is free again once the earlier requests finish.
    expect((await send()).status).toBe(200);
  });

  it('can be switched off completely', async () => {
    const target = await serve((_req, res) => res.end('x'));
    const user = await signIn(disabledApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('EXECUTION_DISABLED');
    expect(target.requestCount()).toBe(0);
  });
});

describe('the application as shipped refuses private destinations', () => {
  it.each([
    (port: number) => `http://127.0.0.1:${port}/`,
    (port: number) => `http://localhost:${port}/`,
    (port: number) => `http://2130706433:${port}/`,
    (port: number) => `http://[::1]:${port}/`,
    () => 'http://169.254.169.254/latest/meta-data/',
    () => 'http://10.0.0.5/',
    () => 'http://192.168.1.1/',
  ])('blocks the destination (%#) and never contacts the server', async (build) => {
    const internal = await serve((_req, res) => res.end('INTERNAL SECRET'));
    const user = await signIn(strictApp);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(build(internal.port)));

    expect(res.status).toBe(200);
    expect(res.body.data.outcome).toBe('transport_error');
    expect(res.body.data.transportError.code).toBe('BLOCKED_DESTINATION');
    expect(JSON.stringify(res.body)).not.toContain('INTERNAL SECRET');
    expect(internal.requestCount()).toBe(0);
  });

  it('does not let a loose test client be configured from outside', async () => {
    // The only difference between the two apps is a constructor argument in test code. A request
    // cannot ask for it: any such field is rejected by validation (see "input checks").
    const internal = await serve((_req, res) => res.end('INTERNAL SECRET'));
    const user = await signIn(strictApp);
    const res = await user.browser.post(`${user.base}/executions`).send({
      request: { ...snapshot(`http://127.0.0.1:${internal.port}/`).request, allowPrivate: true },
    });
    expect(res.status).toBe(400);
    expect(internal.requestCount()).toBe(0);
  });
});

describe('cancellation', () => {
  it('stops the outbound request when the browser disconnects', async () => {
    let upstreamSeen = false;
    let upstreamClosed = false;
    const target = await serve((req) => {
      upstreamSeen = true;
      req.on('close', () => {
        upstreamClosed = true;
      });
      // never answers: only a cancellation can end this
    });
    const user = await signIn(looseApp);

    const call = user.browser.post(`${user.base}/executions`).send(
      snapshot(`http://127.0.0.1:${target.port}/`, {
        config: { queryParams: [], headers: [], body: { type: 'none' }, timeoutMs: 60_000 },
      }),
    );
    const finished = call.then(
      () => undefined,
      () => undefined, // an aborted call rejects: that is expected here
    );

    await vi.waitFor(() => expect(upstreamSeen).toBe(true), { timeout: 15_000, interval: 50 });
    expect(upstreamClosed).toBe(false);

    call.abort(); // the browser goes away
    await finished;

    // The upstream connection must be torn down well before the 60 second timeout.
    await vi.waitFor(() => expect(upstreamClosed).toBe(true), { timeout: 5_000, interval: 50 });
  });
});

describe('secrets stay out of the logs', () => {
  it('logs the host and outcome only, never URLs, headers, queries or bodies', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const errorSpy = vi.spyOn(logger, 'error');
    const warnSpy = vi.spyOn(logger, 'warn');
    const target = await serve((_req, res) => res.end('SECRET-RESPONSE-BODY'));
    const user = await signIn(looseApp);

    await user.browser.post(`${user.base}/executions`).send({
      request: {
        method: 'POST',
        urlTemplate: `http://127.0.0.1:${target.port}/private/path?api_key=SECRET-QUERY`,
        config: {
          queryParams: [],
          headers: [
            { key: 'Authorization', value: 'Bearer SECRET-TOKEN', enabled: true },
            { key: 'Cookie', value: 'sid=SECRET-COOKIE', enabled: true },
          ],
          body: { type: 'text', content: 'SECRET-BODY' },
        },
      },
    });

    // The access log (pino-http) is checked separately in http-serializers.test.ts: its calls carry
    // the raw request object before the serializers cut it down, so they are not what is written.
    // Here: everything OUR code logs about an execution, plus any error or warning.
    const ourInfoCalls = infoSpy.mock.calls.filter(
      (call) => typeof call[0] === 'object' && call[0] !== null && 'event' in call[0],
    );
    const logged = inspect([...ourInfoCalls, ...errorSpy.mock.calls, ...warnSpy.mock.calls], {
      depth: 8,
      maxStringLength: 100_000,
      breakLength: Infinity,
    });
    expect(ourInfoCalls).toHaveLength(1);
    for (const secret of [
      'SECRET-QUERY',
      'SECRET-TOKEN',
      'SECRET-COOKIE',
      'SECRET-BODY',
      'SECRET-RESPONSE-BODY',
      '/private/path',
    ]) {
      expect(logged, secret).not.toContain(secret);
    }
    const audit = infoSpy.mock.calls.find(
      (call) => (call[0] as { event?: string }).event === 'request_executed',
    );
    expect(audit?.[0]).toMatchObject({
      method: 'POST',
      host: '127.0.0.1',
      outcome: 'response',
      statusCode: 200,
    });
  });
});
