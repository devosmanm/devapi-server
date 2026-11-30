// Public interface of the workspaces module. Other modules import from here only.
export { listWorkspacesForUser, requireWorkspaceMember } from './workspaces.service.js';
export type { WorkspaceDto } from './workspaces.types.js';
