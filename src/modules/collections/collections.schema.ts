import { z } from 'zod';
import {
  descriptionSchema,
  nameSchema,
  orderedIdsSchema,
  sortOrderSchema,
} from '../../shared/validation/fields.js';

// strictObject: unknown fields (for example a client-supplied workspaceId) are rejected.
export const createCollectionSchema = z.strictObject({
  name: nameSchema,
  description: descriptionSchema.optional(),
});

export const updateCollectionSchema = z
  .strictObject({
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    sortOrder: sortOrderSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

export const createFolderSchema = z.strictObject({
  name: nameSchema,
  parentFolderId: z.uuid().nullable().optional(),
});

export const updateFolderSchema = z
  .strictObject({
    name: nameSchema.optional(),
    parentFolderId: z.uuid().nullable().optional(),
    sortOrder: sortOrderSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

// Sets the order of ALL the folders that sit directly in one place, in one step.
export const setFolderOrderSchema = z.strictObject({
  collectionId: z.uuid(),
  /** The folder they sit in, or null for the top of the collection. */
  parentFolderId: z.uuid().nullable(),
  ids: orderedIdsSchema,
});

export type SetFolderOrderInput = z.infer<typeof setFolderOrderSchema>;
export type CreateCollectionInput = z.infer<typeof createCollectionSchema>;
export type UpdateCollectionInput = z.infer<typeof updateCollectionSchema>;
export type CreateFolderInput = z.infer<typeof createFolderSchema>;
export type UpdateFolderInput = z.infer<typeof updateFolderSchema>;
