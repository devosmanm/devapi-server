import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../../infrastructure/database/prisma.js';
import { app, APP_ORIGIN, cleanupTestData, registerWithWorkspace } from '../../tests/helpers.js';

afterAll(async () => {
  await cleanupTestData();
  await prisma.$disconnect();
});

describe('renaming a workspace', () => {
  it('lets the owner rename it, trims the name, and shows it everywhere', async () => {
    const owner = await registerWithWorkspace();
    const res = await owner.browser
      .patch(`/api/v1/workspaces/${owner.workspaceId}`)
      .send({ name: '  Acme API Team  ' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: owner.workspaceId,
      name: 'Acme API Team',
      role: 'OWNER',
    });

    const one = await owner.browser.get(`/api/v1/workspaces/${owner.workspaceId}`);
    expect(one.body.data.name).toBe('Acme API Team');
    const list = await owner.browser.get('/api/v1/workspaces');
    expect(list.body.data[0].name).toBe('Acme API Team');
    const me = await owner.browser.get('/api/v1/auth/me');
    expect(me.body.data.workspaces[0].name).toBe('Acme API Team');
  });

  it('treats a name as text only (markup is stored as characters)', async () => {
    const owner = await registerWithWorkspace();
    const name = '<img src=x onerror=alert(1)>';
    const res = await owner.browser.patch(`/api/v1/workspaces/${owner.workspaceId}`).send({ name });
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe(name);
  });

  it('rejects a blank name, a name that is too long, a missing name and unknown fields', async () => {
    const owner = await registerWithWorkspace();
    const url = `/api/v1/workspaces/${owner.workspaceId}`;
    expect((await owner.browser.patch(url).send({ name: '   ' })).status).toBe(400);
    expect((await owner.browser.patch(url).send({ name: 'x'.repeat(121) })).status).toBe(400);
    expect((await owner.browser.patch(url).send({})).status).toBe(400);
    expect((await owner.browser.patch(url).send({ name: 'Ok', role: 'OWNER' })).status).toBe(400);
    expect((await owner.browser.patch(url).send({ name: 'Ok', createdById: 'x' })).status).toBe(
      400,
    );
  });

  it('does not let another user rename a workspace, and does not say whether it exists', async () => {
    const alice = await registerWithWorkspace();
    const bob = await registerWithWorkspace();
    const res = await bob.browser
      .patch(`/api/v1/workspaces/${alice.workspaceId}`)
      .send({ name: 'Hijacked' });
    expect(res.status).toBe(404);
    // The same answer as for a workspace that does not exist at all.
    const missing = await bob.browser
      .patch('/api/v1/workspaces/00000000-0000-4000-8000-000000000000')
      .send({ name: 'Hijacked' });
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe(res.body.error.message);

    const stillAlice = await alice.browser.get(`/api/v1/workspaces/${alice.workspaceId}`);
    expect(stillAlice.body.data.name).not.toBe('Hijacked');
    const row = await prisma.workspace.findUnique({ where: { id: alice.workspaceId } });
    expect(row?.name).not.toBe('Hijacked');
  });

  it('answers a malformed workspace id like an unknown one', async () => {
    const owner = await registerWithWorkspace();
    const res = await owner.browser.patch('/api/v1/workspaces/not-an-id').send({ name: 'X' });
    expect(res.status).toBe(404);
  });

  it('needs a signed-in user and the web app as the origin', async () => {
    const owner = await registerWithWorkspace();
    const url = `/api/v1/workspaces/${owner.workspaceId}`;
    const anonymous = await request(app).patch(url).set('Origin', APP_ORIGIN).send({ name: 'X' });
    expect(anonymous.status).toBe(401);
    const foreign = await owner.browser
      .patch(url)
      .set('Origin', 'https://evil.example')
      .send({ name: 'X' });
    expect(foreign.status).toBe(403);
  });

  it('refuses a large body before reading it', async () => {
    const owner = await registerWithWorkspace();
    const res = await owner.browser
      .patch(`/api/v1/workspaces/${owner.workspaceId}`)
      .send({ name: 'x'.repeat(20_000) });
    expect(res.status).toBe(413);
  });
});
