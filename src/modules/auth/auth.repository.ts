import { prisma, TRANSACTION_OPTIONS, type Db } from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { mailboxOf, type Mailbox } from './mailbox.js';

const userSelect = {
  id: true,
  email: true,
  emailVerifiedAt: true,
  twoFactorEnabledAt: true,
  createdAt: true,
} as const;

type NewAccount = {
  email: string;
  passwordHash: string;
  workspaceName: string;
  sessionTokenHash: string;
  sessionExpiresAt: Date;
};

/** The accounts that already use this inbox. */
export function accountsInMailbox(db: Db, mailbox: Mailbox) {
  return db.$queryRaw<{ email: string; alias: boolean }[]>`
    SELECT "email", position('+' in split_part("email", '@', 1)) > 0 AS "alias"
    FROM "User"
    WHERE split_part("email", '@', 2) = ANY(${mailbox.domains})
      AND CASE WHEN ${mailbox.ignoreDots}
            THEN replace(split_part(split_part("email", '@', 1), '+', 1), '.', '')
            ELSE split_part(split_part("email", '@', 1), '+', 1)
          END = ${mailbox.base}`;
}

/** One account with the plain address and one with a "+" address per inbox. */
async function assertInboxHasRoom(db: Db, email: string): Promise<void> {
  const mailbox = mailboxOf(email);
  // Held until the transaction ends, so two sign-ups at the same moment cannot both get through.
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${mailbox.key}, 0))`;
  const existing = await accountsInMailbox(db, mailbox);
  // The very same address is left to the unique index, which says "already exists".
  if (existing.some((account) => account.email === email)) return;
  if (existing.some((account) => account.alias === mailbox.alias)) {
    throw new AppError(
      409,
      'CONFLICT',
      mailbox.alias
        ? 'This inbox already has an account with a + address. Sign in with that one instead.'
        : 'This inbox already has an account. Sign in instead.',
    );
  }
}

/** User, personal workspace, owner membership and first session are created together or not at all. */
export function createAccount(account: NewAccount) {
  return prisma.$transaction(async (tx) => {
    await assertInboxHasRoom(tx, account.email);
    const user = await tx.user.create({
      data: { email: account.email, passwordHash: account.passwordHash },
      select: userSelect,
    });
    await tx.workspace.create({
      data: {
        name: account.workspaceName,
        createdById: user.id,
        members: { create: { userId: user.id, role: 'OWNER' } },
      },
    });
    await tx.session.create({
      data: {
        userId: user.id,
        tokenHash: account.sessionTokenHash,
        expiresAt: account.sessionExpiresAt,
      },
    });
    return user;
  }, TRANSACTION_OPTIONS);
}

export function findUserWithPasswordByEmail(email: string) {
  return prisma.user.findUnique({
    where: { email },
    select: { ...userSelect, passwordHash: true },
  });
}

export function findUserWithPasswordById(id: string) {
  return prisma.user.findUnique({ where: { id }, select: { id: true, passwordHash: true } });
}

/** Saves the new password and ends every session of the user except the one making the change. */
export function replacePasswordKeepingSession(
  userId: string,
  passwordHash: string,
  keepSessionId: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { passwordHash } });
    await tx.signInChallenge.deleteMany({ where: { userId } });
    const ended = await tx.session.deleteMany({
      where: { userId, id: { not: keepSessionId } },
    });
    return ended.count;
  });
}

export function findUserById(id: string) {
  return prisma.user.findUnique({ where: { id }, select: userSelect });
}

export function createSession(data: { userId: string; tokenHash: string; expiresAt: Date }) {
  return prisma.session.create({ data, select: { id: true } });
}

export function findSessionByTokenHash(tokenHash: string) {
  return prisma.session.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      userId: true,
      expiresAt: true,
      lastSeenAt: true,
      user: { select: { emailVerifiedAt: true } },
    },
  });
}

export function touchSession(id: string, now: Date) {
  return prisma.session.updateMany({ where: { id }, data: { lastSeenAt: now } });
}

export function deleteSessionByTokenHash(tokenHash: string) {
  return prisma.session.deleteMany({ where: { tokenHash } });
}

export function deleteSessionById(id: string) {
  return prisma.session.deleteMany({ where: { id } });
}

/** Removes a user's sessions that are past absolute expiry or idle since `idleCutoff`. */
export function deleteExpiredSessionsForUser(userId: string, now: Date, idleCutoff: Date) {
  return prisma.session.deleteMany({
    where: { userId, OR: [{ expiresAt: { lte: now } }, { lastSeenAt: { lt: idleCutoff } }] },
  });
}
