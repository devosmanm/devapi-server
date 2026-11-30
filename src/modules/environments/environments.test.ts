import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import { cleanupTestData, registerWithWorkspace, type TestUser } from '../../tests/helpers.js';
import { MAX_ENVIRONMENTS_PER_WORKSPACE } from '../../shared/limits.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';

afterAll(cleanupTestData);

type Variable = { id: string; key: string; value: string; isSecret: boolean };
const plain = (key: string, value: string) => ({ key, value, isSecret: false });
const secret = (key: string, value: string) => ({ key, value, isSecret: true });

async function createEnv(user: TestUser, name: string, variables: object[] = []) {
  const res = await user.browser.post(`${user.base}/environments`).send({ name, variables });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; name: string; variables: Variable[] };
}
const patch = (user: TestUser, id: string, body: object) =>
  user.browser.patch(`${user.base}/environments/${id}`).send(body);

describe('creating and reading environments', () => {
  it('creates an environment with plain and secret variables, and shows secrets masked', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Local', [
      plain('baseUrl', 'https://api.example.com'),
      secret('apiToken', 'SECRET-TOKEN-1'),
    ]);

    expect(env.variables.map((v) => [v.key, v.value, v.isSecret])).toEqual([
      ['baseUrl', 'https://api.example.com', false],
      ['apiToken', SECRET_MASK, true],
    ]);
    const again = await user.browser.get(`${user.base}/environments/${env.id}`);
    expect(again.body.data.variables[1].value).toBe(SECRET_MASK);
    expect(JSON.stringify(again.body)).not.toContain('SECRET-TOKEN-1');
  });

  it('lists environments with a variable count, sorted by name', async () => {
    const user = await registerWithWorkspace();
    await createEnv(user, 'Staging', [plain('a', '1')]);
    await createEnv(user, 'Development');
    const res = await user.browser.get(`${user.base}/environments`);
    expect(res.status).toBe(200);
    expect(
      res.body.data.map((e: { name: string; variableCount: number }) => [e.name, e.variableCount]),
    ).toEqual([
      ['Development', 0],
      ['Staging', 1],
    ]);
  });

  it('keeps variables in the order they were sent', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Ordered', [
      plain('z', '1'),
      plain('a', '2'),
      plain('m', '3'),
    ]);
    expect(env.variables.map((v) => v.key)).toEqual(['z', 'a', 'm']);
  });
});

describe('secrets are never stored or returned as text', () => {
  it('stores an encrypted envelope, an empty value and no readable copy anywhere', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Prod', [secret('apiToken', 'SECRET-TOKEN-2')]);

    const rows = await prisma.environmentVariable.findMany({ where: { environmentId: env.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).toBe('');
    expect(rows[0]!.isSecret).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('SECRET-TOKEN-2');
    expect(rows[0]!.secretEnvelope).toMatchObject({ v: 1, kv: expect.any(Number) });
  });

  it('keeps a secret when the client sends the mask with its id', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Keep', [secret('t', 'SECRET-KEEP')]);
    const before = await prisma.environmentVariable.findFirstOrThrow({
      where: { environmentId: env.id },
    });

    const res = await patch(user, env.id, {
      variables: [{ id: env.variables[0]!.id, key: 't', value: SECRET_MASK, isSecret: true }],
    });
    expect(res.status).toBe(200);

    const after = await prisma.environmentVariable.findFirstOrThrow({
      where: { environmentId: env.id },
    });
    expect(after.id).toBe(before.id);
    expect(after.secretEnvelope).toEqual(before.secretEnvelope);
  });

  it('keeps it by id, not by position: reordering and renaming cannot swap secrets', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Swap', [
      secret('one', 'SECRET-ONE'),
      secret('two', 'SECRET-TWO'),
    ]);
    const [one, two] = env.variables as [Variable, Variable];
    const stored = async () =>
      Object.fromEntries(
        (await prisma.environmentVariable.findMany({ where: { environmentId: env.id } })).map(
          (r) => [r.key, JSON.stringify(r.secretEnvelope)],
        ),
      );
    const before = await stored();

    // Reversed order, and "one" renamed.
    const res = await patch(user, env.id, {
      variables: [
        { id: two.id, key: 'two', value: SECRET_MASK, isSecret: true },
        { id: one.id, key: 'uno', value: SECRET_MASK, isSecret: true },
      ],
    });
    expect(res.status).toBe(200);
    const after = await stored();
    expect(after['two']).toBe(before['two']);
    expect(after['uno']).toBe(before['one']);
  });

  it('replaces a secret when a new value is sent, discarding the old one', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Replace', [secret('t', 'SECRET-OLD')]);
    const before = await prisma.environmentVariable.findFirstOrThrow({
      where: { environmentId: env.id },
    });

    await patch(user, env.id, {
      variables: [{ id: env.variables[0]!.id, key: 't', value: 'SECRET-NEW', isSecret: true }],
    });
    const after = await prisma.environmentVariable.findFirstOrThrow({
      where: { environmentId: env.id },
    });
    expect(after.secretEnvelope).not.toEqual(before.secretEnvelope);
    expect(JSON.stringify(after)).not.toContain('SECRET-NEW');
  });

  it('refuses the mask where there is nothing to keep', async () => {
    const user = await registerWithWorkspace();
    // New secret with the mask.
    const created = await user.browser
      .post(`${user.base}/environments`)
      .send({ name: 'Bad', variables: [secret('t', SECRET_MASK)] });
    expect(created.status).toBe(422);
    expect(created.body.error.details[0].field).toBe('variables.0.value');

    // Mask on a plain variable.
    const env = await createEnv(user, 'Plain', [plain('p', 'visible')]);
    const res = await patch(user, env.id, {
      variables: [{ id: env.variables[0]!.id, key: 'p', value: SECRET_MASK, isSecret: true }],
    });
    expect(res.status).toBe(422);
  });

  it('cannot reveal a secret by switching it to a plain variable', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Reveal', [secret('t', 'SECRET-HIDDEN')]);
    const res = await patch(user, env.id, {
      variables: [{ id: env.variables[0]!.id, key: 't', value: SECRET_MASK, isSecret: false }],
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toContain('SECRET-HIDDEN');
    const row = await prisma.environmentVariable.findFirstOrThrow({
      where: { environmentId: env.id },
    });
    expect(row.isSecret).toBe(true); // unchanged
  });

  it('deletes a secret when its row is left out', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Drop', [secret('t', 'SECRET-DROP'), plain('p', '1')]);
    await patch(user, env.id, { variables: [{ id: env.variables[1]!.id, ...plain('p', '1') }] });
    const rows = await prisma.environmentVariable.findMany({ where: { environmentId: env.id } });
    expect(rows.map((r) => r.key)).toEqual(['p']);
  });

  it('refuses a variable id that belongs to another environment or user', async () => {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    const victim = await createEnv(a, 'Victim', [secret('stolen', 'SECRET-VICTIM')]);
    const mine = await createEnv(b, 'Mine');

    const res = await patch(b, mine.id, {
      variables: [
        { id: victim.variables[0]!.id, key: 'stolen', value: SECRET_MASK, isSecret: true },
      ],
    });
    expect(res.status).toBe(422);
    expect(await prisma.environmentVariable.count({ where: { environmentId: mine.id } })).toBe(0);
  });
});

describe('validation', () => {
  it('rejects bad names, duplicate names, unknown fields and too many variables', async () => {
    const user = await registerWithWorkspace();
    const post = (body: object) => user.browser.post(`${user.base}/environments`).send(body);

    expect((await post({ name: 'X', variables: [plain('bad name', '1')] })).status).toBe(400);
    expect((await post({ name: 'X', variables: [plain('1abc', '1')] })).status).toBe(400);
    expect((await post({ name: 'X', variables: [plain('a'.repeat(101), '1')] })).status).toBe(400);
    expect((await post({ name: 'X', variables: [plain('a', 'x'.repeat(4097))] })).status).toBe(400);
    expect((await post({ name: '  ' })).status).toBe(400);
    expect((await post({ name: 'X', workspaceId: 'other' })).status).toBe(400);
    expect((await post({ name: 'X', variables: [{ ...plain('a', '1'), extra: 1 }] })).status).toBe(
      400,
    );

    const many = Array.from({ length: 101 }, (_, i) => plain(`v${i}`, '1'));
    expect((await post({ name: 'X', variables: many })).status).toBe(400);

    const dup = await post({ name: 'X', variables: [plain('a', '1'), plain('a', '2')] });
    expect(dup.status).toBe(422);
    expect(dup.body.error.details[0].field).toBe('variables.1.key');
  });

  it('accepts exactly 100 variables', async () => {
    const user = await registerWithWorkspace();
    const hundred = Array.from({ length: 100 }, (_, i) => plain(`v${i}`, '1'));
    const env = await createEnv(user, 'Hundred', hundred);
    expect(env.variables).toHaveLength(100);
  });

  it('treats names as case-insensitive and unique per workspace, but not across workspaces', async () => {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    await createEnv(a, 'Staging');
    const clash = await a.browser.post(`${a.base}/environments`).send({ name: 'STAGING' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('CONFLICT');
    await createEnv(b, 'Staging'); // another workspace: fine

    const other = await createEnv(a, 'Other');
    const rename = await patch(a, other.id, { name: 'staging' });
    expect(rename.status).toBe(409);
    expect((await patch(a, other.id, { name: 'Other' })).status).toBe(200); // same name again: fine
    expect((await patch(a, other.id, { name: 'Renamed' })).body.data.name).toBe('Renamed');
  });

  it('allows the same variable name in different environments', async () => {
    const user = await registerWithWorkspace();
    await createEnv(user, 'One', [plain('baseUrl', 'a')]);
    await createEnv(user, 'Two', [plain('baseUrl', 'b')]);
  });

  it('limits the number of environments per workspace', async () => {
    const user = await registerWithWorkspace();
    // Seeded directly: 20 API creates over the hosted database would be slow, and the rule under
    // test is the 21st.
    await prisma.environment.createMany({
      data: Array.from({ length: MAX_ENVIRONMENTS_PER_WORKSPACE }, (_, i) => ({
        workspaceId: user.workspaceId,
        name: `Env ${i}`,
      })),
    });
    const over = await user.browser
      .post(`${user.base}/environments`)
      .send({ name: 'One too many' });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('requires something to update', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Empty');
    expect((await patch(user, env.id, {})).status).toBe(400);
  });
});

describe('updating and deleting', () => {
  it('renames without touching variables, and replaces variables without renaming', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Before', [plain('a', '1'), secret('s', 'SECRET-S')]);

    const renamed = await patch(user, env.id, { name: 'After' });
    expect(renamed.body.data.name).toBe('After');
    expect(renamed.body.data.variables).toHaveLength(2);

    const changed = await patch(user, env.id, {
      variables: [
        { id: renamed.body.data.variables[0].id, ...plain('a', '2') },
        { id: renamed.body.data.variables[1].id, key: 's', value: SECRET_MASK, isSecret: true },
      ],
    });
    expect(changed.body.data.name).toBe('After');
    expect(changed.body.data.variables[0].value).toBe('2');
  });

  it('can swap two variable names in one save', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Swap names', [plain('a', '1'), plain('b', '2')]);
    const [a, b] = env.variables as [Variable, Variable];
    const res = await patch(user, env.id, {
      variables: [
        { id: a.id, ...plain('b', '1') },
        { id: b.id, ...plain('a', '2') },
      ],
    });
    expect(res.status).toBe(200);
  });

  it('deletes an environment with its variables, and a second delete is a 404', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Gone', [plain('a', '1'), secret('s', 'SECRET-GONE')]);
    expect((await user.browser.delete(`${user.base}/environments/${env.id}`)).status).toBe(204);
    expect(await prisma.environmentVariable.count({ where: { environmentId: env.id } })).toBe(0);
    expect((await user.browser.delete(`${user.base}/environments/${env.id}`)).status).toBe(404);
    expect((await user.browser.get(`${user.base}/environments/not-a-uuid`)).status).toBe(404);
  });
});

describe('who can see and change environments', () => {
  it('requires sign-in', async () => {
    const user = await registerWithWorkspace();
    const anonymous = (await registerWithWorkspace()).browser;
    await anonymous.post('/api/v1/auth/logout');
    expect((await anonymous.get(`${user.base}/environments`)).status).toBe(401);
  });

  it("does not show, change or delete another user's environments", async () => {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    const env = await createEnv(a, 'Private', [secret('t', 'SECRET-PRIVATE')]);

    // Through the owner's workspace: B is not a member.
    for (const res of [
      await b.browser.get(`${a.base}/environments`),
      await b.browser.get(`${a.base}/environments/${env.id}`),
      await patch({ ...b, base: a.base }, env.id, { name: 'Hacked' }),
      await b.browser.delete(`${a.base}/environments/${env.id}`),
      await b.browser.post(`${a.base}/environments`).send({ name: 'Planted' }),
    ]) {
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Private');
    }

    // Through B's own workspace, naming A's environment id: not found there either.
    expect((await b.browser.get(`${b.base}/environments/${env.id}`)).status).toBe(404);
    expect((await patch(b, env.id, { name: 'Hacked' })).status).toBe(404);
    expect((await b.browser.delete(`${b.base}/environments/${env.id}`)).status).toBe(404);

    // Nothing changed.
    const still = await a.browser.get(`${a.base}/environments/${env.id}`);
    expect(still.body.data.name).toBe('Private');
    expect(await prisma.environment.count({ where: { workspaceId: b.workspaceId } })).toBe(0);
    expect((await b.browser.get(`${b.base}/environments`)).body.data).toEqual([]);
  });
});

describe('database rules', () => {
  it('refuses rows that break the secret or name rules', async () => {
    const user = await registerWithWorkspace();
    const env = await createEnv(user, 'Rules');
    const base = { environmentId: env.id };
    const attempts: Record<string, object> = {
      'a secret holding a readable value': {
        ...base,
        key: 'a',
        value: 'oops',
        isSecret: true,
        secretEnvelope: { v: 1 },
      },
      'a secret with no envelope': { ...base, key: 'a', value: '', isSecret: true },
      'a plain variable with an envelope': {
        ...base,
        key: 'a',
        value: 'x',
        isSecret: false,
        secretEnvelope: { v: 1 },
      },
      'a bad name': { ...base, key: 'has space', value: 'x', isSecret: false },
      'a name starting with a digit': { ...base, key: '1a', value: 'x', isSecret: false },
      'a huge value': { ...base, key: 'a', value: 'x'.repeat(5000), isSecret: false },
    };
    for (const [label, data] of Object.entries(attempts)) {
      await expect(
        prisma.environmentVariable.create({ data: data as never }),
        label,
      ).rejects.toThrow();
    }
  });
});
