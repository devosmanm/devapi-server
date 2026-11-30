import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import { MAX_REQUESTS_PER_COLLECTION } from '../collections/index.js';
import {
  cleanupTestData,
  createCollection,
  createFolder,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';

let user: TestUser;
let collectionId: string;

beforeAll(async () => {
  user = await registerWithWorkspace();
  collectionId = (await createCollection(user, 'Requests')).id;
});
afterAll(cleanupTestData);

const create = (body: Record<string, unknown>) =>
  user.browser.post(`${user.base}/requests`).send({ collectionId, name: 'R', ...body });

describe('saved requests: create, reopen, edit', () => {
  it('creates a request with sensible defaults', async () => {
    const res = await create({});
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      method: 'GET',
      urlTemplate: '',
      folderId: null,
      config: { queryParams: [], headers: [], body: { type: 'none' } },
    });
  });

  it('saves a full configuration and reopens it unchanged', async () => {
    const config = {
      queryParams: [
        { key: 'page', value: '2', enabled: true },
        { key: 'debug', value: '1', enabled: false }, // disabled rows must survive saving
      ],
      headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
      body: { type: 'json', content: '{"name":"Ada"}' },
      timeoutMs: 5000,
    };
    const created = await create({
      name: 'Create user',
      method: 'POST',
      urlTemplate: '{{baseUrl}}/users',
      description: 'Adds a user',
      config,
    });
    expect(created.status).toBe(201);

    const reopened = await user.browser.get(`${user.base}/requests/${created.body.data.id}`);
    expect(reopened.status).toBe(200);
    expect(reopened.body.data).toMatchObject({
      name: 'Create user',
      method: 'POST',
      urlTemplate: '{{baseUrl}}/users',
      description: 'Adds a user',
      config,
    });
  });

  it('edits a request and the change persists', async () => {
    const created = await create({ name: 'Before', urlTemplate: 'https://a.test' });
    const id = created.body.data.id as string;

    const patch = await user.browser
      .patch(`${user.base}/requests/${id}`)
      .send({ name: 'After', method: 'DELETE', urlTemplate: 'https://b.test/x' });
    expect(patch.status).toBe(200);

    const reopened = (await user.browser.get(`${user.base}/requests/${id}`)).body.data;
    expect(reopened).toMatchObject({
      name: 'After',
      method: 'DELETE',
      urlTemplate: 'https://b.test/x',
    });
    expect(new Date(reopened.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(created.body.data.updatedAt).getTime(),
    );
  });

  it('validates the method, name and unknown fields', async () => {
    expect((await create({ method: 'FETCH' })).status).toBe(400);
    expect((await create({ name: ' ' })).status).toBe(400);
    expect((await create({ workspaceId: 'x' })).status).toBe(400);
    expect(
      (await create({ config: { headers: [], body: { type: 'xml', content: '' } } })).status,
    ).toBe(400);
    const empty = await user.browser
      .patch(`${user.base}/requests/${(await create({})).body.data.id}`)
      .send({});
    expect(empty.status).toBe(400);
  });

  it('deletes a request', async () => {
    const id = (await create({})).body.data.id as string;
    expect((await user.browser.delete(`${user.base}/requests/${id}`)).status).toBe(204);
    expect((await user.browser.get(`${user.base}/requests/${id}`)).status).toBe(404);
    expect((await user.browser.delete(`${user.base}/requests/${id}`)).status).toBe(404);
  });
});

describe('saved requests: secrets are never stored in plain text', () => {
  const stored = (id: string) =>
    prisma.savedRequest.findUniqueOrThrow({ where: { id }, select: { configJson: true } });

  it('accepts a typed Authorization header, and neither stores nor returns it as plain text', async () => {
    const res = await create({
      config: { headers: [{ key: 'Authorization', value: 'Bearer abc123-PLAIN', enabled: true }] },
    });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('abc123-PLAIN');
    expect(JSON.stringify(await stored(res.body.data.id))).not.toContain('abc123-PLAIN');
  });

  it('keeps a header that is just a {{variable}} reference readable: it is not a secret', async () => {
    const res = await create({
      config: { headers: [{ key: 'Authorization', value: 'Bearer {{apiToken}}', enabled: true }] },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.config.headers[0].value).toBe('Bearer {{apiToken}}');
    expect(JSON.stringify(await stored(res.body.data.id))).toContain('{{apiToken}}');
  });

  it('protects switched-off rows too, because they are stored as well', async () => {
    const res = await create({
      config: { headers: [{ key: 'X-API-Key', value: 'real-key-PLAIN', enabled: false }] },
    });
    expect(res.status).toBe(201);
    expect(JSON.stringify(await stored(res.body.data.id))).not.toContain('real-key-PLAIN');
    expect(res.body.data.config.headers[0].enabled).toBe(false);
  });

  it('rejects a literal secret in a sensitive query parameter row', async () => {
    const res = await create({
      config: { queryParams: [{ key: 'api_key', value: 'abc', enabled: true }] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe('config.queryParams.0.value');
  });

  it('rejects credentials typed into the URL', async () => {
    const userinfo = await create({ urlTemplate: 'https://user:pass@api.test/' });
    expect(userinfo.status).toBe(400);
    expect(userinfo.body.error.details[0].field).toBe('urlTemplate');

    const query = await create({ urlTemplate: 'https://api.test/x?token=abc123' });
    expect(query.status).toBe(400);
  });

  it('refuses an auth block inside the config instead of silently storing it', async () => {
    const res = await create({ config: { auth: { type: 'bearer', token: 'abc123' } } });
    expect(res.status).toBe(400);
  });

  it('applies the same rules when editing', async () => {
    const id = (await create({})).body.data.id as string;
    const res = await user.browser
      .patch(`${user.base}/requests/${id}`)
      .send({ config: { queryParams: [{ key: 'token', value: 'abc', enabled: true }] } });
    expect(res.status).toBe(400);
  });
});

describe('saved requests: folders, moving and duplicating', () => {
  it('puts a request in a folder and refuses a folder from another collection', async () => {
    const folder = await createFolder(user, collectionId, 'Inside');
    const ok = await create({ folderId: folder.id });
    expect(ok.status).toBe(201);
    expect(ok.body.data.folderId).toBe(folder.id);

    const other = await createCollection(user, 'Other');
    const foreignFolder = await createFolder(user, other.id);
    expect((await create({ folderId: foreignFolder.id })).status).toBe(404);
  });

  it('moves a request between folders and to another collection', async () => {
    const f1 = await createFolder(user, collectionId, 'F1');
    const f2 = await createFolder(user, collectionId, 'F2');
    const id = (await create({ folderId: f1.id })).body.data.id as string;

    const toF2 = await user.browser.patch(`${user.base}/requests/${id}`).send({ folderId: f2.id });
    expect(toF2.body.data.folderId).toBe(f2.id);

    const target = await createCollection(user, 'Target');
    const toCollection = await user.browser
      .patch(`${user.base}/requests/${id}`)
      .send({ collectionId: target.id });
    expect(toCollection.status).toBe(200);
    // Moving to a new collection without naming a folder lands at that collection's top level.
    expect(toCollection.body.data).toMatchObject({ collectionId: target.id, folderId: null });

    const toRoot = await user.browser.patch(`${user.base}/requests/${id}`).send({ folderId: null });
    expect(toRoot.body.data.folderId).toBeNull();
  });

  it('refuses to move a request into a folder of a different collection', async () => {
    const id = (await create({})).body.data.id as string;
    const other = await createCollection(user, 'Elsewhere');
    const foreignFolder = await createFolder(user, other.id);
    const res = await user.browser
      .patch(`${user.base}/requests/${id}`)
      .send({ folderId: foreignFolder.id });
    expect(res.status).toBe(404);
  });

  it('duplicates a request next to the original', async () => {
    const folder = await createFolder(user, collectionId, 'Dup');
    const original = await create({
      name: 'Original',
      method: 'PUT',
      folderId: folder.id,
      urlTemplate: '{{baseUrl}}/items/1',
      config: { headers: [{ key: 'Accept', value: 'text/plain', enabled: true }] },
    });
    const copy = await user.browser.post(
      `${user.base}/requests/${original.body.data.id}/duplicate`,
    );

    expect(copy.status).toBe(201);
    expect(copy.body.data.id).not.toBe(original.body.data.id);
    expect(copy.body.data).toMatchObject({
      name: 'Original (copy)',
      method: 'PUT',
      folderId: folder.id,
      urlTemplate: '{{baseUrl}}/items/1',
      config: original.body.data.config,
    });
    expect(copy.body.data.sortOrder).toBeGreaterThan(original.body.data.sortOrder);
  });

  it('keeps a duplicated long name within the name limit', async () => {
    const longName = 'x'.repeat(120);
    const original = await create({ name: longName });
    const copy = await user.browser.post(
      `${user.base}/requests/${original.body.data.id}/duplicate`,
    );
    expect(copy.status).toBe(201);
    expect((copy.body.data.name as string).length).toBeLessThanOrEqual(120);
    expect(copy.body.data.name).toMatch(/\(copy\)$/);
  });

  it('enforces the requests-per-collection limit', async () => {
    const fresh = await registerWithWorkspace();
    const full = await createCollection(fresh, 'Full');
    await prisma.savedRequest.createMany({
      data: Array.from({ length: MAX_REQUESTS_PER_COLLECTION }, (_, i) => ({
        collectionId: full.id,
        name: `Bulk ${i}`,
        sortOrder: i,
      })),
    });
    const res = await fresh.browser
      .post(`${fresh.base}/requests`)
      .send({ collectionId: full.id, name: 'One too many' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('LIMIT_EXCEEDED');

    // Duplicating a request that lives in the full collection is refused too.
    const inside = await prisma.savedRequest.findFirstOrThrow({ where: { collectionId: full.id } });
    const dup = await fresh.browser.post(`${fresh.base}/requests/${inside.id}/duplicate`);
    expect(dup.status).toBe(422);
  });
});

describe('saved requests: accepted size limits and cookies', () => {
  it('accepts a URL of exactly 8 KB and rejects one byte more', async () => {
    const base = 'https://a.test/';
    const ok = await create({ urlTemplate: base + 'a'.repeat(8192 - base.length) });
    expect(ok.status).toBe(201);

    const tooLong = await create({ urlTemplate: base + 'a'.repeat(8193 - base.length) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.details[0].field).toBe('urlTemplate');
  });

  it('rejects a body over 5 MB with a clear field error', async () => {
    const res = await create({
      config: { body: { type: 'text', content: 'x'.repeat(5 * 1024 * 1024 + 1) } },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe('config.body.content');
  });

  it('refuses a request larger than the 6 MB transport limit with 413', async () => {
    const res = await create({
      config: { body: { type: 'text', content: 'x'.repeat(6.5 * 1024 * 1024) } },
    });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('rejects more than 100 headers and a timeout above 60 seconds', async () => {
    const headers = Array.from({ length: 101 }, (_, i) => ({
      key: `X-H-${i}`,
      value: 'v',
      enabled: true,
    }));
    expect((await create({ config: { headers } })).status).toBe(400);
    expect((await create({ config: { timeoutMs: 60_001 } })).status).toBe(400);
  });

  it('lets users save a manually configured Cookie header, stored encrypted and shown masked', async () => {
    const res = await create({
      config: { headers: [{ key: 'Cookie', value: 'theme=dark', enabled: true }] },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.config.headers[0]).toMatchObject({ key: 'Cookie', value: '••••••••' });
    expect(JSON.stringify(res.body)).not.toContain('theme=dark');
  });
});

describe('saved requests: order among siblings', () => {
  const orderIn = async (collection: string) => {
    const tree = await user.browser.get(`${user.base}/collections`);
    const found = (tree.body.data as { id: string; requests: { id: string }[] }[]).find(
      (item) => item.id === collection,
    );
    return found?.requests.map((request) => request.id);
  };

  it('changes only the position when just sortOrder is sent, and the tree follows it', async () => {
    const target = await createCollection(user, 'Order');
    const make = async (name: string) =>
      (
        await user.browser
          .post(`${user.base}/requests`)
          .send({ collectionId: target.id, name, urlTemplate: `https://example.test/${name}` })
      ).body.data as { id: string };
    const [a, b, c] = [await make('A'), await make('B'), await make('C')] as [
      { id: string },
      { id: string },
      { id: string },
    ];
    expect(await orderIn(target.id)).toEqual([a.id, b.id, c.id]);

    // The order the client sends for "move C to the top": every sibling gets its position.
    for (const [id, sortOrder] of [
      [c.id, 0],
      [a.id, 1],
      [b.id, 2],
    ] as const) {
      const res = await user.browser.patch(`${user.base}/requests/${id}`).send({ sortOrder });
      expect(res.status).toBe(200);
      // Nothing but the position changed: same place, same content.
      expect(res.body.data).toMatchObject({ collectionId: target.id, folderId: null });
    }
    expect(await orderIn(target.id)).toEqual([c.id, a.id, b.id]);

    const reopened = await user.browser.get(`${user.base}/requests/${c.id}`);
    expect(reopened.body.data).toMatchObject({
      name: 'C',
      urlTemplate: 'https://example.test/C',
      sortOrder: 0,
    });
  });

  it('refuses a sort order that is negative, fractional or absurdly large', async () => {
    const id = (await create({})).body.data.id as string;
    for (const sortOrder of [-1, 1.5, 1_000_001, 'first']) {
      const res = await user.browser.patch(`${user.base}/requests/${id}`).send({ sortOrder });
      expect(res.status, String(sortOrder)).toBe(400);
    }
  });
});
