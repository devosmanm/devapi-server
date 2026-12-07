import { z } from 'zod';
import { secretEnvelopeSchema } from '../../infrastructure/crypto/secrets.js';
import {
  MAX_EXTRACTIONS_PER_REQUEST,
  MAX_HEADERS,
  MAX_QUERY_PARAMS,
  MAX_REQUEST_BODY_BYTES,
  MAX_TIMEOUT_MS,
} from '../../shared/limits.js';
import { parseJsonPath } from '../../shared/json-path.js';
import { VARIABLE_NAME } from '../../shared/variables.js';
import { isLiteralSecretValue, isSensitiveQueryName } from './sensitive-values.js';

const SECRET_HINT = 'Use a variable such as {{apiToken}} instead of typing the secret value here.';

const keyValueSchema = z.strictObject({
  key: z.string().max(200),
  value: z.string().max(4096),
  enabled: z.boolean(),
});

// Only body types that are implemented are accepted. Multipart comes later.
const bodySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('json'), content: z.string().max(MAX_REQUEST_BODY_BYTES) }),
  z.strictObject({ type: z.literal('text'), content: z.string().max(MAX_REQUEST_BODY_BYTES) }),
  z.strictObject({
    type: z.literal('form'),
    fields: z.array(keyValueSchema).max(MAX_QUERY_PARAMS),
  }),
]);

// ---- What the API accepts and returns (never holds a plaintext stored secret) ---------------

/**
 * A header row as the API sees it. For a secret that is already stored, the API returns the mask
 * as `value` plus the `secretId`. Sending that pair back unchanged means "keep the stored secret".
 */
const headerRowSchema = z.strictObject({
  key: z.string().max(200),
  value: z.string().max(4096),
  enabled: z.boolean(),
  secretId: z.uuid().optional(),
});

/**
 * A credential inside an auth setting. Same idea as a header row: a stored secret comes back as
 * the mask plus its `secretId`, and sending that pair back unchanged means "keep it".
 */
const authSecretFieldSchema = z.strictObject({
  value: z.string().max(4096),
  secretId: z.uuid().optional(),
});

/**
 * The authentication helper (FR-07): none, Bearer, Basic, or an API key in a header or a query
 * parameter. It is data only; the server turns it into the real header or parameter when it
 * sends the request. Absent means "none".
 */
export const authSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('bearer'), token: authSecretFieldSchema }),
  z.strictObject({
    type: z.literal('basic'),
    username: z.string().max(200),
    password: authSecretFieldSchema,
  }),
  z.strictObject({
    type: z.literal('apiKey'),
    in: z.enum(['header', 'query']),
    name: z.string().trim().min(1).max(200),
    value: authSecretFieldSchema,
  }),
]);
export type ApiAuth = z.infer<typeof authSchema>;

// RFC 9110 header-name characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const extractVariable = z
  .string()
  .trim()
  .regex(VARIABLE_NAME, 'Use letters, digits, _ . and -, starting with a letter or _.');

/**
 * "Save a value from the response": after a send with an environment selected, the server copies
 * one value (a JSON field or a header) into a variable of that environment, so the next request
 * can use it as {{name}}. Data only: a path names one place, nothing is computed or executed.
 * A secret one is stored encrypted, like any secret variable.
 */
export const extractRuleSchema = z.discriminatedUnion('from', [
  z.strictObject({
    from: z.literal('jsonPath'),
    path: z.string().min(1).max(200),
    variable: extractVariable,
    secret: z.boolean(),
  }),
  z.strictObject({
    from: z.literal('header'),
    name: z.string().trim().min(1).max(100).regex(HEADER_NAME, 'This is not a valid header name.'),
    variable: extractVariable,
    secret: z.boolean(),
  }),
]);
export type ExtractRule = z.infer<typeof extractRuleSchema>;

const extractListSchema = z
  .array(extractRuleSchema)
  .max(MAX_EXTRACTIONS_PER_REQUEST)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    rules.forEach((rule, index) => {
      if (seen.has(rule.variable)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'variable'],
          message: 'Two rows save to the same variable.',
        });
      }
      seen.add(rule.variable);
      if (rule.from === 'jsonPath') {
        const parsed = parseJsonPath(rule.path);
        if (!parsed.ok) {
          ctx.addIssue({ code: 'custom', path: [index, 'path'], message: parsed.message });
        }
      }
    });
  });

/**
 * The shape of a request's configuration, with no storage rules. Used for sending a request.
 * strictObject: any extra field is rejected rather than ignored. `auth` is the one structured
 * authentication setting.
 */
export const requestConfigShapeSchema = z.strictObject({
  queryParams: z.array(keyValueSchema).max(MAX_QUERY_PARAMS).default([]),
  headers: z.array(headerRowSchema).max(MAX_HEADERS).default([]),
  body: bodySchema.default({ type: 'none' }),
  auth: authSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
  extract: extractListSchema.optional(),
});

/**
 * The same shape plus the rule for what may be SAVED in a URL-like place: no plaintext credentials
 * in sensitive query parameters (use a header or a {{variable}}). Credentials in sensitive HEADERS
 * are allowed and are encrypted before they are stored. Sending a request is not saving it, so
 * execution uses the shape schema above.
 */
export const requestConfigSchema = requestConfigShapeSchema.superRefine((config, ctx) => {
  config.queryParams.forEach((param, index) => {
    if (isSensitiveQueryName(param.key) && isLiteralSecretValue(param.value)) {
      ctx.addIssue({
        code: 'custom',
        path: ['queryParams', index, 'value'],
        message: SECRET_HINT,
      });
    }
  });
});

export type RequestConfig = z.infer<typeof requestConfigSchema>;

export const DEFAULT_REQUEST_CONFIG: RequestConfig = {
  queryParams: [],
  headers: [],
  body: { type: 'none' },
};

// ---- What is stored in the database ---------------------------------------------------------

/** An encrypted value and the id that lets a later save refer to it. */
const storedSecretSchema = z.strictObject({
  id: z.uuid(),
  envelope: secretEnvelopeSchema,
});
export type StoredSecret = z.infer<typeof storedSecretSchema>;

/** A stored header row: a protected value has an empty `value` and carries `secret` instead. */
const storedHeaderRowSchema = z.strictObject({
  key: z.string().max(200),
  value: z.string().max(4096),
  enabled: z.boolean(),
  secret: storedSecretSchema.optional(),
});
export type StoredHeaderRow = z.infer<typeof storedHeaderRowSchema>;

/** A stored credential of an auth setting: protected means an empty `value` and a `secret`. */
const storedAuthFieldSchema = z.strictObject({
  value: z.string().max(4096),
  secret: storedSecretSchema.optional(),
});
export type StoredAuthField = z.infer<typeof storedAuthFieldSchema>;

/** "none" is never stored: no auth setting means none. */
export const storedAuthSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('bearer'), token: storedAuthFieldSchema }),
  z.strictObject({
    type: z.literal('basic'),
    username: z.string().max(200),
    password: storedAuthFieldSchema,
  }),
  z.strictObject({
    type: z.literal('apiKey'),
    in: z.enum(['header', 'query']),
    name: z.string().max(200),
    value: storedAuthFieldSchema,
  }),
]);
export type StoredAuth = z.infer<typeof storedAuthSchema>;

export const storedConfigSchema = z.strictObject({
  queryParams: z.array(keyValueSchema).max(MAX_QUERY_PARAMS).default([]),
  headers: z.array(storedHeaderRowSchema).max(MAX_HEADERS).default([]),
  body: bodySchema.default({ type: 'none' }),
  auth: storedAuthSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
  extract: extractListSchema.optional(),
});
export type StoredConfig = z.infer<typeof storedConfigSchema>;

export { SECRET_HINT };
