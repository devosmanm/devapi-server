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
import {
  APP_ORIGIN,
  cleanupTestData,
  createCollection,
  createRequest,
  registerWithWorkspace,
  TEST_PASSWORD,
  uniqueEmail,
  type TestUser,
} from '../../tests/helpers.js';
import { pruneRuns } from './history.repository.js';
import { recordRun, type RecordRunInput } from './history.service.js';

// The app here can reach servers on this machine (a constructor argument in test code only).
const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });

const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

async function target(status = 200): Promise<TestServer> {
  const server = await startServer((_req, res) => {
    res.statusCode = status;
    res.end('hello');
  });
  servers.push(server);
  return server;
}

/** A signed-in user on the app that may reach local test servers. */
async function looseUser() {
  const browser = request.agent(looseApp).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('hist'), password: TEST_PASSWORD });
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

const snapshot = (url: string, extra: Record<string, unknown> = {}) => ({
  request: {
    method: 'GET',
    urlTemplate: url,
    config: { queryParams: [], headers: [], body: { type: 'none' }, ...extra },
  },
});

function run(user: { userId: string; workspaceId: string }, over: Partial<RecordRunInput> = {}) {
  return recordRun({
    workspaceId: user.workspaceId,
    userId: user.userId,
    savedRequest: null,
    method: 'GET',
    url: 'https://api.example.com/items',
    outcome: 'response',
    statusCode: 200,
    durationMs: 12,
    responseBytes: 5,
    bodyTruncated: false,
    errorCode: null,
    redirectCount: 0,
    ...over,
  });
}

async function listAll(user: {
  browser: { get: (u: string) => Promise<request.Response> };
  base: string;
}) {
  const res = await user.browser.get(`${user.base}/history?limit=100`);
  expect(res.status).toBe(200);
  return res.body.data.items as { id: string; url: string; requestName: string }[];
}

describe('recording runs', () => {
  it('records a run of a saved request with its name, status, size and time', async () => {
    const user = await looseUser();
    const server = await target(200);
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
    const saved = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.body.data.id,
      name: 'List items',
      urlTemplate: `http://127.0.0.1:${server.port}/v1/items`,
    });

    const sent = await user.browser
      .post(`${user.base}/executions`)
      .send({ requestId: saved.body.data.id });
    expect(sent.body.data.outcome).toBe('response');

    const history = await user.browser.get(`${user.base}/history`);
    expect(history.status).toBe(200);
    expect(history.body.data.items).toHaveLength(1);
    expect(history.body.data.nextCursor).toBeNull();
    expect(history.body.data.items[0]).toMatchObject({
      savedRequestId: saved.body.data.id,
      requestName: 'List items',
      method: 'GET',
      url: `http://127.0.0.1:${server.port}/v1/items`,
      outcome: 'response',
      statusCode: 200,
      responseBytes: 5,
      bodyTruncated: false,
      errorCode: null,
      redirectCount: 0,
    });
    expect(history.body.data.items[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('records an unsaved request with an empty name', async () => {
    const user = await looseUser();
    const server = await target(200);
    await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${server.port}/x`));
    const [entry] = await listAll(user);
    expect(entry).toMatchObject({ requestName: '', savedRequestId: null });
  });

  it('keeps 4xx and 5xx answers as responses with their exact status', async () => {
    const user = await looseUser();
    for (const status of [404, 503]) {
      const server = await target(status);
      await user.browser
        .post(`${user.base}/executions`)
        .send(snapshot(`http://127.0.0.1:${server.port}/`));
    }
    const res = await user.browser.get(`${user.base}/history`);
    const statuses = res.body.data.items.map((i: { statusCode: number }) => i.statusCode);
    expect(statuses.sort()).toEqual([404, 503]);
    for (const item of res.body.data.items) expect(item.outcome).toBe('response');
  });

  it('records a transport error with a code and no status', async () => {
    const user = await registerWithWorkspace(); // the shipped, strict app: loopback is blocked
    const sent = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot('http://127.0.0.1:81/secret-path?token=SECRET-QUERY'));
    expect(sent.body.data.outcome).toBe('transport_error');

    const [entry] = (await user.browser.get(`${user.base}/history`)).body.data.items;
    expect(entry).toMatchObject({
      outcome: 'transport_error',
      statusCode: null,
      responseBytes: null,
      bodyTruncated: false,
      errorCode: 'BLOCKED_DESTINATION',
      url: 'http://127.0.0.1:81/secret-path',
    });
  });

  it('does not record requests that were never sent', async () => {
    const user = await registerWithWorkspace();
    const invalid = await user.browser
      .post(`${user.base}/executions`)
      .send({ request: { method: 'GET', urlTemplate: 'not a url', config: {} }, extra: 1 });
    expect(invalid.status).toBe(400);
    const missing = await user.browser
      .post(`${user.base}/executions`)
      .send({ requestId: '00000000-0000-4000-8000-000000000000' });
    expect(missing.status).toBe(404);
    expect(await listAll(user)).toHaveLength(0);
  });

  it('still returns the response if saving history fails', async () => {
    const user = await looseUser();
    const server = await target(200);
    vi.spyOn(prisma.requestRun, 'create').mockRejectedValue(new Error('database went away'));

    const sent = await user.browser
      .post(`${user.base}/executions`)
      .send(snapshot(`http://127.0.0.1:${server.port}/`));

    expect(sent.status).toBe(200);
    expect(sent.body.data.outcome).toBe('response');
    expect(sent.body.data.response.statusCode).toBe(200);
  });
});

describe('what is never stored', () => {
  it('keeps no query string, credentials, headers or body anywhere in the stored row', async () => {
    const user = await looseUser();
    const server = await target(200);
    const url = `http://127.0.0.1:${server.port}/pay?x=SECRET-PLAIN#SECRET-FRAG`;
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
    const saved = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.body.data.id,
      name: 'Pay',
      method: 'POST',
      urlTemplate: url,
      config: {
        queryParams: [{ key: 'q', value: 'SECRET-PARAM', enabled: true }],
        headers: [
          { key: 'Authorization', value: 'Bearer SECRET-AUTH', enabled: true },
          { key: 'Cookie', value: 'sid=SECRET-COOKIE', enabled: true },
          { key: 'X-Custom', value: 'SECRET-CUSTOM-HEADER', enabled: true },
        ],
        body: { type: 'json', content: '{"card":"SECRET-BODY"}' },
      },
    });
    expect(saved.status).toBe(201);

    // Once from the saved request and once from an unsaved copy of the editor.
    await user.browser.post(`${user.base}/executions`).send({ requestId: saved.body.data.id });
    await user.browser.post(`${user.base}/executions`).send(
      snapshot(url, {
        queryParams: [{ key: 'q', value: 'SECRET-PARAM', enabled: true }],
        headers: [{ key: 'Authorization', value: 'Bearer SECRET-AUTH', enabled: true }],
      }),
    );

    const rows = await prisma.requestRun.findMany({ where: { workspaceId: user.workspaceId } });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/SECRET/);
    const api = await user.browser.get(`${user.base}/history`);
    expect(JSON.stringify(api.body)).not.toMatch(/SECRET/);
    for (const row of rows) expect(row.url).toBe(`http://127.0.0.1:${server.port}/pay`);
  });

  it('has no column that could hold headers or bodies', async () => {
    const columns = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'RequestRun'`;
    const names = columns.map((c) => c.column_name.toLowerCase());
    for (const forbidden of ['headers', 'body', 'query', 'cookie', 'authorization', 'secret']) {
      expect(names.filter((n) => n.includes(forbidden) && n !== 'bodytruncated')).toEqual([]);
    }
  });
});

describe('listing', () => {
  it('lists newest first and pages without repeats or gaps', async () => {
    const user = await registerWithWorkspace();
    for (let i = 1; i <= 5; i++) await run(user, { url: `https://api.example.com/p${i}` });

    const first = await user.browser.get(`${user.base}/history?limit=2`);
    expect(first.body.data.items.map((i: { url: string }) => i.url)).toEqual([
      'https://api.example.com/p5',
      'https://api.example.com/p4',
    ]);
    expect(first.body.data.nextCursor).toEqual(expect.any(String));

    const second = await user.browser.get(
      `${user.base}/history?limit=2&cursor=${encodeURIComponent(first.body.data.nextCursor)}`,
    );
    const third = await user.browser.get(
      `${user.base}/history?limit=2&cursor=${encodeURIComponent(second.body.data.nextCursor)}`,
    );
    expect(second.body.data.items.map((i: { url: string }) => i.url)).toEqual([
      'https://api.example.com/p3',
      'https://api.example.com/p2',
    ]);
    expect(third.body.data.items.map((i: { url: string }) => i.url)).toEqual([
      'https://api.example.com/p1',
    ]);
    expect(third.body.data.nextCursor).toBeNull();
  });

  it('rejects a bad limit, an unknown parameter and a forged cursor', async () => {
    const user = await registerWithWorkspace();
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=abc',
      'cursor=not-a-cursor',
      `cursor=${Buffer.from('2020-01-01T00:00:00.000Z|not-a-uuid').toString('base64url')}`,
      'workspaceId=other',
    ]) {
      const res = await user.browser.get(`${user.base}/history?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('who can see and change history', () => {
  async function twoUsers() {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    await run(a, { url: 'https://a.example.com/mine' });
    return { a, b };
  }
  const ids = async (u: TestUser) => (await listAll(u)).map((i) => i.id);

  it('requires sign-in', async () => {
    const user = await registerWithWorkspace();
    const anonymous = request.agent(createApp()).set('Origin', APP_ORIGIN);
    expect((await anonymous.get(`${user.base}/history`)).status).toBe(401);
    expect((await anonymous.delete(`${user.base}/history`)).status).toBe(401);
  });

  it("does not show one user's history to another, even by naming their workspace", async () => {
    const { a, b } = await twoUsers();
    expect(await listAll(b)).toHaveLength(0);
    // B asks for A's workspace: refused the same way as any workspace B is not a member of.
    const foreign = await b.browser.get(`${a.base}/history`);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toMatch(/a\.example\.com/);
  });

  it("cannot delete or clear another user's history", async () => {
    const { a, b } = await twoUsers();
    const [entry] = await listAll(a);

    // Through B's own workspace the entry is simply not found...
    expect((await b.browser.delete(`${b.base}/history/${entry!.id}`)).status).toBe(404);
    // ...and through A's workspace B is not a member.
    expect((await b.browser.delete(`${a.base}/history/${entry!.id}`)).status).toBe(404);
    expect((await b.browser.delete(`${a.base}/history`)).status).toBe(404);
    await b.browser.delete(`${b.base}/history`);

    expect(await ids(a)).toEqual([entry!.id]);
  });

  it("deletes one entry, then all of the caller's entries", async () => {
    const user = await registerWithWorkspace();
    await run(user, { url: 'https://api.example.com/1' });
    await run(user, { url: 'https://api.example.com/2' });
    await run(user, { url: 'https://api.example.com/3' });
    const [newest, ...rest] = await listAll(user);

    expect((await user.browser.delete(`${user.base}/history/${newest!.id}`)).status).toBe(204);
    expect(await ids(user)).toEqual(rest.map((r) => r.id));
    expect((await user.browser.delete(`${user.base}/history/${newest!.id}`)).status).toBe(404);
    expect((await user.browser.delete(`${user.base}/history/not-a-uuid`)).status).toBe(404);

    expect((await user.browser.delete(`${user.base}/history`)).status).toBe(204);
    expect(await listAll(user)).toHaveLength(0);
  });

  it('keeps a run after its saved request is deleted, without the link', async () => {
    const user = await registerWithWorkspace();
    const collection = await createCollection(user);
    const saved = await createRequest(user, collection.id, { name: 'Soon gone' });
    await run(user, { savedRequest: { id: saved.id, name: saved.name } });

    await user.browser.delete(`${user.base}/requests/${saved.id}`);

    const [entry] = (await user.browser.get(`${user.base}/history`)).body.data.items;
    expect(entry).toMatchObject({ requestName: 'Soon gone', savedRequestId: null });
  });
});

describe('retention', () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function seed(user: TestUser, count: number, ageDays: (index: number) => number) {
    await prisma.requestRun.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        workspaceId: user.workspaceId,
        createdById: user.userId,
        method: 'GET' as const,
        url: `https://api.example.com/${i}`,
        outcome: 'RESPONSE' as const,
        statusCode: 200,
        durationMs: 1,
        responseBytes: 1,
        createdAt: new Date(Date.now() - ageDays(i) * DAY),
      })),
    });
  }
  const scopeOf = (u: TestUser) => ({ workspaceId: u.workspaceId, userId: u.userId });

  it('deletes entries older than the retention period', async () => {
    const user = await registerWithWorkspace();
    await seed(user, 4, (i) => (i < 2 ? 1 : 40)); // two recent, two 40 days old
    await pruneRuns(prisma, scopeOf(user), {
      olderThan: new Date(Date.now() - 30 * DAY),
      keep: 100,
    });
    expect(await prisma.requestRun.count({ where: { workspaceId: user.workspaceId } })).toBe(2);
  });

  it('keeps only the newest N entries', async () => {
    const user = await registerWithWorkspace();
    await seed(user, 6, (i) => i); // index 0 is the newest
    await pruneRuns(prisma, scopeOf(user), { olderThan: new Date(Date.now() - 30 * DAY), keep: 3 });
    const left = await prisma.requestRun.findMany({
      where: { workspaceId: user.workspaceId },
      orderBy: { createdAt: 'desc' },
      select: { url: true },
    });
    expect(left.map((r) => r.url)).toEqual([
      'https://api.example.com/0',
      'https://api.example.com/1',
      'https://api.example.com/2',
    ]);
  });

  it("never prunes another user's entries", async () => {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    await seed(a, 3, (i) => i + 100);
    await pruneRuns(prisma, scopeOf(b), { olderThan: new Date(Date.now() - 30 * DAY), keep: 0 });
    expect(await prisma.requestRun.count({ where: { workspaceId: a.workspaceId } })).toBe(3);
  });

  it('prunes automatically when a new run is saved', async () => {
    const user = await registerWithWorkspace();
    await seed(user, 2, () => 400); // far older than any allowed retention period
    await run(user);
    expect(await prisma.requestRun.count({ where: { workspaceId: user.workspaceId } })).toBe(1);
  });
});

describe('database rules', () => {
  const base = (user: TestUser) => ({
    workspaceId: user.workspaceId,
    createdById: user.userId,
    method: 'GET' as const,
    url: 'https://api.example.com/',
    durationMs: 1,
  });

  it('refuses rows that do not make sense', async () => {
    const user = await registerWithWorkspace();
    const bad: Record<string, object> = {
      'response without a status': { outcome: 'RESPONSE', responseBytes: 1 },
      'response that also has an error code': {
        outcome: 'RESPONSE',
        statusCode: 200,
        responseBytes: 1,
        errorCode: 'TIMEOUT',
      },
      'error with a status': { outcome: 'TRANSPORT_ERROR', statusCode: 200, errorCode: 'TIMEOUT' },
      'error without a code': { outcome: 'TRANSPORT_ERROR' },
      'status out of range': { outcome: 'RESPONSE', statusCode: 999, responseBytes: 1 },
      'negative duration': {
        outcome: 'RESPONSE',
        statusCode: 200,
        responseBytes: 1,
        durationMs: -1,
      },
      'free text as an error code': {
        outcome: 'TRANSPORT_ERROR',
        errorCode: 'connect to 10.0.0.1 failed',
      },
      'huge url': {
        outcome: 'RESPONSE',
        statusCode: 200,
        responseBytes: 1,
        url: `https://a.test/${'x'.repeat(3000)}`,
      },
    };
    for (const [label, over] of Object.entries(bad)) {
      await expect(
        prisma.requestRun.create({ data: { ...base(user), ...over } as never }),
        label,
      ).rejects.toThrow();
    }
  });
});
