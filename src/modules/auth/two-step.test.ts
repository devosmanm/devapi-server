import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import type { EmailMessage } from '../../infrastructure/email/mailer.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';
import { CHALLENGES_PER_HOUR, MAX_ATTEMPTS, MAX_SENDS } from './two-step.service.js';

// Two-step sign-in through the real endpoints. Mail goes into a list instead of out.

const outbox: EmailMessage[] = [];
let sendingFails = false;
const app = createApp({
  mailer: {
    send: (message) => {
      if (sendingFails) return Promise.reject(new Error('mail is down'));
      outbox.push(message);
      return Promise.resolve();
    },
  },
  requireVerifiedEmail: false,
});

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

const browser = () => request.agent(app).set('Origin', APP_ORIGIN);
type Browser = ReturnType<typeof browser>;
const mailTo = (email: string, subject: RegExp) =>
  outbox.filter((message) => message.to === email && subject.test(message.subject));
const codeIn = (message: EmailMessage) => /\b\d{6}\b/.exec(message.text)?.[0] ?? '';
const lastCode = (email: string) => codeIn(mailTo(email, /code/).at(-1) as EmailMessage);
/** A six-digit code that is certainly not the right one. */
const otherThan = (code: string) => (code === '000000' ? '111111' : '000000');

async function account(confirmed = true) {
  const agent = browser();
  const email = uniqueEmail('twostep');
  const res = await agent.post('/api/v1/auth/register').send({ email, password: TEST_PASSWORD });
  if (res.status !== 201) throw new Error(`Test setup: register ${res.status}`);
  const userId = res.body.data.user.id as string;
  if (confirmed) {
    await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
  }
  return { agent, email, userId };
}

const start = (agent: Browser, password = TEST_PASSWORD) =>
  agent.post('/api/v1/auth/two-step/start').send({ password });
const enable = (agent: Browser, challenge: string, code: string) =>
  agent.post('/api/v1/auth/two-step/enable').send({ challenge, code });
const status = async (agent: Browser) => (await agent.get('/api/v1/auth/two-step')).body.data;

async function switchedOn() {
  const user = await account();
  const started = await start(user.agent);
  const done = await enable(user.agent, started.body.data.challenge, lastCode(user.email));
  if (done.status !== 200) throw new Error(`Test setup: enable ${done.status}`);
  return { ...user, recoveryCodes: done.body.data.recoveryCodes as string[] };
}

const signIn = (email: string, agent = browser()) =>
  agent
    .post('/api/v1/auth/login')
    .send({ email, password: TEST_PASSWORD })
    .then((res) => ({ agent, res }));
const sendCode = (agent: Browser, challenge: string, code: string) =>
  agent.post('/api/v1/auth/login/code').send({ challenge, code });

describe('switching two-step sign-in on', () => {
  it('needs the password, then the emailed code, and gives backup codes once', async () => {
    const user = await account();
    expect(await status(user.agent)).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    expect((await start(user.agent, 'not-the-password-at-all')).status).toBe(400);

    const started = await start(user.agent);
    expect(started.status).toBe(200);
    const code = lastCode(user.email);
    expect(started.text).not.toContain(code);
    expect((await enable(user.agent, started.body.data.challenge, otherThan(code))).status).toBe(
      400,
    );
    expect((await status(user.agent)).enabled).toBe(false);

    const done = await enable(user.agent, started.body.data.challenge, code);
    expect(done.status).toBe(200);
    expect(done.headers['cache-control']).toBe('no-store');
    const codes = done.body.data.recoveryCodes as string[];
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    expect(await status(user.agent)).toEqual({ enabled: true, recoveryCodesLeft: 8 });
    expect((await user.agent.get('/api/v1/auth/me')).body.data.user.twoFactorEnabled).toBe(true);
    await vi.waitFor(() => expect(mailTo(user.email, /is now on/)).toHaveLength(1));

    // Only hashes are stored, of the codes and of the challenge.
    const stored = JSON.stringify([
      await prisma.recoveryCode.findMany({ where: { userId: user.userId } }),
      await prisma.signInChallenge.findMany({ where: { userId: user.userId } }),
    ]);
    for (const secret of [code, started.body.data.challenge, ...codes]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('ends the account’s other sessions', async () => {
    const user = await account();
    const { agent: other } = await signIn(user.email);
    expect((await other.get('/api/v1/auth/me')).status).toBe(200);
    const started = await start(user.agent);
    await enable(user.agent, started.body.data.challenge, lastCode(user.email));
    expect((await other.get('/api/v1/auth/me')).status).toBe(401);
    expect((await user.agent.get('/api/v1/auth/me')).status).toBe(200);
  });

  it('needs a confirmed address, and a signed-in user', async () => {
    const unconfirmed = await account(false);
    const res = await start(unconfirmed.agent);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/Confirm your email/);
    expect((await start(browser())).status).toBe(401);
  });

  it('cannot be finished with someone else’s challenge', async () => {
    const mine = await account();
    const theirs = await account();
    const started = await start(theirs.agent);
    const res = await enable(mine.agent, started.body.data.challenge, lastCode(theirs.email));
    expect(res.status).toBe(400);
    expect((await status(mine.agent)).enabled).toBe(false);
  });
});

describe('signing in with two steps', () => {
  it('gives no session for the password alone', async () => {
    const user = await switchedOn();
    const { agent, res } = await signIn(user.email);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ twoFactorRequired: true, codeSent: true });
    expect(res.body.data.user).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);

    const done = await sendCode(agent, res.body.data.challenge, lastCode(user.email));
    expect(done.status).toBe(200);
    expect(done.body.data.user.email).toBe(user.email);
    expect((await agent.get('/api/v1/auth/me')).status).toBe(200);
  });

  it('keeps a wrong password indistinguishable and sends nothing', async () => {
    const user = await switchedOn();
    const before = mailTo(user.email, /sign-in code/).length;
    const res = await browser()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'wrong-password-here' });
    expect(res.status).toBe(401);
    expect(mailTo(user.email, /sign-in code/)).toHaveLength(before);
  });

  it('a code works once', async () => {
    const user = await switchedOn();
    const { agent, res } = await signIn(user.email);
    const code = lastCode(user.email);
    expect((await sendCode(agent, res.body.data.challenge, code)).status).toBe(200);
    expect((await sendCode(browser(), res.body.data.challenge, code)).status).toBe(400);
  });

  it('allows only a few wrong tries, then even the right code is refused', async () => {
    const user = await switchedOn();
    const { agent, res } = await signIn(user.email);
    const code = lastCode(user.email);
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
      const wrong = await sendCode(agent, res.body.data.challenge, otherThan(code));
      expect(wrong.status).toBe(400);
    }
    const late = await sendCode(agent, res.body.data.challenge, code);
    expect(late.status).toBe(400);
    expect(late.body.error.message).toMatch(/Start again/);
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('many guesses at once still count one by one', async () => {
    const user = await switchedOn();
    const { res } = await signIn(user.email);
    const code = lastCode(user.email);
    await Promise.all(
      Array.from({ length: MAX_ATTEMPTS * 2 }, () =>
        sendCode(browser(), res.body.data.challenge, otherThan(code)),
      ),
    );
    const row = await prisma.signInChallenge.findFirstOrThrow({
      where: { userId: user.userId, purpose: 'SIGN_IN', usedAt: null },
    });
    expect(row.attempts).toBe(MAX_ATTEMPTS);
  });

  it('refuses an expired code, and the code of an older attempt', async () => {
    const user = await switchedOn();
    const first = await signIn(user.email);
    const firstCode = lastCode(user.email);
    const second = await signIn(user.email);
    // Starting again retires the earlier one.
    expect((await sendCode(first.agent, first.res.body.data.challenge, firstCode)).status).toBe(
      400,
    );

    await prisma.signInChallenge.updateMany({
      where: { userId: user.userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const late = await sendCode(second.agent, second.res.body.data.challenge, lastCode(user.email));
    expect(late.status).toBe(400);
  });

  it('can send a new code, a limited number of times', async () => {
    const user = await switchedOn();
    const { agent, res } = await signIn(user.email);
    const challenge = res.body.data.challenge as string;
    const resend = () => agent.post('/api/v1/auth/login/code/resend').send({ challenge });
    const before = mailTo(user.email, /sign-in code/).length;
    for (let i = 1; i < MAX_SENDS; i += 1) expect((await resend()).status).toBe(202);
    expect((await resend()).status).toBe(400);
    expect(mailTo(user.email, /sign-in code/)).toHaveLength(before + MAX_SENDS - 1);
    expect((await sendCode(agent, challenge, lastCode(user.email))).status).toBe(200);
  });

  it('limits how many sign-ins can be started in an hour', async () => {
    const user = await switchedOn();
    const statuses: number[] = [];
    for (let i = 0; i <= CHALLENGES_PER_HOUR; i += 1) {
      statuses.push((await signIn(user.email)).res.status);
    }
    expect(statuses.slice(0, CHALLENGES_PER_HOUR)).toEqual(Array(CHALLENGES_PER_HOUR).fill(200));
    expect(statuses.at(-1)).toBe(429);
  }, 120_000);
});

describe('backup codes', () => {
  it('let the owner in once each, even when mail is down', async () => {
    const user = await switchedOn();
    sendingFails = true;
    const { agent, res } = await signIn(user.email);
    sendingFails = false;
    expect(res.body.data).toMatchObject({ twoFactorRequired: true, codeSent: false });

    const backup = user.recoveryCodes[0] as string;
    // Typed in lower case, with a space instead of the dash.
    const typed = backup.toLowerCase().replace('-', ' ');
    expect((await sendCode(agent, res.body.data.challenge, typed)).status).toBe(200);
    expect((await status(agent)).recoveryCodesLeft).toBe(7);
    await vi.waitFor(() => expect(mailTo(user.email, /backup code was used/)).toHaveLength(1));

    const again = await signIn(user.email);
    expect((await sendCode(again.agent, again.res.body.data.challenge, backup)).status).toBe(400);
  });

  it('of someone else do not work', async () => {
    const mine = await switchedOn();
    const theirs = await switchedOn();
    const { agent, res } = await signIn(mine.email);
    const stolen = theirs.recoveryCodes[0] as string;
    expect((await sendCode(agent, res.body.data.challenge, stolen)).status).toBe(400);
  });

  it('can be replaced with the password, which retires the old ones', async () => {
    const user = await switchedOn();
    const url = '/api/v1/auth/two-step/recovery-codes';
    expect((await user.agent.post(url).send({ password: 'nope-nope-nope' })).status).toBe(400);
    const fresh = await user.agent.post(url).send({ password: TEST_PASSWORD });
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.recoveryCodes).toHaveLength(8);
    const { agent, res } = await signIn(user.email);
    const old = user.recoveryCodes[0] as string;
    expect((await sendCode(agent, res.body.data.challenge, old)).status).toBe(400);
  });
});

describe('switching it off, and other account changes', () => {
  it('needs the password, and then the password is enough again', async () => {
    const user = await switchedOn();
    const off = (password: string) =>
      user.agent.post('/api/v1/auth/two-step/disable').send({ password });
    expect((await off('not-the-password')).status).toBe(400);
    expect((await off(TEST_PASSWORD)).status).toBe(204);
    expect(await status(user.agent)).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    expect(await prisma.recoveryCode.count({ where: { userId: user.userId } })).toBe(0);
    const { res } = await signIn(user.email);
    expect(res.body.data.user.email).toBe(user.email);
    await vi.waitFor(() => expect(mailTo(user.email, /is now off/)).toHaveLength(1));
  });

  it('a changed password stops a sign-in that was waiting for its code', async () => {
    const user = await switchedOn();
    const waiting = await signIn(user.email);
    const code = lastCode(user.email);
    const changed = await user.agent
      .put('/api/v1/auth/password')
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'a-brand-new-password-9' });
    expect(changed.status).toBe(204);
    const res = await sendCode(waiting.agent, waiting.res.body.data.challenge, code);
    expect(res.status).toBe(400);
  });

  it('goes with the account when it is deleted', async () => {
    const user = await switchedOn();
    await signIn(user.email);
    const gone = await user.agent
      .post('/api/v1/auth/account/delete')
      .send({ password: TEST_PASSWORD, confirmation: 'DELETE' });
    expect(gone.status).toBe(204);
    expect(await prisma.recoveryCode.count({ where: { userId: user.userId } })).toBe(0);
    expect(await prisma.signInChallenge.count({ where: { userId: user.userId } })).toBe(0);
  });
});
