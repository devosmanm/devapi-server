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
import { MAX_ASSERTIONS_PER_REQUEST } from '../../shared/limits.js';
import {
  APP_ORIGIN,
  cleanupTestData,
  registerWithWorkspace,
  TEST_PASSWORD,
  uniqueEmail,
  type TestUser,
} from '../../tests/helpers.js';

// The app here can reach servers on this machine (a constructor argument in test code only).
const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });

const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

async function target(
  reply: {
    status?: number;
    body?: string;
    headers?: Record<string, string | string[]>;
    delayMs?: number;
  } = {},
) {
  const seen: Record<string, string | string[] | undefined>[] = [];
  const server = await startServer((req, res) => {
    seen.push(req.headers);
    setTimeout(() => {
      res.statusCode = reply.status ?? 200;
      for (const [name, value] of Object.entries(
        reply.headers ?? { 'content-type': 'application/json' },
      )) {
        res.setHeader(name, value);
      }
      res.end(reply.body ?? JSON.stringify({ user: { name: 'Ada', id: 7 }, items: [1, 2, 3] }));
    }, reply.delayMs ?? 0);
  });
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.port}`, seen };
}

async function looseUser() {
  const browser = request.agent(looseApp).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('assert'), password: TEST_PASSWORD });
  if (registered.status !== 201)
    throw new Error(`Test setup: register failed with ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  const workspaceId = workspaces.body.data[0].id as string;
  return {
    browser,
    userId: registered.body.data.user.id as string,
    workspaceId,
    base: `/api/v1/workspaces/${workspaceId}`,
  };
}

async function savedRequest(
  user: Pick<TestUser, 'browser' | 'base'>,
  extra: Record<string, unknown> = {},
) {
  const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
  const res = await user.browser.post(`${user.base}/requests`).send({
    collectionId: collection.body.data.id,
    name: 'Get user',
    urlTemplate: 'https://example.test/',
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

const put = (user: Pick<TestUser, 'browser' | 'base'>, id: string, assertions: unknown) =>
  user.browser.put(`${user.base}/requests/${id}/assertions`).send({ assertions });
const list = async (user: Pick<TestUser, 'browser' | 'base'>, id: string) =>
  (await user.browser.get(`${user.base}/requests/${id}/assertions`)).body.data as Record<
    string,
    unknown
  >[];
const runTest = (user: Pick<TestUser, 'browser' | 'base'>, id: string, body: object = {}) =>
  user.browser.post(`${user.base}/requests/${id}/test`).send(body);

const status = (expected: number, over: object = {}) => ({
  type: 'status',
  operator: 'equals',
  expected,
  ...over,
});
const ALL_FIVE = [
  status(200),
  { type: 'duration', operator: 'lessThan', expected: 5000 },
  { type: 'bodyContains', operator: 'contains', expected: 'Ada' },
  { type: 'jsonPath', path: '$.user.name', operator: 'equals', expected: 'Ada' },
  { type: 'header', name: 'Content-Type', operator: 'contains', expected: 'json' },
];

describe('saving assertions', () => {
  it('stores all five kinds and returns them in order with ids', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    const res = await put(user, id, ALL_FIVE);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.data.map((a: { type: string }) => a.type)).toEqual([
      'status',
      'duration',
      'bodyContains',
      'jsonPath',
      'header',
    ]);
    for (const a of res.body.data) {
      expect(a.id).toEqual(expect.any(String));
      expect(a.enabled).toBe(true);
    }
    expect(await list(user, id)).toEqual(res.body.data);
    expect(res.body.data[3]).toMatchObject({
      path: '$.user.name',
      operator: 'equals',
      expected: 'Ada',
    });
    expect(res.body.data[4]).toMatchObject({
      name: 'Content-Type',
      operator: 'contains',
      expected: 'json',
    });
  });

  it('keeps every kind of expected value exactly, including null, false, 0 and "no value"', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    const input = [
      { type: 'jsonPath', path: '$.a', operator: 'equals', expected: null },
      { type: 'jsonPath', path: '$.b', operator: 'equals', expected: false },
      { type: 'jsonPath', path: '$.c', operator: 'notEquals', expected: 0 },
      { type: 'jsonPath', path: '$.d', operator: 'equals', expected: '' },
      { type: 'jsonPath', path: '$.e', operator: 'exists' },
      { type: 'jsonPath', path: '$.f', operator: 'notExists' },
      { type: 'header', name: 'X-A', operator: 'exists', enabled: false },
      { type: 'header', name: 'X-B', operator: 'notExists' },
    ];
    await put(user, id, input);
    const stored = await list(user, id);
    expect(
      stored.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'id'))),
    ).toEqual(input.map((a) => ({ enabled: true, ...a })));
    // Absent means absent, not null.
    expect(stored[4]).not.toHaveProperty('expected');
  });

  it('replaces the whole list, and an empty list clears it', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    await put(user, id, [status(200), status(201)]);
    const second = await put(user, id, [status(404)]);
    expect(second.body.data).toHaveLength(1);
    expect(second.body.data[0].expected).toBe(404);
    expect((await put(user, id, [])).body.data).toEqual([]);
    expect(await prisma.testAssertion.count({ where: { savedRequestId: id } })).toBe(0);
  });

  it('accepts exactly the maximum and refuses one more', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    const many = (n: number) => Array.from({ length: n }, (_, i) => status(100 + i));
    expect((await put(user, id, many(MAX_ASSERTIONS_PER_REQUEST))).status).toBe(200);
    expect((await put(user, id, many(MAX_ASSERTIONS_PER_REQUEST + 1))).status).toBe(400);
    expect(await list(user, id)).toHaveLength(MAX_ASSERTIONS_PER_REQUEST); // unchanged by the refusal
  });

  it('goes away with its request', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    await put(user, id, ALL_FIVE);
    await user.browser.delete(`${user.base}/requests/${id}`);
    expect(await prisma.testAssertion.count({ where: { savedRequestId: id } })).toBe(0);
  });

  it('is a 404 for an unknown or malformed request id', async () => {
    const user = await registerWithWorkspace();
    for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      expect((await user.browser.get(`${user.base}/requests/${id}/assertions`)).status).toBe(404);
      expect((await put(user, id, [])).status).toBe(404);
      expect((await runTest(user, id)).status).toBe(404);
    }
  });
});

describe('what is refused', () => {
  const cases: [string, unknown, string?][] = [
    ['an operator the type does not allow', status(200, { operator: 'contains' })],
    ['a status below 100', status(99)],
    ['a status above 599', status(600)],
    ['a fractional status', status(200.5)],
    ['a zero duration', { type: 'duration', operator: 'lessThan', expected: 0 }],
    ['a huge duration', { type: 'duration', operator: 'lessThan', expected: 600_001 }],
    ['an empty text', { type: 'bodyContains', operator: 'contains', expected: '' }],
    [
      'a text over 1000 characters',
      { type: 'bodyContains', operator: 'contains', expected: 'x'.repeat(1001) },
    ],
    [
      'a recursive path',
      { type: 'jsonPath', path: '$..a', operator: 'exists' },
      'assertions.0.path',
    ],
    [
      'a path that does not start with $',
      { type: 'jsonPath', path: 'a.b', operator: 'exists' },
      'assertions.0.path',
    ],
    [
      'a filter path',
      { type: 'jsonPath', path: '$.a[?(@.b)]', operator: 'exists' },
      'assertions.0.path',
    ],
    [
      'an expression as a path',
      { type: 'jsonPath', path: "$.a'];process.exit();//", operator: 'exists' },
      'assertions.0.path',
    ],
    [
      'an equals with no value',
      { type: 'jsonPath', path: '$.a', operator: 'equals' },
      'assertions.0.expected',
    ],
    [
      'an exists with a value',
      { type: 'jsonPath', path: '$.a', operator: 'exists', expected: 1 },
      'assertions.0.expected',
    ],
    [
      'an object as a value',
      { type: 'jsonPath', path: '$.a', operator: 'equals', expected: { a: 1 } },
    ],
    ['an array as a value', { type: 'jsonPath', path: '$.a', operator: 'equals', expected: [1] }],
    [
      'a bad header name',
      { type: 'header', name: 'Bad Name', operator: 'exists' },
      'assertions.0.name',
    ],
    [
      'a header equals with no value',
      { type: 'header', name: 'X-A', operator: 'equals' },
      'assertions.0.expected',
    ],
    [
      'a header exists with a value',
      { type: 'header', name: 'X-A', operator: 'exists', expected: 'x' },
      'assertions.0.expected',
    ],
    ['an unknown type', { type: 'script', operator: 'equals', expected: 'process.exit()' }],
    ['code in an extra field', status(200, { script: 'process.exit()' })],
    ['a regular expression type', { type: 'regex', pattern: '(a+)+$' }],
    ['no type', { operator: 'equals', expected: 200 }],
  ];

  it.each(cases)('%s', async (_label, assertion, field) => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    await put(user, id, [status(200)]);
    const res = await put(user, id, [assertion]);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    if (field)
      expect(res.body.error.details.map((d: { field: string }) => d.field)).toContain(field);
    // Nothing was changed.
    expect(await list(user, id)).toHaveLength(1);
  });

  it('refuses a body that is not exactly { assertions: [...] }', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    for (const body of [{}, { assertions: 'x' }, { assertions: [], workspaceId: 'x' }, []]) {
      const res = await user.browser.put(`${user.base}/requests/${id}/assertions`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe('who can see and change assertions', () => {
  it("does not show, change or run another user's assertions", async () => {
    const [a, b] = [await looseUser(), await looseUser()];
    const t = await target();
    const id = await savedRequest(a, { urlTemplate: `${t.origin}/` });
    await put(a, id, [status(200)]);

    // B asks through A's workspace (not a member) and through B's own (request not found there).
    const attempts = [
      b.browser.get(`${a.base}/requests/${id}/assertions`),
      b.browser.put(`${a.base}/requests/${id}/assertions`).send({ assertions: [status(500)] }),
      b.browser.post(`${a.base}/requests/${id}/test`).send({}),
      b.browser.get(`${b.base}/requests/${id}/assertions`),
      b.browser.put(`${b.base}/requests/${id}/assertions`).send({ assertions: [status(500)] }),
      b.browser.post(`${b.base}/requests/${id}/test`).send({}),
    ];
    for (const res of await Promise.all(attempts)) expect(res.status).toBe(404);

    expect(t.seen).toHaveLength(0); // nothing was sent on B's behalf
    const still = await list(a, id);
    expect(still).toHaveLength(1);
    expect(still[0]).toMatchObject({ expected: 200 });
  });

  it('requires sign-in', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    const other = (await registerWithWorkspace()).browser;
    await other.post('/api/v1/auth/logout');
    expect((await other.get(`${user.base}/requests/${id}/assertions`)).status).toBe(401);
    expect((await other.post(`${user.base}/requests/${id}/test`).send({})).status).toBe(401);
  });
});

describe('running a test', () => {
  it('sends the saved request and checks every assertion', async () => {
    const user = await looseUser();
    const t = await target({ headers: { 'content-type': 'application/json', 'x-trace': 'abc' } });
    const id = await savedRequest(user, { urlTemplate: `${t.origin}/users/7` });
    await put(user, id, [
      ...ALL_FIVE,
      { type: 'status', operator: 'equals', expected: 500 },
      status(200, { enabled: false }),
    ]);

    const res = await runTest(user, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { execution, results, summary } = res.body.data;
    expect(t.seen).toHaveLength(1);
    expect(execution.outcome).toBe('response');
    expect(execution.response.statusCode).toBe(200);
    expect(results.map((r: { status: string }) => r.status)).toEqual([
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'failed',
      'skipped',
    ]);
    expect(results[5].message).toBe('Expected status 500 but got 200.');
    expect(summary).toEqual({ total: 7, passed: 5, failed: 1, errors: 0, skipped: 1 });

    const stored = await list(user, id);
    expect(results.map((r: { assertionId: string }) => r.assertionId)).toEqual(
      stored.map((s) => s.id),
    );
  });

  it('judges an error status from the other server like any other answer', async () => {
    const user = await looseUser();
    const t = await target({ status: 404, body: '{"error":"nope"}' });
    const id = await savedRequest(user, { urlTemplate: `${t.origin}/` });
    await put(user, id, [
      status(404),
      { type: 'jsonPath', path: '$.error', operator: 'equals', expected: 'nope' },
    ]);
    const res = await runTest(user, id);
    expect(res.body.data.summary).toMatchObject({ passed: 2, failed: 0 });
  });

  it('says "error", not "failed", when a body cannot be checked', async () => {
    const user = await looseUser();
    const t = await target({ body: 'plain words', headers: { 'content-type': 'text/plain' } });
    const id = await savedRequest(user, { urlTemplate: `${t.origin}/` });
    await put(user, id, [
      { type: 'jsonPath', path: '$.a', operator: 'exists' },
      { type: 'bodyContains', operator: 'contains', expected: 'words' },
    ]);
    const res = await runTest(user, id);
    expect(res.body.data.results.map((r: { status: string }) => r.status)).toEqual([
      'error',
      'passed',
    ]);
    expect(res.body.data.summary).toMatchObject({ errors: 1, passed: 1 });
  });

  it('fails every enabled assertion when the request cannot be sent, with the reason', async () => {
    const user = await registerWithWorkspace(); // the shipped, strict app: loopback is blocked
    const id = await savedRequest(user, { urlTemplate: 'http://127.0.0.1:81/' });
    await put(user, id, [status(200), { type: 'duration', operator: 'lessThan', expected: 1000 }]);
    const res = await runTest(user, id);
    expect(res.status).toBe(200);
    expect(res.body.data.execution.outcome).toBe('transport_error');
    expect(res.body.data.results.map((r: { status: string }) => r.status)).toEqual([
      'failed',
      'failed',
    ]);
    expect(res.body.data.results[0].message).toContain('BLOCKED_DESTINATION');
  });

  it('needs at least one switched-on assertion, and sends nothing without one', async () => {
    const user = await looseUser();
    const t = await target();
    const id = await savedRequest(user, { urlTemplate: `${t.origin}/` });
    expect((await runTest(user, id)).status).toBe(422);
    await put(user, id, [status(200, { enabled: false })]);
    const res = await runTest(user, id);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/at least one switched-on assertion/);
    expect(t.seen).toHaveLength(0);
  });

  it('uses the selected environment, and refuses someone else’s', async () => {
    const [user, other] = [await looseUser(), await looseUser()];
    const t = await target();
    const env = await user.browser
      .post(`${user.base}/environments`)
      .send({ name: 'Local', variables: [{ key: 'baseUrl', value: t.origin, isSecret: false }] });
    const foreign = await other.browser.post(`${other.base}/environments`).send({ name: 'Theirs' });
    const id = await savedRequest(user, { urlTemplate: '{{baseUrl}}/ping' });
    await put(user, id, [status(200)]);

    const ok = await runTest(user, id, { environmentId: env.body.data.id });
    expect(ok.body.data.summary.passed).toBe(1);
    expect(t.seen).toHaveLength(1);

    expect((await runTest(user, id, { environmentId: foreign.body.data.id })).status).toBe(404);
    expect((await runTest(user, id)).status).toBe(422); // unresolved {{baseUrl}} with no environment
    expect(t.seen).toHaveLength(1);
  });

  it('keeps credentials out of the results: the stored header is sent but never shown', async () => {
    const user = await looseUser();
    const t = await target({
      headers: { 'content-type': 'application/json', 'set-cookie': 'sid=SECRET-COOKIE' },
    });
    const id = await savedRequest(user, {
      urlTemplate: `${t.origin}/`,
      config: {
        queryParams: [],
        headers: [{ key: 'Authorization', value: 'Bearer SECRET-TOKEN', enabled: true }],
        body: { type: 'none' },
      },
    });
    await put(user, id, [
      { type: 'header', name: 'Set-Cookie', operator: 'equals', expected: 'sid=WRONG' },
    ]);
    const res = await runTest(user, id);
    expect(t.seen[0]!['authorization']).toBe('Bearer SECRET-TOKEN');
    const results = JSON.stringify(res.body.data.results);
    expect(results).not.toContain('SECRET-COOKIE');
    expect(results).not.toContain('SECRET-TOKEN');
    expect(res.body.data.results[0].status).toBe('failed');
  });

  it('records the run in the sanitized history like any other send', async () => {
    const user = await looseUser();
    const t = await target();
    const id = await savedRequest(user, {
      urlTemplate: `${t.origin}/secret-path?page=SECRET-QUERY`,
    });
    await put(user, id, [status(200)]);
    await runTest(user, id);
    const rows = await prisma.requestRun.findMany({ where: { workspaceId: user.workspaceId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.url).toBe(`${t.origin}/secret-path`);
  });

  it('rejects unknown fields in the test request', async () => {
    const user = await looseUser();
    const id = await savedRequest(user);
    await put(user, id, [status(200)]);
    for (const body of [
      { userId: 'x' },
      { workspaceId: 'x' },
      { environmentId: 'not-a-uuid' },
      { assertions: [] },
    ]) {
      expect((await runTest(user, id, body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe('database rules', () => {
  const base = (id: string) => ({ savedRequestId: id, sortOrder: 0, enabled: true, target: '' });

  it('refuses rows outside the allow-list', async () => {
    const user = await registerWithWorkspace();
    const id = await savedRequest(user);
    const bad: Record<string, object> = {
      'status with a text value': {
        ...base(id),
        type: 'STATUS',
        operator: 'EQUALS',
        expectedValue: '200',
      },
      'status with a target': {
        ...base(id),
        type: 'STATUS',
        operator: 'EQUALS',
        expectedValue: 200,
        target: 'x',
      },
      'status with CONTAINS': {
        ...base(id),
        type: 'STATUS',
        operator: 'CONTAINS',
        expectedValue: 200,
      },
      'duration with EQUALS': {
        ...base(id),
        type: 'DURATION',
        operator: 'EQUALS',
        expectedValue: 5,
      },
      'body contains with a number': {
        ...base(id),
        type: 'BODY_CONTAINS',
        operator: 'CONTAINS',
        expectedValue: 5,
      },
      'json path with no path': { ...base(id), type: 'JSON_PATH', operator: 'EXISTS' },
      'json path equals with an object': {
        ...base(id),
        type: 'JSON_PATH',
        operator: 'EQUALS',
        target: '$.a',
        expectedValue: { a: 1 },
      },
      'json path exists with a value': {
        ...base(id),
        type: 'JSON_PATH',
        operator: 'EXISTS',
        target: '$.a',
        expectedValue: 1,
      },
      'header with no name': { ...base(id), type: 'HEADER', operator: 'EXISTS' },
      'header equals with a number': {
        ...base(id),
        type: 'HEADER',
        operator: 'EQUALS',
        target: 'X',
        expectedValue: 5,
      },
      'a long target': { ...base(id), type: 'HEADER', operator: 'EXISTS', target: 'x'.repeat(201) },
      'a long text': {
        ...base(id),
        type: 'BODY_CONTAINS',
        operator: 'CONTAINS',
        expectedValue: 'x'.repeat(1001),
      },
      'a negative order': {
        ...base(id),
        sortOrder: -1,
        type: 'STATUS',
        operator: 'EQUALS',
        expectedValue: 200,
      },
    };
    for (const [label, data] of Object.entries(bad)) {
      await expect(prisma.testAssertion.create({ data: data as never }), label).rejects.toThrow();
    }
    await expect(
      prisma.testAssertion.create({
        data: { ...base(id), type: 'STATUS', operator: 'EQUALS', expectedValue: 200 },
      }),
    ).resolves.toBeDefined();
  });
});
