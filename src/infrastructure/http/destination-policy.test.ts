import { describe, expect, it } from 'vitest';
import {
  checkDestination,
  createStrictPolicy,
  sanitizeUrl,
  STRICT_POLICY,
} from './destination-policy.js';
import { TransportFailure, type TransportErrorCode } from './transport-errors.js';

function codeFor(raw: string): TransportErrorCode | null {
  try {
    checkDestination(raw, STRICT_POLICY);
    return null;
  } catch (error) {
    return error instanceof TransportFailure ? error.code : ('UNEXPECTED' as TransportErrorCode);
  }
}

describe('checkDestination: allowed', () => {
  it.each([
    'https://api.example.com/users?page=2',
    'http://example.org',
    'https://example.com:8443/x',
    'http://93.184.216.34/',
    'https://[2606:4700:4700::1111]/',
    'https://API.EXAMPLE.COM./path', // case and trailing dot
  ])('allows %s', (url) => {
    expect(codeFor(url)).toBeNull();
  });
});

describe('checkDestination: private and local destinations', () => {
  it.each([
    'http://127.0.0.1/',
    'http://127.0.0.1:3001/api/v1/health/live',
    'http://localhost/',
    'http://LOCALHOST:8080/',
    'http://localhost./', // trailing dot
    'http://app.localhost/',
    'http://10.0.0.5/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/',
    'http://168.63.129.16/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[fd00:ec2::254]/',
    'http://[fe80::1]/',
    'http://0.0.0.0/',
    'http://printer.local/',
    'http://db.internal/',
    'http://router.lan/',
  ])('blocks %s', (url) => {
    expect(codeFor(url)).toBe('BLOCKED_DESTINATION');
  });
});

describe('checkDestination: disguised IPv4 addresses', () => {
  // The URL parser rewrites these to dotted form, and the IP check then blocks them.
  it.each([
    'http://2130706433/', // 127.0.0.1 as one decimal number
    'http://0x7f000001/', // hex
    'http://0x7f.0.0.1/', // mixed hex
    'http://017700000001/', // octal
    'http://0177.0.0.1/', // octal octets
    'http://127.1/', // short form
    'http://127.0.1/',
    'http://0/', // 0.0.0.0
    'http://3232235777/', // 192.168.1.1
    'http://2852039166/', // 169.254.169.254
    'http://0xa9fea9fe/', // 169.254.169.254 in hex
    'http://①②⑦.0.0.1/', // fullwidth / circled digits (normalised by the parser or rejected)
  ])('blocks %s', (url) => {
    expect(codeFor(url)).not.toBeNull();
  });
});

describe('checkDestination: names that are not fully qualified', () => {
  it.each(['http://intranet/', 'http://metadata/', 'http://server01/'])('blocks %s', (url) => {
    expect(codeFor(url)).toBe('BLOCKED_DESTINATION');
  });
});

describe('checkDestination: schemes, credentials and malformed input', () => {
  it.each([
    ['ftp://example.com/file', 'UNSUPPORTED_SCHEME'],
    ['file:///etc/passwd', 'UNSUPPORTED_SCHEME'],
    ['gopher://example.com/', 'UNSUPPORTED_SCHEME'],
    ['javascript:alert(1)', 'UNSUPPORTED_SCHEME'],
    ['data:text/plain,hello', 'UNSUPPORTED_SCHEME'],
    ['ws://example.com/', 'UNSUPPORTED_SCHEME'],
    ['https://user:pass@example.com/', 'INVALID_URL'],
    ['https://user@example.com/', 'INVALID_URL'],
    ['', 'INVALID_URL'],
    ['not a url', 'INVALID_URL'],
    ['//example.com/path', 'INVALID_URL'],
    ['/relative/path', 'INVALID_URL'],
    ['http://', 'INVALID_URL'],
  ])('%j -> %s', (url, expected) => {
    expect(codeFor(url)).toBe(expected);
  });
});

describe('checkDestination: ports (explicit allow list)', () => {
  it.each([80, 443, 8080, 8443])('allows the default port %i', (port) => {
    expect(codeFor(`https://example.com:${port}/`)).toBeNull();
  });
  it.each([81, 3000, 5000, 8000, 8081, 8888, 9000, 9090, 65535])(
    'refuses %i: not on the list',
    (port) => {
      expect(codeFor(`https://example.com:${port}/`)).toBe('BLOCKED_DESTINATION');
    },
  );
  it.each([22, 25, 53, 3306, 5432, 6379, 3389, 445, 27017, 11211])(
    'refuses %i: always blocked',
    (port) => {
      expect(codeFor(`https://example.com:${port}/`)).toBe('BLOCKED_DESTINATION');
    },
  );
  it('rejects port 0 and out-of-range ports', () => {
    expect(codeFor('http://example.com:0/')).not.toBeNull();
    expect(codeFor('http://example.com:65536/')).not.toBeNull();
  });
  it('uses 80 for http and 443 for https when no port is written', () => {
    expect(codeFor('http://example.com/')).toBeNull();
    expect(codeFor('https://example.com/')).toBeNull();
  });
  it('lets an operator add ports, but never the always-blocked ones', () => {
    const policy = createStrictPolicy({ allowedPorts: [443, 3000, 22, 6379] });
    expect(policy.isPortAllowed(443)).toBe(true);
    expect(policy.isPortAllowed(3000)).toBe(true);
    expect(policy.isPortAllowed(80)).toBe(false); // the list replaces the default, it does not extend it
    expect(policy.isPortAllowed(22)).toBe(false);
    expect(policy.isPortAllowed(6379)).toBe(false);
  });
});

describe('checkDestination: URL parsing tricks', () => {
  // The same parsed host is used for the check and for the connection, so every way of writing
  // an internal address has to come out as that address (and be refused), or fail to parse.
  it.each([
    ['fullwidth letters', 'http://ｌｏｃａｌｈｏｓｔ/'],
    ['fullwidth digits', 'http://１２７.０.０.１/'],
    ['ideographic full stop', 'http://127。0。0。1/'],
    ['uppercase scheme', 'HTTP://127.0.0.1/'],
    ['mixed-case scheme', 'hTtP://LOCALHOST/'],
    ['percent-encoded dot', 'http://localhost%2e/'],
    ['percent-encoded letters', 'http://%6c%6f%63%61%6c%68%6f%73%74/'],
    ['percent-encoded digits', 'http://%31%32%37.0.0.1/'],
    ['trailing dot on an IP', 'http://127.0.0.1./'],
    ['trailing dot on a decimal IP', 'http://2130706433./'],
    ['backslash before the real host', 'http://127.0.0.1\\@example.com/'],
    ['credentials that look like a host', 'http://127.0.0.1:80@example.com/'],
    ['extra slashes after the scheme', 'http:///127.0.0.1/'],
    ['tab inside the address', 'http://127.0.\t0.1/'],
    ['newline inside the address', 'http://127.0.0.\n1/'],
    ['carriage return inside the host', 'http://local\rhost/'],
    ['NUL after the address', 'http://127.0.0.1%00.example.com/'],
    ['IPv6 zone id', 'http://[fe80::1%25eth0]/'],
    ['IPv6 with embedded loopback', 'http://[::ffff:127.0.0.1]/'],
    ['IPv6 loopback with port', 'http://[::1]:80/'],
    ['bracketed IPv4', 'http://[127.0.0.1]/'],
  ])('refuses %s', (_label, url) => {
    expect(codeFor(url), url).not.toBeNull();
  });

  it('uses the host the URL parser found, not whatever text appears before an @ or #', () => {
    // Everything after the backslash or hash belongs to the path or fragment, not to the host.
    const a = checkDestination('http://example.com\\@127.0.0.1/', STRICT_POLICY);
    expect(a.hostname).toBe('example.com');
    const b = checkDestination('http://example.com#@127.0.0.1/', STRICT_POLICY);
    expect(b.hostname).toBe('example.com');
    const c = checkDestination('http://example.com/@127.0.0.1/', STRICT_POLICY);
    expect(c.hostname).toBe('example.com');
  });

  it('copes with absurd input without hanging or crashing', () => {
    for (const url of [
      `http://${'a'.repeat(5000)}.com/`,
      `http://${'a.'.repeat(300)}com/`,
      'http://' + '1'.repeat(400) + '/',
    ]) {
      const started = Date.now();
      codeFor(url); // either a clean refusal or acceptance; the point is that it returns
      expect(Date.now() - started).toBeLessThan(500);
    }
  });
});

describe('sanitizeUrl', () => {
  it('keeps only origin and path, dropping the query string and fragment', () => {
    const url = new URL('https://api.example.com:8443/v1/users?api_key=SECRET&page=2#frag');
    expect(sanitizeUrl(url)).toBe('https://api.example.com:8443/v1/users');
  });
});
