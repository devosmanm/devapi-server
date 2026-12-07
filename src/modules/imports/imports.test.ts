import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  app,
  APP_ORIGIN,
  cleanupTestData,
  createCollection,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  alice = await registerWithWorkspace();
  bob = await registerWithWorkspace();
});
afterAll(cleanupTestData);
afterEach(() => vi.restoreAllMocks());

type Node = {
  id: string;
  name: string;
  folders: Node[];
  requests: { id: string; name: string; method: string }[];
};

const postman = (name: string, item: unknown[]) => ({ info: { name, schema: SCHEMA }, item });
const send = (user: TestUser, body: Record<string, unknown>) =>
  user.browser.post(`${user.base}/imports/postman`).send(body);
const collectionsOf = async (user: TestUser) =>
  (await user.browser.get(`${user.base}/collections`)).body.data as Node[];

const SAMPLE = postman('Imported shop', [
  {
    name: 'Users',
    item: [
      {
        name: 'Create user',
        request: {
          method: 'POST',
          url: { raw: 'https://api.example.test/users' },
          header: [{ key: 'X-API-Key', value: 'HEADER-SECRET-1' }],
          auth: { type: 'bearer', bearer: [{ key: 'token', value: 'TOKEN-SECRET-1' }] },
          body: { mode: 'raw', raw: '{"name":"Ada"}' },
        },
      },
      { name: 'Admin', item: [{ name: 'List', request: '{{baseUrl}}/admin' }] },
    ],
  },
  { name: 'Health', request: 'https://api.example.test/health' },
]);

describe('importing a Postman collection', () => {
  it('creates the collection, its folders and its requests, and reports what it did', async () => {
    const res = await send(alice, { collection: SAMPLE });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      collection: { name: 'Imported shop' },
      folderCount: 2,
      requestCount: 3,
      variables: ['baseUrl'],
      warnings: [],
    });

    const tree = (await collectionsOf(alice)).find((c) => c.id === res.body.data.collection.id);
    expect(tree?.folders.map((f) => f.name)).toEqual(['Users']);
    expect(tree?.folders[0]?.folders.map((f) => f.name)).toEqual(['Admin']);
    expect(tree?.folders[0]?.requests.map((r) => [r.method, r.name])).toEqual([
      ['POST', 'Create user'],
    ]);
    expect(tree?.requests.map((r) => r.name)).toEqual(['Health']);
  });

  it('encrypts credentials and never returns them', async () => {
    const res = await send(alice, { collection: SAMPLE });
    expect(res.status).toBe(201);
    expect(res.text).not.toMatch(/SECRET-1/);

    const rows = await prisma.savedRequest.findMany({
      where: { collectionId: res.body.data.collection.id, name: 'Create user' },
    });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]?.configJson)).not.toMatch(/SECRET-1/);

    const read = await alice.browser.get(`${alice.base}/requests/${rows[0]?.id}`);
    expect(read.status).toBe(200);
    expect(read.text).not.toMatch(/SECRET-1/);
    expect(read.body.data.config.auth.token.secretId).toBeTruthy();
    expect(read.body.data.config.headers[0].secretId).toBeTruthy();
  });

  it('saves nothing at all when a step fails part-way', async () => {
    const before = (await collectionsOf(alice)).length;
    vi.spyOn(secrets, 'encrypt').mockImplementation(() => {
      throw new Error('simulated failure while saving requests');
    });
    const res = await send(alice, { collection: SAMPLE });
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('simulated failure');
    expect(await collectionsOf(alice)).toHaveLength(before);
  });

  it('explains a file that is not a Postman collection, and saves nothing', async () => {
    const before = (await collectionsOf(alice)).length;
    const res = await send(alice, { collection: { openapi: '3.1.0' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(res.body.error.message).toMatch(/OpenAPI document, not a Postman/);
    expect(await collectionsOf(alice)).toHaveLength(before);
  });

  it('accepts only the file: a workspace or collection ID sent by the browser is refused', async () => {
    const res = await send(alice, { collection: SAMPLE, workspaceId: bob.workspaceId });
    expect(res.status).toBe(400);
    expect((await send(alice, { collection: 'text' })).status).toBe(400);
  });

  it('cannot import into someone else’s workspace, or without signing in', async () => {
    const intruder = await alice.browser
      .post(`${bob.base}/imports/postman`)
      .send({ collection: SAMPLE });
    expect(intruder.status).toBe(404);
    expect(await collectionsOf(bob)).toEqual([]);

    const anonymous = await request(app)
      .post(`${bob.base}/imports/postman`)
      .set('Origin', APP_ORIGIN)
      .send({ collection: SAMPLE });
    expect(anonymous.status).toBe(401);
  });

  it('refuses a request from another website', async () => {
    const res = await alice.browser
      .post(`${alice.base}/imports/postman`)
      .set('Origin', 'https://evil.example')
      .send({ collection: SAMPLE });
    expect(res.status).toBe(403);
  });

  it('keeps to the limit on collections in a workspace', async () => {
    const full = await registerWithWorkspace();
    await prisma.collection.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        workspaceId: full.workspaceId,
        name: `C${i}`,
        sortOrder: i,
      })),
    });
    const res = await send(full, { collection: SAMPLE });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('LIMIT_EXCEEDED');
    expect(await collectionsOf(full)).toHaveLength(50);
  });

  it('saves a large collection in one go', async () => {
    const items = Array.from({ length: 500 }, (_, i) => ({
      name: `Request ${i}`,
      request: `https://api.example.test/${i}`,
    }));
    const res = await send(bob, { collection: postman('Large', items) });
    expect(res.status).toBe(201);
    expect(res.body.data.requestCount).toBe(500);
    // It is a normal collection afterwards: full, so one more request is refused.
    const extra = await bob.browser
      .post(`${bob.base}/requests`)
      .send({ collectionId: res.body.data.collection.id, name: 'One more' });
    expect(extra.status).toBe(422);
  });

  it('refuses a file over the size limit', async () => {
    const res = await send(alice, {
      collection: postman('x'.repeat(6 * 1024 * 1024), []),
    });
    expect(res.status).toBe(413);
  });

  it('limits how often one person can import', async () => {
    const eager = await registerWithWorkspace();
    const other = await createCollection(eager);
    expect(other.id).toBeTruthy();
    for (let i = 0; i < 10; i += 1) {
      expect((await send(eager, { collection: {} })).status).toBe(422);
    }
    expect((await send(eager, { collection: {} })).status).toBe(429);
  });
});
