import { prisma } from '../../infrastructure/database/prisma.js';

const userSelect = { id: true, email: true, createdAt: true } as const;

type NewAccount = {
  email: string;
  passwordHash: string;
  workspaceName: string;
  sessionTokenHash: string;
  sessionExpiresAt: Date;
};

/** User, personal workspace, owner membership and first session are created together or not at all. */
export function createAccount(account: NewAccount) {
  return prisma.$transaction(async (tx) => {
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
  });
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
    select: { id: true, userId: true, expiresAt: true, lastSeenAt: true },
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
