import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password.js';
import { generateSessionToken, hashSessionToken } from './session-token.js';

describe('password hashing', () => {
  it('produces an Argon2id hash that verifies only the right password', async () => {
    const hash = await hashPassword('a-long-test-password');
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(hash, 'a-long-test-password')).toBe(true);
    expect(await verifyPassword(hash, 'a-long-test-passwore')).toBe(false);
  });

  it('uses a different salt every time', async () => {
    expect(await hashPassword('same-password-123')).not.toBe(
      await hashPassword('same-password-123'),
    );
  });

  it('returns false for a malformed stored hash instead of throwing', async () => {
    expect(await verifyPassword('not-a-hash', 'anything-at-all')).toBe(false);
  });

  it('refuses stored hashes with absurd cost parameters instead of burning memory', async () => {
    const hostile = '$argon2id$v=19$m=4194304,t=999,p=64$c29tZXNhbHQ$c29tZWhhc2g';
    expect(await verifyPassword(hostile, 'anything-at-all')).toBe(false);
  });

  it('rejects a hash whose tag was altered', async () => {
    const hash = await hashPassword('a-long-test-password');
    const tampered = hash.slice(0, -2) + (hash.endsWith('AA') ? 'BB' : 'AA');
    expect(await verifyPassword(tampered, 'a-long-test-password')).toBe(false);
  });
});

describe('session tokens', () => {
  it('generates unique, URL-safe tokens with 256 bits of entropy', () => {
    const tokens = new Set(Array.from({ length: 50 }, generateSessionToken));
    expect(tokens.size).toBe(50);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('hashes deterministically to a 64-character hex string', () => {
    const hash = hashSessionToken('example');
    expect(hash).toBe(hashSessionToken('example'));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('example');
  });
});
