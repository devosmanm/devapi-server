import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { hashSessionToken } from '../../infrastructure/crypto/session-token.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import type { EmailMessage } from '../../infrastructure/email/mailer.js';
import { createSafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import {
  startServer,
  TEST_POLICY,
  type TestServer,
} from '../../infrastructure/http/test-support.js';
import {
  app,
  APP_ORIGIN,
  cleanupTestData,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../tests/helpers.js';

// Password reset, email confirmation and account deletion, through the real endpoints. Mail goes
// into a list instead of out of the machine.

const outbox: EmailMessage[] = [];
let sendingFails = false;
const mailer = {
  send: (message: EmailMessage) => {
    if (sendingFails) return Promise.reject(new Error(`provider down for ${message.to}`));
    outbox.push(message);
    return Promise.resolve();
  },
};

const mailApp = createApp({ mailer, requireVerifiedEmail: false });
const strictApp = createApp({
  mailer,
  requireVerifiedEmail: true,
  httpClient: createSafeHttpClient({ policy: TEST_POLICY }),
});

const servers: TestServer[] = [];
afterEach(async () => {
  sendingFails = false;
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

const browserFor = (target: typeof mailApp) => request.agent(target).set('Origin', APP_ORIGIN);
const mailTo = (email: string, subject: RegExp) =>
  outbox.filter((message) => message.to === email && subject.test(message.subject));

/** Mail leaves after the answer, so tests wait for it. */
async function nextMail(email: string, subject: RegExp, count = 1): Promise<EmailMessage> {
  await vi.waitFor(() => expect(mailTo(email, subject).length).toBeGreaterThanOrEqual(count), {
    timeout: 20_000,
    interval: 100,
  });
  return mailTo(email, subject)[count - 1] as EmailMessage;
}

function tokenIn(message: EmailMessage, path: string): string {
  const match = new RegExp(`${APP_ORIGIN}${path}#token=([A-Za-z0-9_-]+)`).exec(message.text);
  if (!match?.[1]) throw new Error('no link in the message');
  return match[1];
}

async function signUp(target: typeof mailApp = mailApp, label = 'account') {
  const browser = browserFor(target);
  const email = uniqueEmail(label);
  const res = await browser.post('/api/v1/auth/register').send({ email, password: TEST_PASSWORD });
  if (res.status !== 201) throw new Error(`Test setup: register ${res.status}`);
  // Read from "me", which works before the address is confirmed.
  const current = await browser.get('/api/v1/auth/me');
  const workspaceId = current.body.data.workspaces[0].id as string;
  return {
    browser,
    email,
    userId: res.body.data.user.id as string,
    workspaceId,
    base: `/api/v1/workspaces/${workspaceId}`,
  };
}

const me = (browser: ReturnType<typeof browserFor>) => browser.get('/api/v1/auth/me');
const login = (email: string, password: string) =>
  browserFor(mailApp).post('/api/v1/auth/login').send({ email, password });
const askReset = (email: string) =>
  browserFor(mailApp).post('/api/v1/auth/password-reset/request').send({ email });
const doReset = (token: string, password: string) =>
  browserFor(mailApp).post('/api/v1/auth/password-reset/confirm').send({ token, password });
const confirm = (token: string) =>
  browserFor(mailApp).post('/api/v1/auth/email-confirmation/confirm').send({ token });

const NEW_PASSWORD = 'a-brand-new-password-42';

describe('confirming the email address', () => {
  it('sends a link on registration, and using it confirms the address', async () => {
    const user = await signUp();
    expect((await me(user.browser)).body.data).toMatchObject({
      user: { emailVerified: false },
      email: { enabled: true, verificationRequired: false },
    });

    const message = await nextMail(user.email, /Confirm your email/);
    const token = tokenIn(message, '/verify-email');
    // Only a hash of the token is stored.
    const rows = await prisma.accountToken.findMany({ where: { userId: user.userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(hashSessionToken(token));
    expect(JSON.stringify(rows)).not.toContain(token);

    expect((await confirm(token)).status).toBe(204);
    expect((await me(user.browser)).body.data.user.emailVerified).toBe(true);
  });

  it('a link works once; an expired one, or one for something else, does not work', async () => {
    const user = await signUp();
    const token = tokenIn(await nextMail(user.email, /Confirm/), '/verify-email');
    // Not a password link.
    expect((await doReset(token, NEW_PASSWORD)).status).toBe(400);
    expect((await confirm(token)).status).toBe(204);
    const again = await confirm(token);
    expect(again.status).toBe(400);
    expect(again.body.error.message).toMatch(/not valid or has expired/);

    const other = await signUp();
    const late = tokenIn(await nextMail(other.email, /Confirm/), '/verify-email');
    await prisma.accountToken.updateMany({
      where: { userId: other.userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await confirm(late)).status).toBe(400);
    expect((await me(other.browser)).body.data.user.emailVerified).toBe(false);
  });

  it('sends a new link on request, retires the old one, and limits how often', async () => {
    const user = await signUp();
    const first = tokenIn(await nextMail(user.email, /Confirm/), '/verify-email');
    const ask = () => user.browser.post('/api/v1/auth/email-confirmation/request');

    expect((await ask()).status).toBe(202);
    const second = tokenIn(await nextMail(user.email, /Confirm/, 2), '/verify-email');
    expect((await confirm(first)).status).toBe(400);
    expect((await ask()).status).toBe(202);
    // Three links in the hour (one at registration): the fourth is refused.
    const fourth = await ask();
    expect(fourth.status).toBe(429);
    expect(mailTo(user.email, /Confirm/)).toHaveLength(3);
    // The second was replaced by the third.
    expect((await confirm(second)).status).toBe(400);
    const third = tokenIn(mailTo(user.email, /Confirm/)[2] as EmailMessage, '/verify-email');
    expect((await confirm(third)).status).toBe(204);
    // Asking again once confirmed sends nothing.
    expect((await ask()).status).toBe(202);
    expect(mailTo(user.email, /Confirm/)).toHaveLength(3);
  });

  it('says so when the message cannot be sent, without leaking why', async () => {
    const user = await signUp();
    await nextMail(user.email, /Confirm/);
    sendingFails = true;
    const res = await user.browser.post('/api/v1/auth/email-confirmation/request');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('EMAIL_UNAVAILABLE');
    expect(res.text).not.toContain('provider down');
  });

  it('needs a signed-in user to ask, and the app’s own origin', async () => {
    const anonymous = await browserFor(mailApp).post('/api/v1/auth/email-confirmation/request');
    expect(anonymous.status).toBe(401);
    const user = await signUp();
    const foreign = await user.browser
      .post('/api/v1/auth/email-confirmation/request')
      .set('Origin', 'https://evil.example');
    expect(foreign.status).toBe(403);
  });
});

describe('resetting a forgotten password', () => {
  it('replaces the password, ends every session and confirms the address', async () => {
    const user = await signUp();
    expect((await askReset(user.email)).status).toBe(202);
    const message = await nextMail(user.email, /Reset your/);
    const token = tokenIn(message, '/reset-password');

    expect((await doReset(token, NEW_PASSWORD)).status).toBe(204);
    expect((await me(user.browser)).status).toBe(401);
    expect(await prisma.session.count({ where: { userId: user.userId } })).toBe(0);
    expect((await login(user.email, TEST_PASSWORD)).status).toBe(401);
    const signedIn = await login(user.email, NEW_PASSWORD);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data.user.emailVerified).toBe(true);
    // The owner is told.
    await nextMail(user.email, /password was changed/);
    // And the link is spent.
    expect((await doReset(token, 'yet-another-password-99')).status).toBe(400);
  });

  it('answers the same for an address with no account, and sends nothing to it', async () => {
    const user = await signUp();
    const stranger = uniqueEmail('nobody');
    const unknown = await askReset(stranger);
    const known = await askReset(user.email);
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(unknown.body).toEqual({ data: null });
    expect(unknown.text).toBe(known.text);
    await nextMail(user.email, /Reset your/);
    expect(mailTo(stranger, /./)).toHaveLength(0);
  });

  it('only the newest link works, and at most three are sent in an hour', async () => {
    const user = await signUp();
    await askReset(user.email);
    const first = tokenIn(await nextMail(user.email, /Reset your/), '/reset-password');
    await askReset(user.email);
    await nextMail(user.email, /Reset your/, 2);
    await askReset(user.email);
    const third = tokenIn(await nextMail(user.email, /Reset your/, 3), '/reset-password');
    expect((await askReset(user.email)).status).toBe(202);

    expect((await doReset(first, NEW_PASSWORD)).status).toBe(400);
    expect((await doReset(third, NEW_PASSWORD)).status).toBe(204);
    expect(mailTo(user.email, /Reset your/)).toHaveLength(3);
  });

  it('refuses a weak password without spending the link, and refuses a made-up link', async () => {
    const user = await signUp();
    await askReset(user.email);
    const token = tokenIn(await nextMail(user.email, /Reset your/), '/reset-password');
    expect((await doReset(token, 'short')).status).toBe(400);
    expect((await doReset('x'.repeat(43), NEW_PASSWORD)).status).toBe(400);
    expect((await doReset(token, NEW_PASSWORD)).status).toBe(204);
  });

  it('two uses of one link at the same moment: exactly one wins', async () => {
    const user = await signUp();
    await askReset(user.email);
    const token = tokenIn(await nextMail(user.email, /Reset your/), '/reset-password');
    const results = await Promise.all([
      doReset(token, 'first-winner-password-1'),
      doReset(token, 'second-winner-password-2'),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([204, 400]);
  });

  it('says when this server cannot send mail', async () => {
    const res = await request(app)
      .post('/api/v1/auth/password-reset/request')
      .set('Origin', APP_ORIGIN)
      .send({ email: uniqueEmail() });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('EMAIL_UNAVAILABLE');
  });
});

describe('requiring a confirmed address before using the app', () => {
  it('refuses all workspace data, and sending, until the address is confirmed', async () => {
    const server = await startServer((_req, res) => res.end('ok'));
    servers.push(server);
    const user = await signUp(strictApp);
    const url = `http://127.0.0.1:${server.port}/`;
    const attempts = () => [
      user.browser.get('/api/v1/workspaces'),
      user.browser.get(`/api/v1/workspaces/${user.workspaceId}`),
      user.browser.patch(`/api/v1/workspaces/${user.workspaceId}`).send({ name: 'X' }),
      user.browser.get(`${user.base}/collections`),
      user.browser.post(`${user.base}/collections`).send({ name: 'C' }),
      user.browser.get(`${user.base}/environments`),
      user.browser.get(`${user.base}/history`),
      user.browser.post(`${user.base}/imports/postman`).send({ collection: {} }),
      user.browser
        .post(`${user.base}/executions`)
        .send({ request: { method: 'GET', urlTemplate: url } }),
    ];

    for (const [index, refused] of (await Promise.all(attempts())).entries()) {
      expect(refused.status, `attempt ${index}`).toBe(403);
      expect(refused.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    }
    expect(await prisma.collection.count({ where: { workspaceId: user.workspaceId } })).toBe(0);

    // What an unconfirmed account can still do: see itself, ask for the link, and sign out.
    expect((await me(user.browser)).body.data).toMatchObject({
      user: { emailVerified: false },
      email: { verificationRequired: true },
    });
    expect((await user.browser.post('/api/v1/auth/email-confirmation/request')).status).toBe(202);

    await confirm(tokenIn(await nextMail(user.email, /Confirm/, 2), '/verify-email'));
    // The same session now works: no need to sign in again.
    expect((await user.browser.get('/api/v1/workspaces')).status).toBe(200);
    expect((await user.browser.get(`${user.base}/collections`)).status).toBe(200);
    const allowed = await user.browser
      .post(`${user.base}/executions`)
      .send({ request: { method: 'GET', urlTemplate: url } });
    expect(allowed.status).toBe(200);
  });

  it('applies to signing in later too, and still allows deleting the account', async () => {
    const user = await signUp(strictApp);
    const again = browserFor(strictApp);
    const signedIn = await again
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: TEST_PASSWORD });
    expect(signedIn.status).toBe(200);
    expect((await again.get('/api/v1/workspaces')).status).toBe(403);
    const gone = await again
      .post('/api/v1/auth/account/delete')
      .send({ password: TEST_PASSWORD, confirmation: 'DELETE' });
    expect(gone.status).toBe(204);
  });
});

describe('deleting an account', () => {
  const remove = (
    browser: ReturnType<typeof browserFor>,
    body: Record<string, unknown> = { password: TEST_PASSWORD, confirmation: 'DELETE' },
  ) => browser.post('/api/v1/auth/account/delete').send(body);

  async function withWork(label: string) {
    const user = await signUp(mailApp, label);
    const collection = await user.browser.post(`${user.base}/collections`).send({ name: 'Mine' });
    const folder = await user.browser
      .post(`${user.base}/collections/${collection.body.data.id}/folders`)
      .send({ name: 'F' });
    await user.browser.post(`${user.base}/requests`).send({
      collectionId: collection.body.data.id,
      folderId: folder.body.data.id,
      name: 'R',
      config: {
        queryParams: [],
        headers: [{ key: 'Authorization', value: 'Bearer secret-1', enabled: true }],
        body: { type: 'none' },
      },
    });
    await user.browser
      .post(`${user.base}/environments`)
      .send({ name: 'E', variables: [{ key: 'k', value: 'v', isSecret: true }] });
    return user;
  }

  const counts = async (userId: string, workspaceId: string) => ({
    users: await prisma.user.count({ where: { id: userId } }),
    sessions: await prisma.session.count({ where: { userId } }),
    links: await prisma.accountToken.count({ where: { userId } }),
    workspaces: await prisma.workspace.count({ where: { id: workspaceId } }),
    collections: await prisma.collection.count({ where: { workspaceId } }),
    requests: await prisma.savedRequest.count({ where: { collection: { workspaceId } } }),
    environments: await prisma.environment.count({ where: { workspaceId } }),
  });

  it(
    'removes the account and everything in it, and nothing of anyone else',
    { timeout: 120_000 },
    async () => {
      // Two full accounts on a remote database: slower than the usual test.
      const [leaving, staying] = await Promise.all([withWork('leaving'), withWork('staying')]);
      const before = await counts(staying.userId, staying.workspaceId);

      const res = await remove(leaving.browser);
      expect(res.status).toBe(204);
      expect((res.headers['set-cookie'] as unknown as string[]).join()).toMatch(/devapi_sid=;/);

      expect(await counts(leaving.userId, leaving.workspaceId)).toEqual({
        users: 0,
        sessions: 0,
        links: 0,
        workspaces: 0,
        collections: 0,
        requests: 0,
        environments: 0,
      });
      expect(await counts(staying.userId, staying.workspaceId)).toEqual(before);
      expect((await me(leaving.browser)).status).toBe(401);
      expect((await login(leaving.email, TEST_PASSWORD)).status).toBe(401);
      // The address is free again.
      const again = await browserFor(mailApp)
        .post('/api/v1/auth/register')
        .send({ email: leaving.email, password: TEST_PASSWORD });
      expect(again.status).toBe(201);
    },
  );

  it('needs the right password AND the confirmation word', async () => {
    const user = await signUp();
    const wrong = await remove(user.browser, {
      password: 'not-my-password-at-all',
      confirmation: 'DELETE',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details[0].field).toBe('password');
    for (const body of [
      { password: TEST_PASSWORD },
      { password: TEST_PASSWORD, confirmation: 'delete' },
      { password: TEST_PASSWORD, confirmation: 'DELETE', userId: user.userId },
    ]) {
      expect((await remove(user.browser, body)).status).toBe(400);
    }
    expect((await me(user.browser)).status).toBe(200);
  });

  it('cannot be done without signing in or from another website', async () => {
    expect((await remove(browserFor(mailApp))).status).toBe(401);
    const user = await signUp();
    const foreign = await user.browser
      .post('/api/v1/auth/account/delete')
      .set('Origin', 'https://evil.example')
      .send({ password: TEST_PASSWORD, confirmation: 'DELETE' });
    expect(foreign.status).toBe(403);
    expect((await me(user.browser)).status).toBe(200);
  });

  it('works on a server that cannot send mail', async () => {
    const browser = browserFor(app);
    const email = uniqueEmail('nomail');
    await browser.post('/api/v1/auth/register').send({ email, password: TEST_PASSWORD });
    expect((await remove(browser)).status).toBe(204);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });
});
