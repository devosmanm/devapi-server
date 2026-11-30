import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseKeyRing, type KeyRing } from '../../shared/crypto/key-ring.js';
import { createSecretsService, SecretError, type SecretEnvelope } from './secrets.js';

const newKey = () => randomBytes(32).toString('base64');

function serviceWith(versions: number[], current: number) {
  const keys = new Map(versions.map((v) => [v, randomBytes(32)]));
  const ring: KeyRing = { currentVersion: current, keys };
  return { service: createSecretsService(ring), ring };
}

function mustParse(input: Parameters<typeof parseKeyRing>[0]): KeyRing {
  const result = parseKeyRing(input);
  if (!result.ok) throw new Error(`unexpected problems: ${result.problems.join(' | ')}`);
  return result.ring;
}

describe('encryption and decryption', () => {
  const { service } = serviceWith([1], 1);

  it('round-trips text, including unicode and long values', () => {
    for (const text of [
      'Bearer abc.def.ghi',
      'sid=abc; theme=dark',
      'pässwörd-日本語-🔑',
      'x'.repeat(4096),
      '',
    ]) {
      const envelope = service.encrypt(text, 'request-header');
      expect(service.decrypt(envelope, 'request-header')).toBe(text);
    }
  });

  it('never contains the plaintext, and records the key version', () => {
    const envelope = service.encrypt('super-secret-token-value', 'request-header');
    expect(JSON.stringify(envelope)).not.toContain('super-secret-token-value');
    expect(Buffer.from(envelope.ct, 'base64').toString('utf8')).not.toContain('super-secret');
    expect(envelope).toMatchObject({ v: 1, kv: 1 });
    expect(Buffer.from(envelope.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(envelope.tag, 'base64')).toHaveLength(16);
  });

  it('uses a different random IV and ciphertext every time, even for the same value', () => {
    const envelopes = Array.from({ length: 200 }, () =>
      service.encrypt('same value', 'request-header'),
    );
    expect(new Set(envelopes.map((e) => e.iv)).size).toBe(200);
    expect(new Set(envelopes.map((e) => e.ct)).size).toBe(200);
  });
});

describe('tampering and misuse are detected', () => {
  const { service } = serviceWith([1], 1);
  const original = service.encrypt('Bearer abc123', 'request-header');
  const flip = (text: string) => (text[0] === 'A' ? 'B' : 'A') + text.slice(1);

  it.each([
    ['altered ciphertext', (e: SecretEnvelope) => ({ ...e, ct: flip(e.ct) })],
    ['altered tag', (e: SecretEnvelope) => ({ ...e, tag: flip(e.tag) })],
    ['altered IV', (e: SecretEnvelope) => ({ ...e, iv: flip(e.iv) })],
    ['truncated ciphertext', (e: SecretEnvelope) => ({ ...e, ct: e.ct.slice(0, -4) })],
  ])('rejects %s', (_label, change) => {
    expect(() => service.decrypt(change(original), 'request-header')).toThrowError(SecretError);
  });

  it('rejects a secret used for a different purpose than it was made for', () => {
    expect(() => service.decrypt(original, 'environment-variable')).toThrowError(SecretError);
  });

  it('rejects a secret encrypted with a different key', () => {
    const other = serviceWith([1], 1).service; // same version number, different key bytes
    expect(() => other.decrypt(original, 'request-header')).toThrowError(SecretError);
  });

  it('rejects malformed envelopes without leaking why', () => {
    for (const bad of [
      {},
      null,
      'text',
      { v: 2, kv: 1, iv: 'x', ct: 'y', tag: 'z' },
      { ...original, extra: 1 },
    ]) {
      try {
        service.decrypt(bad as unknown as SecretEnvelope, 'request-header');
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(SecretError);
        expect((error as SecretError).code).toBe('INVALID_ENVELOPE');
        expect((error as SecretError).message).toBe('A stored secret could not be read.');
      }
    }
  });

  it('says only that a secret could not be read, with a code and no data', () => {
    try {
      service.decrypt({ ...original, ct: flip(original.ct) }, 'request-header');
      expect.unreachable();
    } catch (error) {
      const text = JSON.stringify({
        message: (error as Error).message,
        code: (error as SecretError).code,
      });
      expect(text).not.toContain('abc123');
      expect((error as SecretError).code).toBe('DECRYPT_FAILED');
    }
  });
});

describe('key rotation', () => {
  it('still reads secrets made with an older key, and can move them to the current key', () => {
    const oldKey = randomBytes(32);
    const newKeyBytes = randomBytes(32);
    const before = createSecretsService({ currentVersion: 1, keys: new Map([[1, oldKey]]) });
    const envelope = before.encrypt('Bearer abc123', 'request-header');
    expect(envelope.kv).toBe(1);

    const after = createSecretsService({
      currentVersion: 2,
      keys: new Map([
        [1, oldKey],
        [2, newKeyBytes],
      ]),
    });
    expect(after.needsRotation(envelope)).toBe(true);
    expect(after.decrypt(envelope, 'request-header')).toBe('Bearer abc123');

    const rotated = after.rotate(envelope, 'request-header');
    expect(rotated.kv).toBe(2);
    expect(after.needsRotation(rotated)).toBe(false);
    expect(after.decrypt(rotated, 'request-header')).toBe('Bearer abc123');
    // A server that only has the new key reads the rotated secret, but not the old one.
    const onlyNew = createSecretsService({ currentVersion: 2, keys: new Map([[2, newKeyBytes]]) });
    expect(onlyNew.decrypt(rotated, 'request-header')).toBe('Bearer abc123');
    expect(() => onlyNew.decrypt(envelope, 'request-header')).toThrowError(
      expect.objectContaining({ code: 'UNKNOWN_KEY_VERSION' }),
    );
  });
});

describe('parseKeyRing: configuration is validated, and never echoed', () => {
  it('accepts a 32-byte base64 key, with optional older keys', () => {
    const ring = mustParse({ key: newKey(), version: 3, oldKeys: `1:${newKey()}, 2:${newKey()}` });
    expect(ring.currentVersion).toBe(3);
    expect([...ring.keys.keys()].sort()).toEqual([1, 2, 3]);
  });

  it.each([
    ['empty', ''],
    ['too short', Buffer.alloc(16).toString('base64')],
    ['too long', Buffer.alloc(48).toString('base64')],
    ['not base64', 'this is not base64 at all!!'],
    ['base64url characters', randomBytes(32).toString('base64url') + '-_'],
    ['padding stripped', randomBytes(32).toString('base64').replace(/=+$/, '')],
  ])('rejects a key that is %s', (_label, key) => {
    const result = parseKeyRing({ key, version: 1 });
    expect(result.ok).toBe(false);
  });

  it('rejects a bad version and bad or repeated old keys', () => {
    expect(parseKeyRing({ key: newKey(), version: 0 }).ok).toBe(false);
    expect(parseKeyRing({ key: newKey(), version: 1.5 }).ok).toBe(false);
    expect(parseKeyRing({ key: newKey(), version: 1, oldKeys: 'garbage' }).ok).toBe(false);
    expect(parseKeyRing({ key: newKey(), version: 1, oldKeys: `x:${newKey()}` }).ok).toBe(false);
    expect(parseKeyRing({ key: newKey(), version: 2, oldKeys: `2:${newKey()}` }).ok).toBe(false); // repeats current
    expect(
      parseKeyRing({ key: newKey(), version: 3, oldKeys: `1:${newKey()},1:${newKey()}` }).ok,
    ).toBe(false);
    expect(
      parseKeyRing({
        key: newKey(),
        version: 3,
        oldKeys: `1:${Buffer.alloc(8).toString('base64')}`,
      }).ok,
    ).toBe(false);
  });

  it('never includes key material in its problem descriptions', () => {
    const secretKey = randomBytes(32).toString('base64');
    const badOld = randomBytes(20).toString('base64');
    const result = parseKeyRing({
      key: secretKey.slice(0, 20),
      version: 1,
      oldKeys: `2:${badOld}`,
    });
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    expect(text).not.toContain(secretKey.slice(0, 20));
    expect(text).not.toContain(badOld);
  });

  it('refuses to build a service whose ring lacks the current key', () => {
    expect(() =>
      createSecretsService({ currentVersion: 2, keys: new Map([[1, randomBytes(32)]]) }),
    ).toThrow();
  });
});
