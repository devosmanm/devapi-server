import { z } from 'zod';
import { MAX_URL_LENGTH } from '../../shared/limits.js';
import { HTTP_METHODS, requestConfigShapeSchema } from '../requests/index.js';

// Send what is in the editor right now (a snapshot, saved or not), or send a saved request.
//
// A snapshot may name the saved request it came from (`requestId`). That is how rows whose
// credential is shown masked are matched to the stored secret: the stored secrets of THAT request,
// in THIS workspace, are the only ones a masked row can refer to.
//
// strictObject everywhere: unknown fields, including anything that looks like transport settings
// (proxy, agent, DNS, redirect rules), are rejected, never honoured.
const snapshotSchema = z.strictObject({
  method: z.enum(HTTP_METHODS),
  urlTemplate: z.string().max(MAX_URL_LENGTH),
  config: requestConfigShapeSchema.default({
    queryParams: [],
    headers: [],
    body: { type: 'none' },
  }),
});

// `environmentId` selects the environment whose variables fill the {{placeholders}}. It is only a
// selector: the server checks that the environment belongs to the caller's workspace.
export const executionRequestSchema = z.union([
  z.strictObject({ requestId: z.uuid(), environmentId: z.uuid().optional() }),
  z.strictObject({
    request: snapshotSchema,
    requestId: z.uuid().optional(),
    environmentId: z.uuid().optional(),
  }),
]);

export type ExecutionRequestInput = z.infer<typeof executionRequestSchema>;
