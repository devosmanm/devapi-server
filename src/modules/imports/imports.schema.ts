import { z } from 'zod';

// The file itself is checked by the converter, which explains what is wrong in plain words.
// strictObject: nothing else (such as a client-supplied workspaceId) is accepted.
export const postmanImportSchema = z.strictObject({
  collection: z.record(z.string(), z.unknown()),
});
export type PostmanImportInput = z.infer<typeof postmanImportSchema>;
