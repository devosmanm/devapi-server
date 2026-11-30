import { inspect } from 'node:util';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';

// Regression tests for one rule: credentials in an upstream server's response headers (Set-Cookie
// and the others in shared/sensitive-names.ts) must never reach the browser. They check the raw
// API response text, so a value cannot hide in some other field, and everything the browser's
// network tools could see: the JSON, the response headers of our own API, history and logs.
// Response BODIES are shown as received (the user's own upstream data); that is documented.

const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });

const SECRET_A = 'TOPSECRET-COOKIE-A-91x';
const SECRET_B = 'TOPSECRET-COOKIE-B-17y';
const SECRET_C = 'TOPSECRET-APIKEY-C-55z';
const SECRET_D = 'TOPSECRET-AUTH-D-08q';
const ALL_SECRETS = [SECRET_A, SECRET_B, SECRET_C, SECRET_D];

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

async function signIn() {
  const browser = request.agent(looseApp).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('redact'), password: TEST_PASSWORD });
  if (registered.status !== 201) throw new Error(`Test setup: register ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  const workspaceId = workspaces.body.data[0].id as string;
  return { browser, base: `/api/v1/workspaces/${workspaceId}` };
}

const snapshot = (url: string) => ({
  request: {
    method: 'GET',
    urlTemplate: url,
    config: { queryParams: [], headers: [], body: { type: 'none' } },
  },
});

/** An upstream server that sets credentials in several headers, and one harmless header. */
const leakyUpstream = (_req: unknown, res: import('node:http').ServerResponse) => {
  res.setHeader('Set-Cookie', [
    `session=${SECRET_A}; Path=/; HttpOnly; SameSite=Lax`,
    `second=${SECRET_B}; Secure`,
  ]);
  res.setHeader('X-Api-Key', SECRET_C);
  res.setHeader('WWW-Authenticate', `Bearer realm="${SECRET_D}"`);
  res.setHeader('X-Request-Id', 'visible-id-1');
  res.setHeader('Content-Type', 'application/json');
  res.end('{"ok":true}');
};

const expectNoSecrets = (text: string) => {
  for (const secret of ALL_SECRETS) expect(text).not.toContain(secret);
};

describe('response headers returned by a send', () => {
  it('never contain credential values anywhere in the API response', async () => {
    const target = await serve(leakyUpstream);
    const user = await signIn();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));

    expect(res.status).toBe(200);
    // The whole raw response text: no field, nested or not, can carry a value.
    expectNoSecrets(res.text);
    expectNoSecrets(inspect(res.body, { depth: 10 }));
  });

  it('still shows that the headers were sent, with names, order and attributes', async () => {
    const target = await serve(leakyUpstream);
    const user = await signIn();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));

    const headers = res.body.data.response.headers as { name: string; value: string }[];
    const cookies = headers.filter((h) => h.name.toLowerCase() === 'set-cookie');
    expect(cookies.map((h) => h.value)).toEqual([
      'session=[REDACTED]; Path=/; HttpOnly; SameSite=Lax',
      'second=[REDACTED]; Secure',
    ]);
    const value = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value;
    expect(value('x-api-key')).toBe('[REDACTED]');
    expect(value('www-authenticate')).toBe('[REDACTED]');
    // Everything else is untouched.
    expect(value('x-request-id')).toBe('visible-id-1');
    expect(value('content-type')).toBe('application/json');
    expect(res.body.data.response.bodyText).toBe('{"ok":true}');
  });

  it('does not forward the upstream cookie to the browser as a real cookie', async () => {
    const target = await serve(leakyUpstream);
    const user = await signIn();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));

    const forwarded = JSON.stringify(res.headers['set-cookie'] ?? []);
    expectNoSecrets(forwarded);
    expect(forwarded).not.toContain('second=');
    // Only our own session cookie handling may appear, and no header of ours echoes a secret.
    expectNoSecrets(JSON.stringify(res.headers));
  });

  it('also applies when the request is a saved request', async () => {
    const target = await serve(leakyUpstream);
    const user = await signIn();
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
    const saved = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.body.data.id,
      name: 'Leaky',
      urlTemplate: `http://127.0.0.1:${target.port}/`,
    });
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send({ requestId: saved.body.data.id });

    expect(res.status).toBe(200);
    expectNoSecrets(res.text);
    expect(res.body.data.response.headers.length).toBeGreaterThan(0);
  });

  it('does not leak a credential set on a redirect hop', async () => {
    const target = await serve((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, {
          Location: '/end',
          'Set-Cookie': `hop=${SECRET_A}; Path=/`,
          'X-Api-Key': SECRET_C,
        });
        res.end();
        return;
      }
      leakyUpstream(req, res);
    });
    const user = await signIn();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/start`));

    expect(res.body.data.redirects).toHaveLength(1);
    expectNoSecrets(res.text);
  });

  it('redacts a Set-Cookie value that is not in the usual name=value form', async () => {
    const target = await serve((_req, res) => {
      res.setHeader('Set-Cookie', [`${SECRET_A}`, `=${SECRET_B}; Path=/`]);
      res.end('x');
    });
    const user = await signIn();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));
    expectNoSecrets(res.text);
  });

  it('returns no headers at all when no response came back', async () => {
    const closed = await startServer((_req, res) => res.end());
    const { port } = closed;
    await closed.close();
    const user = await signIn();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${port}/`));
    expect(res.body.data.outcome).toBe('transport_error');
    expect(res.body.data.response).toBeUndefined();
  });
});

describe('other places the same value could appear', () => {
  it('is not in request history', async () => {
    const target = await serve(leakyUpstream);
    const user = await signIn();
    await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));
    const history = await user.browser.get(`${user.base}/history?limit=50`);
    expect(history.status).toBe(200);
    expect(history.body.data.items).toHaveLength(1);
    expectNoSecrets(history.text);
  });

  it('is not written to the logs', async () => {
    const calls: unknown[] = [];
    for (const level of ['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        calls.push(args);
      }) as never);
    }
    const target = await serve(leakyUpstream);
    const user = await signIn();
    await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${target.port}/`));
    expect(calls.length).toBeGreaterThan(0);
    expectNoSecrets(inspect(calls, { depth: 10 }));
  });

  it('is not in the result of the assertions test endpoint, and header checks still work', async () => {
    const target = await serve(leakyUpstream);
    const user = await signIn();
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
    const saved = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.body.data.id,
      name: 'Leaky',
      urlTemplate: `http://127.0.0.1:${target.port}/`,
    });
    const id = saved.body.data.id as string;
    const put = await user.browser.put(`${user.base}/requests/${id}/assertions`).send({
      assertions: [
        { type: 'header', name: 'Set-Cookie', operator: 'exists' },
        { type: 'header', name: 'Set-Cookie', operator: 'contains', expected: 'HttpOnly' },
        { type: 'header', name: 'X-Request-Id', operator: 'equals', expected: 'visible-id-1' },
      ],
    });
    expect(put.status, put.text).toBe(200);

    const run = await user.browser.post(`${user.base}/requests/${id}/test`).send({});
    expect(run.status, run.text).toBe(200);
    // The test result embeds the execution result: it must be redacted too.
    expectNoSecrets(run.text);
    const statuses = (run.body.data.results as { status: string }[]).map((r) => r.status);
    expect(statuses).toEqual(['passed', 'passed', 'passed']);
  });
});
