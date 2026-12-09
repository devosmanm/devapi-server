import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import type { SafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import { APP_ORIGIN, cleanupTestData, TEST_PASSWORD, uniqueEmail } from '../../tests/helpers.js';
import { createTrialGate } from './trial-gate.js';
import type { TrialSettings } from './trial.js';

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

function setup(settings: Partial<TrialSettings> = {}, fullAccessEmails: string[] = []) {
  const network = fakeNetwork();
  const app = createApp({
    httpClient: network.client,
    trial: createTrialGate({
      settings: { ...SETTINGS, ...settings },
      fullAccessEmails,
      emailOf,
    }),
  });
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
  it('counts per account, stops at the limit, and ends after the window', async () => {
    const { app, network } = setup({ maxRequests: 2 });
    const first = await signUp(app);
    const second = await signUp(app);

    expect((await send(first, 'https://httpbin.org/get')).status).toBe(200);
    expect((await send(first, 'https://httpbin.org/get')).status).toBe(200);
    const third = await send(first, 'https://httpbin.org/get');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('TRIAL_LIMIT');
    expect(network.calls).toHaveLength(2);

    // Another account has its own trial.
    expect((await send(second, 'https://httpbin.org/get')).status).toBe(200);

    // Once the window is over the trial has ended; it cannot be started again.
    await prisma.executionTrial.update({
      where: { userId: first.userId },
      data: { startedAt: new Date(Date.now() - 60 * 60_000) },
    });
    const late = await send(first, 'https://httpbin.org/get');
    expect(late.status).toBe(403);
    expect(late.body.error.code).toBe('TRIAL_ENDED');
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

  it('do not extend to other accounts', async () => {
    const email = uniqueEmail('owner');
    const { app } = setup({}, [email]);
    const other = await signUp(app, uniqueEmail('owner'));

    const res = await send(other, 'https://example.com/');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('TRIAL_DESTINATION');
  });
});
