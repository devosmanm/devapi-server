import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  MAX_DOC_PROJECTS_PER_WORKSPACE,
  MAX_OPENAPI_BYTES,
  MAX_REVISIONS_PER_PROJECT,
} from '../../shared/limits.js';
import { cleanupTestData, registerWithWorkspace, type TestUser } from '../../tests/helpers.js';

afterAll(cleanupTestData);

const doc = (extra: Record<string, unknown> = {}) => ({
  openapi: '3.1.0',
  info: { title: 'Pets API', version: '1.0.0', description: 'Café ☕ “quotes”' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        summary: 'List pets',
        tags: ['pets'],
        responses: { '200': { description: 'ok' } },
      },
      post: { operationId: 'addPet', responses: { '201': { description: 'created' } } },
    },
  },
  components: { schemas: { Pet: { type: 'object', properties: { name: { type: 'string' } } } } },
  ...extra,
});
const asJson = (value: unknown) => JSON.stringify(value);
const YAML_DOC = [
  'openapi: 3.1.0',
  'info:',
  '  title: Yaml API',
  '  version: "2"',
  'paths:',
  '  /things:',
  '    get:',
  '      responses:',
  '        "200":',
  '          description: ok',
].join('\n');

const api = (user: TestUser) => `${user.base}/documentation`;
const create = (user: TestUser, body: object) => user.browser.post(api(user)).send(body);

async function project(user: TestUser, content: string | null = asJson(doc()), name = 'Pets') {
  const res = await create(user, { name, ...(content !== null ? { content } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; revisions: { version: number }[] };
}

describe('checking a document (the preview step)', () => {
  it('returns a report and saves nothing', async () => {
    const user = await registerWithWorkspace();
    const res = await user.browser.post(`${api(user)}/check`).send({ content: asJson(doc()) });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      valid: true,
      format: 'json',
      title: 'Pets API',
      accepted: { paths: 1, operations: 2, schemas: 1, servers: 1 },
    });
    expect(
      await prisma.documentationProject.count({ where: { workspaceId: user.workspaceId } }),
    ).toBe(0);
  });

  it('reports errors with their place, and a YAML document by its format', async () => {
    const user = await registerWithWorkspace();
    const bad = await user.browser
      .post(`${api(user)}/check`)
      .send({ content: asJson({ openapi: '3.1.0', info: { version: '1' }, paths: {} }) });
    expect(bad.body.data.valid).toBe(false);
    expect(bad.body.data.errors[0]).toMatchObject({
      path: '/info',
      message: 'Missing required field "title".',
    });

    const yaml = await user.browser.post(`${api(user)}/check`).send({ content: YAML_DOC });
    expect(yaml.body.data).toMatchObject({ valid: true, format: 'yaml', title: 'Yaml API' });
  });

  it('requires sign-in and a workspace the caller belongs to', async () => {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    const anonymous = (await registerWithWorkspace()).browser;
    await anonymous.post('/api/v1/auth/logout');
    expect((await anonymous.post(`${api(a)}/check`).send({ content: '{}' })).status).toBe(401);
    expect((await b.browser.post(`${api(a)}/check`).send({ content: '{}' })).status).toBe(404);
  });

  it('is limited per user', async () => {
    const user = await registerWithWorkspace();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await user.browser.post(`${api(user)}/check`).send({ content: '{}' })).status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  }, 60_000);

  it('rejects unknown fields and oversized text', async () => {
    const user = await registerWithWorkspace();
    expect(
      (await user.browser.post(`${api(user)}/check`).send({ content: '{}', workspaceId: 'x' }))
        .status,
    ).toBe(400);
    const tooBig = await user.browser
      .post(`${api(user)}/check`)
      .send({ content: 'x'.repeat(MAX_OPENAPI_BYTES + 1) });
    expect(tooBig.status).toBe(400);
    const wayTooBig = await user.browser
      .post(`${api(user)}/check`)
      .send({ content: 'x'.repeat(3.5 * 1024 * 1024) });
    expect(wayTooBig.status).toBe(413);
    expect(wayTooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('creating projects and importing revisions', () => {
  it('creates an empty project, and one with a first revision', async () => {
    const user = await registerWithWorkspace();
    const empty = await project(user, null, 'Empty');
    expect(empty.revisions).toEqual([]);

    const withDoc = await project(user, YAML_DOC, 'From YAML');
    expect(withDoc.revisions).toHaveLength(1);
    expect(withDoc.revisions[0]).toMatchObject({
      version: 1,
      sourceFormat: 'yaml',
      title: 'Yaml API',
      openapiVersion: '3.1.0',
    });
  });

  it('refuses an invalid document and saves nothing, not even the project', async () => {
    const user = await registerWithWorkspace();
    const res = await create(user, {
      name: 'Bad',
      content: asJson({ openapi: '3.0.0', info: {}, paths: {} }),
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details[0].field).toBe('content/openapi');
    expect(
      await prisma.documentationProject.count({ where: { workspaceId: user.workspaceId } }),
    ).toBe(0);
  });

  it('adds revisions with increasing numbers, and a revision never changes', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    const first = await prisma.specRevision.findFirstOrThrow({ where: { projectId: p.id } });

    const second = await user.browser
      .post(`${api(user)}/${p.id}/revisions`)
      .send({ content: asJson(doc({ info: { title: 'Pets API v2', version: '2' } })) });
    expect(second.status).toBe(201);
    expect(second.body.data).toMatchObject({ version: 2, title: 'Pets API v2' });

    const again = await prisma.specRevision.findUniqueOrThrow({ where: { id: first.id } });
    expect(again.documentJson).toEqual(first.documentJson);
    const detail = await user.browser.get(`${api(user)}/${p.id}`);
    expect(detail.body.data.revisions.map((r: { version: number }) => r.version)).toEqual([2, 1]);
  });

  it('gives two simultaneous imports different version numbers', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user, null);
    const send = () =>
      user.browser.post(`${api(user)}/${p.id}/revisions`).send({ content: asJson(doc()) });
    const results = await Promise.all([send(), send(), send()]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(results.map((r) => r.body.data.version).sort()).toEqual([1, 2, 3]);
  });

  it('refuses an invalid revision and keeps the project as it was', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    const res = await user.browser
      .post(`${api(user)}/${p.id}/revisions`)
      .send({ content: '{ not json' });
    expect(res.status).toBe(422);
    expect(await prisma.specRevision.count({ where: { projectId: p.id } })).toBe(1);
  });

  it('limits projects per workspace and revisions per project', async () => {
    const user = await registerWithWorkspace();
    await prisma.documentationProject.createMany({
      data: Array.from({ length: MAX_DOC_PROJECTS_PER_WORKSPACE }, (_, i) => ({
        workspaceId: user.workspaceId,
        name: `P${i}`,
      })),
    });
    const over = await create(user, { name: 'One too many' });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('LIMIT_EXCEEDED');

    const other = await registerWithWorkspace();
    const p = await project(other, null);
    await prisma.specRevision.createMany({
      data: Array.from({ length: MAX_REVISIONS_PER_PROJECT }, (_, i) => ({
        projectId: p.id,
        version: i + 1,
        openapiVersion: '3.1.0',
        title: 'T',
        sourceFormat: 'JSON' as const,
        sizeBytes: 10,
        documentJson: {},
        createdById: other.userId,
      })),
    });
    const tooMany = await other.browser
      .post(`${api(other)}/${p.id}/revisions`)
      .send({ content: asJson(doc()) });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('lists projects with their newest revision, and renames or describes them', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    await user.browser.post(`${api(user)}/${p.id}/revisions`).send({ content: YAML_DOC });

    const list = await user.browser.get(api(user));
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      name: 'Pets',
      revisionCount: 2,
      latest: { version: 2, title: 'Yaml API' },
    });

    const patched = await user.browser
      .patch(`${api(user)}/${p.id}`)
      .send({ name: 'Renamed', description: 'About' });
    expect(patched.body.data).toMatchObject({ name: 'Renamed', description: 'About' });
    expect((await user.browser.patch(`${api(user)}/${p.id}`).send({})).status).toBe(400);
    expect((await user.browser.patch(`${api(user)}/${p.id}`).send({ name: '  ' })).status).toBe(
      400,
    );
  });

  it('deletes a project with all its revisions', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    expect((await user.browser.delete(`${api(user)}/${p.id}`)).status).toBe(204);
    expect(await prisma.specRevision.count({ where: { projectId: p.id } })).toBe(0);
    expect((await user.browser.delete(`${api(user)}/${p.id}`)).status).toBe(404);
    expect((await user.browser.get(`${api(user)}/not-a-uuid`)).status).toBe(404);
  });
});

describe('a revision and its endpoints', () => {
  it('shows the endpoints of a revision', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    const res = await user.browser.get(`${api(user)}/${p.id}/revisions/1`);
    expect(res.status).toBe(200);
    expect(res.body.data.endpoints).toEqual([
      {
        method: 'GET',
        path: '/pets',
        summary: 'List pets',
        operationId: 'listPets',
        tags: ['pets'],
        deprecated: false,
      },
      {
        method: 'POST',
        path: '/pets',
        summary: null,
        operationId: 'addPet',
        tags: [],
        deprecated: false,
      },
    ]);
    expect(res.body.data).not.toHaveProperty('documentJson');
  });

  it('answers 404 for an unknown or malformed version', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    for (const version of ['2', '0', 'abc', '-1', '1.5']) {
      expect(
        (await user.browser.get(`${api(user)}/${p.id}/revisions/${version}`)).status,
        version,
      ).toBe(404);
    }
  });
});

describe('export', () => {
  it('exports JSON that matches what was imported, and can be imported again', async () => {
    const user = await registerWithWorkspace();
    const original = doc({ 'x-note': { keep: ['me', 1, true, null] } });
    const p = await project(user, asJson(original));

    const res = await user.browser.get(`${api(user)}/${p.id}/export`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="pets-v1.json"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(JSON.parse(res.text)).toEqual(original);

    const again = await user.browser.post(`${api(user)}/check`).send({ content: res.text });
    expect(again.body.data.valid).toBe(true);
  });

  it('exports YAML that means the same as the JSON', async () => {
    const user = await registerWithWorkspace();
    const original = doc();
    const p = await project(user, asJson(original));

    const res = await user.browser.get(`${api(user)}/${p.id}/export?format=yaml`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/yaml; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="pets-v1.yaml"');
    expect(parse(res.text, { schema: 'core' })).toEqual(original);
    const check = await user.browser.post(`${api(user)}/check`).send({ content: res.text });
    expect(check.body.data).toMatchObject({ valid: true, format: 'yaml' });
  });

  it('exports a chosen revision, and the newest by default', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    await user.browser.post(`${api(user)}/${p.id}/revisions`).send({ content: YAML_DOC });

    const newest = await user.browser.get(`${api(user)}/${p.id}/export`);
    expect(JSON.parse(newest.text).info.title).toBe('Yaml API');
    expect(newest.headers['content-disposition']).toContain('-v2.json');
    const first = await user.browser.get(`${api(user)}/${p.id}/export?version=1`);
    expect(JSON.parse(first.text).info.title).toBe('Pets API');

    expect((await user.browser.get(`${api(user)}/${p.id}/export?version=9`)).status).toBe(404);
    expect((await user.browser.get(`${api(user)}/${p.id}/export?format=xml`)).status).toBe(400);
    expect((await user.browser.get(`${api(user)}/${p.id}/export?version=abc`)).status).toBe(400);
  });

  it('is a 404 for a project with no revisions', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user, null);
    expect((await user.browser.get(`${api(user)}/${p.id}/export`)).status).toBe(404);
  });

  it('builds a safe file name from any project name', async () => {
    const user = await registerWithWorkspace();
    const names: Record<string, string> = {
      'My "API"/../v2; rm -rf': 'my-api-v2-rm-rf-v1.json',
      '../../etc/passwd': 'etc-passwd-v1.json',
      'Café ☕': 'caf-v1.json',
      日本語: 'openapi-v1.json',
    };
    for (const [name, expected] of Object.entries(names)) {
      const p = await project(user, asJson(doc()), name);
      const res = await user.browser.get(`${api(user)}/${p.id}/export`);
      expect(res.headers['content-disposition'], name).toBe(`attachment; filename="${expected}"`);
    }
  });

  it('contains only the stored document: nothing from environments, requests or history', async () => {
    const user = await registerWithWorkspace();
    await user.browser
      .post(`${user.base}/environments`)
      .send({ name: 'Local', variables: [{ key: 'token', value: 'SECRET-ENV', isSecret: true }] });
    const p = await project(user);
    const res = await user.browser.get(`${api(user)}/${p.id}/export?format=yaml`);
    expect(res.text).not.toContain('SECRET-ENV');
    expect(res.text).not.toMatch(/environment|session|cookie/i);
  });

  it('refuses to export a revision that no longer validates', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user);
    await prisma.specRevision.updateMany({
      where: { projectId: p.id },
      data: { documentJson: { openapi: '3.1.0' } },
    });
    const res = await user.browser.get(`${api(user)}/${p.id}/export`);
    expect(res.status).toBe(422);
  });
});

describe('what is stored', () => {
  it('stores YAML as JSON and keeps unknown fields exactly', async () => {
    const user = await registerWithWorkspace();
    const yaml = `${YAML_DOC}\nx-keep: [1, two, null]\nx-nested:\n  constructor: fine\n  prototype: fine\n`;
    const p = await project(user, yaml);

    const row = await prisma.specRevision.findFirstOrThrow({ where: { projectId: p.id } });
    const stored = row.documentJson as Record<string, unknown>;
    expect(stored['x-keep']).toEqual([1, 'two', null]);
    expect(stored['x-nested']).toEqual({ constructor: 'fine', prototype: 'fine' });
    const exported = await user.browser.get(`${api(user)}/${p.id}/export`);
    expect(JSON.parse(exported.text)['x-keep']).toEqual([1, 'two', null]);
  });

  it('refuses a "__proto__" field and saves nothing', async () => {
    const user = await registerWithWorkspace();
    const yaml = `${YAML_DOC}\nx-a:\n  __proto__:\n    polluted: true\n`;
    const res = await create(user, { name: 'Proto', content: yaml });
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].message).toMatch(/__proto__/);
    expect(
      await prisma.documentationProject.count({ where: { workspaceId: user.workspaceId } }),
    ).toBe(0);
  });

  it('keeps an external reference as text and never contacts it', async () => {
    const user = await registerWithWorkspace();
    const withRef = doc({
      components: { schemas: { Remote: { $ref: 'http://127.0.0.1:9/never-fetched' } } },
    });
    const report = await user.browser.post(`${api(user)}/check`).send({ content: asJson(withRef) });
    expect(report.body.data.valid).toBe(true);
    expect(report.body.data.unsupported[0].code).toBe('EXTERNAL_REF');
    const p = await project(user, asJson(withRef));
    const exported = await user.browser.get(`${api(user)}/${p.id}/export`);
    expect(exported.text).toContain('http://127.0.0.1:9/never-fetched');
  });
});

describe('who can see and change documentation', () => {
  it("does not show, change, export or delete another user's projects", async () => {
    const [a, b] = [await registerWithWorkspace(), await registerWithWorkspace()];
    const p = await project(a, asJson(doc()), 'Private API');

    const attempts = [
      b.browser.get(api(a)),
      b.browser.get(`${api(a)}/${p.id}`),
      b.browser.patch(`${api(a)}/${p.id}`).send({ name: 'Hacked' }),
      b.browser.delete(`${api(a)}/${p.id}`),
      b.browser.post(`${api(a)}/${p.id}/revisions`).send({ content: asJson(doc()) }),
      b.browser.get(`${api(a)}/${p.id}/revisions/1`),
      b.browser.get(`${api(a)}/${p.id}/export`),
      b.browser.post(api(a)).send({ name: 'Planted' }),
    ];
    // The same ids through B's own workspace: not found there either.
    const own = [
      b.browser.get(`${api(b)}/${p.id}`),
      b.browser.patch(`${api(b)}/${p.id}`).send({ name: 'Hacked' }),
      b.browser.delete(`${api(b)}/${p.id}`),
      b.browser.post(`${api(b)}/${p.id}/revisions`).send({ content: asJson(doc()) }),
      b.browser.get(`${api(b)}/${p.id}/revisions/1`),
      b.browser.get(`${api(b)}/${p.id}/export`),
    ];
    for (const res of await Promise.all([...attempts, ...own])) {
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Private API');
    }

    expect((await b.browser.get(api(b))).body.data).toEqual([]);
    const still = await a.browser.get(`${api(a)}/${p.id}`);
    expect(still.body.data).toMatchObject({ name: 'Private API' });
    expect(still.body.data.revisions).toHaveLength(1);
  });
});

describe('database rules', () => {
  it('refuses rows that break the rules', async () => {
    const user = await registerWithWorkspace();
    const p = await project(user, null);
    const row = {
      projectId: p.id,
      version: 1,
      openapiVersion: '3.1.0',
      title: 'T',
      sourceFormat: 'JSON' as const,
      sizeBytes: 10,
      documentJson: {},
      createdById: user.userId,
    };
    await prisma.specRevision.create({ data: row });

    const bad: Record<string, object> = {
      'the same version twice': { ...row },
      'version zero': { ...row, version: 0 },
      'a 3.0 document': { ...row, version: 2, openapiVersion: '3.0.3' },
      'no size': { ...row, version: 2, sizeBytes: 0 },
      'a huge size': { ...row, version: 2, sizeBytes: MAX_OPENAPI_BYTES + 1 },
      'an array as the document': { ...row, version: 2, documentJson: [] },
      'a scalar as the document': { ...row, version: 2, documentJson: 'text' },
      'a long title': { ...row, version: 2, title: 'x'.repeat(501) },
    };
    for (const [label, data] of Object.entries(bad)) {
      await expect(prisma.specRevision.create({ data: data as never }), label).rejects.toThrow();
    }
    await expect(
      prisma.documentationProject.create({ data: { workspaceId: user.workspaceId, name: '   ' } }),
    ).rejects.toThrow();
  });
});
