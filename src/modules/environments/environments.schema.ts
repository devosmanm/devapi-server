import { z } from 'zod';
import { MAX_VARIABLE_VALUE_LENGTH, MAX_VARIABLES_PER_ENVIRONMENT } from '../../shared/limits.js';
import { VARIABLE_NAME } from '../../shared/variables.js';
import { nameSchema } from '../../shared/validation/fields.js';

// strictObject everywhere: unknown fields (a client-supplied workspaceId, for example) are rejected.
//
// `id` means "this is the variable I got from the server": it is how a stored secret is kept when
// the client only has the mask. It is honoured only for variables of THIS environment.
const variableSchema = z.strictObject({
  id: z.uuid().optional(),
  key: z
    .string()
    .trim()
    .min(1, 'Name is required.')
    .regex(
      VARIABLE_NAME,
      'Use letters, digits, _ . and -, starting with a letter or _ (at most 100 characters).',
    ),
  value: z.string().max(MAX_VARIABLE_VALUE_LENGTH),
  isSecret: z.boolean(),
});

const variablesSchema = z.array(variableSchema).max(MAX_VARIABLES_PER_ENVIRONMENT);

export const createEnvironmentSchema = z.strictObject({
  name: nameSchema,
  variables: variablesSchema.default([]),
});

export const updateEnvironmentSchema = z
  .strictObject({
    name: nameSchema.optional(),
    // When present it replaces the whole list: a variable that is not in it is deleted.
    variables: variablesSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update.' });

export type VariableInput = z.infer<typeof variableSchema>;
export type CreateEnvironmentInput = z.infer<typeof createEnvironmentSchema>;
export type UpdateEnvironmentInput = z.infer<typeof updateEnvironmentSchema>;
