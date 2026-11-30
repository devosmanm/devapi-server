// Parsing and validating the encryption keys from configuration. Pure: no environment access,
// so the configuration module can use it to reject a bad setup at startup.
//
// Nothing here ever includes key material in an error message or a problem description.

export type KeyRing = {
  /** The key new secrets are encrypted with. */
  currentVersion: number;
  /** Every key that may still be needed to read existing secrets, current included. */
  keys: ReadonlyMap<number, Buffer>;
};

export type KeyRingInput = {
  /** Base64 text that decodes to exactly 32 bytes. */
  key: string;
  version: number;
  /** Older keys kept so existing secrets stay readable after a rotation: "1:base64,2:base64". */
  oldKeys?: string | undefined;
};

export type KeyRingResult = { ok: true; ring: KeyRing } | { ok: false; problems: string[] };

const KEY_BYTES = 32; // AES-256
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeKey(text: string): Buffer | null {
  const trimmed = text.trim();
  if (!BASE64.test(trimmed)) return null;
  const bytes = Buffer.from(trimmed, 'base64');
  // Re-encoding must give the same text, so truncated or padded input cannot slip through.
  if (bytes.length !== KEY_BYTES || bytes.toString('base64') !== trimmed) return null;
  return bytes;
}

export function parseKeyRing(input: KeyRingInput): KeyRingResult {
  const problems: string[] = [];
  const keys = new Map<number, Buffer>();

  if (!Number.isInteger(input.version) || input.version < 1) {
    problems.push('ENCRYPTION_KEY_VERSION must be a whole number of 1 or more.');
  }

  const current = decodeKey(input.key);
  if (!current) {
    problems.push('ENCRYPTION_KEY must be base64 text that decodes to exactly 32 bytes.');
  } else {
    keys.set(input.version, current);
  }

  const oldKeys = (input.oldKeys ?? '').trim();
  if (oldKeys !== '') {
    for (const entry of oldKeys.split(',')) {
      const separator = entry.indexOf(':');
      const version = Number(entry.slice(0, separator).trim());
      const key = separator === -1 ? null : decodeKey(entry.slice(separator + 1));
      if (separator === -1 || !Number.isInteger(version) || version < 1 || !key) {
        problems.push(
          'ENCRYPTION_OLD_KEYS must look like "1:base64key,2:base64key", each key 32 bytes.',
        );
        continue;
      }
      if (keys.has(version)) {
        problems.push(`ENCRYPTION_OLD_KEYS repeats key version ${version}.`);
        continue;
      }
      keys.set(version, key);
    }
  }

  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, ring: { currentVersion: input.version, keys } };
}
