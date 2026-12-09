import { describe, expect, it } from 'vitest';
import { DEFAULT_TRIAL_HOSTS, parseEmailList, parseHostList } from './allow-lists.js';

describe('parseHostList', () => {
  it('lowercases, trims and removes repeats', () => {
    expect(parseHostList('X', ' HTTPBIN.org, httpbin.org ,example.com,')).toEqual({
      ok: true,
      values: ['httpbin.org', 'example.com'],
    });
  });

  it('accepts the built-in default list', () => {
    expect(parseHostList('X', DEFAULT_TRIAL_HOSTS.join(','))).toMatchObject({ ok: true });
  });

  it('refuses addresses, schemes, ports, paths, wildcards and single words', () => {
    for (const bad of [
      '127.0.0.1',
      '10.0.0.5',
      'https://httpbin.org',
      'httpbin.org:443',
      'httpbin.org/get',
      '*.httpbin.org',
      'localhost',
      'user@httpbin.org',
      'bad host.com',
      '-bad.com',
    ]) {
      expect(parseHostList('X', bad).ok, bad).toBe(false);
    }
  });

  it('requires at least one host and at most 50', () => {
    expect(parseHostList('X', ' , ').ok).toBe(false);
    const many = Array.from({ length: 51 }, (_, i) => `site${i}.example.com`).join(',');
    expect(parseHostList('X', many).ok).toBe(false);
  });

  it('never repeats the text it was given', () => {
    const result = parseHostList('X', 'secret-value');
    expect(JSON.stringify(result)).not.toContain('secret-value');
  });
});

describe('parseEmailList', () => {
  it('lowercases and trims, and allows an empty list', () => {
    expect(parseEmailList('X', ' Me@Example.com , you@example.com')).toEqual({
      ok: true,
      values: ['me@example.com', 'you@example.com'],
    });
    expect(parseEmailList('X', '')).toEqual({ ok: true, values: [] });
  });

  it('refuses entries that are not addresses', () => {
    for (const bad of ['me', 'me@', '@example.com', 'me@example', 'me me@example.com']) {
      expect(parseEmailList('X', bad).ok, bad).toBe(false);
    }
  });
});
