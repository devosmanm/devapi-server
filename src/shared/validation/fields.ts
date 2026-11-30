import { z } from 'zod';

// Field rules shared by several features (collections, folders, requests).
export const NAME_MAX_LENGTH = 120;
export const DESCRIPTION_MAX_LENGTH = 2000;

export const nameSchema = z.string().trim().min(1, 'Name is required.').max(NAME_MAX_LENGTH);
export const descriptionSchema = z.string().trim().max(DESCRIPTION_MAX_LENGTH).nullable();
export const sortOrderSchema = z.number().int().min(0).max(1_000_000);

/** A list of IDs that sets an order: at least one, a sane maximum, and no ID twice. */
export const orderedIdsSchema = z
  .array(z.uuid())
  .min(1)
  .max(1000)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'Each item may appear only once.',
  });
