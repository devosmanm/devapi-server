import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  app,
  APP_ORIGIN,
  cleanupTestData,
  createCollection,
  createFolder,
  createRequest,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';

// Two separate users. Alice owns data; Bob tries every way he can think of to reach it.
let alice: TestUser;
let bob: TestUser;
let aliceIds: { collection: string; folder: string; request: string };
let bobIds: { collection: string; folder: string; request: string };

beforeAll(async () => {
  alice = await registerWithWorkspace();
  bob = await registerWithWorkspace();

  const aCollection = await createCollection(alice, 'Alice private');
  const aFolder = await createFolder(alice, aCollection.id, 'Alice folder');
  const aRequest = await createRequest(alice, aCollection.id, {
    name: 'Alice request',
    folderId: aFolder.id,
    urlTemplate: '{{baseUrl}}/secret-endpoint',
  });
  aliceIds = { collection: aCollection.id, folder: aFolder.id, request: aRequest.id };

  const bCollection = await createCollection(bob, 'Bob collection');
  const bFolder = await createFolder(bob, bCollection.id, 'Bob folder');
  const bRequest = await createRequest(bob, bCollection.id, { name: 'Bob request' });
  bobIds = { collection: bCollection.id, folder: bFolder.id, request: bRequest.id };
});
afterAll(cleanupTestData);

async function aliceDataIsUntouched() {
  const collection = await prisma.collection.findUniqueOrThrow({
    where: { id: aliceIds.collection },
  });
  const folder = await prisma.folder.findUniqueOrThrow({ where: { id: aliceIds.folder } });
  const req = await prisma.savedRequest.findUniqueOrThrow({ where: { id: aliceIds.request } });
  expect(collection.name).toBe('Alice private');
  expect(folder.name).toBe('Alice folder');
  expect(req).toMatchObject({
    name: 'Alice request',
    collectionId: aliceIds.collection,
    folderId: aliceIds.folder,
    urlTemplate: '{{baseUrl}}/secret-endpoint',
  });
}

describe("Bob cannot reach Alice's data through Alice's workspace URL", () => {
  const cases: [string, (u: TestUser) => request.Test][] = [
    ['list collections', (b) => b.browser.get(`${alice.base}/collections`)],
    ['read collection', (b) => b.browser.get(`${alice.base}/collections/${aliceIds.collection}`)],
    ['create collection', (b) => b.browser.post(`${alice.base}/collections`).send({ name: 'x' })],
    [
      'rename collection',
      (b) =>
        b.browser
          .patch(`${alice.base}/collections/${aliceIds.collection}`)
          .send({ name: 'hacked' }),
    ],
    [
      'delete collection',
      (b) => b.browser.delete(`${alice.base}/collections/${aliceIds.collection}`),
    ],
    [
      'create folder',
      (b) =>
        b.browser
          .post(`${alice.base}/collections/${aliceIds.collection}/folders`)
          .send({ name: 'x' }),
    ],
    [
      'rename folder',
      (b) => b.browser.patch(`${alice.base}/folders/${aliceIds.folder}`).send({ name: 'hacked' }),
    ],
    ['delete folder', (b) => b.browser.delete(`${alice.base}/folders/${aliceIds.folder}`)],
    [
      'create request',
      (b) =>
        b.browser
          .post(`${alice.base}/requests`)
          .send({ collectionId: aliceIds.collection, name: 'x' }),
    ],
    ['read request', (b) => b.browser.get(`${alice.base}/requests/${aliceIds.request}`)],
    [
      'edit request',
      (b) => b.browser.patch(`${alice.base}/requests/${aliceIds.request}`).send({ name: 'hacked' }),
    ],
    ['delete request', (b) => b.browser.delete(`${alice.base}/requests/${aliceIds.request}`)],
    [
      'duplicate request',
      (b) => b.browser.post(`${alice.base}/requests/${aliceIds.request}/duplicate`),
    ],
  ];

  it.each(cases)('%s -> 404', async (_name, call) => {
    const res = await call(bob);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    await aliceDataIsUntouched();
  });
});

describe("Bob cannot reach Alice's data through his own workspace URL", () => {
  const cases: [string, (u: TestUser) => request.Test][] = [
    ['read collection', (b) => b.browser.get(`${b.base}/collections/${aliceIds.collection}`)],
    [
      'rename collection',
      (b) =>
        b.browser.patch(`${b.base}/collections/${aliceIds.collection}`).send({ name: 'hacked' }),
    ],
    ['delete collection', (b) => b.browser.delete(`${b.base}/collections/${aliceIds.collection}`)],
    [
      'create folder in her collection',
      (b) =>
        b.browser.post(`${b.base}/collections/${aliceIds.collection}/folders`).send({ name: 'x' }),
    ],
    [
      'rename her folder',
      (b) => b.browser.patch(`${b.base}/folders/${aliceIds.folder}`).send({ name: 'hacked' }),
    ],
    ['delete her folder', (b) => b.browser.delete(`${b.base}/folders/${aliceIds.folder}`)],
    [
      'create request in her collection',
      (b) =>
        b.browser.post(`${b.base}/requests`).send({ collectionId: aliceIds.collection, name: 'x' }),
    ],
    [
      'create request in her folder',
      (b) =>
        b.browser
          .post(`${b.base}/requests`)
          .send({ collectionId: bobIds.collection, folderId: aliceIds.folder, name: 'x' }),
    ],
    ['read her request', (b) => b.browser.get(`${b.base}/requests/${aliceIds.request}`)],
    [
      'edit her request',
      (b) => b.browser.patch(`${b.base}/requests/${aliceIds.request}`).send({ name: 'hacked' }),
    ],
    ['delete her request', (b) => b.browser.delete(`${b.base}/requests/${aliceIds.request}`)],
    [
      'duplicate her request',
      (b) => b.browser.post(`${b.base}/requests/${aliceIds.request}/duplicate`),
    ],
    [
      'move his request into her collection',
      (b) =>
        b.browser
          .patch(`${b.base}/requests/${bobIds.request}`)
          .send({ collectionId: aliceIds.collection }),
    ],
    [
      'move his request into her folder',
      (b) =>
        b.browser.patch(`${b.base}/requests/${bobIds.request}`).send({ folderId: aliceIds.folder }),
    ],
    [
      'move his folder under her folder',
      (b) =>
        b.browser
          .patch(`${b.base}/folders/${bobIds.folder}`)
          .send({ parentFolderId: aliceIds.folder }),
    ],
  ];

  it.each(cases)('%s -> 404', async (_name, call) => {
    const res = await call(bob);
    expect(res.status).toBe(404);
    await aliceDataIsUntouched();
  });

  it("never shows Alice's items in Bob's tree", async () => {
    const tree = await bob.browser.get(`${bob.base}/collections`);
    const text = JSON.stringify(tree.body);
    expect(text).not.toContain(aliceIds.collection);
    expect(text).not.toContain('Alice');
  });

  it("does not let Bob's own data change when he probes", async () => {
    const mine = await prisma.savedRequest.findUniqueOrThrow({ where: { id: bobIds.request } });
    expect(mine.collectionId).toBe(bobIds.collection);
    expect(mine.folderId).toBeNull();
  });
});

describe('no session', () => {
  it('rejects every endpoint with 401', async () => {
    const urls = [
      ['get', `${alice.base}/collections`],
      ['get', `${alice.base}/collections/${aliceIds.collection}`],
      ['get', `${alice.base}/requests/${aliceIds.request}`],
    ] as const;
    for (const [method, url] of urls) {
      expect((await request(app)[method](url)).status).toBe(401);
    }
    const write = await request(app)
      .delete(`${alice.base}/requests/${aliceIds.request}`)
      .set('Origin', APP_ORIGIN);
    expect(write.status).toBe(401);
    await aliceDataIsUntouched();
  });
});

describe('the workspace in the URL is only a selector', () => {
  it('rejects a workspace id the user does not belong to even for their own resource ids', async () => {
    const res = await bob.browser.get(`${alice.base}/requests/${bobIds.request}`);
    expect(res.status).toBe(404);
  });

  it('rejects a malformed workspace id', async () => {
    const res = await bob.browser.get('/api/v1/workspaces/not-a-uuid/collections');
    expect(res.status).toBe(404);
  });
});
