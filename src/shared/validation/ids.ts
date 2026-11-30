import { z } from 'zod';
import { AppError } from '../errors/app-error.js';

const uuidSchema = z.uuid();

/**
 * Reads a UUID from a URL parameter. A malformed ID gets the same 404 as an unknown one, so
 * callers cannot tell "does not exist" from "not yours" from "not even an ID".
 */
export function requireUuidParam(value: unknown, resource: string): string {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new AppError(404, 'NOT_FOUND', `${resource} not found.`);
  return parsed.data;
}

/** Whether two lists hold exactly the same IDs, in any order. */
export function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const known = new Set(a);
  return known.size === a.length && b.every((id) => known.has(id));
}
