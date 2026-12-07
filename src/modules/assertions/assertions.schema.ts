import { z } from 'zod';
import { MAX_ASSERTION_TEXT_LENGTH, MAX_ASSERTIONS_PER_REQUEST } from '../../shared/limits.js';
import { parseJsonPath } from '../../shared/json-path.js';

// strictObject everywhere: unknown fields are rejected. Every assertion is one of five fixed
// shapes with a fixed operator list: there is nowhere to put an expression or a script.
const enabled = z.boolean().default(true);
const text = z.string().min(1).max(MAX_ASSERTION_TEXT_LENGTH);
// RFC 9110 header-name characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const statusSchema = z.strictObject({
  type: z.literal('status'),
  operator: z.enum(['equals', 'notEquals']),
  expected: z.number().int().min(100).max(599),
  enabled,
});

const durationSchema = z.strictObject({
  type: z.literal('duration'),
  operator: z.literal('lessThan'),
  expected: z.number().int().min(1).max(600_000),
  enabled,
});

const bodyContainsSchema = z.strictObject({
  type: z.literal('bodyContains'),
  operator: z.enum(['contains', 'notContains']),
  expected: text,
  enabled,
});

const jsonPathSchema = z
  .strictObject({
    type: z.literal('jsonPath'),
    path: z.string().min(1).max(200),
    operator: z.enum(['equals', 'notEquals', 'exists', 'notExists']),
    expected: z
      .union([z.string().max(MAX_ASSERTION_TEXT_LENGTH), z.number(), z.boolean(), z.null()])
      .optional(),
    enabled,
  })
  .check((ctx) => {
    const { path, operator, expected } = ctx.value;
    const parsed = parseJsonPath(path);
    if (!parsed.ok)
      ctx.issues.push({ code: 'custom', message: parsed.message, path: ['path'], input: path });
    const needsValue = operator === 'equals' || operator === 'notEquals';
    if (needsValue && expected === undefined) {
      ctx.issues.push({
        code: 'custom',
        message: 'Enter the value to compare with.',
        path: ['expected'],
        input: expected,
      });
    }
    if (!needsValue && expected !== undefined) {
      ctx.issues.push({
        code: 'custom',
        message: 'This operator takes no value.',
        path: ['expected'],
        input: expected,
      });
    }
    if (typeof expected === 'number' && !Number.isFinite(expected)) {
      ctx.issues.push({
        code: 'custom',
        message: 'The number must be finite.',
        path: ['expected'],
        input: expected,
      });
    }
  });

const headerSchema = z
  .strictObject({
    type: z.literal('header'),
    name: z.string().trim().min(1).max(100).regex(HEADER_NAME, 'This is not a valid header name.'),
    operator: z.enum(['equals', 'contains', 'exists', 'notExists']),
    expected: text.optional(),
    enabled,
  })
  .check((ctx) => {
    const { operator, expected } = ctx.value;
    const needsValue = operator === 'equals' || operator === 'contains';
    if (needsValue && expected === undefined) {
      ctx.issues.push({
        code: 'custom',
        message: 'Enter the value to compare with.',
        path: ['expected'],
        input: expected,
      });
    }
    if (!needsValue && expected !== undefined) {
      ctx.issues.push({
        code: 'custom',
        message: 'This operator takes no value.',
        path: ['expected'],
        input: expected,
      });
    }
  });

const assertionSchema = z.discriminatedUnion('type', [
  statusSchema,
  durationSchema,
  bodyContainsSchema,
  jsonPathSchema,
  headerSchema,
]);

/** Replaces the whole list: an assertion that is not in it is deleted. */
export const replaceAssertionsSchema = z.strictObject({
  assertions: z.array(assertionSchema).max(MAX_ASSERTIONS_PER_REQUEST),
});

export const runTestSchema = z.strictObject({ environmentId: z.uuid().optional() });

export type AssertionInput = z.infer<typeof assertionSchema>;
export type ReplaceAssertionsInput = z.infer<typeof replaceAssertionsSchema>;
export type RunTestInput = z.infer<typeof runTestSchema>;
