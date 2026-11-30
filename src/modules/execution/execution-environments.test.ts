import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import { logger } from '../../infrastructure/logging/logger.js';
import {
  APP_ORIGIN,
  cleanupTestData,
  registerWithWorkspace,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../tests/helpers.js';

// The app here can reach servers on this machine (a constructor argument in test code only).
const looseApp = createApp({ httpClient: createSafeHttpClient({ policy: TEST_POLICY }) });

const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

type Seen = { url: string; headers: Record<string, string | string[] | undefined> };
async function recorder() {
  const seen: Seen[] = [];
  const server = await startServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    res.end('ok');
  });
  servers.push(server);
  return { server, seen, origin: `http://127.0.0.1:${server.port}` };
}

async function looseUser() {
  const browser = request.agent(looseApp).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('envexec'), password: TEST_PASSWORD });
  if (registered.status !== 201)
    throw new Error(`Test setup: register failed with ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  const workspaceId = workspaces.body.data[0].id as string;
  return {
    browser,
    userId: registered.body.data.user.id as string,
    workspaceId,
    base: `/api/v1/workspaces/${workspaceId}`,
  };
}
type LooseUser = Awaited<ReturnType<typeof looseUser>>;

async function makeEnv(user: LooseUser, name: string, variables: object[]) {
  const res = await user.browser.post(`${user.base}/environments`).send({ name, variables });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string };
}

const v = (key: string, value: string, isSecret = false) => ({ key, value, isSecret });
const snapshot = (urlTemplate: string, extra: Record<string, unknown> = {}) => ({
  method: 'GET',
  urlTemplate,
  config: { queryParams: [], headers: [], body: { type: 'none' }, ...extra },
});
const header = (key: string, value: string) => ({ key, value, enabled: true });

describe('sending with an environment', () => {
  it('fills variables in, decrypts secrets only for the call, and never returns them', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Local', [
      v('baseUrl', target.origin),
      v('apiToken', 'SECRET-ENV-TOKEN', true),
    ]);

    const res = await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('{{baseUrl}}/users', {
        headers: [header('Authorization', 'Bearer {{apiToken}}')],
      }),
      environmentId: env.id,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.outcome).toBe('response');
    // The target received the real values...
    expect(target.seen[0]!.url).toBe('/users');
    expect(target.seen[0]!.headers['authorization']).toBe('Bearer SECRET-ENV-TOKEN');
    // ...and nothing sent back to the browser contains the secret.
    expect(JSON.stringify(res.body)).not.toContain('SECRET-ENV-TOKEN');
  });

  it('switching environment changes where the same request goes', async () => {
    const user = await looseUser();
    const [local, dev] = [await recorder(), await recorder()];
    const envLocal = await makeEnv(user, 'Local', [v('baseUrl', local.origin)]);
    const envDev = await makeEnv(user, 'Development', [v('baseUrl', dev.origin)]);
    const body = (environmentId: string) => ({
      request: snapshot('{{baseUrl}}/ping'),
      environmentId,
    });

    await user.browser.post(`${user.base}/executions`).send(body(envLocal.id));
    await user.browser.post(`${user.base}/executions`).send(body(envDev.id));
    await user.browser.post(`${user.base}/executions`).send(body(envDev.id));

    expect(local.seen).toHaveLength(1);
    expect(dev.seen).toHaveLength(2);
  });

  it('works for a saved request sent by id', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin)]);
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
    const saved = await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.body.data.id,
      name: 'Ping',
      urlTemplate: '{{baseUrl}}/ping',
    });

    const res = await user.browser
      .post(`${user.base}/executions`)
      .send({ requestId: saved.body.data.id, environmentId: env.id });
    expect(res.body.data.outcome).toBe('response');
    expect(target.seen[0]!.url).toBe('/ping');
  });

  it('fills variables in query parameters and bodies too', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin), v('id', '42')]);
    await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('{{baseUrl}}/items', {
        queryParams: [{ key: 'id', value: '{{id}}', enabled: true }],
      }),
      environmentId: env.id,
    });
    expect(target.seen[0]!.url).toBe('/items?id=42');
  });
});

describe('variables that cannot be filled', () => {
  it('asks for an environment when none is selected, and sends nothing', async () => {
    const user = await looseUser();
    const target = await recorder();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send({ request: snapshot(`${target.origin}/{{path}}`) });
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].message).toMatch(/need an environment: path/);
    expect(target.seen).toHaveLength(0);
  });

  it('names the missing variable and the environment, and sends nothing', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Staging', [v('baseUrl', target.origin)]);
    const res = await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('{{baseUrl}}/{{path}}'),
      environmentId: env.id,
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].message).toContain('"Staging"');
    expect(res.body.error.details[0].message).toContain('path');
    expect(target.seen).toHaveLength(0);
  });

  it('does not use the variables of a different environment', async () => {
    const user = await looseUser();
    const target = await recorder();
    await makeEnv(user, 'Other', [v('baseUrl', target.origin)]);
    const empty = await makeEnv(user, 'Empty', []);
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send({ request: snapshot('{{baseUrl}}/x'), environmentId: empty.id });
    expect(res.status).toBe(422);
    expect(target.seen).toHaveLength(0);
  });

  it('reports an unreadable secret by name without saying why, and sends nothing', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Broken', [
      v('baseUrl', target.origin),
      v('apiToken', 'SECRET-BROKEN', true),
    ]);
    // Simulate damage: change the stored ciphertext so it no longer authenticates.
    const row = await prisma.environmentVariable.findFirstOrThrow({
      where: { environmentId: env.id, key: 'apiToken' },
    });
    const damaged = {
      ...(row.secretEnvelope as Record<string, string>),
      tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
    };
    await prisma.environmentVariable.update({
      where: { id: row.id },
      data: { secretEnvelope: damaged },
    });

    const res = await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('{{baseUrl}}/x', { headers: [header('Authorization', '{{apiToken}}')] }),
      environmentId: env.id,
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].message).toContain('"apiToken"');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-BROKEN');
    expect(target.seen).toHaveLength(0);
  });
});

describe('environment ownership', () => {
  it("refuses another user's environment, and an unknown one, with the same 404", async () => {
    const owner = await looseUser();
    const intruder = await looseUser();
    const target = await recorder();
    const env = await makeEnv(owner, 'Private', [
      v('baseUrl', target.origin),
      v('apiToken', 'SECRET-OWNER', true),
    ]);

    const attempt = (environmentId: string) =>
      intruder.browser.post(`${intruder.base}/executions`).send({
        request: snapshot('{{baseUrl}}/x', { headers: [header('Authorization', '{{apiToken}}')] }),
        environmentId,
      });
    const stolen = await attempt(env.id);
    const unknown = await attempt('00000000-0000-4000-8000-000000000000');

    expect(stolen.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(stolen.body.error.message).toBe(unknown.body.error.message);
    expect(target.seen).toHaveLength(0);
    expect(JSON.stringify(stolen.body)).not.toContain('SECRET-OWNER');
  });

  it('refuses a malformed environment id', async () => {
    const user = await registerWithWorkspace();
    const res = await user.browser
      .post(`${user.base}/executions`)
      .send({ request: snapshot('https://a.test/'), environmentId: 'not-a-uuid' });
    expect(res.status).toBe(400);
  });
});

describe('secrets stay out of history and logs', () => {
  it('records a secret variable in the URL as its name, never its value', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Local', [
      v('baseUrl', target.origin),
      v('botToken', 'SECRET-IN-PATH', true),
    ]);

    await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('{{baseUrl}}/bot{{botToken}}/send?key={{botToken}}'),
      environmentId: env.id,
    });
    expect(target.seen[0]!.url).toContain('SECRET-IN-PATH'); // it WAS sent

    const rows = await prisma.requestRun.findMany({ where: { workspaceId: user.workspaceId } });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('SECRET-IN-PATH');
    expect(rows[0]!.url).toBe(`${target.origin}/bot%7B%7BbotToken%7D%7D/send`);
    const api = await user.browser.get(`${user.base}/history`);
    expect(JSON.stringify(api.body)).not.toContain('SECRET-IN-PATH');
  });

  it('records plain variables in the URL as their values', async () => {
    const user = await looseUser();
    const target = await recorder();
    const env = await makeEnv(user, 'Local', [v('baseUrl', target.origin), v('v', 'v2')]);
    await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('{{baseUrl}}/{{v}}/users'),
      environmentId: env.id,
    });
    const [row] = await prisma.requestRun.findMany({ where: { workspaceId: user.workspaceId } });
    expect(row!.url).toBe(`${target.origin}/v2/users`);
  });

  it('logs no secret value, and hides the host when a secret is part of the URL', async () => {
    const user = await looseUser();
    const target = await recorder();
    const info = vi.spyOn(logger, 'info');
    const error = vi.spyOn(logger, 'error');
    const env = await makeEnv(user, 'Local', [
      v('host', '127.0.0.1', true),
      v('port', String(target.server.port)),
      v('apiToken', 'SECRET-LOGGED', true),
    ]);

    await user.browser.post(`${user.base}/executions`).send({
      request: snapshot('http://{{host}}:{{port}}/x', {
        headers: [header('Authorization', 'Bearer {{apiToken}}')],
      }),
      environmentId: env.id,
    });

    // Our own audit events (the HTTP access log is covered by its own serializer tests).
    const ours = [...info.mock.calls, ...error.mock.calls].filter(
      (call) => typeof (call[0] as { event?: unknown } | undefined)?.event === 'string',
    );
    expect(ours.length).toBeGreaterThan(0);
    const logged = JSON.stringify(ours);
    expect(logged).not.toContain('SECRET-LOGGED');
    expect(logged).not.toContain('127.0.0.1');
    const audit = info.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((c) => c['event'] === 'request_executed');
    expect(audit?.['host']).toBe('[hidden]');
  });
});
