import { z } from 'zod';
import { HISTORY_PAGE_SIZE_DEFAULT, HISTORY_PAGE_SIZE_MAX } from '../../shared/limits.js';
import { decodeCursor } from './history.cursor.js';

export const listHistoryQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(HISTORY_PAGE_SIZE_MAX)
    .default(HISTORY_PAGE_SIZE_DEFAULT),
  cursor: z
    .string()
    .max(200)
    .refine((value) => decodeCursor(value) !== null, 'The cursor is not valid.')
    .optional(),
});

export type ListHistoryQuery = z.infer<typeof listHistoryQuerySchema>;
