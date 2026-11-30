import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { KeyRing } from '../../shared/crypto/key-ring.js';

// A reusable service for storing small secrets (header values now, environment variables later).
// AES-256-GCM: encryption plus a built-in integrity check, so tampering is detected, not just hidden.
//
// Keys live in configuration, never in the database. What is stored per secret is an "envelope":
// the key version, a random IV, the ciphertext and the authentication tag.

/** What a secret is for. It is authenticated with the ciphertext, so a value encrypted for one
 *  purpose cannot be moved into another place and decrypted there. */
export type SecretPurpose = 'request-header' | 'request-auth' | 'environment-variable';

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12; // the size GCM is designed for
const TAG_BYTES = 16;

export const secretEnvelopeSchema = z.strictObject({
  v: z.literal(ENVELOPE_VERSION),
  /** Which key encrypted this, so old secrets stay readable after a key rotation. */
  kv: z.number().int().min(1),
  iv: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
  ct: z
    .string()
    .max(40_000)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  tag: z.string().regex(/^[A-Za-z0-9+/]{22}==$/),
});
export type SecretEnvelope = z.infer<typeof secretEnvelopeSchema>;

export type SecretErrorCode = 'INVALID_ENVELOPE' | 'UNKNOWN_KEY_VERSION' | 'DECRYPT_FAILED';

/** A failure to read a secret. Deliberately says nothing about why, or about the data. */
export class SecretError extends Error {
  constructor(public readonly code: SecretErrorCode) {
    super('A stored secret could not be read.');
    this.name = 'SecretError';
  }
}

export type SecretsService = {
  readonly currentVersion: number;
  encrypt: (plaintext: string, purpose: SecretPurpose) => SecretEnvelope;
  /** Returns the plaintext. Call it only at the moment the value is needed, and do not log it. */
  decrypt: (envelope: SecretEnvelope, purpose: SecretPurpose) => string;
  /** True when the secret was encrypted with an older key than the current one. */
  needsRotation: (envelope: SecretEnvelope) => boolean;
  /** Re-encrypts with the current key. */
  rotate: (envelope: SecretEnvelope, purpose: SecretPurpose) => SecretEnvelope;
};

const aadFor = (purpose: SecretPurpose) =>
  Buffer.from(`devapi:secret:v${ENVELOPE_VERSION}:${purpose}`);

export function createSecretsService(ring: KeyRing): SecretsService {
  const currentKey = ring.keys.get(ring.currentVersion);
  if (!currentKey) throw new Error('The key ring does not contain the current key version.');

  function encrypt(plaintext: string, purpose: SecretPurpose): SecretEnvelope {
    // A fresh random IV for every encryption. Reusing an IV with the same key would break GCM.
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', currentKey as Buffer, iv, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(aadFor(purpose));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      v: ENVELOPE_VERSION,
      kv: ring.currentVersion,
      iv: iv.toString('base64'),
      ct: ciphertext.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };
  }

  function decrypt(envelope: SecretEnvelope, purpose: SecretPurpose): string {
    const parsed = secretEnvelopeSchema.safeParse(envelope);
    if (!parsed.success) throw new SecretError('INVALID_ENVELOPE');
    const { kv, iv, ct, tag } = parsed.data;

    const key = ring.keys.get(kv);
    if (!key) throw new SecretError('UNKNOWN_KEY_VERSION');

    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(aadFor(purpose));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString(
        'utf8',
      );
    } catch {
      // Wrong key, altered data and wrong purpose all land here, with no detail.
      throw new SecretError('DECRYPT_FAILED');
    }
  }

  return {
    currentVersion: ring.currentVersion,
    encrypt,
    decrypt,
    needsRotation: (envelope) => envelope.kv !== ring.currentVersion,
    rotate: (envelope, purpose) => encrypt(decrypt(envelope, purpose), purpose),
  };
}
