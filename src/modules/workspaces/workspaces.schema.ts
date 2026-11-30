import { z } from 'zod';
import { nameSchema } from '../../shared/validation/fields.js';

export const updateWorkspaceSchema = z.strictObject({ name: nameSchema });
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceSchema>;

export const workspaceParamsSchema = z.object({
  workspaceId: z.uuid(),
});
