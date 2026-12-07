import type { ChallengePurpose } from '../../generated/prisma/client.js';
import { prisma, TRANSACTION_OPTIONS, type Db } from '../../infrastructure/database/prisma.js';
import { lockUserRow } from './account.repository.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function findTwoStepAccount(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      emailVerifiedAt: true,
      passwordHash: true,
      twoFactorEnabledAt: true,
    },
  });
}

/**
 * Starts a new code. Older unfinished ones of the same kind stop working. Returns false when the
 * account has started `perHour` in the last hour.
 */
export function createChallenge(args: {
  userId: string;
  purpose: ChallengePurpose;
  tokenHash: string;
  codeHash: string;
  expiresAt: Date;
  now: Date;
  perHour: number;
}): Promise<boolean> {
  const { userId, purpose, now } = args;
  return prisma.$transaction(async (tx) => {
    await lockUserRow(tx, userId);
    const recent = await tx.signInChallenge.count({
      where: { userId, purpose, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } },
    });
    if (recent >= args.perHour) return false;
    await tx.signInChallenge.deleteMany({
      where: { userId, createdAt: { lt: new Date(now.getTime() - DAY_MS) } },
    });
    await tx.signInChallenge.updateMany({
      where: { userId, purpose, usedAt: null },
      data: { usedAt: now },
    });
    await tx.signInChallenge.create({
      data: {
        userId,
        purpose,
        tokenHash: args.tokenHash,
        codeHash: args.codeHash,
        expiresAt: args.expiresAt,
      },
    });
    return true;
  }, TRANSACTION_OPTIONS);
}

const open = (tokenHash: string, purpose: ChallengePurpose, now: Date) => ({
  tokenHash,
  purpose,
  usedAt: null,
  expiresAt: { gt: now },
});

/**
 * Counts one try BEFORE the code is looked at, in a single conditional write, so many guesses
 * sent at once can never exceed the limit. Returns the challenge, or null when there is no try
 * left (unknown, used, expired, or too many tries).
 */
export async function takeAttempt(
  tokenHash: string,
  purpose: ChallengePurpose,
  now: Date,
  maxAttempts: number,
): Promise<{ userId: string; codeHash: string } | null> {
  const taken = await prisma.signInChallenge.updateMany({
    where: { ...open(tokenHash, purpose, now), attempts: { lt: maxAttempts } },
    data: { attempts: { increment: 1 } },
  });
  if (taken.count !== 1) return null;
  return prisma.signInChallenge.findUnique({
    where: { tokenHash },
    select: { userId: true, codeHash: true },
  });
}

/** Marks the challenge finished. Of two simultaneous successes only one gets true. */
export async function finishChallenge(db: Db, tokenHash: string, now: Date): Promise<boolean> {
  const done = await db.signInChallenge.updateMany({
    where: { tokenHash, usedAt: null },
    data: { usedAt: now },
  });
  return done.count === 1;
}

/** Puts a new code on a waiting challenge, up to `maxSends` messages in all. */
export async function renewCode(args: {
  tokenHash: string;
  codeHash: string;
  expiresAt: Date;
  now: Date;
  maxSends: number;
}): Promise<{ userId: string } | null> {
  const renewed = await prisma.signInChallenge.updateMany({
    where: { ...open(args.tokenHash, 'SIGN_IN', args.now), sends: { lt: args.maxSends } },
    data: { codeHash: args.codeHash, expiresAt: args.expiresAt, sends: { increment: 1 } },
  });
  if (renewed.count !== 1) return null;
  return prisma.signInChallenge.findUnique({
    where: { tokenHash: args.tokenHash },
    select: { userId: true },
  });
}

/** A backup code works once. */
export async function consumeRecoveryCode(userId: string, codeHash: string, now: Date) {
  const used = await prisma.recoveryCode.updateMany({
    where: { userId, codeHash, usedAt: null },
    data: { usedAt: now },
  });
  return used.count === 1;
}

export function countRecoveryCodes(userId: string) {
  return prisma.recoveryCode.count({ where: { userId, usedAt: null } });
}

async function replaceRecoveryCodes(db: Db, userId: string, codeHashes: string[]) {
  await db.recoveryCode.deleteMany({ where: { userId } });
  await db.recoveryCode.createMany({ data: codeHashes.map((codeHash) => ({ userId, codeHash })) });
}

/** Turns it on together with the first backup codes, and ends the account's other sessions. */
export function enableTwoStep(args: {
  userId: string;
  keepSessionId: string;
  tokenHash: string;
  recoveryHashes: string[];
  now: Date;
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockUserRow(tx, args.userId);
    if (!(await finishChallenge(tx, args.tokenHash, args.now))) return false;
    await tx.user.update({ where: { id: args.userId }, data: { twoFactorEnabledAt: args.now } });
    await replaceRecoveryCodes(tx, args.userId, args.recoveryHashes);
    await tx.session.deleteMany({
      where: { userId: args.userId, id: { not: args.keepSessionId } },
    });
    return true;
  }, TRANSACTION_OPTIONS);
}

export function disableTwoStep(userId: string): Promise<void> {
  return prisma.$transaction(async (tx) => {
    await lockUserRow(tx, userId);
    await tx.user.update({ where: { id: userId }, data: { twoFactorEnabledAt: null } });
    await tx.recoveryCode.deleteMany({ where: { userId } });
    await tx.signInChallenge.deleteMany({ where: { userId } });
  }, TRANSACTION_OPTIONS);
}

export function renewRecoveryCodes(userId: string, codeHashes: string[]): Promise<void> {
  return prisma.$transaction(async (tx) => {
    await lockUserRow(tx, userId);
    await replaceRecoveryCodes(tx, userId, codeHashes);
  }, TRANSACTION_OPTIONS);
}
