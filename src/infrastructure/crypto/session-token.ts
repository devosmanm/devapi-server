import { createHash, randomBytes } from 'node:crypto';

/** 256 bits of randomness, URL-safe. This value goes only into the browser cookie. */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** The database stores only this hash, so a database leak does not yield usable sessions. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
