import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import type { SecretsService } from '../../infrastructure/crypto/secrets.js';
import { prisma, type Db } from '../../infrastructure/database/prisma.js';
import {
  cleanupTestData,
  createCollection,
  registerWithWorkspace,
  type TestUser,
} from '../../tests/helpers.js';
import { migrateLegacyHeaderSecrets } from './secrets-migration.js';

// Every run here is limited to requests this test created (onlyRequestIds), so it can never touch
// anyone's real data, even in apply mode.

let user: TestUser;
let collectionId: string;
const MASK = '••••••••';

beforeAll(async () => {
  user = await registerWithWorkspace();
  collectionId = (await createCollection(user, 'Migration')).id;
});
afterAll(cleanupTestData);

type Config = { queryParams: unknown[]; headers: unknown[]; body: unknown; timeoutMs?: number };
const withHeaders = (headers: unknown[]): Config => ({
  queryParams: [],
  headers,
  body: { type: 'none' },
});

async function insert(name: string, configJson: unknown): Promise<string> {
  const row = await prisma.savedRequest.create({
    data: { collectionId, name, configJson: configJson as never },
  });
  return row.id;
}
const configOf = async (id: string) =>
  (await prisma.savedRequest.findUniqueOrThrow({ where: { id }, select: { configJson: true } }))
    .configJson as unknown as { headers: StoredHeader[] };
const textOf = async (id: string) => JSON.stringify(await configOf(id));
type StoredHeader = {
  key: string;
  value: string;
  enabled: boolean;
  secret?: { id: string; envelope: Parameters<SecretsService['decrypt']>[0] };
};

/** The three kinds of request a real database could hold. */
async function fixtures() {
  const legacy = await insert(
    'legacy',
    withHeaders([
      { key: 'Cookie', value: 'sid=LEGACY-COOKIE', enabled: true },
      { key: 'X-Trace', value: 'plain-and-fine', enabled: true },
      { key: 'Authorization', value: 'Bearer LEGACY-TOKEN', enabled: false },
    ]),
  );
  const variable = await insert(
    'variable',
    withHeaders([
      { key: 'Authorization', value: 'Bearer {{apiToken}}', enabled: true },
      { key: 'X-Foo', value: 'bar', enabled: true },
    ]),
  );
  const unrecognised = await insert('unrecognised', {
    something: 'else entirely',
    headers: 'nope',
  });
  const created = await user.browser.post(`${user.base}/requests`).send({
    collectionId,
    name: 'already protected',
    config: { headers: [{ key: 'Cookie', value: 'sid=ALREADY-SAFE', enabled: true }] },
  });
  const protectedId = created.body.data.id as string;
  return {
    legacy,
    variable,
    unrecognised,
    protectedId,
    all: [legacy, variable, unrecognised, protectedId],
  };
}
const snapshot = async (ids: string[]) =>
  Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await textOf(id)])));

describe('migrating credentials that were stored as plain text', () => {
  it('only reports by default: nothing is written, and the report contains no values', async () => {
    const f = await fixtures();
    const before = await snapshot(f.all);

    const report = await migrateLegacyHeaderSecrets({
      apply: false,
      secrets,
      db: prisma,
      onlyRequestIds: f.all,
    });

    expect(report).toMatchObject({
      mode: 'report-only',
      requestsScanned: 4,
      requestsNeedingMigration: 1,
      valuesNeedingMigration: 2,
      requestsMigrated: 0,
    });
    expect(report.details).toEqual([
      { requestId: f.legacy, headerNames: ['Cookie', 'Authorization'] },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/LEGACY-COOKIE|LEGACY-TOKEN/);
    expect(await snapshot(f.all)).toEqual(before); // byte-for-byte unchanged
  });

  it('converts the plain-text values, verifies them, and leaves everything else alone', async () => {
    const f = await fixtures();
    const untouched = await snapshot([f.variable, f.unrecognised, f.protectedId]);

    const report = await migrateLegacyHeaderSecrets({
      apply: true,
      secrets,
      db: prisma,
      onlyRequestIds: f.all,
    });
    expect(report).toMatchObject({ mode: 'applied', requestsMigrated: 1, requestsFailed: [] });

    // The plain text is gone from the database...
    const text = await textOf(f.legacy);
    expect(text).not.toMatch(/LEGACY-COOKIE|LEGACY-TOKEN/);
    // ...and every value decrypts back to exactly what was stored.
    const headers = (await configOf(f.legacy)).headers;
    expect(headers[0]).toMatchObject({ key: 'Cookie', value: '', enabled: true });
    expect(secrets.decrypt(headers[0]?.secret?.envelope as never, 'request-header')).toBe(
      'sid=LEGACY-COOKIE',
    );
    expect(headers[2]).toMatchObject({ key: 'Authorization', value: '', enabled: false }); // still switched off
    expect(secrets.decrypt(headers[2]?.secret?.envelope as never, 'request-header')).toBe(
      'Bearer LEGACY-TOKEN',
    );
    expect(headers[1]).toEqual({ key: 'X-Trace', value: 'plain-and-fine', enabled: true });
    // Requests that did not need migrating are exactly as they were.
    expect(await snapshot([f.variable, f.unrecognised, f.protectedId])).toEqual(untouched);
  });

  it('hands the migrated request straight to the normal flow: masked on read, kept by id on save', async () => {
    const f = await fixtures();
    await migrateLegacyHeaderSecrets({
      apply: true,
      secrets,
      db: prisma,
      onlyRequestIds: [f.legacy],
    });

    const read = await user.browser.get(`${user.base}/requests/${f.legacy}`);
    expect(JSON.stringify(read.body)).not.toMatch(/LEGACY-COOKIE|LEGACY-TOKEN/);
    const apiHeaders = read.body.data.config.headers as {
      key: string;
      value: string;
      secretId?: string;
    }[];
    expect(apiHeaders[0]).toMatchObject({ key: 'Cookie', value: MASK });
    expect(apiHeaders[0]?.secretId).toMatch(/^[0-9a-f-]{36}$/);

    const before = (await configOf(f.legacy)).headers[0]?.secret?.id;
    const save = await user.browser
      .patch(`${user.base}/requests/${f.legacy}`)
      .send({ config: { headers: apiHeaders } });
    expect(save.status).toBe(200);
    expect((await configOf(f.legacy)).headers[0]?.secret?.id).toBe(before);
  });

  it('is safe to run again: nothing is converted twice', async () => {
    const f = await fixtures();
    const options = { apply: true, secrets, db: prisma, onlyRequestIds: f.all } as const;
    await migrateLegacyHeaderSecrets(options);
    const afterFirst = await snapshot(f.all);

    const second = await migrateLegacyHeaderSecrets(options);
    expect(second).toMatchObject({
      requestsNeedingMigration: 0,
      requestsMigrated: 0,
      valuesNeedingMigration: 0,
    });
    expect(await snapshot(f.all)).toEqual(afterFirst);
  });

  it('leaves a request alone if it was edited while the migration ran', async () => {
    const f = await fixtures();
    const before = await textOf(f.legacy);
    // A database handle that edits the request at the worst moment: after it was read, before it is written.
    const racing = {
      savedRequest: {
        findMany: prisma.savedRequest.findMany.bind(prisma.savedRequest),
        findUnique: prisma.savedRequest.findUnique.bind(prisma.savedRequest),
        updateMany: async (args: Parameters<typeof prisma.savedRequest.updateMany>[0]) => {
          await prisma.savedRequest.update({
            where: { id: f.legacy },
            data: { name: 'edited by the user' },
          });
          return prisma.savedRequest.updateMany(args);
        },
      },
    } as unknown as Db;

    const report = await migrateLegacyHeaderSecrets({
      apply: true,
      secrets,
      db: racing,
      onlyRequestIds: [f.legacy],
    });
    expect(report).toMatchObject({ requestsMigrated: 0, requestsChangedMeanwhile: 1 });
    expect(await textOf(f.legacy)).toBe(before); // the credentials are still exactly as they were
    expect((await prisma.savedRequest.findUniqueOrThrow({ where: { id: f.legacy } })).name).toBe(
      'edited by the user', // and the user's edit was not overwritten
    );
  });

  it('puts the original back if the check after writing fails', async () => {
    const f = await fixtures();
    const before = await textOf(f.legacy);
    let reads = 0;
    const lyingDb = {
      savedRequest: {
        findMany: prisma.savedRequest.findMany.bind(prisma.savedRequest),
        updateMany: prisma.savedRequest.updateMany.bind(prisma.savedRequest),
        // The verification read comes back damaged, as if the write had gone wrong.
        findUnique: async (args: Parameters<typeof prisma.savedRequest.findUnique>[0]) => {
          reads += 1;
          const real = await prisma.savedRequest.findUnique(args);
          const copy = JSON.parse(JSON.stringify(real)) as {
            configJson: { headers: StoredHeader[] };
          };
          const header = copy.configJson.headers[0] as StoredHeader;
          if (header.secret)
            header.secret.envelope.ct = header.secret.envelope.ct.split('').reverse().join('');
          return copy;
        },
      },
    } as unknown as Db;

    const report = await migrateLegacyHeaderSecrets({
      apply: true,
      secrets,
      db: lyingDb,
      onlyRequestIds: [f.legacy],
    });
    expect(reads).toBe(1);
    expect(report.requestsMigrated).toBe(0);
    expect(report.requestsFailed).toEqual([
      {
        requestId: f.legacy,
        reason: 'Verification after writing failed; the original was restored.',
      },
    ]);
    expect(await textOf(f.legacy)).toBe(before); // nothing lost: the plain-text original is back
  });

  it('writes nothing at all if the encryption check fails before writing', async () => {
    const f = await fixtures();
    const before = await textOf(f.legacy);
    const broken: SecretsService = { ...secrets, decrypt: () => 'not what was encrypted' };

    await expect(
      migrateLegacyHeaderSecrets({
        apply: true,
        secrets: broken,
        db: prisma,
        onlyRequestIds: [f.legacy],
      }),
    ).rejects.toThrow(/nothing was changed/);
    expect(await textOf(f.legacy)).toBe(before);
  });

  it('fails safely when asked to migrate with a different key than later reads use', async () => {
    // Secrets migrated with one key stay unreadable under another: the failure is the same safe,
    // generic one, and no plain text is exposed. (Operators rotate keys by keeping the old one.)
    const f = await fixtures();
    await migrateLegacyHeaderSecrets({
      apply: true,
      secrets,
      db: prisma,
      onlyRequestIds: [f.legacy],
    });
    const envelope = (await configOf(f.legacy)).headers[0]?.secret?.envelope as never;
    const { createSecretsService } = await import('../../infrastructure/crypto/secrets.js');
    const { randomBytes } = await import('node:crypto');
    const other = createSecretsService({
      currentVersion: 1,
      keys: new Map([[1, randomBytes(32)]]),
    });
    expect(() => other.decrypt(envelope, 'request-header')).toThrowError(
      'A stored secret could not be read.',
    );
  });
});
