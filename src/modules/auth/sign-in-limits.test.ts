import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import {
  APP_ORIGIN,
  cleanupTestData,
  newBrowser,
  TEST_EMAIL_DOMAIN,
  TEST_PASSWORD,
  uniqueEmail,
} from '../../tests/helpers.js';
import { accountsInMailbox } from './auth.repository.js';
import { mailboxOf } from './mailbox.js';

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

const register = (email: string) =>
  newBrowser().post('/api/v1/auth/register').send({ email, password: TEST_PASSWORD });

describe('which inbox an address belongs to', () => {
  it('ignores the + part, and for Gmail also dots and the older domain', () => {
    const key = (email: string) => mailboxOf(email).key;
    expect(key('john+test@gmail.com')).toBe(key('john@gmail.com'));
    expect(key('j.o.h.n@googlemail.com')).toBe(key('john@gmail.com'));
    expect(key('j.ohn@example.com')).not.toBe(key('john@example.com'));
    expect(key('john+a@example.com')).toBe(key('john@example.com'));
    expect(mailboxOf('john+a@gmail.com').alias).toBe(true);
    expect(mailboxOf('john@gmail.com').alias).toBe(false);
  });
});

describe('accounts per inbox', () => {
  it('allows one plain address and one + address, and then no more', async () => {
    const name = `inbox-${randomUUID()}`;
    const at = (local: string) => `${local}${TEST_EMAIL_DOMAIN}`;
    expect((await register(at(`${name}+first`))).status).toBe(201);
    expect((await register(at(name))).status).toBe(201);

    const another = await register(at(`${name}+second`));
    expect(another.status).toBe(409);
    expect(another.body.error.message).toMatch(/already has an account with a \+ address/);
    // The same address again is still reported as before.
    expect((await register(at(name))).body.error.message).toMatch(/already exists/);
    expect(await prisma.user.count({ where: { email: { startsWith: name } } })).toBe(2);
  });

  it('holds when several sign-ups arrive at the same moment', async () => {
    const name = `race-${randomUUID()}`;
    const results = await Promise.all(
      ['a', 'b', 'c'].map((tag) => register(`${name}+${tag}${TEST_EMAIL_DOMAIN}`)),
    );
    expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409]);
  });

  it('finds a dotted spelling when the inbox ignores dots', async () => {
    const name = `dots${randomUUID().replaceAll('-', '')}`;
    const dotted = `${name.slice(0, 2)}.${name.slice(2)}${TEST_EMAIL_DOMAIN}`;
    expect((await register(dotted)).status).toBe(201);
    const mailbox = { ...mailboxOf(`${name}${TEST_EMAIL_DOMAIN}`), ignoreDots: true };
    expect(await accountsInMailbox(prisma, mailbox)).toEqual([{ email: dotted, alias: false }]);
  });
});

describe('wrong passwords for one account', () => {
  const app = createApp({ trustProxyHops: 1 });
  const signIn = (email: string, password: string, from: string) =>
    request(app)
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('X-Forwarded-For', from)
      .send({ email, password });

  it('pause that account after ten, from any addresses, and no other account', async () => {
    const email = uniqueEmail('guess');
    const other = uniqueEmail('bystander');
    expect((await register(email)).status).toBe(201);
    expect((await register(other)).status).toBe(201);

    for (let i = 0; i < 10; i += 1) {
      const res = await signIn(email, 'not-the-password', `203.0.113.${i}`);
      expect(res.status, `attempt ${i}`).toBe(401);
    }
    // Even the right password waits, from an address never seen before.
    const paused = await signIn(email.toUpperCase(), TEST_PASSWORD, '198.51.100.7');
    expect(paused.status).toBe(429);
    expect((await signIn(other, TEST_PASSWORD, '203.0.113.1')).status).toBe(200);
  });

  it('do not include successful sign-ins', async () => {
    const email = uniqueEmail('often');
    expect((await register(email)).status).toBe(201);
    for (let i = 0; i < 12; i += 1) {
      expect((await signIn(email, TEST_PASSWORD, '203.0.113.50')).status, `sign-in ${i}`).toBe(200);
    }
  });
});

describe('the visitor address behind a host', () => {
  /** How many attempts are left for the address the server believes it is talking to. */
  async function remaining(app: ReturnType<typeof createApp>, from: string) {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('X-Forwarded-For', from)
      .send({});
    // The test settings allow 1000 per address: find that limit's own count in the header.
    const found = /"1000-in-15min"; r=(\d+)/.exec(String(res.headers['ratelimit']));
    expect(found, String(res.headers['ratelimit'])).not.toBeNull();
    return Number(found?.[1]);
  }

  it('is ignored when there is no proxy, so a made-up address changes nothing', async () => {
    const app = createApp({ trustProxyHops: 0 });
    const first = await remaining(app, '203.0.113.1');
    expect(await remaining(app, '203.0.113.2')).toBe(first - 1);
  });

  it('is counted per visitor when the proxy is declared', async () => {
    const app = createApp({ trustProxyHops: 1 });
    const first = await remaining(app, '203.0.113.1');
    expect(await remaining(app, '203.0.113.2')).toBe(first);
  });
});
