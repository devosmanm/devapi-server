export type WorkspaceRole = 'OWNER';

/** Safe API shape. Never return raw database records. */
export type WorkspaceDto = {
  id: string;
  name: string;
  role: WorkspaceRole;
  createdAt: string;
};
