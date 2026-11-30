import { afterEach, describe, expect, it } from 'vitest';
import { createSafeHttpClient } from './safe-http-client.js';
import { startServer, TEST_LIMITS, TEST_POLICY, type TestServer } from './test-support.js';

// A credential in a header with a CUSTOM name (such as an API key header from the auth setting)
// is not on the built-in list of credential names, so the caller names it. It must then behave
// like Authorization: sent to the origin it was meant for, never to another one after a redirect.

const servers: TestServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
const client = createSafeHttpClient({ policy: TEST_POLICY });

async function twoServers() {
  const seenByTarget: Record<string, string | string[] | undefined>[] = [];
  const target = await startServer((req, res) => {
    seenByTarget.push(req.headers);
    res.end('target');
  });
  const redirector = await startServer((req, res) => {
    // A different port is a different origin.
    res.statusCode = 302;
    res.setHeader(
      'location',
      req.url === '/same' ? '/landed' : `http://127.0.0.1:${target.port}/landed`,
    );
    res.end();
  });
  servers.push(target, redirector);
  return { target, redirector, seenByTarget };
}

describe('credential headers named by the caller', () => {
  it('are dropped when a redirect leaves the origin', async () => {
    const { redirector, seenByTarget } = await twoServers();
    const result = await client.execute(
      {
        method: 'GET',
        url: `http://127.0.0.1:${redirector.port}/go`,
        headers: { 'X-Partner-Key': 'SECRET-CUSTOM', 'X-Plain': 'harmless' },
        body: null,
        credentialHeaders: ['X-Partner-Key'],
      },
      TEST_LIMITS,
    );
    expect(result.ok).toBe(true);
    expect(seenByTarget).toHaveLength(1);
    expect(seenByTarget[0]!['x-partner-key']).toBeUndefined();
    expect(seenByTarget[0]!['x-plain']).toBe('harmless'); // only the credential is dropped
  });

  it('are matched by name ignoring case', async () => {
    const { redirector, seenByTarget } = await twoServers();
    await client.execute(
      {
        method: 'GET',
        url: `http://127.0.0.1:${redirector.port}/go`,
        headers: { 'x-partner-key': 'SECRET-CUSTOM' },
        body: null,
        credentialHeaders: ['X-PARTNER-KEY'],
      },
      TEST_LIMITS,
    );
    expect(seenByTarget[0]!['x-partner-key']).toBeUndefined();
  });

  it('stay when the redirect keeps the same origin', async () => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const server = await startServer((req, res) => {
      if (req.url === '/same') {
        res.statusCode = 302;
        res.setHeader('location', '/landed');
        res.end();
        return;
      }
      seen.push(req.headers);
      res.end('ok');
    });
    servers.push(server);
    await client.execute(
      {
        method: 'GET',
        url: `http://127.0.0.1:${server.port}/same`,
        headers: { 'X-Partner-Key': 'KEEP-ME' },
        body: null,
        credentialHeaders: ['X-Partner-Key'],
      },
      TEST_LIMITS,
    );
    expect(seen[0]!['x-partner-key']).toBe('KEEP-ME');
  });

  it('without the list, a custom-named header is forwarded (why the list exists)', async () => {
    const { redirector, seenByTarget } = await twoServers();
    await client.execute(
      {
        method: 'GET',
        url: `http://127.0.0.1:${redirector.port}/go`,
        headers: { 'X-Partner-Key': 'SECRET-CUSTOM' },
        body: null,
      },
      TEST_LIMITS,
    );
    expect(seenByTarget[0]!['x-partner-key']).toBe('SECRET-CUSTOM');
  });

  it('do not change how built-in credential headers are handled', async () => {
    const { redirector, seenByTarget } = await twoServers();
    await client.execute(
      {
        method: 'GET',
        url: `http://127.0.0.1:${redirector.port}/go`,
        headers: { Authorization: 'Bearer SECRET', 'X-Api-Key': 'SECRET-2' },
        body: null,
        credentialHeaders: ['X-Partner-Key'],
      },
      TEST_LIMITS,
    );
    expect(seenByTarget[0]!['authorization']).toBeUndefined();
    expect(seenByTarget[0]!['x-api-key']).toBeUndefined();
  });
});
