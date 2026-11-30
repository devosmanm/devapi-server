import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  app,
  cleanupTestData,
  createCollection,
  createFolder,
  createRequest,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';
import { MAX_COLLECTIONS_PER_WORKSPACE } from './collections.constants.js';

let user: TestUser;

beforeAll(async () => {
  user = await registerWithWorkspace();
});
afterAll(cleanupTestData);

describe('collections', () => {
  it('creates a collection and lists it in the tree', async () => {
    const res = await user.browser
      .post(`${user.base}/collections`)
      .send({ name: '  Users API  ', description: 'All user endpoints' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ name: 'Users API', description: 'All user endpoints' });

    const tree = await user.browser.get(`${user.base}/collections`);
    expect(tree.status).toBe(200);
    expect((tree.body.data as { id: string }[]).map((c) => c.id)).toContain(res.body.data.id);
  });

  it('rejects blank names, unknown fields and a client-supplied workspace', async () => {
    const blank = await user.browser.post(`${user.base}/collections`).send({ name: '   ' });
    expect(blank.status).toBe(400);
    expect(blank.body.error.details[0].field).toBe('name');

    const extra = await user.browser
      .post(`${user.base}/collections`)
      .send({ name: 'X', workspaceId: '00000000-0000-4000-8000-000000000000' });
    expect(extra.status).toBe(400);
  });

  it('builds a nested tree with folders and requests in creation order', async () => {
    const fresh = await registerWithWorkspace();
    const collection = await createCollection(fresh, 'Tree');
    const auth = await createFolder(fresh, collection.id, 'Auth');
    const tokens = await createFolder(fresh, collection.id, 'Tokens', auth.id);
    await createFolder(fresh, collection.id, 'Admin');
    await createRequest(fresh, collection.id, { name: 'Ping' });
    await createRequest(fresh, collection.id, {
      name: 'Refresh',
      folderId: tokens.id,
      method: 'POST',
    });

    const tree = (await fresh.browser.get(`${fresh.base}/collections`)).body.data;
    expect(tree).toHaveLength(1);
    expect(tree[0].folders.map((f: { name: string }) => f.name)).toEqual(['Auth', 'Admin']);
    expect(tree[0].folders[0].folders[0].name).toBe('Tokens');
    expect(tree[0].folders[0].folders[0].requests[0]).toMatchObject({
      name: 'Refresh',
      method: 'POST',
    });
    expect(tree[0].requests.map((r: { name: string }) => r.name)).toEqual(['Ping']);
  });

  it('renames a collection and reads it back', async () => {
    const collection = await createCollection(user, 'Before');
    const patch = await user.browser
      .patch(`${user.base}/collections/${collection.id}`)
      .send({ name: 'After' });
    expect(patch.status).toBe(200);
    const get = await user.browser.get(`${user.base}/collections/${collection.id}`);
    expect(get.body.data.name).toBe('After');
  });

  it('rejects an empty update', async () => {
    const collection = await createCollection(user);
    const res = await user.browser.patch(`${user.base}/collections/${collection.id}`).send({});
    expect(res.status).toBe(400);
  });

  it('deletes a collection together with its folders and requests', async () => {
    const collection = await createCollection(user, 'Doomed');
    const folder = await createFolder(user, collection.id);
    const req = await createRequest(user, collection.id, { folderId: folder.id });

    expect((await user.browser.delete(`${user.base}/collections/${collection.id}`)).status).toBe(
      204,
    );
    expect(await prisma.folder.count({ where: { id: folder.id } })).toBe(0);
    expect(await prisma.savedRequest.count({ where: { id: req.id } })).toBe(0);
    expect((await user.browser.get(`${user.base}/collections/${collection.id}`)).status).toBe(404);
  });

  it('answers 404 for a malformed or unknown collection id', async () => {
    expect((await user.browser.get(`${user.base}/collections/not-a-uuid`)).status).toBe(404);
    expect(
      (await user.browser.get(`${user.base}/collections/00000000-0000-4000-8000-000000000000`))
        .status,
    ).toBe(404);
  });

  it('gives each simultaneously created collection its own position', async () => {
    const fresh = await registerWithWorkspace();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fresh.browser.post(`${fresh.base}/collections`).send({ name: `Parallel ${i}` }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    const orders = results.map((r) => r.body.data.sortOrder as number);
    expect(new Set(orders).size).toBe(5);
  });

  it('enforces the collections-per-workspace limit', async () => {
    const fresh = await registerWithWorkspace();
    await prisma.collection.createMany({
      data: Array.from({ length: MAX_COLLECTIONS_PER_WORKSPACE }, (_, i) => ({
        workspaceId: fresh.workspaceId,
        name: `Bulk ${i}`,
        sortOrder: i,
      })),
    });
    const res = await fresh.browser
      .post(`${fresh.base}/collections`)
      .send({ name: 'One too many' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('requires a session and a trusted origin', async () => {
    expect((await request(app).get(`${user.base}/collections`)).status).toBe(401);
    const noOrigin = await request(app)
      .post(`${user.base}/collections`)
      .set('Cookie', 'devapi_sid=whatever')
      .send({ name: 'X' });
    expect(noOrigin.status).toBe(403);
  });
});

describe('collections: body size limit', () => {
  it('refuses a body over 100 KB for ordinary resources', async () => {
    const res = await user.browser
      .post(`${user.base}/collections`)
      .send({ name: 'x', description: 'y'.repeat(150_000) });
    expect(res.status).toBe(413);
  });
});
