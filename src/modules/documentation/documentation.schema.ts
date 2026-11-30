import { z } from 'zod';
import { MAX_OPENAPI_BYTES } from '../../shared/limits.js';
import { descriptionSchema, nameSchema } from '../../shared/validation/fields.js';

// strictObject everywhere: unknown fields (a client-supplied workspaceId, for example) are rejected.
// The byte limit is enforced again, exactly, when the text is read.
const content = z.string().max(MAX_OPENAPI_BYTES);
const format = z.enum(['json', 'yaml']);

export const checkDocumentSchema = z.strictObject({ content, format: format.optional() });

export const createProjectSchema = z.strictObject({
  name: nameSchema,
  description: descriptionSchema.optional(),
  // When present, it becomes revision 1 in the same step.
  content: content.optional(),
  format: format.optional(),
});

export const updateProjectSchema = z
  .strictObject({ name: nameSchema.optional(), description: descriptionSchema.optional() })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

export const createRevisionSchema = z.strictObject({ content, format: format.optional() });

export const exportQuerySchema = z.strictObject({
  format: format.default('json'),
  // Default: the newest revision.
  version: z.coerce.number().int().min(1).max(1_000_000).optional(),
});

export type CheckDocumentInput = z.infer<typeof checkDocumentSchema>;
export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type CreateRevisionInput = z.infer<typeof createRevisionSchema>;
export type ExportQuery = z.infer<typeof exportQuerySchema>;
