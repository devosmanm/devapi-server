import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { prisma } from '../infrastructure/database/prisma.js';

// Every `vitest run` gets its own ID (see vitest.config.ts). It is part of every test email, so
// cleanup can delete exactly the records this run created and never touch anything else.
export const TEST_RUN_ID = process.env['TEST_RUN_ID'] ?? '';
if (!/^[a-f0-9]{8}$/.test(TEST_RUN_ID)) {
  throw new Error('TEST_RUN_ID is missing. Run the tests through vitest so it is set.');
}
export const TEST_EMAIL_DOMAIN = `@run-${TEST_RUN_ID}.example.test`;
export const TEST_PASSWORD = 'correct-horse-battery-staple';
export const APP_ORIGIN = env.APP_ORIGIN;

export const app = createApp();

export function uniqueEmail(label = 'user'): string {
  return `${label}-${randomUUID()}${TEST_EMAIL_DOMAIN}`;
}

/** A client that remembers cookies and always sends the trusted Origin header. */
export function newBrowser() {
  return request.agent(app).set('Origin', APP_ORIGIN);
}

export async function registerUser(email = uniqueEmail(), password = TEST_PASSWORD) {
  const browser = newBrowser();
  const res = await browser.post('/api/v1/auth/register').send({ email, password });
  if (res.status !== 201) throw new Error(`Test setup: register failed with ${res.status}`);
  return { browser, email, userId: res.body.data.user.id as string };
}

export type TestUser = Awaited<ReturnType<typeof registerWithWorkspace>>;

/** A registered, signed-in user plus their personal workspace and a URL prefix for its API. */
export async function registerWithWorkspace() {
  const user = await registerUser();
  const list = await user.browser.get('/api/v1/workspaces');
  const workspaceId = list.body.data[0].id as string;
  return { ...user, workspaceId, base: `/api/v1/workspaces/${workspaceId}` };
}

/** Test shortcuts that create data through the real API and return the new record. */
export async function createCollection(user: TestUser, name = 'Collection') {
  const res = await user.browser.post(`${user.base}/collections`).send({ name });
  if (res.status !== 201) throw new Error(`Test setup: create collection failed ${res.status}`);
  return res.body.data as { id: string; name: string; sortOrder: number };
}

export async function createFolder(
  user: TestUser,
  collectionId: string,
  name = 'Folder',
  parentFolderId: string | null = null,
) {
  const res = await user.browser
    .post(`${user.base}/collections/${collectionId}/folders`)
    .send({ name, parentFolderId });
  if (res.status !== 201) throw new Error(`Test setup: create folder failed ${res.status}`);
  return res.body.data as { id: string; collectionId: string; parentFolderId: string | null };
}

export async function createRequest(
  user: TestUser,
  collectionId: string,
  extra: Record<string, unknown> = {},
) {
  const res = await user.browser
    .post(`${user.base}/requests`)
    .send({ collectionId, name: 'Request', ...extra });
  if (res.status !== 201) throw new Error(`Test setup: create request failed ${res.status}`);
  return res.body.data as {
    id: string;
    name: string;
    collectionId: string;
    folderId: string | null;
  };
}

/**
 * Removes the users created by THIS test run (matched by the run ID in their email), plus their
 * workspaces and everything inside them. It never truncates tables and never touches records
 * from other runs or real development data.
 */
export async function cleanupTestData(): Promise<void> {
  const users = await prisma.user.findMany({
    where: { email: { endsWith: TEST_EMAIL_DOMAIN } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length === 0) return;
  await prisma.workspace.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}
