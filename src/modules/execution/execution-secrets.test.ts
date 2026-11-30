import { inspect } from 'node:util';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';

// Sending requests that carry stored credentials. The app here can reach servers on this machine
// (a constructor argument in test code only); everything else is the shipped code.
const httpClient = createSafeHttpClient({ policy: TEST_POLICY });
const looseApp = createApp({ httpClient });
const MASK = '••••••••';

const servers: TestServer[] = [];
async function serve(...args: Parameters<typeof startServer>): Promise<TestServer> {
  const server = await startServer(...args);
  servers.push(server);
  return server;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(cleanupTestData);

type Session = { browser: ReturnType<typeof request.agent>; base: string };
async function signIn(app: Parameters<typeof request.agent>[0] = looseApp): Promise<Session> {
  const browser = request.agent(app).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email: uniqueEmail('execsecret'), password: TEST_PASSWORD });
  if (registered.status !== 201)
    throw new Error(`Test setup: register failed ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  return { browser, base: `/api/v1/workspaces/${workspaces.body.data[0].id}` };
}

/** A target that records the headers of the last request it received and replies with nothing useful. */
async function recorder() {
  let seen: Record<string, string | string[] | undefined> = {};
  const server = await serve((req, res) => {
    seen = req.headers;
    res.end('ok');
  });
  return { server, seen: () => seen };
}

async function savedRequestWithSecrets(user: Session, url: string, headers: unknown[]) {
  const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
  const saved = await user.browser.post(`${user.base}/requests`).send({
    collectionId: collection.body.data.id,
    name: 'With secrets',
    urlTemplate: url,
    config: { queryParams: [], headers, body: { type: 'none' } },
  });
  expect(saved.status).toBe(201);
  return saved.body.data as {
    id: string;
    config: { headers: { secretId?: string; key: string }[] };
  };
}

const plain = (key: string, value: string, enabled = true) => ({ key, value, enabled });

describe('sending a saved request that has stored credentials', () => {
  it('decrypts them at the moment of sending, and the target receives the real values', async () => {
    const target = await recorder();
    const user = await signIn();
    const saved = await savedRequestWithSecrets(user, `http://127.0.0.1:${target.server.port}/`, [
      plain('Authorization', 'Bearer STORED-TOKEN'),
      plain('Cookie', 'sid=STORED-COOKIE'),
      plain('X-Trace', 'open'),
    ]);

    const res = await user.browser.post(`${user.base}/executions`).send({ requestId: saved.id });

    expect(res.status).toBe(200);
    expect(res.body.data.outcome).toBe('response');
    expect(target.seen()['authorization']).toBe('Bearer STORED-TOKEN');
    expect(target.seen()['cookie']).toBe('sid=STORED-COOKIE');
    expect(target.seen()['x-trace']).toBe('open');
    // The result describes the RESPONSE. It never carries the request's headers back.
    expect(JSON.stringify(res.body)).not.toMatch(/STORED-TOKEN|STORED-COOKIE/);
  });

  it('leaves the stored value encrypted afterwards', async () => {
    const target = await recorder();
    const user = await signIn();
    const saved = await savedRequestWithSecrets(user, `http://127.0.0.1:${target.server.port}/`, [
      plain('Authorization', 'Bearer STILL-ENCRYPTED'),
    ]);
    await user.browser.post(`${user.base}/executions`).send({ requestId: saved.id });

    const row = await prisma.savedRequest.findUniqueOrThrow({ where: { id: saved.id } });
    expect(JSON.stringify(row.configJson)).not.toContain('STILL-ENCRYPTED');
  });

  it('uses an unmigrated plain-text credential as it is stored, so sending keeps working', async () => {
    const target = await recorder();
    const user = await signIn();
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'C' });
    const legacy = await prisma.savedRequest.create({
      data: {
        collectionId: collection.body.data.id,
        name: 'legacy',
        urlTemplate: `http://127.0.0.1:${target.server.port}/`,
        configJson: {
          queryParams: [],
          headers: [{ key: 'Cookie', value: 'sid=LEGACY', enabled: true }],
          body: { type: 'none' },
        },
      },
    });
    const res = await user.browser.post(`${user.base}/executions`).send({ requestId: legacy.id });
    expect(res.status).toBe(200);
    expect(target.seen()['cookie']).toBe('sid=LEGACY');
  });
});

describe('sending the editor contents when a credential is shown masked', () => {
  it('replaces a masked row with the stored secret, found by id inside the named saved request', async () => {
    const target = await recorder();
    const user = await signIn();
    const url = `http://127.0.0.1:${target.server.port}/`;
    const saved = await savedRequestWithSecrets(user, url, [
      plain('Authorization', 'Bearer FROM-STORE'),
    ]);
    const maskedRow = saved.config.headers[0] as { key: string; secretId?: string };

    const res = await user.browser.post(`${user.base}/executions`).send({
      requestId: saved.id,
      request: {
        method: 'GET',
        urlTemplate: url,
        config: {
          queryParams: [],
          headers: [
            { ...maskedRow, value: MASK, enabled: true },
            plain('Cookie', 'sid=TYPED-NOW'), // typed in the editor, never saved
          ],
          body: { type: 'none' },
        },
      },
    });

    expect(res.status).toBe(200);
    expect(target.seen()['authorization']).toBe('Bearer FROM-STORE');
    expect(target.seen()['cookie']).toBe('sid=TYPED-NOW');
  });

  it('uses a newly typed value instead of the stored one', async () => {
    const target = await recorder();
    const user = await signIn();
    const url = `http://127.0.0.1:${target.server.port}/`;
    const saved = await savedRequestWithSecrets(user, url, [plain('Authorization', 'Bearer OLD')]);
    const row = saved.config.headers[0] as { key: string; secretId?: string };

    await user.browser.post(`${user.base}/executions`).send({
      requestId: saved.id,
      request: {
        method: 'GET',
        urlTemplate: url,
        config: { headers: [{ ...row, value: 'Bearer REPLACED', enabled: true }] },
      },
    });
    expect(target.seen()['authorization']).toBe('Bearer REPLACED');
  });

  it('refuses a masked row it cannot match, and sends nothing', async () => {
    const target = await recorder();
    const user = await signIn();
    const url = `http://127.0.0.1:${target.server.port}/`;
    const saved = await savedRequestWithSecrets(user, url, [plain('Authorization', 'Bearer A')]);
    const maskedRow = saved.config.headers[0] as { key: string; secretId?: string };
    const body = (extra: object, headers: object[]) => ({
      ...extra,
      request: { method: 'GET', urlTemplate: url, config: { headers } },
    });

    const noReference = await user.browser
      .post(`${user.base}/executions`)
      .send(body({}, [{ ...maskedRow, value: MASK, enabled: true }])); // masked, but no requestId
    const noId = await user.browser
      .post(`${user.base}/executions`)
      .send(body({ requestId: saved.id }, [{ key: 'Authorization', value: MASK, enabled: true }]));
    const wrongId = await user.browser.post(`${user.base}/executions`).send(
      body({ requestId: saved.id }, [
        {
          key: 'Authorization',
          value: MASK,
          enabled: true,
          secretId: '33333333-3333-4333-8333-333333333333',
        },
      ]),
    );

    for (const res of [noReference, noId, wrongId]) {
      expect(res.status).toBe(422);
      expect(res.body.error.details[0].field).toBe('config.headers.0.value');
    }
    expect(target.server.requestCount()).toBe(0);
  });

  it("cannot be pointed at another user's saved request to borrow its credentials", async () => {
    const target = await recorder();
    const alice = await signIn();
    const bob = await signIn();
    const url = `http://127.0.0.1:${target.server.port}/`;
    const hers = await savedRequestWithSecrets(alice, url, [
      plain('Authorization', 'Bearer ALICE-ONLY'),
    ]);
    const herRow = hers.config.headers[0] as { key: string; secretId?: string };
    const attempt = {
      requestId: hers.id,
      request: {
        method: 'GET',
        urlTemplate: url,
        config: { headers: [{ ...herRow, value: MASK, enabled: true }] },
      },
    };

    const viaBobWorkspace = await bob.browser.post(`${bob.base}/executions`).send(attempt);
    const viaAliceWorkspace = await bob.browser.post(`${alice.base}/executions`).send(attempt);
    const byIdOnly = await bob.browser.post(`${bob.base}/executions`).send({ requestId: hers.id });

    expect(viaBobWorkspace.status).toBe(404);
    expect(viaAliceWorkspace.status).toBe(404);
    expect(byIdOnly.status).toBe(404);
    expect(target.server.requestCount()).toBe(0);
    expect(target.seen()['authorization']).toBeUndefined();
  });

  it('does not decrypt a switched-off masked row, and does not send it', async () => {
    const target = await recorder();
    const user = await signIn();
    const url = `http://127.0.0.1:${target.server.port}/`;
    const saved = await savedRequestWithSecrets(user, url, [plain('Authorization', 'Bearer OFF')]);
    const row = saved.config.headers[0] as { key: string; secretId?: string };

    const original = secrets.decrypt;
    let decrypts = 0;
    (secrets as { decrypt: typeof original }).decrypt = (...args) => {
      decrypts += 1;
      return original(...args);
    };
    try {
      const res = await user.browser.post(`${user.base}/executions`).send({
        requestId: saved.id,
        request: {
          method: 'GET',
          urlTemplate: url,
          config: { headers: [{ ...row, value: MASK, enabled: false }] },
        },
      });
      expect(res.status).toBe(200);
    } finally {
      (secrets as { decrypt: typeof original }).decrypt = original;
    }
    expect(decrypts).toBe(0);
    expect(target.seen()['authorization']).toBeUndefined();
  });
});

describe('credentials are handled carefully around the limits', () => {
  it('never decrypts anything for a call that is refused because too many are running', async () => {
    const slow = await serve((_req, res) => {
      setTimeout(() => res.end('slow'), 1200);
    });
    const app = createApp({ httpClient, executionSettings: { maxConcurrentPerUser: 1 } });
    const user = await signIn(app);
    const url = `http://127.0.0.1:${slow.port}/`;
    const saved = await savedRequestWithSecrets(user, url, [plain('Authorization', 'Bearer X')]);

    const original = secrets.decrypt;
    let decrypts = 0;
    (secrets as { decrypt: typeof original }).decrypt = (...args) => {
      decrypts += 1;
      return original(...args);
    };
    try {
      const results = await Promise.all([
        user.browser.post(`${user.base}/executions`).send({ requestId: saved.id }),
        user.browser.post(`${user.base}/executions`).send({ requestId: saved.id }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
    } finally {
      (secrets as { decrypt: typeof original }).decrypt = original;
    }
    expect(decrypts).toBe(1); // only the call that was allowed to run
  });

  it('reports an unreadable stored credential with advice, frees the slot, and leaks nothing', async () => {
    const target = await recorder();
    const app = createApp({ httpClient, executionSettings: { maxConcurrentPerUser: 1 } });
    const user = await signIn(app);
    const url = `http://127.0.0.1:${target.server.port}/`;
    const saved = await savedRequestWithSecrets(user, url, [
      plain('Authorization', 'Bearer DAMAGED'),
    ]);

    const row = await prisma.savedRequest.findUniqueOrThrow({ where: { id: saved.id } });
    const config = row.configJson as { headers: { secret: { envelope: { ct: string } } }[] };
    const header = config.headers[0] as { secret: { envelope: { ct: string } } };
    header.secret.envelope.ct =
      (header.secret.envelope.ct.startsWith('A') ? 'B' : 'A') + header.secret.envelope.ct.slice(1);
    await prisma.savedRequest.update({ where: { id: saved.id }, data: { configJson: config } });

    const results = [];
    for (let i = 0; i < 3; i += 1) {
      results.push(
        await user.browser.post(`${user.base}/executions`).send({ requestId: saved.id }),
      );
    }
    for (const res of results) {
      // 409 each time (never 429): the failed attempt released its slot.
      expect(res.status).toBe(409);
      expect(res.body.error.details[0].field).toBe('config.headers.0.value');
      expect(JSON.stringify(res.body)).not.toMatch(/DAMAGED|DECRYPT|GCM|auth tag|envelope|key/i);
    }
    expect(target.server.requestCount()).toBe(0);
  });

  it('keeps credentials out of every log line it writes', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const errorSpy = vi.spyOn(logger, 'error');
    const warnSpy = vi.spyOn(logger, 'warn');
    const target = await recorder();
    const user = await signIn();
    const url = `http://127.0.0.1:${target.server.port}/private/path`;
    const saved = await savedRequestWithSecrets(user, url, [
      plain('Authorization', 'Bearer LOG-SECRET-1'),
      plain('Cookie', 'sid=LOG-SECRET-2'),
    ]);
    await user.browser.post(`${user.base}/executions`).send({ requestId: saved.id });
    await user.browser.post(`${user.base}/executions`).send({
      request: {
        method: 'GET',
        urlTemplate: url,
        config: { headers: [plain('X-API-Key', 'LOG-SECRET-3')] },
      },
    });

    const ours = infoSpy.mock.calls.filter(
      (call) => typeof call[0] === 'object' && call[0] !== null && 'event' in call[0],
    );
    expect(ours).toHaveLength(2);
    const logged = inspect([...ours, ...errorSpy.mock.calls, ...warnSpy.mock.calls], {
      depth: 8,
      breakLength: Infinity,
    });
    for (const secret of ['LOG-SECRET-1', 'LOG-SECRET-2', 'LOG-SECRET-3', '/private/path']) {
      expect(logged, secret).not.toContain(secret);
    }
  });
});
