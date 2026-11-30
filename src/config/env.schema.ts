import { z } from 'zod';
import { parseKeyRing } from '../shared/crypto/key-ring.js';
import {
  DEFAULT_TIMEOUT_MS,
  HISTORY_MAX_PER_USER,
  HISTORY_RETENTION_DAYS,
  MAX_CONCURRENT_EXECUTIONS_GLOBAL,
  MAX_CONCURRENT_EXECUTIONS_PER_USER,
  MAX_REDIRECTS,
  MAX_RESPONSE_BYTES,
  MAX_TIMEOUT_MS,
} from '../shared/limits.js';
import { DEFAULT_ALLOWED_PORTS, parsePortList } from '../shared/ports.js';

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** The browser origin allowed to call the API. Also used for the CSRF origin check. */
    APP_ORIGIN: z.url(),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    /** Max simultaneous database connections for this process. Poolers limit total connections. */
    DATABASE_POOL_MAX: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(MAX_CONCURRENT_EXECUTIONS_PER_USER),
    /** Absolute session lifetime. A session always ends after this, however active the user is. */
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    /** A session also ends after this long with no requests (accepted decision: 30 minutes). */
    SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
    /** Max login/register attempts per IP per 15 minutes. */
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),

    // ---- Secrets (see docs/secrets-management.md) -----------------------------------------
    /**
     * The key that encrypts stored secrets (AES-256): base64 text for exactly 32 random bytes.
     * REQUIRED. The server refuses to start without a valid one, so it can never store a
     * secret unprotected. Keep it out of the database and out of Git. If it is lost, the secrets
     * it protected cannot be recovered. Generate one with:
     *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
     */
    ENCRYPTION_KEY: z.string().min(1, 'ENCRYPTION_KEY is required.'),
    /** Which version number the key above has. Raise it (and keep the old key) when rotating. */
    ENCRYPTION_KEY_VERSION: z.coerce.number().int().min(1).max(1_000_000).default(1),
    /** Older keys, so existing secrets stay readable after a rotation: "1:base64,2:base64". */
    ENCRYPTION_OLD_KEYS: z.string().optional(),

    // ---- Sending requests (see docs/threat-model-execution.md) ----------------------------
    /**
     * Master switch. If unset it is ON for development and test and OFF in production, so a
     * deployed server never sends requests until someone deliberately sets it to true.
     */
    EXECUTION_ENABLED: z.enum(['true', 'false']).optional(),
    /** Requests one user may send per minute, across the whole deployment (see INSTANCE_COUNT). */
    EXECUTION_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(60),
    /** Requests one user may have running at once, across the whole deployment. */
    EXECUTION_MAX_CONCURRENT_PER_USER: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(MAX_CONCURRENT_EXECUTIONS_PER_USER),
    /** Requests running at once for all users together, across the whole deployment. */
    EXECUTION_MAX_CONCURRENT_GLOBAL: z.coerce
      .number()
      .int()
      .min(1)
      .max(500)
      .default(MAX_CONCURRENT_EXECUTIONS_GLOBAL),
    /** Largest response body kept, after decompression. Cannot exceed the accepted 10 MB. */
    EXECUTION_MAX_RESPONSE_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(MAX_RESPONSE_BYTES)
      .default(MAX_RESPONSE_BYTES),
    /** Used when a request does not set its own timeout. */
    EXECUTION_DEFAULT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(MAX_TIMEOUT_MS)
      .default(DEFAULT_TIMEOUT_MS),
    /** The longest any request may run. Cannot exceed the accepted 60 seconds. */
    EXECUTION_MAX_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(MAX_TIMEOUT_MS)
      .default(MAX_TIMEOUT_MS),
    /** Redirects followed per request (accepted decision: 3). */
    EXECUTION_MAX_REDIRECTS: z.coerce.number().int().min(0).max(5).default(MAX_REDIRECTS),
    /** Destination ports requests may use, comma separated. Some ports can never be listed. */
    EXECUTION_ALLOWED_PORTS: z.string().default(DEFAULT_ALLOWED_PORTS.join(',')),
    /**
     * How many server processes run side by side. The request limits above are counted in memory
     * inside each process, so each process enforces its share (the limit divided by this number,
     * rounded down, at least 1). The whole deployment then never exceeds the limit, whichever
     * process a request reaches. Leave at 1 for a single process.
     */
    EXECUTION_INSTANCE_COUNT: z.coerce.number().int().min(1).max(100).default(1),

    // ---- Request history (sanitized: no headers, bodies or query strings are ever stored) ----
    /** Newest runs kept per user in each workspace. Older ones are deleted when a new run is saved. */
    HISTORY_MAX_PER_USER: z.coerce.number().int().min(1).max(5_000).default(HISTORY_MAX_PER_USER),
    /** Runs older than this many days are deleted when a new run is saved. */
    HISTORY_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(HISTORY_RETENTION_DAYS),
  })
  .superRefine((values, ctx) => {
    const ring = parseKeyRing({
      key: values.ENCRYPTION_KEY,
      version: values.ENCRYPTION_KEY_VERSION,
      oldKeys: values.ENCRYPTION_OLD_KEYS,
    });
    if (!ring.ok) {
      // The descriptions never contain key material, so they are safe to show.
      for (const problem of ring.problems) {
        ctx.addIssue({ code: 'custom', path: ['ENCRYPTION_KEY'], message: problem });
      }
    }

    const ports = parsePortList(values.EXECUTION_ALLOWED_PORTS);
    if (!ports.ok) {
      for (const problem of ports.problems) {
        ctx.addIssue({ code: 'custom', path: ['EXECUTION_ALLOWED_PORTS'], message: problem });
      }
    }

    if (values.EXECUTION_DEFAULT_TIMEOUT_MS > values.EXECUTION_MAX_TIMEOUT_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['EXECUTION_DEFAULT_TIMEOUT_MS'],
        message: 'EXECUTION_DEFAULT_TIMEOUT_MS cannot be larger than EXECUTION_MAX_TIMEOUT_MS.',
      });
    }
  })
  .transform((values) => {
    const ports = parsePortList(values.EXECUTION_ALLOWED_PORTS);
    return {
      ...values,
      EXECUTION_ENABLED:
        values.EXECUTION_ENABLED === undefined
          ? values.NODE_ENV !== 'production'
          : values.EXECUTION_ENABLED === 'true',
      // Already validated above, so this branch only narrows the type.
      EXECUTION_ALLOWED_PORTS: ports.ok ? ports.ports : [...DEFAULT_ALLOWED_PORTS],
    };
  });

export type Env = z.infer<typeof envSchema>;
