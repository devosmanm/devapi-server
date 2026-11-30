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

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

const NEW_PASSWORD = 'a-completely-different-passphrase';
const change = (browser: ReturnType<typeof newBrowser>, body: Record<string, unknown>) =>
  browser.put('/api/v1/auth/password').send(body);

describe('changing the password', () => {
  it('needs the right current password, and changes nothing when it is wrong', async () => {
    const user = await registerUser();
    const wrong = await change(user.browser, {
      currentPassword: 'not-my-password-at-all',
      newPassword: NEW_PASSWORD,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details).toEqual([
      { field: 'currentPassword', message: 'The current password is not correct.' },
    ]);
    // The signed-in session still works (it is not a 401) and the old password still signs in.
    expect((await user.browser.get('/api/v1/auth/me')).status).toBe(200);
    const login = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
  });

  it('sets the new password: the old one stops working and the new one signs in', async () => {
    const user = await registerUser();
    const res = await change(user.browser, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.status).toBe(204);

    const oldLogin = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: TEST_PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: NEW_PASSWORD });
    expect(newLogin.status).toBe(200);
  });

  it('never stores or returns the password in plain text', async () => {
    const user = await registerUser();
    const res = await change(user.browser, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(JSON.stringify(res.body)).not.toContain(NEW_PASSWORD);
    const row = await prisma.user.findUnique({ where: { id: user.userId } });
    expect(row?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(row?.passwordHash).not.toContain(NEW_PASSWORD);
  });

  it('ends every other session of the user and keeps the one that made the change', async () => {
    const user = await registerUser();
    // A second sign-in, as if from another browser.
    const other = newBrowser();
    expect(
      (await other.post('/api/v1/auth/login').send({ email: user.email, password: TEST_PASSWORD }))
        .status,
    ).toBe(200);
    expect((await other.get('/api/v1/auth/me')).status).toBe(200);
    expect(await prisma.session.count({ where: { userId: user.userId } })).toBe(2);

    expect(
      (await change(user.browser, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD }))
        .status,
    ).toBe(204);

    expect((await other.get('/api/v1/auth/me')).status).toBe(401);
    expect((await user.browser.get('/api/v1/auth/me')).status).toBe(200);
    expect(await prisma.session.count({ where: { userId: user.userId } })).toBe(1);
  });

  it("does not touch another user's sessions or password", async () => {
    const alice = await registerUser();
    const bob = await registerUser();
    await change(alice.browser, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD });
    expect((await bob.browser.get('/api/v1/auth/me')).status).toBe(200);
    const bobLogin = await newBrowser()
      .post('/api/v1/auth/login')
      .send({ email: bob.email, password: TEST_PASSWORD });
    expect(bobLogin.status).toBe(200);
  });

  it('rejects a short new password, the same password, unknown fields and an empty body', async () => {
    const user = await registerUser();
    const send = (body: Record<string, unknown>) => change(user.browser, body);
    expect((await send({ currentPassword: TEST_PASSWORD, newPassword: 'too-short' })).status).toBe(
      400,
    );
    expect(
      (await send({ currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD })).status,
    ).toBe(400);
    expect(
      (await send({ currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD, email: 'x@y.z' }))
        .status,
    ).toBe(400);
    expect((await send({})).status).toBe(400);
    // Nothing changed.
    expect(
      (
        await newBrowser()
          .post('/api/v1/auth/login')
          .send({ email: user.email, password: TEST_PASSWORD })
      ).status,
    ).toBe(200);
  });

  it('needs a signed-in user and the web app as the origin', async () => {
    const user = await registerUser();
    const body = { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD };
    const anonymous = await request(app)
      .put('/api/v1/auth/password')
      .set('Origin', APP_ORIGIN)
      .send(body);
    expect(anonymous.status).toBe(401);
    const foreign = await user.browser
      .put('/api/v1/auth/password')
      .set('Origin', 'https://evil.example')
      .send(body);
    expect(foreign.status).toBe(403);
    // Neither attempt changed the password.
    expect(
      (
        await newBrowser()
          .post('/api/v1/auth/login')
          .send({ email: user.email, password: TEST_PASSWORD })
      ).status,
    ).toBe(200);
  });

  it('does not use an email from the request: only the signed-in user is ever changed', async () => {
    const alice = await registerUser(uniqueEmail('alice'));
    const bob = await registerUser(uniqueEmail('bob'));
    // Bob signs in as himself and tries to name Alice. The field is refused, and nothing changes.
    const res = await change(bob.browser, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
      userId: alice.userId,
    });
    expect(res.status).toBe(400);
    expect(
      (
        await newBrowser()
          .post('/api/v1/auth/login')
          .send({ email: alice.email, password: TEST_PASSWORD })
      ).status,
    ).toBe(200);
  });
});
