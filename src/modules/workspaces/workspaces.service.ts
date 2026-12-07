import type { Db } from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  countOtherMembers,
  deleteWorkspaceRowsCreatedBy,
  findMembership,
  findMembershipsByUserId,
  updateWorkspaceName,
} from './workspaces.repository.js';
import type { WorkspaceDto } from './workspaces.types.js';

type MembershipRecord = NonNullable<Awaited<ReturnType<typeof findMembership>>>;

function toWorkspaceDto(membership: MembershipRecord): WorkspaceDto {
  return {
    id: membership.workspace.id,
    name: membership.workspace.name,
    role: membership.role,
    createdAt: membership.workspace.createdAt.toISOString(),
  };
}

export async function listWorkspacesForUser(userId: string): Promise<WorkspaceDto[]> {
  const memberships = await findMembershipsByUserId(userId);
  return memberships.map(toWorkspaceDto);
}

/**
 * The single authorization check every workspace-owned feature must call.
 * A missing workspace and a workspace the user does not belong to produce the same 404,
 * so an attacker cannot learn which workspace IDs exist.
 */
export async function requireWorkspaceMember(
  userId: string,
  workspaceId: string,
): Promise<WorkspaceDto> {
  const membership = await findMembership(userId, workspaceId);
  if (!membership) {
    throw new AppError(404, 'NOT_FOUND', 'Workspace not found.');
  }
  return toWorkspaceDto(membership);
}

/**
 * Renames a workspace. The caller must be its owner; a user who is not a member gets the same 404
 * as for a workspace that does not exist.
 */
export async function renameWorkspace(
  userId: string,
  workspaceId: string,
  name: string,
): Promise<WorkspaceDto> {
  const workspace = await requireWorkspaceMember(userId, workspaceId);
  if (workspace.role !== 'OWNER') {
    throw new AppError(403, 'FORBIDDEN', 'Only the owner can rename the workspace.');
  }
  await updateWorkspaceName(workspaceId, name);
  return requireWorkspaceMember(userId, workspaceId);
}

/**
 * Deletes the workspaces a person created, with everything in them. Part of deleting an account,
 * inside that transaction. Refused if anyone else belongs to one of them (not possible today),
 * so one person can never delete another person's work.
 */
export async function deleteWorkspacesCreatedBy(tx: Db, userId: string): Promise<void> {
  if ((await countOtherMembers(tx, userId)) > 0) {
    throw new AppError(
      409,
      'CONFLICT',
      'Other people use one of your workspaces, so the account cannot be deleted yet.',
    );
  }
  await deleteWorkspaceRowsCreatedBy(tx, userId);
}
