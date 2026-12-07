import type { AccountTokenPurpose } from '../../generated/prisma/client.js';
import { prisma, TRANSACTION_OPTIONS, type Db } from '../../infrastructure/database/prisma.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function findAccountByEmail(email: string) {
  return prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, emailVerifiedAt: true },
  });
}

export function findAccountById(id: string) {
  return prisma.user.findUnique({
    where: { id },
    select: { id: true, email: true, emailVerifiedAt: true, passwordHash: true },
  });
}

/** Holds the account's row until the transaction ends, so link requests cannot race each other. */
export async function lockUserRow(db: Db, userId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
}

/**
 * Stores a new link and retires the older ones of the same kind, so only the newest works.
 * Returns false when the account already asked `perHour` times in the last hour.
 */
export function replaceToken(args: {
  userId: string;
  purpose: AccountTokenPurpose;
  tokenHash: string;
  expiresAt: Date;
  now: Date;
  perHour: number;
}): Promise<boolean> {
  const { userId, purpose, now } = args;
  return prisma.$transaction(async (tx) => {
    await lockUserRow(tx, userId);
    const recent = await tx.accountToken.count({
      where: { userId, purpose, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } },
    });
    if (recent >= args.perHour) return false;
    await tx.accountToken.deleteMany({
      where: { userId, expiresAt: { lt: new Date(now.getTime() - DAY_MS) } },
    });
    await tx.accountToken.updateMany({
      where: { userId, purpose, usedAt: null },
      data: { usedAt: now },
    });
    await tx.accountToken.create({
      data: { userId, purpose, tokenHash: args.tokenHash, expiresAt: args.expiresAt },
    });
    return true;
  }, TRANSACTION_OPTIONS);
}

const usable = (tokenHash: string, purpose: AccountTokenPurpose, now: Date) => ({
  tokenHash,
  purpose,
  usedAt: null,
  expiresAt: { gt: now },
});

export function findUsableToken(tokenHash: string, purpose: AccountTokenPurpose, now: Date) {
  return prisma.accountToken.findFirst({
    where: usable(tokenHash, purpose, now),
    select: { userId: true },
  });
}

/**
 * Marks the link used, in one conditional write: of two simultaneous uses only one succeeds.
 * Returns whose link it was, or null when it is unknown, used, replaced or expired.
 */
export async function consumeToken(
  db: Db,
  tokenHash: string,
  purpose: AccountTokenPurpose,
  now: Date,
): Promise<string | null> {
  const used = await db.accountToken.updateMany({
    where: usable(tokenHash, purpose, now),
    data: { usedAt: now },
  });
  if (used.count !== 1) return null;
  const row = await db.accountToken.findUnique({ where: { tokenHash }, select: { userId: true } });
  return row?.userId ?? null;
}

export function confirmEmailWithToken(tokenHash: string, now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const userId = await consumeToken(tx, tokenHash, 'EMAIL_VERIFICATION', now);
    if (!userId) return false;
    await tx.user.updateMany({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: now },
    });
    return true;
  }, TRANSACTION_OPTIONS);
}

/**
 * Sets the new password and ends EVERY session of the account: whoever was signed in, including
 * someone who should not have been, has to sign in again. Using the link also proves the person
 * reads mail at the address, so it counts as confirmed.
 */
export function resetPasswordWithToken(
  tokenHash: string,
  passwordHash: string,
  now: Date,
): Promise<{ email: string } | null> {
  return prisma.$transaction(async (tx) => {
    const userId = await consumeToken(tx, tokenHash, 'PASSWORD_RESET', now);
    if (!userId) return null;
    const user = await tx.user.update({
      where: { id: userId },
      data: { passwordHash },
      select: { email: true },
    });
    await tx.user.updateMany({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: now },
    });
    await tx.accountToken.updateMany({
      where: { userId, purpose: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: now },
    });
    await tx.session.deleteMany({ where: { userId } });
    await tx.signInChallenge.deleteMany({ where: { userId } });
    return user;
  }, TRANSACTION_OPTIONS);
}

export function deleteUserRow(db: Db, userId: string) {
  // Sessions, links, memberships and history rows go with it (database cascades).
  return db.user.delete({ where: { id: userId }, select: { id: true } });
}
