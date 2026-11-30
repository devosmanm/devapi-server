import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import { app, cleanupTestData, registerUser } from '../../tests/helpers.js';

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

async function twoUsers() {
  const alice = await registerUser();
  const bob = await registerUser();
  const aliceWorkspaces = await alice.browser.get('/api/v1/workspaces');
  const bobWorkspaces = await bob.browser.get('/api/v1/workspaces');
  return {
    alice,
    bob,
    aliceWorkspaceId: aliceWorkspaces.body.data[0].id as string,
    bobWorkspaceId: bobWorkspaces.body.data[0].id as string,
  };
}

describe('workspace authorization (two users)', () => {
  it('lets a user read their own workspace', async () => {
    const { alice, aliceWorkspaceId } = await twoUsers();
    const res = await alice.browser.get(`/api/v1/workspaces/${aliceWorkspaceId}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: aliceWorkspaceId, role: 'OWNER' });
  });

  it("does not list another user's workspaces", async () => {
    const { alice, aliceWorkspaceId, bobWorkspaceId } = await twoUsers();
    const res = await alice.browser.get('/api/v1/workspaces');
    expect(res.status).toBe(200);
    const ids = (res.body.data as { id: string }[]).map((w) => w.id);
    expect(ids).toContain(aliceWorkspaceId);
    expect(ids).not.toContain(bobWorkspaceId);
  });

  it("returns 404 when changing the ID to another user's workspace (IDOR)", async () => {
    const { alice, bobWorkspaceId } = await twoUsers();
    const res = await alice.browser.get(`/api/v1/workspaces/${bobWorkspaceId}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('gives the same answer for a foreign workspace as for one that does not exist', async () => {
    const { alice, bobWorkspaceId } = await twoUsers();
    const foreign = await alice.browser.get(`/api/v1/workspaces/${bobWorkspaceId}`);
    const missing = await alice.browser.get(`/api/v1/workspaces/${randomUUID()}`);
    const malformed = await alice.browser.get('/api/v1/workspaces/not-a-uuid');

    for (const res of [foreign, missing, malformed]) {
      expect(res.status).toBe(404);
      expect(res.body.error.message).toBe('Workspace not found.');
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
  });

  it('requires authentication', async () => {
    const { aliceWorkspaceId } = await twoUsers();
    expect((await request(app).get('/api/v1/workspaces')).status).toBe(401);
    expect((await request(app).get(`/api/v1/workspaces/${aliceWorkspaceId}`)).status).toBe(401);
  });

  it('stops working for a user once they log out', async () => {
    const { alice, aliceWorkspaceId } = await twoUsers();
    await alice.browser.post('/api/v1/auth/logout');
    const res = await alice.browser.get(`/api/v1/workspaces/${aliceWorkspaceId}`);
    expect(res.status).toBe(401);
  });

  it('ignores identity supplied by the client', async () => {
    const { alice, bob, bobWorkspaceId } = await twoUsers();
    const res = await alice.browser
      .get(`/api/v1/workspaces/${bobWorkspaceId}`)
      .query({ userId: bob.userId })
      .set('X-User-Id', bob.userId);
    expect(res.status).toBe(404);
  });
});

describe('database constraints', () => {
  it('prevents the same user joining a workspace twice', async () => {
    const { alice, aliceWorkspaceId } = await twoUsers();
    await expect(
      prisma.workspaceMember.create({
        data: { workspaceId: aliceWorkspaceId, userId: alice.userId, role: 'OWNER' },
      }),
    ).rejects.toThrow();
  });

  it('removes sessions and memberships when a user is deleted', async () => {
    const { alice, aliceWorkspaceId } = await twoUsers();
    await prisma.workspace.delete({ where: { id: aliceWorkspaceId } });
    await prisma.user.delete({ where: { id: alice.userId } });
    expect(await prisma.session.count({ where: { userId: alice.userId } })).toBe(0);
    expect(await prisma.workspaceMember.count({ where: { userId: alice.userId } })).toBe(0);
  });
});
