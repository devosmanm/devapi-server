import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import {
  APP_ORIGIN,
  cleanupTestData,
  createCollection,
  registerWithWorkspace,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../tests/helpers.js';
import { pullValues } from './extract-values.js';
import type { ExtractRule } from '../requests/index.js';

// "Save a value from the response": a request can copy one value of its response (a JSON field or
// a header) into an environment variable, so the next request can use it as {{name}}.

const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });
const servers: TestServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

const TOKEN = 'TOKEN-abc-123-SECRET';

type Seen = { url: string; headers: Record<string, string | string[] | undefined> };
/** An upstream like a login API: /login answers with a token, anything else echoes what it got. */
async function upstream() {
  const seen: Seen[] = [];
  const server = await startServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    if (req.url === '/login') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('X-Session', 'sess-777');
      res.end(JSON.stringify({ token: TOKEN, user: { id: 7, admin: true }, items: [{ n: 'x' }] }));
      return;
    }
    res.end('ok');
  });
  servers.push(server);
  return { seen, origin: `http://127.0.0.1:${server.port}` };
}

async function looseUser() {
  const browser = request.agent(looseApp).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('extract'), password: TEST_PASSWORD });
  if (registered.status !== 201) throw new Error(`Test setup: register ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  const workspaceId = workspaces.body.data[0].id as string;
  return { browser, workspaceId, base: `/api/v1/workspaces/${workspaceId}` };
}
type LooseUser = Awaited<ReturnType<typeof looseUser>>;

const v = (key: string, value: string, isSecret = false) => ({ key, value, isSecret });
async function makeEnv(user: LooseUser, name: string, variables: object[]) {
  const res = await user.browser.post(`${user.base}/environments`).send({ name, variables });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string };
}
const readEnv = async (user: LooseUser, id: string) => {
  const res = await user.browser.get(`${user.base}/environments/${id}`);
  return res.body.data.variables as { key: string; value: string; isSecret: boolean }[];
};
const snapshot = (urlTemplate: string, extract: unknown, extra: Record<string, unknown> = {}) => ({
  method: 'GET',
  urlTemplate,
  config: { queryParams: [], headers: [], body: { type: 'none' }, extract, ...extra },
});
const send = (user: LooseUser, body: object) =>
  user.browser.post(`${user.base}/executions`).send(body);

const rules = {
  token: { from: 'jsonPath', path: '$.token', variable: 'token', secret: true },
  userId: { from: 'jsonPath', path: '$.user.id', variable: 'userId', secret: false },
  session: { from: 'header', name: 'x-session', variable: 'session', secret: false },
} as const;

// ---- Reading the value (no database) ---------------------------------------------------------

describe('reading a value from a response', () => {
  const response = (body: unknown, extra: Record<string, unknown> = {}) => ({
    headers: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Request-Id', value: 'req-1' },
    ],
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    bodyTruncated: false,
    contentType: 'application/json',
    ...extra,
  });
  const pull = (rule: ExtractRule, res = response({ a: { b: 'deep' } })) =>
    pullValues([rule], res)[0]!;
  const json = (path: string): ExtractRule => ({
    from: 'jsonPath',
    path,
    variable: 'v',
    secret: false,
  });

  it('reads a string, a number and a true/false as text', () => {
    const res = response({ s: 'hi', n: 42.5, b: false });
    expect(pull(json('$.s'), res)).toMatchObject({ ok: true, value: 'hi' });
    expect(pull(json('$.n'), res)).toMatchObject({ ok: true, value: '42.5' });
    expect(pull(json('$.b'), res)).toMatchObject({ ok: true, value: 'false' });
  });

  it('follows nested names and array positions', () => {
    const res = response({ data: { items: [{ id: 'first' }, { id: 'second' }] } });
    expect(pull(json('$.data.items[1].id'), res)).toMatchObject({ ok: true, value: 'second' });
  });

  it('says when the value is not there, or is not a single simple value', () => {
    const res = response({ o: { x: 1 }, none: null, list: [1] });
    expect(pull(json('$.missing'), res)).toMatchObject({ ok: false, status: 'not_found' });
    expect(pull(json('$.o'), res)).toMatchObject({ ok: false, status: 'not_simple' });
    expect(pull(json('$.none'), res)).toMatchObject({ ok: false, status: 'not_simple' });
    expect(pull(json('$.list'), res)).toMatchObject({ ok: false, status: 'not_simple' });
  });

  it('refuses a value longer than a variable can hold, rather than cutting it', () => {
    const res = response({ long: 'x'.repeat(4097) });
    expect(pull(json('$.long'), res)).toMatchObject({ ok: false, status: 'too_long' });
    const exact = response({ long: 'x'.repeat(4096) });
    expect(pull(json('$.long'), exact)).toMatchObject({ ok: true });
  });

  it('reads a header by name, in any letter case', () => {
    const rule: ExtractRule = {
      from: 'header',
      name: 'x-REQUEST-id',
      variable: 'v',
      secret: false,
    };
    expect(pull(rule)).toMatchObject({ ok: true, value: 'req-1' });
    expect(pull({ ...rule, name: 'X-Nope' })).toMatchObject({ ok: false, status: 'not_found' });
  });

  it('does not read from a body that is not complete valid JSON', () => {
    expect(pull(json('$.a'), response('not json'))).toMatchObject({ status: 'not_found' });
    expect(pull(json('$.a'), response({ a: 'x' }, { bodyTruncated: true }))).toMatchObject({
      status: 'not_found',
    });
    expect(
      pull(
        json('$.a'),
        response('', { body: Buffer.from([0, 1, 2]), contentType: 'application/octet-stream' }),
      ),
    ).toMatchObject({ status: 'not_found' });
  });

  it('cannot reach into a prototype', () => {
    expect(pull(json('$.constructor'))).toMatchObject({ ok: false });
    expect(pull(json("$['__proto__']"))).toMatchObject({ ok: false });
  });
});

// ---- Saving it (real API and database) -------------------------------------------------------

describe('saving values into the selected environment', () => {
  it('copies the values, keeps a secret encrypted, and never returns the secret', async () => {
    const user = await looseUser();
    const target = await upstream();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin)]);

    const res = await send(user, {
      request: snapshot('{{baseUrl}}/login', [rules.token, rules.userId, rules.session]),
      environmentId: env.id,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.extractions).toEqual([
      { variable: 'token', secret: true, status: 'saved' },
      { variable: 'userId', secret: false, status: 'saved' },
      { variable: 'session', secret: false, status: 'saved' },
    ]);
    // The report never carries a value.
    expect(JSON.stringify(res.body.data.extractions)).not.toContain(TOKEN);

    const stored = await readEnv(user, env.id);
    const byKey = Object.fromEntries(stored.map((row) => [row.key, row]));
    expect(byKey['baseUrl']).toMatchObject({ value: target.origin, isSecret: false });
    expect(byKey['userId']).toMatchObject({ value: '7', isSecret: false });
    expect(byKey['session']).toMatchObject({ value: 'sess-777', isSecret: false });
    // The secret is stored hidden: the API shows the mask, never the token.
    expect(byKey['token']!.isSecret).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
  });

  it('lets the next request use the saved value, even a secret', async () => {
    const user = await looseUser();
    const target = await upstream();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin)]);
    await send(user, {
      request: snapshot('{{baseUrl}}/login', [rules.token]),
      environmentId: env.id,
    });

    const next = await send(user, {
      request: snapshot('{{baseUrl}}/me', undefined, {
        headers: [{ key: 'Authorization', value: 'Bearer {{token}}', enabled: true }],
      }),
      environmentId: env.id,
    });

    expect(next.body.data.outcome).toBe('response');
    expect(target.seen.at(-1)!.url).toBe('/me');
    expect(target.seen.at(-1)!.headers['authorization']).toBe(`Bearer ${TOKEN}`);
  });

  it('overwrites an existing variable and leaves the others (including secrets) as they were', async () => {
    const user = await looseUser();
    const target = await upstream();
    const env = await makeEnv(user, 'Local', [
      v('baseUrl', target.origin),
      v('userId', 'old'),
      v('apiKey', 'KEEP-THIS-SECRET', true),
    ]);

    await send(user, {
      request: snapshot('{{baseUrl}}/login', [rules.userId]),
      environmentId: env.id,
    });

    const stored = await readEnv(user, env.id);
    expect(stored.map((row) => row.key)).toEqual(['baseUrl', 'userId', 'apiKey']);
    expect(stored.find((row) => row.key === 'userId')!.value).toBe('7');
    // The untouched secret still works.
    const check = await send(user, {
      request: snapshot('{{baseUrl}}/who', undefined, {
        headers: [{ key: 'X-Api-Key', value: '{{apiKey}}', enabled: true }],
      }),
      environmentId: env.id,
    });
    expect(check.body.data.outcome).toBe('response');
    expect(target.seen.at(-1)!.headers['x-api-key']).toBe('KEEP-THIS-SECRET');
  });

  it('can turn a plain variable into a secret and back, replacing the value each time', async () => {
    const user = await looseUser();
    const target = await upstream();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin), v('session', 'old')]);
    const asSecret = { ...rules.session, secret: true };
    await send(user, {
      request: snapshot('{{baseUrl}}/login', [asSecret]),
      environmentId: env.id,
    });
    expect((await readEnv(user, env.id)).find((r) => r.key === 'session')!.isSecret).toBe(true);
    await send(user, {
      request: snapshot('{{baseUrl}}/login', [rules.session]),
      environmentId: env.id,
    });
    const row = (await readEnv(user, env.id)).find((r) => r.key === 'session')!;
    expect(row).toMatchObject({ isSecret: false, value: 'sess-777' });
  });

  it('works for a saved request, using its stored rows', async () => {
    const user = await looseUser();
    const target = await upstream();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin)]);
    const collection = (await user.browser.post(`${user.base}/collections`).send({ name: 'C' }))
      .body.data as { id: string };
    const saved = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.id,
      name: 'Login',
      method: 'GET',
      urlTemplate: '{{baseUrl}}/login',
      config: { extract: [rules.token, rules.userId] },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.data.config.extract).toHaveLength(2);

    const res = await send(user, { requestId: saved.body.data.id, environmentId: env.id });

    expect(res.body.data.extractions.map((e: { status: string }) => e.status)).toEqual([
      'saved',
      'saved',
    ]);
    const stored = await readEnv(user, env.id);
    expect(stored.map((row) => row.key).sort()).toEqual(['baseUrl', 'token', 'userId']);
  });

  it('reports each row on its own: one that is not found does not stop the others', async () => {
    const user = await looseUser();
    const target = await upstream();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin)]);
    const res = await send(user, {
      request: snapshot('{{baseUrl}}/login', [
        { from: 'jsonPath', path: '$.nope', variable: 'a', secret: false },
        { from: 'jsonPath', path: '$.user', variable: 'b', secret: false },
        rules.userId,
      ]),
      environmentId: env.id,
    });
    expect(res.body.data.extractions).toEqual([
      { variable: 'a', secret: false, status: 'not_found' },
      { variable: 'b', secret: false, status: 'not_simple' },
      { variable: 'userId', secret: false, status: 'saved' },
    ]);
    expect((await readEnv(user, env.id)).map((row) => row.key)).toEqual(['baseUrl', 'userId']);
  });

  it('says so, and saves nothing, when no environment is selected', async () => {
    const user = await looseUser();
    const target = await upstream();
    const res = await send(user, { request: snapshot(`${target.origin}/login`, [rules.userId]) });
    expect(res.status).toBe(200);
    expect(res.body.data.extractions).toEqual([
      { variable: 'userId', secret: false, status: 'no_environment' },
    ]);
  });

  it('stops adding new variables when the environment is full, but still updates old ones', async () => {
    const user = await looseUser();
    const target = await upstream();
    const filler = Array.from({ length: 99 }, (_, i) => v(`k${i}`, String(i)));
    const env = await makeEnv(user, 'Full', [v('baseUrl', target.origin), ...filler]);
    const res = await send(user, {
      request: snapshot('{{baseUrl}}/login', [rules.userId, { ...rules.session, variable: 'k1' }]),
      environmentId: env.id,
    });
    expect(res.body.data.extractions).toEqual([
      { variable: 'userId', secret: false, status: 'limit' },
      { variable: 'k1', secret: false, status: 'saved' },
    ]);
    const stored = await readEnv(user, env.id);
    expect(stored).toHaveLength(100);
    expect(stored.find((row) => row.key === 'k1')!.value).toBe('sess-777');
  });

  it('adds no extraction report to a request that has no rows', async () => {
    const user = await looseUser();
    const target = await upstream();
    const res = await send(user, { request: snapshot(`${target.origin}/login`, undefined) });
    expect(res.body.data.extractions).toBeUndefined();
  });

  it("cannot write into another workspace's environment", async () => {
    const owner = await looseUser();
    const stranger = await looseUser();
    const target = await upstream();
    const env = await makeEnv(owner, 'Private', [v('baseUrl', target.origin)]);

    const res = await send(stranger, {
      request: snapshot(`${target.origin}/login`, [rules.userId]),
      environmentId: env.id,
    });

    expect(res.status).toBe(404);
    expect(target.seen).toHaveLength(0);
    expect((await readEnv(owner, env.id)).map((row) => row.key)).toEqual(['baseUrl']);
  });
});

// ---- What a request may hold -----------------------------------------------------------------

describe('the rows are checked when a request is saved', () => {
  async function save(extract: unknown) {
    const user = await registerWithWorkspace();
    const collection = await createCollection(user);
    return user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.id,
      name: 'R',
      config: { extract },
    });
  }

  it('accepts a valid row and returns it as sent', async () => {
    const res = await save([rules.token]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.config.extract).toEqual([rules.token]);
  });

  it.each([
    ['a variable name that is not valid', [{ ...rules.userId, variable: '1bad name' }]],
    ['a path that is not a JSON path', [{ ...rules.userId, path: 'user.id' }]],
    ['a path with a wildcard', [{ ...rules.userId, path: '$.items[*].id' }]],
    ['two rows for one variable', [rules.userId, { ...rules.session, variable: 'userId' }]],
    ['a header name that is not valid', [{ ...rules.session, name: 'bad header' }]],
    ['an unknown source', [{ from: 'cookie', name: 'a', variable: 'a', secret: false }]],
    ['an extra field', [{ ...rules.userId, script: 'process.exit()' }]],
    ['a missing secret flag', [{ from: 'jsonPath', path: '$.a', variable: 'a' }]],
    [
      'more than 20 rows',
      Array.from({ length: 21 }, (_, i) => ({ ...rules.userId, variable: `v${i}` })),
    ],
  ])('refuses %s', async (_name, extract) => {
    const res = await save(extract);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('forgets the rows when the list is emptied', async () => {
    const user = await registerWithWorkspace();
    const collection = await createCollection(user);
    const created = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.id,
      name: 'R',
      config: { extract: [rules.token] },
    });
    const updated = await user.browser
      .patch(`${user.base}/requests/${created.body.data.id}`)
      .send({ config: { extract: [] } });
    expect(updated.status).toBe(200);
    expect(updated.body.data.config.extract).toBeUndefined();
  });
});
