import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

// Argon2id using Node's built-in implementation, so there is no native add-on to install.
// Parameters follow the OWASP minimum recommendation (19 MiB memory, 2 passes, 1 lane).
// They are stored inside each hash in the standard PHC string format, so they can be raised
// later without invalidating existing passwords.
const argon2Async = promisify(argon2);

const PARAMS = { memoryKiB: 19_456, passes: 2, parallelism: 1, saltBytes: 16, tagBytes: 32 };
// Upper bounds applied when reading a stored hash, so a corrupted value cannot force huge work.
const LIMITS = { memoryKiB: 262_144, passes: 10, parallelism: 16 };

const PHC_PATTERN =
  /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function derive(
  password: string,
  salt: Buffer,
  memoryKiB: number,
  passes: number,
  parallelism: number,
  tagBytes: number,
): Promise<Buffer> {
  return argon2Async('argon2id', {
    message: Buffer.from(password, 'utf8'),
    nonce: salt,
    parallelism,
    tagLength: tagBytes,
    memory: memoryKiB,
    passes,
  });
}

const b64 = (buffer: Buffer): string => buffer.toString('base64').replace(/=+$/, '');

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(PARAMS.saltBytes);
  const tag = await derive(
    password,
    salt,
    PARAMS.memoryKiB,
    PARAMS.passes,
    PARAMS.parallelism,
    PARAMS.tagBytes,
  );
  return `$argon2id$v=19$m=${PARAMS.memoryKiB},t=${PARAMS.passes},p=${PARAMS.parallelism}$${b64(salt)}$${b64(tag)}`;
}

/** Returns false (never throws) for a wrong password or a malformed hash. */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  const match = PHC_PATTERN.exec(passwordHash);
  if (!match) return false;

  const memoryKiB = Number(match[1]);
  const passes = Number(match[2]);
  const parallelism = Number(match[3]);
  if (
    memoryKiB > LIMITS.memoryKiB ||
    passes > LIMITS.passes ||
    parallelism > LIMITS.parallelism ||
    memoryKiB < 8 * parallelism ||
    passes < 1 ||
    parallelism < 1
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(match[4]!, 'base64');
    const expected = Buffer.from(match[5]!, 'base64');
    const actual = await derive(password, salt, memoryKiB, passes, parallelism, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Used to spend the same time when an email is unknown, so response timing does not reveal
// which emails are registered.
let dummyHash: Promise<string> | undefined;

export async function verifyAgainstDummyHash(password: string): Promise<void> {
  dummyHash ??= hashPassword('not-a-real-password-used-for-timing-only');
  await verifyPassword(await dummyHash, password);
}
