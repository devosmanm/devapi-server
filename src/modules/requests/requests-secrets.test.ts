import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  cleanupTestData,
  createCollection,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';

const MASK = '••••••••';

type Row = { key: string; value: string; enabled: boolean; secretId?: string };
type StoredRow = {
  key: string;
  value: string;
  enabled: boolean;
  secret?: { id: string; envelope: { v: 1; kv: number; iv: string; ct: string; tag: string } };
};

let alice: TestUser;
let bob: TestUser;
let aliceCollection: string;
let bobCollection: string;

beforeAll(async () => {
  alice = await registerWithWorkspace();
  bob = await registerWithWorkspace();
  aliceCollection = (await createCollection(alice, 'Secrets')).id;
  bobCollection = (await createCollection(bob, 'Secrets')).id;
});
afterAll(cleanupTestData);

const row = (key: string, value: string, enabled = true): Row => ({ key, value, enabled });

async function createRequest(user: TestUser, collectionId: string, headers: Row[]) {
  return user.browser.post(`${user.base}/requests`).send({
    collectionId,
    name: 'R',
    config: { queryParams: [], headers, body: { type: 'none' } },
  });
}
const getRequest = (user: TestUser, id: string) => user.browser.get(`${user.base}/requests/${id}`);
const patchHeaders = (user: TestUser, id: string, headers: Row[]) =>
  user.browser.patch(`${user.base}/requests/${id}`).send({
    config: { queryParams: [], headers, body: { type: 'none' } },
  });

async function storedHeaders(id: string): Promise<StoredRow[]> {
  const found = await prisma.savedRequest.findUniqueOrThrow({
    where: { id },
    select: { configJson: true },
  });
  return (found.configJson as { headers: StoredRow[] }).headers;
}
const storedText = async (id: string) =>
  JSON.stringify(
    (await prisma.savedRequest.findUniqueOrThrow({ where: { id }, select: { configJson: true } }))
      .configJson,
  );
const decryptStored = (stored: StoredRow) =>
  secrets.decrypt((stored.secret as NonNullable<StoredRow['secret']>).envelope, 'request-header');

describe('encryption at rest', () => {
  it('stores only ciphertext, IV, tag and key version for Cookie, Authorization and API-key headers', async () => {
    const res = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer AUTH-PLAIN-1'),
      row('Cookie', 'sid=COOKIE-PLAIN-1; theme=dark'),
      row('X-API-Key', 'APIKEY-PLAIN-1'),
      row('X-Trace', 'visible-value'),
    ]);
    expect(res.status).toBe(201);

    const stored = await storedHeaders(res.body.data.id);
    for (const index of [0, 1, 2]) {
      const header = stored[index] as StoredRow;
      expect(header.value, `row ${index} plain value`).toBe('');
      expect(header.secret?.envelope).toMatchObject({ v: 1, kv: 1 });
      expect(header.secret?.envelope.iv).toMatch(/^[A-Za-z0-9+/]{16}$/);
      expect(header.secret?.envelope.tag).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(header.secret?.envelope.ct.length).toBeGreaterThan(0);
    }
    // A header that is not a credential is not touched.
    expect(stored[3]).toEqual({ key: 'X-Trace', value: 'visible-value', enabled: true });

    const text = await storedText(res.body.data.id);
    for (const plain of ['AUTH-PLAIN-1', 'COOKIE-PLAIN-1', 'APIKEY-PLAIN-1', 'theme=dark']) {
      expect(text, plain).not.toContain(plain);
    }
    // And it decrypts back to exactly what was typed.
    expect(decryptStored(stored[0] as StoredRow)).toBe('Bearer AUTH-PLAIN-1');
    expect(decryptStored(stored[1] as StoredRow)).toBe('sid=COOKIE-PLAIN-1; theme=dark');
    expect(decryptStored(stored[2] as StoredRow)).toBe('APIKEY-PLAIN-1');
  });

  it('uses a fresh IV and ciphertext for every secret, even identical ones', async () => {
    const res = await createRequest(alice, aliceCollection, [
      row('Authorization', 'same-value'),
      row('Cookie', 'same-value'),
      row('X-API-Key', 'same-value'),
    ]);
    const stored = await storedHeaders(res.body.data.id);
    const envelopes = stored.map((h) => h.secret?.envelope);
    expect(new Set(envelopes.map((e) => e?.iv)).size).toBe(3);
    expect(new Set(envelopes.map((e) => e?.ct)).size).toBe(3);
    expect(new Set(stored.map((h) => h.secret?.id)).size).toBe(3);
  });

  it('returns a fixed mask and an id, never plaintext, on create, read, update and duplicate', async () => {
    const created = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer SHORT'),
      row('Cookie', 'x'.repeat(300)),
      row('X-Plain', 'shown'),
    ]);
    const id = created.body.data.id as string;
    const read = await getRequest(alice, id);
    const updated = await alice.browser
      .patch(`${alice.base}/requests/${id}`)
      .send({ name: 'Renamed' });
    const copy = await alice.browser.post(`${alice.base}/requests/${id}/duplicate`);

    for (const res of [created, read, updated, copy]) {
      expect(res.status).toBeLessThan(300);
      const headers = res.body.data.config.headers as Row[];
      expect(headers[0]).toMatchObject({ key: 'Authorization', value: MASK });
      expect(headers[1]).toMatchObject({ key: 'Cookie', value: MASK }); // same mask whatever the length
      expect(headers[0]?.secretId).toMatch(/^[0-9a-f-]{36}$/);
      expect(headers[2]).toEqual({ key: 'X-Plain', value: 'shown', enabled: true });
      expect(JSON.stringify(res.body)).not.toMatch(/SHORT|xxxxxxxx/);
    }
    // The same secret keeps the same id across reads.
    expect(read.body.data.config.headers[0].secretId).toBe(
      created.body.data.config.headers[0].secretId,
    );
  });

  it('never puts a typed credential in an error message', async () => {
    // A rejected request (here: an unknown field in a header row) must not echo the secret back.
    const tooMany = await alice.browser.post(`${alice.base}/requests`).send({
      collectionId: aliceCollection,
      name: 'R',
      config: {
        headers: [{ key: 'Authorization', value: 'TYPED-SECRET', enabled: true, extra: 1 }],
      },
    });
    expect(tooMany.status).toBe(400);
    expect(JSON.stringify(tooMany.body)).not.toContain('TYPED-SECRET');
  });
});

describe('leaving a masked value unchanged keeps the stored secret', () => {
  async function threeSecrets() {
    const res = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer A-SECRET'),
      row('Cookie', 'sid=C-SECRET'),
      row('X-API-Key', 'K-SECRET'),
    ]);
    return { id: res.body.data.id as string, headers: res.body.data.config.headers as Row[] };
  }

  it('keeps every secret when only other fields change', async () => {
    const { id, headers } = await threeSecrets();
    const before = await storedHeaders(id);

    const res = await alice.browser.patch(`${alice.base}/requests/${id}`).send({
      name: 'Changed name',
      config: { queryParams: [], headers, body: { type: 'none' } }, // exactly what GET returned
    });
    expect(res.status).toBe(200);

    const after = await storedHeaders(id);
    expect(after.map((h) => h.secret?.id)).toEqual(before.map((h) => h.secret?.id));
    expect(after.map((h) => h.secret?.envelope.ct)).toEqual(
      before.map((h) => h.secret?.envelope.ct),
    );
    expect(decryptStored(after[1] as StoredRow)).toBe('sid=C-SECRET');
  });

  it('follows each secret by id when rows are reordered, renamed, removed or switched off', async () => {
    const { id, headers } = await threeSecrets();
    const [auth, cookie, apiKey] = headers as [Row, Row, Row];

    const res = await patchHeaders(alice, id, [
      { ...apiKey, enabled: false }, // moved to the front and switched off
      { ...auth, key: 'X-Auth-Token' }, // renamed, still masked
      // the cookie row is removed
    ]);
    expect(res.status).toBe(200);

    const stored = await storedHeaders(id);
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ key: 'X-API-Key', enabled: false, value: '' });
    expect(decryptStored(stored[0] as StoredRow)).toBe('K-SECRET'); // not Authorization's value
    expect(stored[1]).toMatchObject({ key: 'X-Auth-Token', enabled: true });
    expect(decryptStored(stored[1] as StoredRow)).toBe('Bearer A-SECRET');
    expect(await storedText(id)).not.toContain(cookie.secretId as string); // the removed one is gone
  });

  it('replaces a secret when a new value is typed over the mask', async () => {
    const { id, headers } = await threeSecrets();
    const before = await storedHeaders(id);

    const res = await patchHeaders(alice, id, [
      { ...(headers[0] as Row), value: 'Bearer NEW-SECRET' },
      headers[1] as Row,
    ]);
    expect(res.status).toBe(200);

    const after = await storedHeaders(id);
    expect(decryptStored(after[0] as StoredRow)).toBe('Bearer NEW-SECRET');
    expect(after[0]?.secret?.id).not.toBe(before[0]?.secret?.id);
    expect(after[1]?.secret?.id).toBe(before[1]?.secret?.id); // the other one untouched
    expect(await storedText(id)).not.toContain('NEW-SECRET');
  });

  it('turns a secret into a readable {{variable}} reference when one is typed', async () => {
    const { id, headers } = await threeSecrets();
    const res = await patchHeaders(alice, id, [
      { ...(headers[0] as Row), value: 'Bearer {{apiToken}}' },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.data.config.headers[0]).toEqual({
      key: 'Authorization',
      value: 'Bearer {{apiToken}}',
      enabled: true,
    });
    expect((await storedHeaders(id))[0]?.secret).toBeUndefined();
  });

  it('copies secrets to a duplicate as independent values', async () => {
    const { id } = await threeSecrets();
    const copy = await alice.browser.post(`${alice.base}/requests/${id}/duplicate`);
    const copyId = copy.body.data.id as string;

    const original = await storedHeaders(id);
    const copied = await storedHeaders(copyId);
    expect(decryptStored(copied[0] as StoredRow)).toBe('Bearer A-SECRET');

    // Changing the copy does not touch the original.
    await patchHeaders(alice, copyId, [
      { ...(copy.body.data.config.headers[0] as Row), value: 'Bearer COPY-ONLY' },
    ]);
    expect(decryptStored((await storedHeaders(id))[0] as StoredRow)).toBe('Bearer A-SECRET');
    expect(decryptStored(original[0] as StoredRow)).toBe('Bearer A-SECRET');
  });
});

describe('a stored secret cannot be tricked into appearing somewhere else', () => {
  it('refuses the mask with no id, and a failed save changes nothing', async () => {
    const created = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer KEEP-ME'),
    ]);
    const id = created.body.data.id as string;
    const before = await storedText(id);

    const res = await patchHeaders(alice, id, [row('Authorization', MASK)]); // mask, no secretId
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].field).toBe('config.headers.0.value');
    expect(await storedText(id)).toBe(before);
    expect(decryptStored((await storedHeaders(id))[0] as StoredRow)).toBe('Bearer KEEP-ME');
  });

  it('refuses a mask on a new request, where nothing can be kept', async () => {
    const res = await createRequest(alice, aliceCollection, [
      { ...row('Authorization', MASK), secretId: '11111111-1111-4111-8111-111111111111' },
    ]);
    expect(res.status).toBe(422);
  });

  it('refuses an id that does not exist', async () => {
    const created = await createRequest(alice, aliceCollection, [row('Authorization', 'Bearer X')]);
    const res = await patchHeaders(alice, created.body.data.id, [
      { ...row('Authorization', MASK), secretId: '22222222-2222-4222-8222-222222222222' },
    ]);
    expect(res.status).toBe(422);
  });

  it("refuses a secret id that belongs to another request, even the same user's", async () => {
    const a = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer ONLY-IN-A'),
    ]);
    const b = await createRequest(alice, aliceCollection, [row('X-Trace', 'b')]);
    const stolenId = a.body.data.config.headers[0].secretId as string;
    const bBefore = await storedText(b.body.data.id);

    const res = await patchHeaders(alice, b.body.data.id, [
      { ...row('Authorization', MASK), secretId: stolenId },
    ]);
    expect(res.status).toBe(422);
    expect(await storedText(b.body.data.id)).toBe(bBefore);
    expect(await storedText(b.body.data.id)).not.toContain('ONLY-IN-A');
  });

  it("refuses another user's secret id, and the other user's request stays unreadable", async () => {
    const hers = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer ALICE-ONLY'),
    ]);
    const herSecretId = hers.body.data.config.headers[0].secretId as string;
    const mine = await createRequest(bob, bobCollection, [row('X-Trace', 'b')]);

    const onCreate = await createRequest(bob, bobCollection, [
      { ...row('Authorization', MASK), secretId: herSecretId },
    ]);
    const onUpdate = await patchHeaders(bob, mine.body.data.id, [
      { ...row('Authorization', MASK), secretId: herSecretId },
    ]);
    expect(onCreate.status).toBe(422);
    expect(onUpdate.status).toBe(422);
    expect(await storedText(mine.body.data.id)).not.toContain('ALICE-ONLY');
    // Bob cannot read Alice's request at all, through either workspace.
    expect((await getRequest(bob, hers.body.data.id)).status).toBe(404);
    expect((await bob.browser.get(`${alice.base}/requests/${hers.body.data.id}`)).status).toBe(404);
  });

  it('does not decrypt anything just to answer a read or an update', async () => {
    const created = await createRequest(alice, aliceCollection, [
      row('Cookie', 'sid=NEVER-DECRYPTED'),
    ]);
    const original = secrets.decrypt;
    let decrypts = 0;
    (secrets as { decrypt: typeof original }).decrypt = (...args) => {
      decrypts += 1;
      return original(...args);
    };
    try {
      await getRequest(alice, created.body.data.id);
      await alice.browser
        .patch(`${alice.base}/requests/${created.body.data.id}`)
        .send({ name: 'x' });
      await alice.browser.post(`${alice.base}/requests/${created.body.data.id}/duplicate`);
    } finally {
      (secrets as { decrypt: typeof original }).decrypt = original;
    }
    expect(decrypts).toBe(0);
  });
});

describe('credentials stored as plain text before encryption existed', () => {
  async function legacyRequest() {
    const saved = await prisma.savedRequest.create({
      data: {
        collectionId: aliceCollection,
        name: 'legacy',
        configJson: {
          queryParams: [],
          headers: [
            { key: 'Cookie', value: 'sid=LEGACY-PLAIN', enabled: true },
            { key: 'X-Trace', value: 'visible', enabled: true },
          ],
          body: { type: 'none' },
        },
      },
    });
    return saved.id;
  }

  it('is hidden when read, and has no id until it has been migrated', async () => {
    const id = await legacyRequest();
    const res = await getRequest(alice, id);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('LEGACY-PLAIN');
    expect(res.body.data.config.headers[0]).toEqual({ key: 'Cookie', value: MASK, enabled: true });
    expect(res.body.data.config.headers[1].value).toBe('visible');
  });

  it('is never overwritten by a masked placeholder, so it is not lost', async () => {
    const id = await legacyRequest();
    const read = await getRequest(alice, id);

    // A client that echoes the masked config back cannot overwrite the real value with the mask.
    const res = await patchHeaders(alice, id, read.body.data.config.headers);
    expect(res.status).toBe(422);
    expect(await storedText(id)).toContain('LEGACY-PLAIN'); // still there, untouched

    // Edits that do not touch the configuration leave it alone.
    expect(
      (await alice.browser.patch(`${alice.base}/requests/${id}`).send({ name: 'ok' })).status,
    ).toBe(200);
    expect(await storedText(id)).toContain('LEGACY-PLAIN');
  });

  it('is encrypted as soon as the user enters it again', async () => {
    const id = await legacyRequest();
    const res = await patchHeaders(alice, id, [row('Cookie', 'sid=ENTERED-AGAIN')]);
    expect(res.status).toBe(200);
    const text = await storedText(id);
    expect(text).not.toContain('LEGACY-PLAIN');
    expect(text).not.toContain('ENTERED-AGAIN');
    expect(decryptStored((await storedHeaders(id))[0] as StoredRow)).toBe('sid=ENTERED-AGAIN');
  });
});

describe('failing safely when a stored secret cannot be read', () => {
  async function requestWithBrokenSecret(change: (header: StoredRow) => StoredRow) {
    const created = await createRequest(alice, aliceCollection, [
      row('Authorization', 'Bearer BROKEN'),
    ]);
    const id = created.body.data.id as string;
    const stored = await storedHeaders(id);
    const broken = [change(stored[0] as StoredRow)];
    await prisma.savedRequest.update({
      where: { id },
      data: { configJson: { queryParams: [], headers: broken, body: { type: 'none' } } },
    });
    return id;
  }
  const flip = (text: string) => (text.startsWith('A') ? 'B' : 'A') + text.slice(1);

  it.each([
    [
      'altered ciphertext',
      (h: StoredRow) => ({
        ...h,
        secret: {
          ...h.secret!,
          envelope: { ...h.secret!.envelope, ct: flip(h.secret!.envelope.ct) },
        },
      }),
    ],
    [
      'an unknown key version',
      (h: StoredRow) => ({
        ...h,
        secret: { ...h.secret!, envelope: { ...h.secret!.envelope, kv: 99 } },
      }),
    ],
    [
      'a damaged envelope',
      (h: StoredRow) => ({ ...h, secret: { ...h.secret!, envelope: { v: 1 } as never } }),
    ],
  ])('still shows the request, masked, when it has %s', async (_label, change) => {
    const id = await requestWithBrokenSecret(change);
    const res = await getRequest(alice, id);
    expect(res.status).toBe(200);
    // A damaged envelope no longer parses as a stored config, so the request opens with an empty
    // configuration instead of crashing; the others show the mask. Either way: no plaintext.
    expect(JSON.stringify(res.body)).not.toContain('BROKEN');
  });
});
