import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

// The order of the folders (or requests) in one place is set with ONE call that names all of them.
// It either changes everything or nothing, and it checks the workspace like every other call.

let user: TestUser;
let other: TestUser;

beforeAll(async () => {
  user = await registerWithWorkspace();
  other = await registerWithWorkspace();
});
afterAll(cleanupTestData);

type Node = { id: string; folders: Node[]; requests: { id: string }[] };

/** The order the sidebar would show, read through the public tree endpoint. */
async function treeOf(who: TestUser, collectionId: string) {
  const res = await who.browser.get(`${who.base}/collections`);
  const collection = (res.body.data as (Node & { id: string })[]).find(
    (item) => item.id === collectionId,
  );
  if (!collection) throw new Error('collection missing from the tree');
  return collection;
}

const putFolders = (who: TestUser, body: Record<string, unknown>) =>
  who.browser.put(`${who.base}/folders/order`).send(body);
const putRequests = (who: TestUser, body: Record<string, unknown>) =>
  who.browser.put(`${who.base}/requests/order`).send(body);

describe('setting the order of folders', () => {
  it('reorders the folders at the top of a collection and the tree shows the new order', async () => {
    const collection = await createCollection(user);
    const [a, b, c] = [
      await createFolder(user, collection.id, 'A'),
      await createFolder(user, collection.id, 'B'),
      await createFolder(user, collection.id, 'C'),
    ];
    const ids = [c.id, a.id, b.id];

    const res = await putFolders(user, { collectionId: collection.id, parentFolderId: null, ids });
    expect(res.status).toBe(200);
    expect(res.body.data.ids).toEqual(ids);
    expect((await treeOf(user, collection.id)).folders.map((folder) => folder.id)).toEqual(ids);
  });

  it('reorders the folders inside a folder, and leaves the top level alone', async () => {
    const collection = await createCollection(user);
    const top = await createFolder(user, collection.id, 'Top');
    const first = await createFolder(user, collection.id, 'First', top.id);
    const second = await createFolder(user, collection.id, 'Second', top.id);

    const res = await putFolders(user, {
      collectionId: collection.id,
      parentFolderId: top.id,
      ids: [second.id, first.id],
    });
    expect(res.status).toBe(200);
    const tree = await treeOf(user, collection.id);
    expect(tree.folders.map((folder) => folder.id)).toEqual([top.id]);
    expect(tree.folders[0]?.folders.map((folder) => folder.id)).toEqual([second.id, first.id]);
  });

  it('changes nothing when the list is not exactly the folders that are there (a stale list)', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const b = await createFolder(user, collection.id, 'B');
    const c = await createFolder(user, collection.id, 'C');
    const before = (await treeOf(user, collection.id)).folders.map((folder) => folder.id);
    expect(before).toEqual([a.id, b.id, c.id]);

    // One folder is missing from the list.
    const missing = await putFolders(user, {
      collectionId: collection.id,
      parentFolderId: null,
      ids: [c.id, b.id],
    });
    expect(missing.status).toBe(409);
    expect(missing.body.error.code).toBe('CONFLICT');
    // A folder from somewhere else is in the list.
    const stranger = await createFolder(user, (await createCollection(user)).id, 'Elsewhere');
    const extra = await putFolders(user, {
      collectionId: collection.id,
      parentFolderId: null,
      ids: [c.id, b.id, a.id, stranger.id],
    });
    expect(extra.status).toBe(409);
    // Neither attempt changed anything.
    expect((await treeOf(user, collection.id)).folders.map((folder) => folder.id)).toEqual(before);
  });

  it('rejects a list with an ID twice, an empty list, a bad ID and unknown fields', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const base = { collectionId: collection.id, parentFolderId: null };
    expect((await putFolders(user, { ...base, ids: [a.id, a.id] })).status).toBe(400);
    expect((await putFolders(user, { ...base, ids: [] })).status).toBe(400);
    expect((await putFolders(user, { ...base, ids: ['not-an-id'] })).status).toBe(400);
    expect((await putFolders(user, { ...base, ids: [a.id], workspaceId: 'x' })).status).toBe(400);
    expect((await putFolders(user, { ...base })).status).toBe(400);
  });

  it('refuses a parent folder that is not in the collection', async () => {
    const one = await createCollection(user);
    const two = await createCollection(user);
    const folderInTwo = await createFolder(user, two.id, 'Other');
    const res = await putFolders(user, {
      collectionId: one.id,
      parentFolderId: folderInTwo.id,
      ids: [folderInTwo.id],
    });
    expect(res.status).toBe(404);
  });
});

describe('setting the order of requests', () => {
  it('reorders the requests at the top of a collection', async () => {
    const collection = await createCollection(user);
    const a = await createRequest(user, collection.id, { name: 'A' });
    const b = await createRequest(user, collection.id, { name: 'B' });
    const c = await createRequest(user, collection.id, { name: 'C' });
    const ids = [b.id, c.id, a.id];

    const res = await putRequests(user, { collectionId: collection.id, folderId: null, ids });
    expect(res.status).toBe(200);
    expect((await treeOf(user, collection.id)).requests.map((item) => item.id)).toEqual(ids);
  });

  it('reorders the requests inside a folder only', async () => {
    const collection = await createCollection(user);
    const folder = await createFolder(user, collection.id, 'F');
    const rootOne = await createRequest(user, collection.id, { name: 'Root' });
    const a = await createRequest(user, collection.id, { name: 'A', folderId: folder.id });
    const b = await createRequest(user, collection.id, { name: 'B', folderId: folder.id });

    const res = await putRequests(user, {
      collectionId: collection.id,
      folderId: folder.id,
      ids: [b.id, a.id],
    });
    expect(res.status).toBe(200);
    const tree = await treeOf(user, collection.id);
    expect(tree.requests.map((item) => item.id)).toEqual([rootOne.id]);
    expect(tree.folders[0]?.requests.map((item) => item.id)).toEqual([b.id, a.id]);
  });

  it('does not change what a request contains, only where it sits', async () => {
    const collection = await createCollection(user);
    const a = await createRequest(user, collection.id, {
      name: 'A',
      urlTemplate: 'https://a.test/x',
    });
    const b = await createRequest(user, collection.id, { name: 'B' });
    await putRequests(user, { collectionId: collection.id, folderId: null, ids: [b.id, a.id] });
    const read = await user.browser.get(`${user.base}/requests/${a.id}`);
    expect(read.body.data.name).toBe('A');
    expect(read.body.data.urlTemplate).toBe('https://a.test/x');
  });

  it('changes nothing for a stale list, and rejects malformed ones', async () => {
    const collection = await createCollection(user);
    const a = await createRequest(user, collection.id, { name: 'A' });
    const b = await createRequest(user, collection.id, { name: 'B' });
    const stale = await putRequests(user, {
      collectionId: collection.id,
      folderId: null,
      ids: [b.id],
    });
    expect(stale.status).toBe(409);
    expect((await treeOf(user, collection.id)).requests.map((item) => item.id)).toEqual([
      a.id,
      b.id,
    ]);
    const body = { collectionId: collection.id, folderId: null };
    expect((await putRequests(user, { ...body, ids: [a.id, a.id] })).status).toBe(400);
    expect((await putRequests(user, { ...body, ids: [] })).status).toBe(400);
    expect((await putRequests(user, { ...body, ids: [a.id], extra: 1 })).status).toBe(400);
  });
});

describe('who may set an order', () => {
  it("never lets another user reorder, or learn about, someone else's lists", async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const b = await createFolder(user, collection.id, 'B');
    const r1 = await createRequest(user, collection.id, { name: 'R1' });
    const r2 = await createRequest(user, collection.id, { name: 'R2' });

    // The other user names the first user's collection and IDs, using their own workspace.
    const folders = await putFolders(other, {
      collectionId: collection.id,
      parentFolderId: null,
      ids: [b.id, a.id],
    });
    const requests = await putRequests(other, {
      collectionId: collection.id,
      folderId: null,
      ids: [r2.id, r1.id],
    });
    expect(folders.status).toBe(404);
    expect(requests.status).toBe(404);
    // Nothing moved, and the answers do not say whether the collection exists.
    expect((await treeOf(user, collection.id)).folders.map((folder) => folder.id)).toEqual([
      a.id,
      b.id,
    ]);
    expect((await treeOf(user, collection.id)).requests.map((item) => item.id)).toEqual([
      r1.id,
      r2.id,
    ]);

    // And through the first user's workspace address, which the other user is not a member of.
    const viaOwner = await other.browser
      .put(`${user.base}/folders/order`)
      .send({ collectionId: collection.id, parentFolderId: null, ids: [b.id, a.id] });
    expect([403, 404]).toContain(viaOwner.status);
  });

  it('needs a signed-in user and the web app as the origin', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const body = { collectionId: collection.id, parentFolderId: null, ids: [a.id] };
    const anonymous = await request(app)
      .put(`${user.base}/folders/order`)
      .set('Origin', APP_ORIGIN)
      .send(body);
    expect(anonymous.status).toBe(401);
    const noOrigin = await user.browser
      .put(`${user.base}/folders/order`)
      .set('Origin', 'https://evil.example')
      .send(body);
    expect(noOrigin.status).toBe(403);
  });
});
