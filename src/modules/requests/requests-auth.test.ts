import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';

// FR-07: the authentication helper, end to end. The app here can reach servers on this machine (a
// constructor argument in test code only); everything else is the shipped code.
const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });

const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

type Seen = { url: string; headers: Record<string, string | string[] | undefined> };
async function recorder(status = 200) {
  const seen: Seen[] = [];
  const server = await startServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    res.statusCode = status;
    res.end('ok');
  });
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.port}`, seen, port: server.port };
}

async function looseUser() {
  const browser = request.agent(looseApp).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('auth'), password: TEST_PASSWORD });
  if (registered.status !== 201)
    throw new Error(`Test setup: register failed with ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  const workspaceId = workspaces.body.data[0].id as string;
  return { browser, workspaceId, base: `/api/v1/workspaces/${workspaceId}` };
}
type User = Awaited<ReturnType<typeof looseUser>>;

// Just the parts these tests look at.
type MaskedField = { value: string; secretId?: string };
type MaskedAuth = {
  type: string;
  token?: MaskedField;
  password?: MaskedField;
  value?: MaskedField;
};
type StoredField = { value: string; secret?: { id: string; envelope: Record<string, unknown> } };
type StoredAuthJson = { token: StoredField; value: StoredField };

const f = (value: string, secretId?: string) => ({ value, ...(secretId ? { secretId } : {}) });
const bearer = (token: string, secretId?: string) => ({
  type: 'bearer',
  token: f(token, secretId),
});
const basic = (username: string, password: string, secretId?: string) => ({
  type: 'basic',
  username,
  password: f(password, secretId),
});
const apiKey = (where: 'header' | 'query', name: string, value: string, secretId?: string) => ({
  type: 'apiKey',
  in: where,
  name,
  value: f(value, secretId),
});

async function collectionOf(user: User) {
  const res = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
  return res.body.data.id as string;
}
async function save(
  user: User,
  urlTemplate: string,
  auth: unknown,
  extra: Record<string, unknown> = {},
) {
  const res = await user.browser.post(`${user.base}/requests`).send({
    collectionId: await collectionOf(user),
    name: 'With auth',
    urlTemplate,
    config: {
      queryParams: [],
      headers: [],
      body: { type: 'none' },
      ...(auth ? { auth } : {}),
      ...extra,
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as {
    id: string;
    collectionId: string;
    config: { auth?: MaskedAuth };
  };
}
const send = (user: User, body: object) => user.browser.post(`${user.base}/executions`).send(body);
const storedJson = async (id: string) =>
  JSON.stringify((await prisma.savedRequest.findUniqueOrThrow({ where: { id } })).configJson);
const storedAuth = async (id: string) =>
  (
    (await prisma.savedRequest.findUniqueOrThrow({ where: { id } })).configJson as {
      auth?: StoredAuthJson;
    }
  ).auth;

describe('saving and reading an auth setting', () => {
  it('encrypts each kind of credential and returns only the mask and an id', async () => {
    const user = await looseUser();
    const cases = [
      { auth: bearer('SECRET-BEARER'), plain: 'SECRET-BEARER' },
      { auth: basic('ada', 'SECRET-PASSWORD'), plain: 'SECRET-PASSWORD' },
      { auth: apiKey('header', 'X-Partner-Key', 'SECRET-APIKEY'), plain: 'SECRET-APIKEY' },
      { auth: apiKey('query', 'api_key', 'SECRET-QUERYKEY'), plain: 'SECRET-QUERYKEY' },
    ];
    for (const { auth, plain } of cases) {
      const saved = await save(user, 'https://api.example.com/', auth);
      // What comes back: the mask, never the value.
      expect(JSON.stringify(saved)).not.toContain(plain);
      expect(JSON.stringify(saved.config.auth)).toContain(SECRET_MASK);
      // What is stored: an envelope, an empty readable value, never the value.
      expect(await storedJson(saved.id)).not.toContain(plain);
      const again = await user.browser.get(`${user.base}/requests/${saved.id}`);
      expect(JSON.stringify(again.body)).not.toContain(plain);
      expect(again.body.data.config.auth).toEqual(saved.config.auth);
    }
  });

  it('shows the parts that are not secret: type, username, key name and where it goes', async () => {
    const user = await looseUser();
    const b = await save(user, 'https://a.test/', basic('ada', 'pw'));
    expect(b.config.auth).toMatchObject({
      type: 'basic',
      username: 'ada',
      password: { value: SECRET_MASK },
    });
    const k = await save(user, 'https://a.test/', apiKey('query', 'api_key', 'v'));
    expect(k.config.auth).toMatchObject({ type: 'apiKey', in: 'query', name: 'api_key' });
    const stored = (await storedAuth(k.id))!;
    expect(stored.value.value).toBe('');
    expect(stored.value.secret!.envelope).toMatchObject({ v: 1 });
  });

  it('keeps a variable reference readable and does not treat it as a secret', async () => {
    const user = await looseUser();
    const saved = await save(user, 'https://a.test/', bearer('{{apiToken}}'));
    expect(saved.config.auth).toEqual({ type: 'bearer', token: { value: '{{apiToken}}' } });
    expect((await storedAuth(saved.id))!.token.secret).toBeUndefined();
  });

  it('keeps the stored credential when the mask comes back with its id', async () => {
    const user = await looseUser();
    const saved = await save(user, 'https://a.test/', bearer('SECRET-KEEP'));
    const before = await storedAuth(saved.id);
    const res = await user.browser.patch(`${user.base}/requests/${saved.id}`).send({
      config: { queryParams: [], headers: [], body: { type: 'none' }, auth: saved.config.auth },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await storedAuth(saved.id)).toEqual(before);
  });

  it('replaces it when a new value is typed, and the old envelope is gone', async () => {
    const user = await looseUser();
    const saved = await save(user, 'https://a.test/', bearer('SECRET-OLD'));
    const before = await storedAuth(saved.id);
    const id = saved.config.auth!.token!.secretId as string;
    await user.browser.patch(`${user.base}/requests/${saved.id}`).send({
      config: {
        queryParams: [],
        headers: [],
        body: { type: 'none' },
        auth: bearer('SECRET-NEW', id),
      },
    });
    const after = await storedAuth(saved.id);
    expect(after!.token.secret!.id).not.toBe(before!.token.secret!.id);
    expect(await storedJson(saved.id)).not.toMatch(/SECRET-OLD|SECRET-NEW/);
  });

  it('removes it when the config has no auth, or the type is "none"', async () => {
    const user = await looseUser();
    for (const config of [
      { queryParams: [], headers: [], body: { type: 'none' } },
      { queryParams: [], headers: [], body: { type: 'none' }, auth: { type: 'none' } },
    ]) {
      const saved = await save(user, 'https://a.test/', bearer('SECRET-GONE'));
      const res = await user.browser.patch(`${user.base}/requests/${saved.id}`).send({ config });
      expect(res.status).toBe(200);
      expect(res.body.data.config).not.toHaveProperty('auth');
      expect(await storedAuth(saved.id)).toBeUndefined();
      expect(await storedJson(saved.id)).not.toContain('SECRET-GONE');
    }
  });

  it('copies the auth setting when a request is duplicated, and the copy can be sent', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-COPIED'));
    const copy = await user.browser.post(`${user.base}/requests/${saved.id}/duplicate`);
    expect(copy.status).toBe(201);
    expect(JSON.stringify(copy.body)).not.toContain('SECRET-COPIED');
    const res = await send(user, { requestId: copy.body.data.id });
    expect(res.body.data.outcome).toBe('response');
    expect(t.seen[0]!.headers['authorization']).toBe('Bearer SECRET-COPIED');
  });
});

describe('what saving refuses', () => {
  const config = (auth: unknown, extra: Record<string, unknown> = {}) => ({
    queryParams: [],
    headers: [],
    body: { type: 'none' },
    auth,
    ...extra,
  });
  const cases: [string, unknown, string?][] = [
    ['an unknown type', config({ type: 'oauth2', token: f('x') })],
    ['a token that is a plain string', config({ type: 'bearer', token: 'abc' })],
    ['an extra field in the setting', config({ type: 'bearer', token: f('x'), script: 'x' })],
    [
      'an extra field in a credential',
      config({ type: 'bearer', token: { value: 'x', plaintext: 'y' } }),
    ],
    ['an API key with no name', config(apiKey('header', '  ', 'v'))],
    [
      'an API key place that is not header or query',
      config({ type: 'apiKey', in: 'cookie', name: 'k', value: f('v') }),
    ],
    [
      'an API key header name that is not valid',
      config(apiKey('header', 'Bad Name', 'v')),
      'config.auth.name',
    ],
    ['a Basic username with a colon', config(basic('a:b', 'p')), 'config.auth.username'],
    [
      'Bearer next to an Authorization header',
      config(bearer('x'), {
        headers: [{ key: 'Authorization', value: 'Bearer typed', enabled: true }],
      }),
      'config.auth',
    ],
    [
      'an API key header that is also a header row',
      config(apiKey('header', 'x-key', 'v'), {
        headers: [{ key: 'X-Key', value: '1', enabled: true }],
      }),
      'config.auth',
    ],
    [
      'an API key parameter that is also a parameter row',
      config(apiKey('query', 'k', 'v'), { queryParams: [{ key: 'k', value: '1', enabled: true }] }),
      'config.auth',
    ],
    ['the mask with no id', config(bearer(SECRET_MASK)), 'config.auth.token.value'],
  ];

  it.each(cases)('%s', async (_label, body, field) => {
    const user = await looseUser();
    const saved = await save(user, 'https://a.test/', bearer('SECRET-STAYS'));
    const before = await storedJson(saved.id);
    const res = await user.browser
      .patch(`${user.base}/requests/${saved.id}`)
      .send({ config: body });
    expect([400, 422]).toContain(res.status);
    if (field)
      expect(res.body.error.details.map((d: { field: string }) => d.field)).toContain(field);
    expect(await storedJson(saved.id)).toBe(before); // nothing changed
    // The same on create.
    const created = await user.browser.post(`${user.base}/requests`).send({
      collectionId: saved.collectionId,
      name: 'x',
      urlTemplate: 'https://a.test/',
      config: body,
    });
    expect([400, 422]).toContain(created.status);
  });

  it('allows a switched-off Authorization header next to Bearer', async () => {
    const user = await looseUser();
    const saved = await save(user, 'https://a.test/', bearer('x'), {
      headers: [{ key: 'Authorization', value: 'old', enabled: false }],
    });
    expect(saved.id).toBeDefined();
  });

  it('refuses an id that belongs to another request or another user, and changes nothing', async () => {
    const [mine, theirs] = [await looseUser(), await looseUser()];
    const first = await save(mine, 'https://a.test/', bearer('SECRET-FIRST'));
    const second = await save(mine, 'https://a.test/', bearer('SECRET-SECOND'));
    const foreign = await save(theirs, 'https://a.test/', bearer('SECRET-THEIRS'));
    const stolenIds = [
      second.config.auth!.token!.secretId,
      foreign.config.auth!.token!.secretId,
    ] as string[];
    const before = await storedJson(first.id);

    for (const id of stolenIds) {
      const res = await mine.browser.patch(`${mine.base}/requests/${first.id}`).send({
        config: {
          queryParams: [],
          headers: [],
          body: { type: 'none' },
          auth: bearer(SECRET_MASK, id),
        },
      });
      expect(res.status).toBe(422);
      expect(res.body.error.details[0].field).toBe('config.auth.token.value');
    }
    expect(await storedJson(first.id)).toBe(before);
  });
});

describe('sending with an auth setting', () => {
  it('Bearer: the server receives the token, the browser never gets it back', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-BEARER'));
    const res = await send(user, { requestId: saved.id });
    expect(res.body.data.outcome).toBe('response');
    expect(t.seen[0]!.headers['authorization']).toBe('Bearer SECRET-BEARER');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-BEARER');
  });

  it('Basic: sends user:password in base64', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, basic('ada', 'p@ss:word'));
    await send(user, { requestId: saved.id });
    const expected = Buffer.from('ada:p@ss:word', 'utf8').toString('base64');
    expect(t.seen[0]!.headers['authorization']).toBe(`Basic ${expected}`);
  });

  it('API key in a header and in a query parameter', async () => {
    const user = await looseUser();
    const t = await recorder();
    const inHeader = await save(user, `${t.origin}/h`, apiKey('header', 'X-Partner-Key', 'KEY-H'));
    const inQuery = await save(user, `${t.origin}/q?page=1`, apiKey('query', 'api_key', 'KEY Q&1'));
    await send(user, { requestId: inHeader.id });
    await send(user, { requestId: inQuery.id });
    expect(t.seen[0]!.headers['x-partner-key']).toBe('KEY-H');
    expect(t.seen[1]!.url).toBe('/q?page=1&api_key=KEY+Q%261');
  });

  it('takes the credential from an environment variable, including a secret one', async () => {
    const user = await looseUser();
    const t = await recorder();
    const env = await user.browser.post(`${user.base}/environments`).send({
      name: 'Local',
      variables: [{ key: 'apiToken', value: 'SECRET-FROM-ENV', isSecret: true }],
    });
    const saved = await save(user, `${t.origin}/x`, bearer('{{apiToken}}'));
    const res = await send(user, { requestId: saved.id, environmentId: env.body.data.id });
    expect(res.body.data.outcome).toBe('response');
    expect(t.seen[0]!.headers['authorization']).toBe('Bearer SECRET-FROM-ENV');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-FROM-ENV');
    // Without the environment the variable is reported, nothing is sent.
    const missing = await send(user, { requestId: saved.id });
    expect(missing.status).toBe(422);
    expect(t.seen).toHaveLength(1);
  });

  it('an editor send: a masked credential is filled in from the saved request', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-SAVED'));
    const snapshot = {
      method: 'GET',
      urlTemplate: `${t.origin}/edited`,
      config: { queryParams: [], headers: [], body: { type: 'none' }, auth: saved.config.auth },
    };
    const res = await send(user, { request: snapshot, requestId: saved.id });
    expect(res.body.data.outcome).toBe('response');
    expect(t.seen[0]!.url).toBe('/edited'); // the edited URL, the saved credential
    expect(t.seen[0]!.headers['authorization']).toBe('Bearer SECRET-SAVED');
  });

  it('an editor send with a typed credential needs no saved request', async () => {
    const user = await looseUser();
    const t = await recorder();
    const res = await send(user, {
      request: {
        method: 'GET',
        urlTemplate: `${t.origin}/x`,
        config: { auth: bearer('typed-token') },
      },
    });
    expect(res.body.data.outcome).toBe('response');
    expect(t.seen[0]!.headers['authorization']).toBe('Bearer typed-token');
  });

  it('refuses a masked credential it cannot trace, and sends nothing', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-SAVED'));
    const snapshot = (auth: unknown, extra: object = {}) => ({
      request: { method: 'GET', urlTemplate: `${t.origin}/x`, config: { auth } },
      ...extra,
    });
    const noId = await send(user, snapshot(bearer(SECRET_MASK), { requestId: saved.id }));
    const noRequest = await send(user, snapshot(saved.config.auth));
    expect([noId.status, noRequest.status]).toEqual([422, 422]);
    expect(t.seen).toHaveLength(0);
  });

  it('switching the auth off sends no credential', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-OFF'));
    await send(user, {
      request: { method: 'GET', urlTemplate: `${t.origin}/x`, config: { auth: { type: 'none' } } },
      requestId: saved.id,
    });
    expect(t.seen[0]!.headers['authorization']).toBeUndefined();
  });
});

describe('credentials travel only over https to remote servers', () => {
  it('refuses http:// to a remote host and sends nothing, from a saved request and from the editor', async () => {
    const user = await looseUser();
    const saved = await save(user, 'http://api.example.invalid/x', bearer('SECRET-HTTP'));
    for (const body of [
      { requestId: saved.id },
      {
        request: {
          method: 'GET',
          urlTemplate: 'http://api.example.invalid/x',
          config: { auth: bearer('typed') },
        },
      },
    ]) {
      const res = await send(user, body);
      expect(res.status).toBe(422);
      expect(res.body.error.details[0]).toMatchObject({ field: 'config.auth' });
      expect(res.body.error.details[0].message).toMatch(/only sent over https/);
      expect(JSON.stringify(res.body)).not.toMatch(/SECRET-HTTP|typed/);
    }
  });

  it('still allows a local server over http://', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-LOCAL'));
    expect((await send(user, { requestId: saved.id })).body.data.outcome).toBe('response');
  });
});

describe('credentials do not follow a redirect to another server', () => {
  it('drops an API key header with a custom name, and Authorization too', async () => {
    const user = await looseUser();
    const target = await recorder();
    const redirector = await startServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', `http://127.0.0.1:${target.port}/landed`);
      res.end();
    });
    servers.push(redirector);
    const custom = await save(
      user,
      `http://127.0.0.1:${redirector.port}/go`,
      apiKey('header', 'X-Partner-Key', 'SECRET-CUSTOM'),
    );
    const auth = await save(
      user,
      `http://127.0.0.1:${redirector.port}/go`,
      bearer('SECRET-BEARER'),
    );

    expect((await send(user, { requestId: custom.id })).body.data.outcome).toBe('response');
    expect((await send(user, { requestId: auth.id })).body.data.outcome).toBe('response');
    expect(target.seen).toHaveLength(2);
    expect(target.seen[0]!.headers['x-partner-key']).toBeUndefined();
    expect(target.seen[1]!.headers['authorization']).toBeUndefined();
  });
});

describe('nothing leaks', () => {
  it('keeps credentials out of history and logs', async () => {
    const user = await looseUser();
    const t = await recorder();
    const info = vi.spyOn(logger, 'info');
    const error = vi.spyOn(logger, 'error');
    const saved = await save(
      user,
      `${t.origin}/path`,
      apiKey('query', 'api_key', 'SECRET-QUERY-KEY'),
    );
    await send(user, { requestId: saved.id });

    expect(t.seen[0]!.url).toContain('SECRET-QUERY-KEY'); // it WAS sent
    const rows = await prisma.requestRun.findMany({ where: { workspaceId: user.workspaceId } });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('SECRET-QUERY-KEY');
    expect(rows[0]!.url).toBe(`${t.origin}/path`);
    const history = await user.browser.get(`${user.base}/history`);
    expect(JSON.stringify(history.body)).not.toContain('SECRET-QUERY-KEY');

    const ours = [...info.mock.calls, ...error.mock.calls].filter(
      (call) => typeof (call[0] as { event?: unknown } | undefined)?.event === 'string',
    );
    expect(ours.length).toBeGreaterThan(0);
    expect(JSON.stringify(ours)).not.toContain('SECRET-QUERY-KEY');
  });

  it('reports a damaged saved credential clearly, without the value, and sends nothing', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-DAMAGED'));
    const row = await prisma.savedRequest.findUniqueOrThrow({ where: { id: saved.id } });
    const config = row.configJson as { auth: { token: { secret: { envelope: { tag: string } } } } };
    config.auth.token.secret.envelope.tag = 'AAAAAAAAAAAAAAAAAAAAAA==';
    await prisma.savedRequest.update({
      where: { id: saved.id },
      data: { configJson: config as never },
    });

    const res = await send(user, { requestId: saved.id });
    expect(res.status).toBe(409);
    expect(res.body.error.details[0].field).toBe('config.auth.token.value');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-DAMAGED');
    expect(t.seen).toHaveLength(0);
  });
});

describe('who can use a saved auth setting', () => {
  it('does not let another user send, or test, a request that carries it', async () => {
    const [owner, intruder] = [await looseUser(), await looseUser()];
    const t = await recorder();
    const saved = await save(owner, `${t.origin}/x`, bearer('SECRET-OWNER'));

    const attempts = [
      send(intruder, { requestId: saved.id }),
      send(intruder, {
        request: {
          method: 'GET',
          urlTemplate: `${t.origin}/x`,
          config: { auth: saved.config.auth },
        },
        requestId: saved.id,
      }),
      intruder.browser.post(`${intruder.base}/requests/${saved.id}/test`).send({}),
      intruder.browser.get(`${intruder.base}/requests/${saved.id}`),
      intruder.browser.get(`${owner.base}/requests/${saved.id}`),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('SECRET-OWNER');
    }
    expect(t.seen).toHaveLength(0);
  });

  it('works for a test run (assertions), through the same pipeline', async () => {
    const user = await looseUser();
    const t = await recorder();
    const saved = await save(user, `${t.origin}/x`, bearer('SECRET-TESTED'));
    await user.browser
      .put(`${user.base}/requests/${saved.id}/assertions`)
      .send({ assertions: [{ type: 'status', operator: 'equals', expected: 200 }] });
    const res = await user.browser.post(`${user.base}/requests/${saved.id}/test`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.summary).toMatchObject({ passed: 1, failed: 0 });
    expect(t.seen[0]!.headers['authorization']).toBe('Bearer SECRET-TESTED');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-TESTED');
  });
});
