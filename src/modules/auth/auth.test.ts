import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  app,
  APP_ORIGIN,
  cleanupTestData,
  newBrowser,
  registerUser,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../tests/helpers.js';

function sessionCookieValue(res: request.Response): string {
  const header = (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) =>
    c.startsWith('devapi_sid='),
  );
  if (!header) throw new Error('No session cookie was set');
  return decodeURIComponent(header.split(';')[0]!.slice('devapi_sid='.length));
}

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

describe('POST /api/v1/auth/register', () => {
  it('creates the user, a personal workspace and a session', async () => {
    const email = uniqueEmail();
    const res = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email, password: TEST_PASSWORD });

    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({ email });

    const user = await prisma.user.findUniqueOrThrow({
      where: { email },
      include: { memberships: { include: { workspace: true } } },
    });
    expect(user.memberships).toHaveLength(1);
    expect(user.memberships[0]).toMatchObject({ role: 'OWNER' });
    expect(user.memberships[0]!.workspace.createdById).toBe(user.id);
  });

  it('sets an HttpOnly, SameSite=Lax session cookie', async () => {
    const res = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD });
    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('devapi_sid='),
    )!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/Expires=/);
  });

  it('never stores the password or the raw session token', async () => {
    const email = uniqueEmail();
    const res = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email, password: TEST_PASSWORD });
    const token = sessionCookieValue(res);

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user.passwordHash).not.toContain(TEST_PASSWORD);

    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    expect(session.tokenHash).not.toBe(token);
    expect(session.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
  });

  it('never returns the password hash', async () => {
    const res = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/i);
  });

  it('treats email case-insensitively and rejects duplicates with 409', async () => {
    const email = uniqueEmail('Mixed.Case');
    const first = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email, password: TEST_PASSWORD });
    expect(first.status).toBe(201);
    expect(first.body.data.user.email).toBe(email.toLowerCase());

    const second = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email: email.toUpperCase(), password: TEST_PASSWORD });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('CONFLICT');
  });

  it('lets exactly one of two simultaneous registrations win', async () => {
    const email = uniqueEmail('race');
    const results = await Promise.all([
      newBrowser().post('/api/v1/auth/register').send({ email, password: TEST_PASSWORD }),
      newBrowser().post('/api/v1/auth/register').send({ email, password: TEST_PASSWORD }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
  });

  it('rejects short passwords and invalid emails with field details', async () => {
    const short = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email: uniqueEmail(), password: 'short' });
    expect(short.status).toBe(400);
    expect(short.body.error.code).toBe('VALIDATION_ERROR');
    expect(short.body.error.details[0].field).toBe('password');

    const badEmail = await newBrowser()
      .post('/api/v1/auth/register')
      .send({ email: 'not-an-email', password: TEST_PASSWORD });
    expect(badEmail.status).toBe(400);
  });

  it('enforces lowercase emails in the database itself, not only in the service', async () => {
    await expect(
      prisma.user.create({ data: { email: 'UPPER@example.test', passwordHash: 'x' } }),
    ).rejects.toThrow();
  });
});

describe('POST /api/v1/auth/login', () => {
  it('logs in with the right password and opens a working session', async () => {
    const { email } = await registerUser();
    const browser = newBrowser();
    const login = await browser.post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD });
    expect(login.status).toBe(200);

    const me = await browser.get('/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe(email);
    expect(me.body.data.workspaces).toHaveLength(1);
    expect(me.body.data.workspaces[0]).toMatchObject({ name: 'Personal workspace', role: 'OWNER' });
  });

  it('gives the same 401 for a wrong password and an unknown email', async () => {
    const { email } = await registerUser();
    const wrongPassword = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email, password: 'wrong-password-123' });
    const unknownEmail = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email: uniqueEmail('nobody'), password: 'wrong-password-123' });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body.error.message).toBe(unknownEmail.body.error.message);
    expect(wrongPassword.headers['set-cookie']).toBeUndefined();
  });

  it('issues a new session token on every login', async () => {
    const { email } = await registerUser();
    const a = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email, password: TEST_PASSWORD });
    const b = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email, password: TEST_PASSWORD });
    expect(sessionCookieValue(a)).not.toBe(sessionCookieValue(b));
  });
});

describe('sessions', () => {
  it('rejects requests with no cookie or a made-up cookie', async () => {
    const none = await request(app).get('/api/v1/auth/me');
    expect(none.status).toBe(401);

    const fake = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', 'devapi_sid=not-a-real-token');
    expect(fake.status).toBe(401);
    expect(fake.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('logout revokes the session on the server, not only in the browser', async () => {
    const browser = newBrowser();
    const reg = await browser
      .post('/api/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD });
    // An attacker who stole the cookie would replay exactly this value after logout.
    const stolen = `devapi_sid=${encodeURIComponent(sessionCookieValue(reg))}`;
    expect((await request(app).get('/api/v1/auth/me').set('Cookie', stolen)).status).toBe(200);

    expect((await browser.post('/api/v1/auth/logout')).status).toBe(204);

    const replay = await request(app).get('/api/v1/auth/me').set('Cookie', stolen);
    expect(replay.status).toBe(401);
  });

  it('rejects and deletes an expired session', async () => {
    const { browser, userId } = await registerUser();
    const long = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const past = new Date(Date.now() - 60 * 60 * 1000);
    await prisma.session.updateMany({
      where: { userId },
      data: { createdAt: long, expiresAt: past },
    });

    const res = await browser.get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(await prisma.session.count({ where: { userId } })).toBe(0);
  });
});

describe('CSRF origin check', () => {
  it('rejects state-changing requests with no Origin header', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('rejects state-changing requests from another origin', async () => {
    const res = await request(app)
      .post('/api/v1/auth/logout')
      .set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });

  it('accepts the trusted origin and does not require Origin for reads', async () => {
    const ok = await request(app).post('/api/v1/auth/logout').set('Origin', APP_ORIGIN);
    expect(ok.status).toBe(204);
    const read = await request(app).get('/api/v1/health/live');
    expect(read.status).toBe(200);
  });
});

describe('idle expiry (30 minutes) and session rotation', () => {
  const MINUTE = 60 * 1000;

  it('ends a session that has been idle longer than the idle limit', async () => {
    const { browser, userId } = await registerUser();
    await prisma.session.updateMany({
      where: { userId },
      data: { lastSeenAt: new Date(Date.now() - 31 * MINUTE) },
    });

    expect((await browser.get('/api/v1/auth/me')).status).toBe(401);
    expect(await prisma.session.count({ where: { userId } })).toBe(0);
  });

  it('keeps a recently active session alive and refreshes its last-seen time', async () => {
    const { browser, userId } = await registerUser();
    const fiveMinutesAgo = new Date(Date.now() - 5 * MINUTE);
    await prisma.session.updateMany({ where: { userId }, data: { lastSeenAt: fiveMinutesAgo } });

    expect((await browser.get('/api/v1/auth/me')).status).toBe(200);
    const session = await prisma.session.findFirstOrThrow({ where: { userId } });
    expect(session.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - MINUTE);
  });

  it('does not write to the database on every request', async () => {
    const { browser, userId } = await registerUser();
    const tenSecondsAgo = new Date(Date.now() - 10 * 1000);
    await prisma.session.updateMany({ where: { userId }, data: { lastSeenAt: tenSecondsAgo } });

    expect((await browser.get('/api/v1/auth/me')).status).toBe(200);
    const session = await prisma.session.findFirstOrThrow({ where: { userId } });
    expect(session.lastSeenAt.getTime()).toBe(tenSecondsAgo.getTime());
  });

  it('removes idle sessions of the same user when they sign in again', async () => {
    const { email, userId } = await registerUser();
    await prisma.session.updateMany({
      where: { userId },
      data: { lastSeenAt: new Date(Date.now() - 45 * MINUTE) },
    });
    await newBrowser().post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD });
    expect(await prisma.session.count({ where: { userId } })).toBe(1);
  });

  it('ends the old session when the same browser signs in again (rotation)', async () => {
    const browser = newBrowser();
    const email = uniqueEmail();
    const reg = await browser
      .post('/api/v1/auth/register')
      .send({ email, password: TEST_PASSWORD });
    const oldCookie = `devapi_sid=${encodeURIComponent(sessionCookieValue(reg))}`;

    const login = await browser.post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    expect(`devapi_sid=${encodeURIComponent(sessionCookieValue(login))}`).not.toBe(oldCookie);

    expect((await request(app).get('/api/v1/auth/me').set('Cookie', oldCookie)).status).toBe(401);
    expect((await browser.get('/api/v1/auth/me')).status).toBe(200);
  });

  it('also rotates when a signed-in browser registers a different account', async () => {
    const browser = newBrowser();
    const first = await browser
      .post('/api/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD });
    const oldCookie = `devapi_sid=${encodeURIComponent(sessionCookieValue(first))}`;

    const second = await browser
      .post('/api/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD });
    expect(second.status).toBe(201);
    expect((await request(app).get('/api/v1/auth/me').set('Cookie', oldCookie)).status).toBe(401);
  });
});

describe('request body size limits', () => {
  it('rejects an oversized sign-in body before parsing it', async () => {
    const res = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email: uniqueEmail(), password: 'x'.repeat(20_000) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
