import { afterEach, describe, expect, it } from 'vitest';
import { createStrictPolicy } from './destination-policy.js';
import { DEFAULT_ALLOWED_PORTS } from '../../shared/ports.js';
import { createSafeHttpClient, type ResolveFn } from './safe-http-client.js';
import { startServer, TEST_LIMITS, TEST_POLICY, type TestServer } from './test-support.js';

// These tests use the REAL strict policy, exactly as the application does. A target server is
// listening on this machine so each test can prove it was never contacted.

const servers: TestServer[] = [];
async function serve(...args: Parameters<typeof startServer>): Promise<TestServer> {
  const server = await startServer(...args);
  servers.push(server);
  return server;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A resolver that records every call and answers from a fixed table. */
function spyResolver(table: Record<string, string[]>) {
  const calls: string[] = [];
  const resolve: ResolveFn = async (hostname) => {
    calls.push(hostname);
    const answers = table[hostname];
    if (!answers) throw Object.assign(new Error('nxdomain'), { code: 'ENOTFOUND' });
    return answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { resolve, calls };
}

// The real strict policy, with the target's random port added to the allowed ports. That way a
// request is stopped by the ADDRESS rules (what these tests are about), not merely because the
// random port is not on the list. Port rules have their own tests.
const strict = (resolve?: ResolveFn, extraPorts: number[] = []) =>
  createSafeHttpClient({
    policy: createStrictPolicy({ allowedPorts: [...DEFAULT_ALLOWED_PORTS, ...extraPorts] }),
    ...(resolve ? { resolve } : {}),
  });
const fetchWith = (client: ReturnType<typeof strict>, url: string) =>
  client.execute({ method: 'GET', url, headers: {}, body: null }, TEST_LIMITS);

describe('SSRF: IP literals and local names', () => {
  it.each([
    (port: number) => `http://127.0.0.1:${port}/`,
    (port: number) => `http://127.1:${port}/`,
    (port: number) => `http://2130706433:${port}/`,
    (port: number) => `http://0x7f000001:${port}/`,
    (port: number) => `http://0177.0.0.1:${port}/`,
    (port: number) => `http://[::1]:${port}/`,
    (port: number) => `http://[::ffff:127.0.0.1]:${port}/`,
    (port: number) => `http://[::ffff:7f00:1]:${port}/`,
    (port: number) => `http://0.0.0.0:${port}/`,
  ])('blocks loopback in disguise and never contacts the server (%#)', async (build) => {
    const target = await serve((_req, res) => res.end('PRIVATE'));
    const spy = spyResolver({});
    const result = await fetchWith(strict(spy.resolve, [target.port]), build(target.port));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('BLOCKED_DESTINATION');
    expect(target.requestCount()).toBe(0);
    expect(spy.calls).toEqual([]); // blocked by the address itself, no DNS needed
  });

  it.each([
    'http://localhost:PORT/',
    'http://LOCALHOST:PORT/',
    'http://localhost.:PORT/',
    'http://app.localhost:PORT/',
    'http://printer.local:PORT/',
    'http://service.internal:PORT/',
    'http://metadata.google.internal:PORT/',
    'http://intranet:PORT/',
  ])('blocks the name %s before any DNS lookup', async (template) => {
    const target = await serve((_req, res) => res.end('PRIVATE'));
    const spy = spyResolver({ localhost: ['127.0.0.1'] });
    const result = await fetchWith(
      strict(spy.resolve, [target.port]),
      template.replace('PORT', String(target.port)),
    );

    expect(!result.ok && result.error.code).toBe('BLOCKED_DESTINATION');
    expect(target.requestCount()).toBe(0);
    expect(spy.calls).toEqual([]);
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://168.63.129.16/metadata/instance',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://10.0.0.1/',
    'http://172.16.5.5/',
    'http://192.168.0.1/',
  ])('blocks cloud metadata and private ranges: %s', async (url) => {
    const spy = spyResolver({});
    const result = await fetchWith(strict(spy.resolve), url);
    expect(!result.ok && result.error.code).toBe('BLOCKED_DESTINATION');
    expect(spy.calls).toEqual([]);
  });

  it('blocks dangerous ports before any DNS lookup', async () => {
    const spy = spyResolver({ 'example.com': ['93.184.216.34'] });
    for (const port of [22, 25, 3306, 5432, 6379]) {
      const result = await fetchWith(strict(spy.resolve), `http://example.com:${port}/`);
      expect(!result.ok && result.error.code).toBe('BLOCKED_DESTINATION');
    }
    expect(spy.calls).toEqual([]);
  });

  it('refuses non-HTTP schemes and URLs that carry credentials', async () => {
    const spy = spyResolver({});
    for (const [url, code] of [
      ['file:///etc/passwd', 'UNSUPPORTED_SCHEME'],
      ['gopher://example.com/', 'UNSUPPORTED_SCHEME'],
      ['ftp://example.com/', 'UNSUPPORTED_SCHEME'],
      ['https://user:pass@example.com/', 'INVALID_URL'],
      ['not a url', 'INVALID_URL'],
    ] as const) {
      const result = await fetchWith(strict(spy.resolve), url);
      expect(!result.ok && result.error.code, url).toBe(code);
    }
    expect(spy.calls).toEqual([]);
  });
});

describe('SSRF: destination ports', () => {
  it('refuses any port that is not on the allow list, before any DNS lookup', async () => {
    const spy = spyResolver({ 'example.com': ['93.184.216.34'] });
    for (const port of [81, 3000, 9000, 8081, 65535, 22, 6379]) {
      const result = await fetchWith(strict(spy.resolve), `http://example.com:${port}/`);
      expect(!result.ok && result.error.code, String(port)).toBe('BLOCKED_DESTINATION');
    }
    expect(spy.calls).toEqual([]);
  });

  it('never allows the always-blocked ports, even if an operator lists them', async () => {
    const spy = spyResolver({ 'example.com': ['93.184.216.34'] });
    const client = strict(spy.resolve, [22, 25, 3306, 5432, 6379, 3389, 445, 27017]);
    for (const port of [22, 25, 3306, 5432, 6379, 3389, 445, 27017]) {
      const result = await fetchWith(client, `http://example.com:${port}/`);
      expect(!result.ok && result.error.code, String(port)).toBe('BLOCKED_DESTINATION');
    }
    expect(spy.calls).toEqual([]);
  });

  it('allows the scheme default ports and the configured extra ports to reach DNS', async () => {
    const spy = spyResolver({ 'example.com': ['10.0.0.1'] }); // forbidden answer: we only watch the lookup
    const client = strict(spy.resolve, [3000]);
    for (const url of [
      'http://example.com/',
      'https://example.com/',
      'http://example.com:8080/',
      'https://example.com:8443/',
      'http://example.com:3000/',
    ]) {
      await fetchWith(client, url);
    }
    expect(spy.calls).toHaveLength(5); // every one passed the port check and went on to DNS
  });
});

describe('SSRF: host names that resolve to forbidden addresses', () => {
  it.each([
    ['loopback', ['127.0.0.1']],
    ['private 10/8', ['10.0.0.7']],
    ['private 192.168/16', ['192.168.1.20']],
    ['link-local metadata', ['169.254.169.254']],
    ['carrier-grade NAT', ['100.64.0.9']],
    ['IPv6 loopback', ['::1']],
    ['IPv6 unique local', ['fd12:3456::1']],
    ['IPv6 link-local', ['fe80::1']],
    ['IPv4-mapped loopback', ['::ffff:127.0.0.1']],
    ['unspecified', ['0.0.0.0']],
  ])('blocks a name that resolves to %s', async (_label, answers) => {
    const target = await serve((_req, res) => res.end('PRIVATE'));
    const spy = spyResolver({ 'evil.example.com': answers });
    const result = await fetchWith(
      strict(spy.resolve, [target.port]),
      `http://evil.example.com:${target.port}/`,
    );

    expect(!result.ok && result.error.code).toBe('BLOCKED_DESTINATION');
    expect(target.requestCount()).toBe(0);
  });

  it('blocks the whole host when even one answer is forbidden', async () => {
    const target = await serve((_req, res) => res.end('PRIVATE'));
    const spy = spyResolver({ 'mixed.example.com': ['93.184.216.34', '127.0.0.1'] });
    const result = await fetchWith(
      strict(spy.resolve, [target.port]),
      `http://mixed.example.com:${target.port}/`,
    );
    expect(!result.ok && result.error.code).toBe('BLOCKED_DESTINATION');
    expect(target.requestCount()).toBe(0);
  });

  it('does not reveal the resolved address in the error', async () => {
    const spy = spyResolver({ 'evil.example.com': ['10.99.88.77'] });
    const result = await fetchWith(strict(spy.resolve), 'http://evil.example.com:8080/');
    expect(!result.ok && JSON.stringify(result.error)).not.toMatch(/10\.99\.88\.77/);
  });
});

describe('DNS rebinding', () => {
  it('uses one DNS answer per connection: the answer that was checked is the one connected to', async () => {
    const target = await serve((_req, res) => res.end('reached'));
    // First answer is allowed (loopback is allowed by the test policy), the second is forbidden.
    let call = 0;
    const calls: string[] = [];
    const rebinding: ResolveFn = async (hostname) => {
      calls.push(hostname);
      call += 1;
      return [{ address: call === 1 ? '127.0.0.1' : '10.0.0.1', family: 4 }];
    };
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: rebinding });
    const result = await client.execute(
      { method: 'GET', url: `http://rebind.example.test:${target.port}/`, headers: {}, body: null },
      TEST_LIMITS,
    );

    expect(result.ok && result.response.body.toString()).toBe('reached');
    expect(calls).toEqual(['rebind.example.test']); // exactly one lookup: no gap to exploit
  });

  it('checks again on every redirect hop, so a changed answer is caught between hops', async () => {
    let calls = 0;
    const rebinding: ResolveFn = async () => {
      calls += 1;
      return [{ address: calls === 1 ? '127.0.0.1' : '10.0.0.1', family: 4 }];
    };
    const target = await serve((_req, res) => {
      res.writeHead(302, { Location: `http://rebind.example.test:${target.port}/second` });
      res.end();
    });
    const client = createSafeHttpClient({ policy: TEST_POLICY, resolve: rebinding });
    const result = await client.execute(
      {
        method: 'GET',
        url: `http://rebind.example.test:${target.port}/first`,
        headers: {},
        body: null,
      },
      TEST_LIMITS,
    );

    expect(!result.ok && result.error.code).toBe('REDIRECT_BLOCKED');
    expect(calls).toBe(2);
    expect(target.requestCount()).toBe(1); // the second hop never connected
  });
});

describe('the client cannot be pointed at another route', () => {
  it('ignores proxy settings in the environment', async () => {
    const target = await serve((_req, res) => res.end('direct'));
    const previous = {
      http: process.env['HTTP_PROXY'],
      https: process.env['HTTPS_PROXY'],
      use: process.env['NODE_USE_ENV_PROXY'],
    };
    process.env['HTTP_PROXY'] = 'http://127.0.0.1:9';
    process.env['HTTPS_PROXY'] = 'http://127.0.0.1:9';
    process.env['NODE_USE_ENV_PROXY'] = '1';
    try {
      const client = createSafeHttpClient({ policy: TEST_POLICY });
      const result = await client.execute(
        { method: 'GET', url: `http://127.0.0.1:${target.port}/`, headers: {}, body: null },
        TEST_LIMITS,
      );
      expect(result.ok && result.response.body.toString()).toBe('direct');
    } finally {
      for (const [key, value] of [
        ['HTTP_PROXY', previous.http],
        ['HTTPS_PROXY', previous.https],
        ['NODE_USE_ENV_PROXY', previous.use],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
