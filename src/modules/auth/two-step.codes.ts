import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

// The codes themselves: how they are made, recognised and compared. No database, no email.

/** The six digits sent by email. */
export const newEmailCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

// No 0/O or 1/I/L, so a code copied by hand is not misread.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const RECOVERY_LENGTH = 10;
export const RECOVERY_CODE_COUNT = 8;

/** A backup code such as "7KQ2M-9HXTD" (about 49 bits of chance). */
export function newRecoveryCode(): string {
  let code = '';
  for (let i = 0; i < RECOVERY_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * The stored form of an emailed code. It is mixed with the challenge token, which the database
 * does not hold, so six digits cannot be recovered by trying them all against a stolen copy.
 */
export const emailCodeHash = (challengeToken: string, code: string) =>
  sha256(`${challengeToken}:${code}`);

/** Typed backup codes are matched whatever the spacing, dashes or letter case. */
export const recoveryCodeHash = (code: string) => sha256(code.toUpperCase().replace(/[\s-]/g, ''));

export type TypedCode = { kind: 'email'; code: string } | { kind: 'recovery'; code: string };

/** What the person typed: the emailed digits, a backup code, or neither. */
export function readTypedCode(input: string): TypedCode | null {
  const compact = input.replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{6}$/.test(compact)) return { kind: 'email', code: compact };
  if (compact.length === RECOVERY_LENGTH && [...compact].every((c) => ALPHABET.includes(c))) {
    return { kind: 'recovery', code: compact };
  }
  return null;
}

export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
