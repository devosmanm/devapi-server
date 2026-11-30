import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  cleanupTestData,
  createCollection,
  createFolder,
  createRequest,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';
import { MAX_FOLDER_DEPTH } from './collections.constants.js';

let user: TestUser;

beforeAll(async () => {
  user = await registerWithWorkspace();
});
afterAll(cleanupTestData);

const move = (folderId: string, parentFolderId: string | null) =>
  user.browser.patch(`${user.base}/folders/${folderId}`).send({ parentFolderId });

describe('folders', () => {
  it('creates top-level and nested folders', async () => {
    const collection = await createCollection(user);
    const parent = await createFolder(user, collection.id, 'Parent');
    const child = await createFolder(user, collection.id, 'Child', parent.id);
    expect(parent.parentFolderId).toBeNull();
    expect(child.parentFolderId).toBe(parent.id);
  });

  it('rejects blank names and unknown fields', async () => {
    const collection = await createCollection(user);
    const url = `${user.base}/collections/${collection.id}/folders`;
    expect((await user.browser.post(url).send({ name: '' })).status).toBe(400);
    expect((await user.browser.post(url).send({ name: 'X', collectionId: 'x' })).status).toBe(400);
  });

  it('refuses a parent folder that belongs to a different collection', async () => {
    const a = await createCollection(user, 'A');
    const b = await createCollection(user, 'B');
    const folderInB = await createFolder(user, b.id);
    const res = await user.browser
      .post(`${user.base}/collections/${a.id}/folders`)
      .send({ name: 'Bad parent', parentFolderId: folderInB.id });
    expect(res.status).toBe(404);
  });

  it(`allows ${MAX_FOLDER_DEPTH} levels of nesting and refuses the next`, async () => {
    const collection = await createCollection(user);
    let parent: string | null = null;
    for (let level = 1; level <= MAX_FOLDER_DEPTH; level++) {
      parent = (await createFolder(user, collection.id, `Level ${level}`, parent)).id;
    }
    const tooDeep = await user.browser
      .post(`${user.base}/collections/${collection.id}/folders`)
      .send({ name: 'Too deep', parentFolderId: parent });
    expect(tooDeep.status).toBe(422);
    expect(tooDeep.body.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('moves a folder to another parent and back to the top level', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const b = await createFolder(user, collection.id, 'B');

    const intoA = await move(b.id, a.id);
    expect(intoA.status).toBe(200);
    expect(intoA.body.data.parentFolderId).toBe(a.id);

    const toTop = await move(b.id, null);
    expect(toTop.status).toBe(200);
    expect(toTop.body.data.parentFolderId).toBeNull();
  });

  it('refuses to move a folder into itself or into its own subfolder (no loops)', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const b = await createFolder(user, collection.id, 'B', a.id);
    const c = await createFolder(user, collection.id, 'C', b.id);

    expect((await move(a.id, a.id)).status).toBe(422);
    expect((await move(a.id, c.id)).status).toBe(422);
    expect((await move(a.id, b.id)).status).toBe(422);

    // Nothing changed.
    const row = await prisma.folder.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.parentFolderId).toBeNull();
  });

  it('refuses a move that would push a deep subtree past the depth limit', async () => {
    const collection = await createCollection(user);
    // chain of 3 under "source", and a target chain of depth 3
    const source = await createFolder(user, collection.id, 'S1');
    const s2 = await createFolder(user, collection.id, 'S2', source.id);
    await createFolder(user, collection.id, 'S3', s2.id);
    const t1 = await createFolder(user, collection.id, 'T1');
    const t2 = await createFolder(user, collection.id, 'T2', t1.id);
    const t3 = await createFolder(user, collection.id, 'T3', t2.id);

    // S subtree has height 3; under T3 (depth 3) it would reach depth 6.
    expect((await move(source.id, t3.id)).status).toBe(422);
    // Under T2 (depth 2) it reaches depth 5, which is allowed.
    expect((await move(source.id, t2.id)).status).toBe(200);
  });

  it('refuses to move a folder under a folder from another collection', async () => {
    const a = await createCollection(user, 'A');
    const b = await createCollection(user, 'B');
    const inA = await createFolder(user, a.id);
    const inB = await createFolder(user, b.id);
    expect((await move(inA.id, inB.id)).status).toBe(404);
  });

  it('renames a folder', async () => {
    const collection = await createCollection(user);
    const folder = await createFolder(user, collection.id, 'Old');
    const res = await user.browser.patch(`${user.base}/folders/${folder.id}`).send({ name: 'New' });
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe('New');
  });

  it('deletes a folder with its subfolders and requests, leaving siblings alone', async () => {
    const collection = await createCollection(user);
    const parent = await createFolder(user, collection.id, 'Parent');
    const child = await createFolder(user, collection.id, 'Child', parent.id);
    const sibling = await createFolder(user, collection.id, 'Sibling');
    const inside = await createRequest(user, collection.id, { folderId: child.id });
    const outside = await createRequest(user, collection.id, { folderId: sibling.id });

    expect((await user.browser.delete(`${user.base}/folders/${parent.id}`)).status).toBe(204);
    expect(await prisma.folder.count({ where: { id: { in: [parent.id, child.id] } } })).toBe(0);
    expect(await prisma.savedRequest.count({ where: { id: inside.id } })).toBe(0);
    expect(await prisma.folder.count({ where: { id: sibling.id } })).toBe(1);
    expect(await prisma.savedRequest.count({ where: { id: outside.id } })).toBe(1);
  });

  it('answers 404 for malformed and unknown folder ids', async () => {
    expect((await user.browser.delete(`${user.base}/folders/not-a-uuid`)).status).toBe(404);
    expect(
      (await user.browser.delete(`${user.base}/folders/00000000-0000-4000-8000-000000000000`))
        .status,
    ).toBe(404);
  });

  it('keeps the database consistent when two moves race', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const b = await createFolder(user, collection.id, 'B');
    // Moving A under B and B under A at the same moment must never create a loop.
    await Promise.all([move(a.id, b.id), move(b.id, a.id)]);

    const rows = await prisma.folder.findMany({ where: { id: { in: [a.id, b.id] } } });
    const parentOf = new Map(rows.map((r) => [r.id, r.parentFolderId]));
    const loop = parentOf.get(a.id) === b.id && parentOf.get(b.id) === a.id;
    expect(loop).toBe(false);
  });
});

describe('folders: order among siblings', () => {
  it('changes only the position when just sortOrder is sent, and the tree follows it', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    const b = await createFolder(user, collection.id, 'B');
    const c = await createFolder(user, collection.id, 'C');
    const orderOf = async () => {
      const tree = await user.browser.get(`${user.base}/collections`);
      const found = (tree.body.data as { id: string; folders: { id: string }[] }[]).find(
        (item) => item.id === collection.id,
      );
      return found?.folders.map((folder) => folder.id);
    };
    expect(await orderOf()).toEqual([a.id, b.id, c.id]);

    for (const [id, sortOrder] of [
      [c.id, 0],
      [a.id, 1],
      [b.id, 2],
    ] as const) {
      const res = await user.browser.patch(`${user.base}/folders/${id}`).send({ sortOrder });
      expect(res.status).toBe(200);
      expect(res.body.data.parentFolderId).toBeNull(); // the folder did not move
    }
    expect(await orderOf()).toEqual([c.id, a.id, b.id]);
  });

  it('refuses a sort order that is negative or fractional', async () => {
    const collection = await createCollection(user);
    const a = await createFolder(user, collection.id, 'A');
    for (const sortOrder of [-1, 0.5]) {
      const res = await user.browser.patch(`${user.base}/folders/${a.id}`).send({ sortOrder });
      expect(res.status, String(sortOrder)).toBe(400);
    }
  });
});
