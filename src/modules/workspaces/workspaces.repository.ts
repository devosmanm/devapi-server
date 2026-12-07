import { prisma, type Db } from '../../infrastructure/database/prisma.js';

const memberWorkspaceSelect = {
  role: true,
  workspace: { select: { id: true, name: true, createdAt: true } },
} as const;

/** Every query here is scoped by userId, so a user can only ever see their own memberships. */
export function findMembershipsByUserId(userId: string) {
  return prisma.workspaceMember.findMany({
    where: { userId },
    select: memberWorkspaceSelect,
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
}

/** Renames the workspace. Only called after the caller was checked to be its owner. */
export function updateWorkspaceName(workspaceId: string, name: string) {
  return prisma.workspace.update({
    where: { id: workspaceId },
    data: { name },
    select: { id: true },
  });
}

/** How many people other than this one belong to the workspaces this person created. */
export function countOtherMembers(db: Db, userId: string) {
  return db.workspaceMember.count({
    where: { userId: { not: userId }, workspace: { createdById: userId } },
  });
}

/** Everything inside goes with each workspace (database cascades). */
export function deleteWorkspaceRowsCreatedBy(db: Db, userId: string) {
  return db.workspace.deleteMany({ where: { createdById: userId } });
}

/** Returns null when the workspace does not exist OR the user is not a member of it. */
export function findMembership(userId: string, workspaceId: string) {
  return prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: memberWorkspaceSelect,
  });
}
