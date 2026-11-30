import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  redactHeaderObject,
  redactHeaders,
  redactUrl,
  urlForHistory,
} from './redaction.js';

describe('redactHeaders', () => {
  it('hides credential values and keeps everything else, including order and duplicates', () => {
    const result = redactHeaders([
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Authorization', value: 'Bearer SECRET-1' },
      { name: 'cookie', value: 'sid=SECRET-2' },
      { name: 'Set-Cookie', value: 'a=SECRET-3; HttpOnly' },
      { name: 'Set-Cookie', value: 'b=SECRET-4' },
      { name: 'X-API-KEY', value: 'SECRET-5' },
      { name: 'WWW-Authenticate', value: 'Bearer realm="x"' },
      { name: 'X-Trace', value: 'visible' },
    ]);
    expect(result.map((h) => h.value)).toEqual([
      'application/json',
      REDACTED,
      REDACTED,
      REDACTED,
      REDACTED,
      REDACTED,
      REDACTED,
      'visible',
    ]);
    expect(JSON.stringify(result)).not.toMatch(/SECRET/);
    expect(result.map((h) => h.name)).toContain('Set-Cookie');
  });

  it('does not change the input', () => {
    const input = [{ name: 'Authorization', value: 'Bearer x' }];
    redactHeaders(input);
    expect(input[0]?.value).toBe('Bearer x');
  });
});

describe('redactHeaderObject', () => {
  it('hides credential headers in a plain object, whatever the casing', () => {
    const result = redactHeaderObject({
      Authorization: 'Bearer SECRET',
      COOKIE: ['a=1', 'b=2'],
      'set-cookie': ['c=3'],
      Accept: 'text/plain',
    });
    expect(result).toEqual({
      Authorization: REDACTED,
      COOKIE: REDACTED,
      'set-cookie': REDACTED,
      Accept: 'text/plain',
    });
  });
});

describe('redactUrl', () => {
  it('removes credentials and the fragment and hides sensitive query values', () => {
    const result = redactUrl(
      'https://user:pass@api.example.com/v1/items?page=2&api_key=SECRET-A&token=SECRET-B&q=hello#section',
    );
    expect(result).toBe(
      'https://api.example.com/v1/items?page=2&api_key=[REDACTED]&token=[REDACTED]&q=hello',
    );
    expect(result).not.toMatch(/SECRET|user|pass|section/);
  });

  it('hides every repeated sensitive parameter and matches names case-insensitively', () => {
    const result = redactUrl('https://a.test/?Token=SECRET-1&token=SECRET-2&X=1');
    expect(result).not.toContain('SECRET');
    expect(result).toContain('X=1');
  });

  it('leaves a URL with nothing sensitive alone', () => {
    expect(redactUrl('https://a.test/path?x=1&y=2')).toBe('https://a.test/path?x=1&y=2');
  });

  it('replaces something that is not a URL rather than echoing it', () => {
    expect(redactUrl('not a url with a SECRET')).toBe(REDACTED);
  });
});

describe('urlForHistory', () => {
  it('keeps only origin and path', () => {
    expect(
      urlForHistory('https://user:pw@api.example.com:8443/v1/items?api_key=SECRET&x=1#frag'),
    ).toBe('https://api.example.com:8443/v1/items');
    expect(urlForHistory('http://example.com')).toBe('http://example.com/');
  });

  it('never keeps a query string or credentials, whatever the shape', () => {
    for (const raw of [
      'https://a.test/p?token=SECRET',
      'https://SECRET@a.test/p',
      'https://SECRET:SECRET@a.test/p?x=SECRET#SECRET',
      'https://a.test/p?%74oken=SECRET',
    ]) {
      expect(urlForHistory(raw)).not.toMatch(/SECRET|\?|#|@/);
    }
  });

  it('replaces unparseable input and opaque origins', () => {
    expect(urlForHistory('not a url')).toBe(REDACTED);
    expect(urlForHistory('')).toBe(REDACTED);
    expect(urlForHistory('data:text/plain,SECRET')).toBe(REDACTED);
  });

  it('caps the length', () => {
    expect(urlForHistory(`https://a.test/${'x'.repeat(5000)}`).length).toBeLessThanOrEqual(2000);
  });
});
