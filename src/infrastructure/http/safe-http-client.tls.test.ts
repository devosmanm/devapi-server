import { generate } from 'selfsigned';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSafeHttpClient, type ResolveFn } from './safe-http-client.js';
import { startServer, TEST_LIMITS, TEST_POLICY, type TestServer } from './test-support.js';

// TLS checks use a certificate generated for this test run. Certificate verification is never
// switched off: the client trusts the test certificate only where a test passes it in as `tlsCa`.

const servers: TestServer[] = [];
async function serve(...args: Parameters<typeof startServer>): Promise<TestServer> {
  const server = await startServer(...args);
  servers.push(server);
  return server;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

let cert: string;
let key: string;
beforeAll(async () => {
  const pems = await generate([{ name: 'commonName', value: 'secure.example.test' }], {
    keySize: 2048,
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'secure.example.test' }] }],
  });
  cert = pems.cert;
  key = pems.private;
});

// Every name maps to this machine, as if DNS had pointed it here.
const toLoopback: ResolveFn = async () => [{ address: '127.0.0.1', family: 4 }];

async function secureServer(seenServerNames: string[] = []) {
  return serve((_req, res) => res.end('secure hello'), '127.0.0.1', {
    cert,
    key,
    SNICallback: (servername, callback) => {
      seenServerNames.push(servername);
      callback(null, undefined);
    },
  });
}

const call = (client: ReturnType<typeof createSafeHttpClient>, url: string) =>
  client.execute({ method: 'GET', url, headers: {}, body: null }, TEST_LIMITS);

describe('TLS verification', () => {
  it('succeeds when the certificate matches the host name and is trusted', async () => {
    const names: string[] = [];
    const server = await secureServer(names);
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: toLoopback, tlsCa: cert });
    const result = await call(client, `https://secure.example.test:${server.port}/`);

    expect(result.ok && result.response.body.toString()).toBe('secure hello');
    // The server was asked for the ORIGINAL host name (SNI), not the IP address it was reached at.
    expect(names).toEqual(['secure.example.test']);
  });

  it('refuses a certificate that does not match the host name that was asked for', async () => {
    const server = await secureServer();
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: toLoopback, tlsCa: cert });
    const result = await call(client, `https://other.example.test:${server.port}/`);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('TLS_ERROR');
    expect(server.requestCount()).toBe(0); // no HTTP request was ever sent
  });

  it('refuses a certificate that is not trusted', async () => {
    const server = await secureServer();
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: toLoopback }); // no tlsCa
    const result = await call(client, `https://secure.example.test:${server.port}/`);

    expect(!result.ok && result.error.code).toBe('TLS_ERROR');
    expect(server.requestCount()).toBe(0);
  });

  it('refuses to speak HTTPS to a server that only speaks plain HTTP', async () => {
    const plain = await serve((_req, res) => res.end('plain'));
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: toLoopback, tlsCa: cert });
    const result = await call(client, `https://secure.example.test:${plain.port}/`);
    expect(!result.ok && result.error.code).toBe('TLS_ERROR');
  });

  it('gives a generic message that does not expose certificate details', async () => {
    const server = await secureServer();
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: toLoopback });
    const result = await call(client, `https://secure.example.test:${server.port}/`);
    expect(!result.ok && JSON.stringify(result.error)).not.toMatch(
      /self.signed|CN=|altname|127\.0\.0\.1/i,
    );
  });
});
