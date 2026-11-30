import { describe, expect, it } from 'vitest';
import { redactResponseHeaders, redactSetCookie } from './response-headers.js';

const SECRET = 'TOPSECRET-VALUE-123';

describe('redactSetCookie', () => {
  it('keeps the cookie name and attributes and hides only the value', () => {
    expect(redactSetCookie(`session=${SECRET}; Path=/; HttpOnly; SameSite=Lax`)).toBe(
      'session=[REDACTED]; Path=/; HttpOnly; SameSite=Lax',
    );
  });

  it('handles a value that itself contains "=" and a date with a comma', () => {
    const out = redactSetCookie(`t=${SECRET}==; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Secure`);
    expect(out).toBe('t=[REDACTED]; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Secure');
    expect(out).not.toContain(SECRET);
  });

  it('handles an empty value, a bare cookie and spaces around the name', () => {
    expect(redactSetCookie('a=')).toBe('a=[REDACTED]');
    expect(redactSetCookie(`a=${SECRET}`)).toBe('a=[REDACTED]');
    expect(redactSetCookie(`  spaced  =${SECRET}; Path=/`)).toBe('spaced=[REDACTED]; Path=/');
  });

  it('replaces everything when it is not name=value, so nothing can slip through', () => {
    for (const odd of [SECRET, `=${SECRET}`, '', `;${SECRET}`, `  =${SECRET}`]) {
      const out = redactSetCookie(odd);
      expect(out).toBe('[REDACTED]');
      expect(out).not.toContain(SECRET);
    }
  });
});

describe('redactResponseHeaders', () => {
  it('redacts every sensitive response header whatever the capitalisation', () => {
    const names = [
      'Set-Cookie',
      'SET-COOKIE',
      'set-cookie2',
      'Authorization',
      'WWW-Authenticate',
      'Proxy-Authenticate',
      'Proxy-Authorization',
      'Cookie',
      'X-API-Key',
      'x-auth-token',
      'X-Access-Token',
      '  set-cookie  ',
    ];
    const out = redactResponseHeaders(names.map((name) => ({ name, value: `a=${SECRET}` })));
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(out.map((header) => header.name)).toEqual(names);
  });

  it('hides the whole value of non-cookie credential headers', () => {
    const out = redactResponseHeaders([
      { name: 'Authorization', value: `Bearer ${SECRET}` },
      { name: 'WWW-Authenticate', value: `Basic realm="${SECRET}"` },
    ]);
    expect(out.map((header) => header.value)).toEqual(['[REDACTED]', '[REDACTED]']);
  });

  it('keeps names, order and repeated headers, and leaves other headers alone', () => {
    const input = [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Set-Cookie', value: `a=${SECRET}; Path=/` },
      { name: 'X-Request-Id', value: 'req-1' },
      { name: 'Set-Cookie', value: `b=${SECRET}; Secure` },
      { name: 'Cache-Control', value: 'no-store' },
    ];
    expect(redactResponseHeaders(input)).toEqual([
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Set-Cookie', value: 'a=[REDACTED]; Path=/' },
      { name: 'X-Request-Id', value: 'req-1' },
      { name: 'Set-Cookie', value: 'b=[REDACTED]; Secure' },
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it('does not change the list it was given', () => {
    const input = [{ name: 'Set-Cookie', value: `a=${SECRET}` }];
    redactResponseHeaders(input);
    expect(input[0]?.value).toBe(`a=${SECRET}`);
  });

  it('does not let a similar-looking header name through by accident', () => {
    // Not credential headers: these must stay readable.
    const out = redactResponseHeaders([
      { name: 'Set-Cookie-Policy', value: 'visible' },
      { name: 'X-Authorization-Hint', value: 'visible' },
    ]);
    expect(out.map((header) => header.value)).toEqual(['visible', 'visible']);
  });
});
