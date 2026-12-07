import { z } from 'zod';
import {
  descriptionSchema,
  nameSchema,
  orderedIdsSchema,
  sortOrderSchema,
} from '../../shared/validation/fields.js';
import {
  DEFAULT_REQUEST_CONFIG,
  requestConfigSchema,
  SECRET_HINT,
} from './request-config.schema.js';
import { MAX_URL_LENGTH } from '../../shared/limits.js';
import { findPlainSecretInUrl } from './sensitive-values.js';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
const methodSchema = z.enum(HTTP_METHODS);

const urlTemplateSchema = z
  .string()
  .max(MAX_URL_LENGTH)
  .superRefine((url, ctx) => {
    const problem = findPlainSecretInUrl(url);
    if (problem?.kind === 'credentials') {
      ctx.addIssue({
        code: 'custom',
        message: `Credentials in the URL are not allowed. ${SECRET_HINT}`,
      });
    } else if (problem?.kind === 'query') {
      ctx.addIssue({
        code: 'custom',
        message: `The "${problem.key}" parameter looks like a secret. ${SECRET_HINT}`,
      });
    }
  });

// strictObject: unknown fields (for example a client-supplied workspaceId) are rejected.
// Sets the order of ALL the requests that sit directly in one place, in one step.
export const setRequestOrderSchema = z.strictObject({
  collectionId: z.uuid(),
  /** The folder they sit in, or null for the top of the collection. */
  folderId: z.uuid().nullable(),
  ids: orderedIdsSchema,
});
export type SetRequestOrderInput = z.infer<typeof setRequestOrderSchema>;

export const createRequestSchema = z.strictObject({
  collectionId: z.uuid(),
  folderId: z.uuid().nullable().optional(),
  name: nameSchema,
  method: methodSchema.default('GET'),
  urlTemplate: urlTemplateSchema.default(''),
  description: descriptionSchema.optional(),
  config: requestConfigSchema.default(DEFAULT_REQUEST_CONFIG),
});

/** Everything a new request holds apart from where it goes. Used when importing many at once. */
export const requestContentSchema = createRequestSchema.omit({
  collectionId: true,
  folderId: true,
});
export type RequestContent = z.infer<typeof requestContentSchema>;

export const updateRequestSchema = z
  .strictObject({
    name: nameSchema.optional(),
    method: methodSchema.optional(),
    urlTemplate: urlTemplateSchema.optional(),
    description: descriptionSchema.optional(),
    config: requestConfigSchema.optional(),
    // Moving: pick another collection and/or folder.
    collectionId: z.uuid().optional(),
    folderId: z.uuid().nullable().optional(),
    sortOrder: sortOrderSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

export type CreateRequestInput = z.infer<typeof createRequestSchema>;
export type UpdateRequestInput = z.infer<typeof updateRequestSchema>;
