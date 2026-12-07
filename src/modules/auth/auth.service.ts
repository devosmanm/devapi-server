import { env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  hashPassword,
  verifyAgainstDummyHash,
  verifyPassword,
} from '../../infrastructure/crypto/password.js';
import {
  generateSessionToken,
  hashSessionToken,
} from '../../infrastructure/crypto/session-token.js';
import { AppError } from '../../shared/errors/app-error.js';
import { listWorkspacesForUser } from '../workspaces/index.js';
import type { ChangePasswordInput, LoginInput, RegisterInput } from './auth.schema.js';
import {
  createAccount,
  createSession,
  deleteExpiredSessionsForUser,
  deleteSessionById,
  deleteSessionByTokenHash,
  findSessionByTokenHash,
  findUserById,
  findUserWithPasswordByEmail,
  findUserWithPasswordById,
  replacePasswordKeepingSession,
  touchSession,
} from './auth.repository.js';
import type { IssuedSession, SessionIdentity, UserDto } from './auth.types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
// "Last seen" is refreshed at most this often, so a busy session does not write on every request.
const TOUCH_INTERVAL_MS = MINUTE_MS;

const idleLimitMs = () => env.SESSION_IDLE_MINUTES * MINUTE_MS;

function newSession(now: Date) {
  const token = generateSessionToken();
  return {
    token,
    tokenHash: hashSessionToken(token),
    expiresAt: new Date(now.getTime() + env.SESSION_TTL_DAYS * DAY_MS),
  };
}

function toUserDto(user: {
  id: string;
  email: string;
  emailVerifiedAt: Date | null;
  twoFactorEnabledAt: Date | null;
  createdAt: Date;
}): UserDto {
  return {
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerifiedAt !== null,
    twoFactorEnabled: user.twoFactorEnabledAt !== null,
    createdAt: user.createdAt.toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * `previousToken` is the session cookie the browser sent with this request, if any. Signing in
 * or registering ends that old session (session rotation), so a session identifier planted
 * before login can never be used afterwards.
 */
export async function registerUser(
  input: RegisterInput,
  previousToken?: string,
): Promise<{ user: UserDto; session: IssuedSession }> {
  const now = new Date();
  const session = newSession(now);
  const passwordHash = await hashPassword(input.password);

  try {
    const user = await createAccount({
      email: input.email,
      passwordHash,
      workspaceName: 'Personal workspace',
      sessionTokenHash: session.tokenHash,
      sessionExpiresAt: session.expiresAt,
    });
    if (previousToken) await logoutSession(previousToken);
    return {
      user: toUserDto(user),
      session: { token: session.token, expiresAt: session.expiresAt },
    };
  } catch (error) {
    // The unique index on email is the real guard; this turns a race into a clean 409.
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'CONFLICT', 'An account with this email already exists.');
    }
    throw error;
  }
}

/** The first step of signing in. No session is made here. */
export async function checkCredentials(input: LoginInput) {
  const found = await findUserWithPasswordByEmail(input.email);

  // Same error, and similar timing, for "no such email" and "wrong password".
  if (!found) {
    await verifyAgainstDummyHash(input.password);
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid email or password.');
  }
  if (!(await verifyPassword(found.passwordHash, input.password))) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid email or password.');
  }
  return { id: found.id, email: found.email, twoStep: found.twoFactorEnabledAt !== null };
}

/** Called once every required step has passed. */
export async function startSession(
  userId: string,
  previousToken?: string,
): Promise<{ user: UserDto; session: IssuedSession }> {
  const user = await findUserById(userId);
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');

  const now = new Date();
  const session = newSession(now);
  await deleteExpiredSessionsForUser(userId, now, new Date(now.getTime() - idleLimitMs()));
  await createSession({ userId, tokenHash: session.tokenHash, expiresAt: session.expiresAt });
  if (previousToken) await logoutSession(previousToken);

  return {
    user: toUserDto(user),
    session: { token: session.token, expiresAt: session.expiresAt },
  };
}

/**
 * Changes the password of the signed-in user. The current password must be right (a stolen session
 * alone cannot take the account over). Every OTHER session of the user is ended, so a session
 * somewhere else does not survive the change; the one used here stays.
 */
export async function changePassword(
  userId: string,
  keepSessionId: string,
  input: ChangePasswordInput,
): Promise<void> {
  const user = await findUserWithPasswordById(userId);
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
    // Not a 401: the person is signed in, they just typed the wrong password.
    throw new AppError(400, 'VALIDATION_ERROR', 'The current password is not correct.', [
      { field: 'currentPassword', message: 'The current password is not correct.' },
    ]);
  }
  await replacePasswordKeepingSession(userId, await hashPassword(input.newPassword), keepSessionId);
}

export async function logoutSession(token: string): Promise<void> {
  await deleteSessionByTokenHash(hashSessionToken(token));
}

/**
 * Returns the identity for a live session token; otherwise null. A session is dead when it passed
 * its absolute expiry (7 days) OR has been idle too long (30 minutes). Dead sessions are deleted.
 */
export async function authenticateSessionToken(token: string): Promise<SessionIdentity | null> {
  const session = await findSessionByTokenHash(hashSessionToken(token));
  if (!session) return null;

  const now = Date.now();
  const expired = session.expiresAt.getTime() <= now;
  const idle = now - session.lastSeenAt.getTime() > idleLimitMs();
  if (expired || idle) {
    await deleteSessionById(session.id);
    return null;
  }

  if (now - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
    await touchSession(session.id, new Date(now));
  }
  return {
    userId: session.userId,
    sessionId: session.id,
    emailVerified: session.user.emailVerifiedAt !== null,
  };
}

export async function getCurrentUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  const workspaces = await listWorkspacesForUser(userId);
  return { user: toUserDto(user), workspaces };
}
