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
import { DEFAULT_TRIAL_HOSTS, parseEmailList, parseHostList } from '../shared/allow-lists.js';
import { DEFAULT_ALLOWED_PORTS, parsePortList } from '../shared/ports.js';

/** A line left empty in a settings file ("SMTP_USER=") means the same as no line at all. */
const blankIsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema,
  );

type EmailProvider = 'none' | 'file' | 'smtp' | 'brevo';

const emailProvider = (values: {
  EMAIL_PROVIDER?: EmailProvider | undefined;
  NODE_ENV: string;
}): EmailProvider => values.EMAIL_PROVIDER ?? (values.NODE_ENV === 'development' ? 'file' : 'none');

const sendsRealMail = (provider: EmailProvider) => provider === 'smtp' || provider === 'brevo';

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
    /** Max wrong passwords for one email per 15 minutes, from any number of addresses. */
    AUTH_ACCOUNT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
    /**
     * How many proxies (the host's go-betweens) stand in front of this server, so the visitor's own
     * address can be read. 0 when none. Too high lets a visitor fake their address.
     */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

    // ---- Email (password reset and address confirmation) ----------------------------------
    /**
     * How mail is sent. "smtp" signs in to a mail account (Gmail by default). "brevo" sends over
     * HTTPS through Brevo's web API, for hosts that block SMTP (such as Render's free plan). "file"
     * writes each message to a local folder, for development only. "none" turns the features that
     * need mail off. If unset: "file" in development, "none" otherwise.
     */
    EMAIL_PROVIDER: z.enum(['none', 'file', 'smtp', 'brevo']).optional(),
    /** For "smtp". */
    SMTP_HOST: blankIsUnset(z.string().trim().min(1).max(253).default('smtp.gmail.com')),
    /** For "smtp": 465 is encrypted from the start; other ports must upgrade (usually 587). */
    SMTP_PORT: blankIsUnset(z.coerce.number().int().min(1).max(65535).default(465)),
    /** For "smtp": the account to sign in as, such as the Gmail address. */
    SMTP_USER: blankIsUnset(z.string().trim().min(1).max(254).optional()),
    /** For "smtp": for Gmail an "app password". A secret: keep it out of Git and logs. */
    SMTP_PASSWORD: blankIsUnset(z.string().min(1).max(500).optional()),
    /** For "brevo": the API key. A secret: keep it out of Git and logs. */
    BREVO_API_KEY: blankIsUnset(z.string().min(1).max(500).optional()),
    /**
     * The sender, such as "DevAPI Studio <no-reply@example.com>". With "smtp" the default is
     * SMTP_USER. With "brevo" it is required, and the address must be a sender set up in Brevo.
     */
    EMAIL_FROM: blankIsUnset(z.string().trim().min(3).max(200).optional()),
    /** Where "file" writes messages. */
    EMAIL_OUTBOX_DIR: z.string().min(1).default('.outbox'),
    /**
     * Must an address be confirmed before the app can be used at all? If unset: yes with "smtp"
     * (real mail), no otherwise.
     */
    REQUIRE_VERIFIED_EMAIL: z.enum(['true', 'false']).optional(),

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

    // ---- Free trial of sending (for a public demo; see docs/threat-model-execution.md) -------
    /**
     * Limits sending to a short daily trial per account, to approved test sites only. Accounts named in
     * EXECUTION_FULL_ACCESS_EMAILS are not limited. Off by default. In production, turning
     * sending on (EXECUTION_ENABLED) is refused unless this is on too.
     */
    EXECUTION_TRIAL_ENABLED: z.enum(['true', 'false']).optional(),
    /** How long a trial window lasts, counted from the account's first request of the UTC day. Renews every day. */
    EXECUTION_TRIAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
    /** Requests one account may send per UTC day (the same number again every day). */
    EXECUTION_TRIAL_MAX_REQUESTS: z.coerce.number().int().min(1).max(1000).default(20),
    /** Trial requests for all accounts together in any 24 hours. Stops many throwaway accounts. */
    EXECUTION_TRIAL_DAILY_LIMIT: z.coerce.number().int().min(1).max(100_000).default(500),
    /** The only sites a trial account may reach, comma separated host names. */
    EXECUTION_TRIAL_HOSTS: z.string().default(DEFAULT_TRIAL_HOSTS.join(',')),
    /**
     * Accounts that are not limited by the trial, comma separated. List only addresses that
     * ALREADY have an account: anyone could otherwise register a listed address first.
     */
    EXECUTION_FULL_ACCESS_EMAILS: z.string().default(''),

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

    const provider = emailProvider(values);
    if (provider === 'file' && values.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER'],
        message: 'EMAIL_PROVIDER "file" is for development only.',
      });
    }
    if (provider === 'smtp') {
      for (const name of ['SMTP_USER', 'SMTP_PASSWORD'] as const) {
        if (!values[name]) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: `${name} is required when EMAIL_PROVIDER is "smtp".`,
          });
        }
      }
      if (values.SMTP_USER && !values.SMTP_USER.includes('@') && !values.EMAIL_FROM) {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_FROM'],
          message: 'EMAIL_FROM is required when SMTP_USER is not an email address.',
        });
      }
    }
    if (provider === 'brevo') {
      if (!values.BREVO_API_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['BREVO_API_KEY'],
          message: 'BREVO_API_KEY is required when EMAIL_PROVIDER is "brevo".',
        });
      }
      if (!values.EMAIL_FROM || !values.EMAIL_FROM.includes('@')) {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_FROM'],
          message: 'EMAIL_FROM with a sender address is required when EMAIL_PROVIDER is "brevo".',
        });
      }
    }
    if (provider === 'none' && values.REQUIRE_VERIFIED_EMAIL === 'true') {
      ctx.addIssue({
        code: 'custom',
        path: ['REQUIRE_VERIFIED_EMAIL'],
        message: 'Addresses cannot be confirmed without an EMAIL_PROVIDER.',
      });
    }

    const ports = parsePortList(values.EXECUTION_ALLOWED_PORTS);
    if (!ports.ok) {
      for (const problem of ports.problems) {
        ctx.addIssue({ code: 'custom', path: ['EXECUTION_ALLOWED_PORTS'], message: problem });
      }
    }

    const hosts = parseHostList('EXECUTION_TRIAL_HOSTS', values.EXECUTION_TRIAL_HOSTS);
    if (!hosts.ok) {
      for (const message of hosts.problems) {
        ctx.addIssue({ code: 'custom', path: ['EXECUTION_TRIAL_HOSTS'], message });
      }
    }
    const emails = parseEmailList(
      'EXECUTION_FULL_ACCESS_EMAILS',
      values.EXECUTION_FULL_ACCESS_EMAILS,
    );
    if (!emails.ok) {
      for (const message of emails.problems) {
        ctx.addIssue({ code: 'custom', path: ['EXECUTION_FULL_ACCESS_EMAILS'], message });
      }
    }
    // A public server must never send requests for everybody (threat model, section 7).
    if (
      values.NODE_ENV === 'production' &&
      values.EXECUTION_ENABLED === 'true' &&
      values.EXECUTION_TRIAL_ENABLED !== 'true'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['EXECUTION_ENABLED'],
        message:
          'In production, sending requests needs EXECUTION_TRIAL_ENABLED=true (see docs/threat-model-execution.md, section 7).',
      });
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
    const hosts = parseHostList('EXECUTION_TRIAL_HOSTS', values.EXECUTION_TRIAL_HOSTS);
    const emails = parseEmailList(
      'EXECUTION_FULL_ACCESS_EMAILS',
      values.EXECUTION_FULL_ACCESS_EMAILS,
    );
    return {
      ...values,
      EXECUTION_TRIAL_ENABLED: values.EXECUTION_TRIAL_ENABLED === 'true',
      // Already validated above, so these branches only narrow the types.
      EXECUTION_TRIAL_HOSTS: hosts.ok ? hosts.values : [...DEFAULT_TRIAL_HOSTS],
      EXECUTION_FULL_ACCESS_EMAILS: emails.ok ? emails.values : [],
      EMAIL_PROVIDER: emailProvider(values),
      // Google shows app passwords in groups of four; the spaces are not part of it.
      SMTP_PASSWORD:
        values.SMTP_HOST === 'smtp.gmail.com'
          ? values.SMTP_PASSWORD?.replace(/\s+/g, '')
          : values.SMTP_PASSWORD,
      REQUIRE_VERIFIED_EMAIL:
        values.REQUIRE_VERIFIED_EMAIL === undefined
          ? sendsRealMail(emailProvider(values))
          : values.REQUIRE_VERIFIED_EMAIL === 'true',
      EXECUTION_ENABLED:
        values.EXECUTION_ENABLED === undefined
          ? values.NODE_ENV !== 'production'
          : values.EXECUTION_ENABLED === 'true',
      // Already validated above, so this branch only narrows the type.
      EXECUTION_ALLOWED_PORTS: ports.ok ? ports.ports : [...DEFAULT_ALLOWED_PORTS],
    };
  });

export type Env = z.infer<typeof envSchema>;
