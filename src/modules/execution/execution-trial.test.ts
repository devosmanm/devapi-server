import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import type { SafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';
import { createTrialGate } from './trial-gate.js';
import { consumeTrialSend } from './trial.repository.js';
import type { TrialGate, TrialSettings } from './trial.js';

afterAll(cleanupTestData);

const SETTINGS: TrialSettings = {
  minutes: 15,
  maxRequests: 20,
  dailyLimit: 1_000_000, // other accounts' trials in the shared test database must not matter
  hosts: ['httpbin.org', 'jsonplaceholder.typicode.com'],
};

/** Stands in for the network: answers every request and remembers what it was asked to do. */
function fakeNetwork() {
  const calls: { url: string; maxRedirects: number }[] = [];
  const client: SafeHttpClient = {
    execute: async (input, limits) => {
      calls.push({ url: input.url, maxRedirects: limits.maxRedirects });
      return {
        ok: true,
        response: {
          statusCode: 200,
          statusText: 'OK',
          headers: [{ name: 'content-type', value: 'text/plain' }],
          body: Buffer.from('hi'),
          bodyTruncated: false,
          sizeBytes: 2,
          finalUrl: input.url,
        },
        redirects: [],
        durationMs: 1,
      };
    },
  };
  return { client, calls };
}

async function emailOf(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  return user?.email ?? null;
}

/**
 * With a clock, the trial is counted at the time the test sets instead of the real time, so day
 * boundaries (00:00 UTC) can be tested on any day. The clock dates are years away from today, so
 * they never mix with the real rows of other tests in the shared database.
 */
type Clock = { now: Date };

function setup(
  settings: Partial<TrialSettings> = {},
  fullAccessEmails: string[] = [],
  clock?: Clock,
) {
  const network = fakeNetwork();
  const gate = createTrialGate({
    settings: { ...SETTINGS, ...settings },
    fullAccessEmails,
    emailOf,
  });
  const trial: TrialGate = clock
    ? { ...gate, consume: (userId) => consumeTrialSend(userId, gate.settings, clock.now) }
    : gate;
  const app = createApp({ httpClient: network.client, trial });
  return { app, network };
}

async function signUp(app: Parameters<typeof request.agent>[0], email = uniqueEmail('trial')) {
  const browser = request.agent(app).set('Origin', APP_ORIGIN);
  const registered = await browser
    .post('/api/v1/auth/register')
    .send({ email, password: TEST_PASSWORD });
  if (registered.status !== 201) throw new Error(`Test setup: register ${registered.status}`);
  const workspaces = await browser.get('/api/v1/workspaces');
  return {
    browser,
    email,
    userId: registered.body.data.user.id as string,
    base: `/api/v1/workspaces/${workspaces.body.data[0].id}`,
  };
}
type User = Awaited<ReturnType<typeof signUp>>;

const send = (user: User, url: string) =>
  user.browser.post(`${user.base}/executions`).send({
    request: {
      method: 'GET',
      urlTemplate: url,
      config: { queryParams: [], headers: [], body: { type: 'none' } },
    },
  });
const trialRow = (userId: string) => prisma.executionTrial.findUnique({ where: { userId } });

describe('free trial: where a trial account may send', () => {
  it('allows the approved sites, refuses every other destination, and never follows redirects', async () => {
    const { app, network } = setup();
    const user = await signUp(app);

    const ok = await send(user, 'https://httpbin.org/get');
    expect(ok.status).toBe(200);
    expect(ok.body.data.outcome).toBe('response');
    expect(network.calls).toEqual([{ url: 'https://httpbin.org/get', maxRedirects: 0 }]);

    for (const url of [
      'https://example.com/',
      'https://httpbin.org.evil.com/',
      'https://sub.httpbin.org/',
      'http://127.0.0.1/',
      'http://93.184.216.34/',
    ]) {
      const res = await send(user, url);
      expect(res.status, url).toBe(403);
      expect(res.body.error.code, url).toBe('TRIAL_DESTINATION');
    }
    // A name written in front of the real host is refused even earlier, by the URL checks.
    const disguised = await send(user, 'https://httpbin.org@evil.com/');
    expect(disguised.status).toBe(422);
    // Refused destinations never reached the network and did not use up the trial.
    expect(network.calls).toHaveLength(1);
    expect((await trialRow(user.userId))?.sendCount).toBe(1);
  });
});

describe('free trial: how much one account may send', () => {
  it("counts per account, stops at today's limit, and ends today's window", async () => {
    const clock: Clock = { now: new Date('2030-06-10T10:00:00.000Z') };
    const { app, network } = setup({ maxRequests: 2 }, [], clock);
    const first = await signUp(app);
    const second = await signUp(app);

    expect((await send(first, 'https://httpbin.org/get')).status).toBe(200);
    expect((await send(first, 'https://httpbin.org/get')).status).toBe(200);
    const third = await send(first, 'https://httpbin.org/get');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('TRIAL_LIMIT');
    expect(third.body.error.message).toBe(
      'You have used all 2 trial requests for today. They start again tomorrow (00:00 UTC).',
    );
    expect(network.calls).toHaveLength(2);

    // Another account has its own trial.
    expect((await send(second, 'https://httpbin.org/get')).status).toBe(200);

    // Once the window is over, today's trial has ended; it does not start again the same day.
    clock.now = new Date('2030-06-10T10:15:00.000Z');
    const late = await send(first, 'https://httpbin.org/get');
    expect(late.status).toBe(403);
    expect(late.body.error.code).toBe('TRIAL_ENDED');
    expect(late.body.error.message).toBe(
      'Your free trial window for today (15 minutes) has ended. It starts again tomorrow (00:00 UTC). The rest of the app keeps working.',
    );
    expect(network.calls).toHaveLength(3);
  });

  it('never lets simultaneous requests pass the limit', async () => {
    const { app, network } = setup({ maxRequests: 2 });
    const user = await signUp(app);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => send(user, 'https://httpbin.org/get')),
    );
    const sent = results.filter((res) => res.status === 200);
    const stopped = results.filter((res) => res.status === 429);
    expect(sent).toHaveLength(2);
    expect(stopped).toHaveLength(3);
    expect(network.calls).toHaveLength(2);
    expect((await trialRow(user.userId))?.sendCount).toBe(2);
  });

  it('refuses a new account when the whole server has reached its daily limit', async () => {
    const { app, network } = setup({ dailyLimit: 0 });
    const user = await signUp(app);

    const res = await send(user, 'https://httpbin.org/get');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('TRIAL_FULL');
    expect(network.calls).toHaveLength(0);
    expect(await trialRow(user.userId)).toBeNull();
  });
});

describe('free trial: the allowance renews every UTC day', () => {
  it('gives the same number of requests again from 00:00 UTC, and not one second before', async () => {
    const clock: Clock = { now: new Date('2030-06-10T23:50:00.000Z') };
    const { app, network } = setup({ maxRequests: 2 }, [], clock);
    const user = await signUp(app);

    expect((await send(user, 'https://httpbin.org/get')).status).toBe(200);
    expect((await send(user, 'https://httpbin.org/get')).status).toBe(200);
    expect((await send(user, 'https://httpbin.org/get')).body.error.code).toBe('TRIAL_LIMIT');

    clock.now = new Date('2030-06-10T23:59:59.999Z');
    const lastMoment = await send(user, 'https://httpbin.org/get');
    expect(lastMoment.status).toBe(429);
    expect(lastMoment.body.error.code).toBe('TRIAL_LIMIT');

    // The next UTC day: a fresh window and the same allowance, on the same row.
    clock.now = new Date('2030-06-11T00:00:00.000Z');
    expect((await send(user, 'https://httpbin.org/get')).status).toBe(200);
    expect(await trialRow(user.userId)).toMatchObject({
      startedAt: new Date('2030-06-11T00:00:00.000Z'),
      sendCount: 1,
    });
    expect((await send(user, 'https://httpbin.org/get')).status).toBe(200);
    const again = await send(user, 'https://httpbin.org/get');
    expect(again.status).toBe(429);
    expect(again.body.error.code).toBe('TRIAL_LIMIT');
    expect(network.calls).toHaveLength(4);
    expect(await prisma.executionTrial.count({ where: { userId: user.userId } })).toBe(1);
  });

  it('starts a new window on a new day even when the old window ended long ago', async () => {
    const clock: Clock = { now: new Date('2030-07-01T10:00:00.000Z') };
    const { app } = setup({ maxRequests: 3 }, [], clock);
    const user = await signUp(app);

    expect((await send(user, 'https://httpbin.org/get')).status).toBe(200);
    clock.now = new Date('2030-07-01T10:15:00.000Z');
    expect((await send(user, 'https://httpbin.org/get')).body.error.code).toBe('TRIAL_ENDED');

    // Weeks later the row is still there and is renewed in place.
    clock.now = new Date('2030-07-30T08:00:00.000Z');
    expect((await send(user, 'https://httpbin.org/get')).status).toBe(200);
    expect(await trialRow(user.userId)).toMatchObject({
      startedAt: new Date('2030-07-30T08:00:00.000Z'),
      sendCount: 1,
    });
  });

  it("leaves yesterday's row alone when the new day's request is refused", async () => {
    const { app } = setup({}, [], { now: new Date('2030-08-01T12:00:00.000Z') });
    const user = await signUp(app);
    await consumeTrialSend(user.userId, SETTINGS, new Date('2030-08-01T12:00:00.000Z'));
    await consumeTrialSend(user.userId, SETTINGS, new Date('2030-08-01T12:01:00.000Z'));

    await expect(
      consumeTrialSend(
        user.userId,
        { ...SETTINGS, dailyLimit: 0 },
        new Date('2030-08-02T09:00:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'TRIAL_FULL' });
    expect(await trialRow(user.userId)).toMatchObject({
      startedAt: new Date('2030-08-01T12:00:00.000Z'),
      sendCount: 2,
    });
  });

  it('counts a renewed account once, with its new count, in the server-wide total', async () => {
    // Later than every other date in this file, so only these rows fall in the last 24 hours.
    const { app } = setup();
    const renewing = await signUp(app);
    const other = await signUp(app);
    const newcomer = await signUp(app);
    const day1 = new Date('2032-03-01T10:00:00.000Z');
    const day2 = new Date('2032-03-02T09:00:00.000Z');

    for (let i = 0; i < 3; i += 1) await consumeTrialSend(renewing.userId, SETTINGS, day1);
    await consumeTrialSend(other.userId, SETTINGS, day1);

    // 23 hours later the first account's 3 requests still count (3 + 1 = 4), so a limit of 4 is full.
    await expect(
      consumeTrialSend(renewing.userId, { ...SETTINGS, dailyLimit: 4 }, day2),
    ).rejects.toMatchObject({ code: 'TRIAL_FULL' });

    // With room, the account renews: its row now holds 1, not 3 + 1.
    await consumeTrialSend(renewing.userId, { ...SETTINGS, dailyLimit: 5 }, day2);
    expect(await trialRow(renewing.userId)).toMatchObject({ startedAt: day2, sendCount: 1 });
    // The total is now 1 + 1 = 2: a limit of 2 is full, a limit of 3 has room.
    await expect(
      consumeTrialSend(newcomer.userId, { ...SETTINGS, dailyLimit: 2 }, day2),
    ).rejects.toMatchObject({ code: 'TRIAL_FULL' });
    await consumeTrialSend(newcomer.userId, { ...SETTINGS, dailyLimit: 3 }, day2);
    expect((await trialRow(newcomer.userId))?.sendCount).toBe(1);
  });
});

describe('free trial: accounts on the full-access list', () => {
  it('are not limited by the trial, may reach any public site and keep their redirects', async () => {
    const email = uniqueEmail('owner');
    const { app, network } = setup({ maxRequests: 1 }, [email]);
    const owner = await signUp(app, email);

    for (let i = 0; i < 3; i += 1) {
      expect((await send(owner, 'https://example.com/')).status).toBe(200);
    }
    expect(network.calls).toHaveLength(3);
    expect(network.calls.every((call) => call.maxRedirects === 3)).toBe(true);
    expect(await trialRow(owner.userId)).toBeNull();
  });

  it('are not affected by the day changing either', async () => {
    const email = uniqueEmail('owner');
    const clock: Clock = { now: new Date('2030-09-01T23:59:59.000Z') };
    const { app, network } = setup({ maxRequests: 1 }, [email], clock);
    const owner = await signUp(app, email);

    expect((await send(owner, 'https://example.com/')).status).toBe(200);
    clock.now = new Date('2030-09-02T00:00:00.000Z');
    expect((await send(owner, 'https://example.com/')).status).toBe(200);
    expect((await send(owner, 'https://example.com/')).status).toBe(200);
    expect(network.calls).toHaveLength(3);
    expect(await trialRow(owner.userId)).toBeNull();
  });

  it('do not extend to other accounts', async () => {
    const email = uniqueEmail('owner');
    const { app } = setup({}, [email]);
    const other = await signUp(app, uniqueEmail('owner'));

    const res = await send(other, 'https://example.com/');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('TRIAL_DESTINATION');
  });
});
