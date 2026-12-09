import cookieParser from 'cookie-parser';
import express, { Router } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { createStrictPolicy } from './infrastructure/http/destination-policy.js';
import {
  createSafeHttpClient,
  type SafeHttpClient,
} from './infrastructure/http/safe-http-client.js';
import { serializeRequest, serializeResponse } from './infrastructure/logging/http-serializers.js';
import { logger } from './infrastructure/logging/logger.js';
import { requireTrustedOrigin } from './middleware/csrf-origin.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestId } from './middleware/request-id.js';
import { requireAuth } from './middleware/require-auth.js';
import { createRequireVerifiedEmail } from './middleware/require-verified-email.js';
import { requireWorkspace } from './middleware/require-workspace.js';
import { createAssertionsRouter, createAssertionsService } from './modules/assertions/index.js';
import { createMailerFromEnv, type Mailer } from './infrastructure/email/mailer.js';
import { createAccountService, createAuthRouter } from './modules/auth/index.js';
import { collectionsRouter, foldersRouter } from './modules/collections/collections.routes.js';
import { createConcurrencyLimiter } from './modules/execution/concurrency-limiter.js';
import { createExecutionService } from './modules/execution/execution.service.js';
import { createExecutionRouter } from './modules/execution/execution.routes.js';
import { perInstanceShare } from './modules/execution/instance-share.js';
import { createTrialGate } from './modules/execution/trial-gate.js';
import type { TrialGate } from './modules/execution/trial.js';
import { recordRun } from './modules/history/history.service.js';
import { environmentsRouter } from './modules/environments/environments.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { historyRouter } from './modules/history/history.routes.js';
import { createImportsRouter } from './modules/imports/index.js';
import { requestsRouter } from './modules/requests/requests.routes.js';
import { createWorkspacesRouter } from './modules/workspaces/workspaces.routes.js';
import {
  IMPORTS_PER_MINUTE,
  JSON_LIMIT_AUTH,
  JSON_LIMIT_DEFAULT,
  JSON_LIMIT_ENVIRONMENTS,
  JSON_LIMIT_IMPORT,
  JSON_LIMIT_REQUESTS,
} from './shared/limits.js';

export type AppOptions = {
  /**
   * Tests only. The application always uses the strict client, which refuses private, local and
   * reserved destinations. This is a parameter in code, never an environment setting, so no
   * configuration can loosen it in a running server.
   */
  httpClient?: SafeHttpClient;
  /** Tests only: overrides the on/off switch from the environment. */
  executionEnabled?: boolean;
  /** Tests only: how mail is sent (null turns mail off). Normally built from the environment. */
  mailer?: Mailer | null;
  /** Tests only: whether a confirmed address is needed to send requests. */
  requireVerifiedEmail?: boolean;
  /** Tests only: overrides TRUST_PROXY_HOPS. */
  trustProxyHops?: number;
  /** Tests only: overrides individual execution settings that normally come from the environment. */
  executionSettings?: Partial<ExecutionSettings>;
  /** Tests only: the free trial, instead of the one the environment asks for (null: none). */
  trial?: TrialGate | null;
};

type ExecutionSettings = {
  instanceCount: number;
  allowedPorts: number[];
  maxConcurrentPerUser: number;
  maxConcurrentGlobal: number;
  rateLimitPerMinute: number;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
};

function executionSettingsFromEnv(): ExecutionSettings {
  return {
    instanceCount: env.EXECUTION_INSTANCE_COUNT,
    allowedPorts: env.EXECUTION_ALLOWED_PORTS,
    maxConcurrentPerUser: env.EXECUTION_MAX_CONCURRENT_PER_USER,
    maxConcurrentGlobal: env.EXECUTION_MAX_CONCURRENT_GLOBAL,
    rateLimitPerMinute: env.EXECUTION_RATE_LIMIT_PER_MINUTE,
    defaultTimeoutMs: env.EXECUTION_DEFAULT_TIMEOUT_MS,
    maxTimeoutMs: env.EXECUTION_MAX_TIMEOUT_MS,
    maxResponseBytes: env.EXECUTION_MAX_RESPONSE_BYTES,
    maxRedirects: env.EXECUTION_MAX_REDIRECTS,
  };
}

export function createApp(options: AppOptions = {}): express.Express {
  const app = express();

  app.disable('x-powered-by');
  // A number of hops, never "true": that would believe any address a visitor claims.
  app.set('trust proxy', options.trustProxyHops ?? env.TRUST_PROXY_HOPS);
  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => String(req.id),
      // Log only safe fields: no headers, and no query string (it can carry API keys).
      serializers: { req: serializeRequest, res: serializeResponse },
    }),
  );
  app.use(helmet());
  app.use(cookieParser());
  app.use(requireTrustedOrigin);
  app.use('/api/v1/health', healthRouter);
  // JSON bodies are parsed per area with a limit that fits it, so an anonymous caller can never
  // make the server read a large body (only a signed-in workspace member reaches the 6 MB limit).
  const mailer = options.mailer !== undefined ? options.mailer : createMailerFromEnv(env);
  const accounts = createAccountService({
    mailer,
    appOrigin: env.APP_ORIGIN,
    // Without a way to send mail nobody could confirm an address, so it is never required then.
    requireVerifiedEmail:
      mailer !== null && (options.requireVerifiedEmail ?? env.REQUIRE_VERIFIED_EMAIL),
  });
  app.use('/api/v1/auth', express.json({ limit: JSON_LIMIT_AUTH }), createAuthRouter(accounts));
  // Until an address is confirmed, an account reaches nothing in any workspace.
  const requireVerified = createRequireVerifiedEmail(accounts.verificationRequired);
  app.use('/api/v1/workspaces', createWorkspacesRouter(requireVerified));

  // Limits come from validated configuration. With several server processes, each enforces its
  // share so the whole deployment stays within them (see instance-share.ts).
  const exec = { ...executionSettingsFromEnv(), ...options.executionSettings };
  const share = (limit: number) => perInstanceShare(limit, exec.instanceCount);
  // The free trial for a public demo: a short window, a few requests, approved test sites only.
  const trial =
    options.trial !== undefined
      ? options.trial
      : env.EXECUTION_TRIAL_ENABLED
        ? createTrialGate({
            settings: {
              minutes: env.EXECUTION_TRIAL_MINUTES,
              maxRequests: env.EXECUTION_TRIAL_MAX_REQUESTS,
              dailyLimit: env.EXECUTION_TRIAL_DAILY_LIMIT,
              hosts: env.EXECUTION_TRIAL_HOSTS,
            },
            fullAccessEmails: env.EXECUTION_FULL_ACCESS_EMAILS,
            emailOf: accounts.emailOf,
          })
        : null;
  const executionService = createExecutionService({
    httpClient:
      options.httpClient ??
      createSafeHttpClient({ policy: createStrictPolicy({ allowedPorts: exec.allowedPorts }) }),
    limiter: createConcurrencyLimiter({
      perUser: share(exec.maxConcurrentPerUser),
      global: share(exec.maxConcurrentGlobal),
    }),
    limits: {
      defaultTimeoutMs: exec.defaultTimeoutMs,
      maxTimeoutMs: exec.maxTimeoutMs,
      maxResponseBytes: exec.maxResponseBytes,
      maxRedirects: exec.maxRedirects,
    },
    enabled: options.executionEnabled ?? env.EXECUTION_ENABLED,
    recordRun,
    maySend: accounts.maySend,
    ...(trial ? { trial } : {}),
  });

  // Everything below belongs to one workspace. The URL's workspace ID is only a selector:
  // requireWorkspace accepts it only if the signed-in user is a member.
  const workspaceScoped = Router({ mergeParams: true });
  workspaceScoped.use(requireAuth, requireVerified, requireWorkspace);
  workspaceScoped.use(
    '/collections',
    express.json({ limit: JSON_LIMIT_DEFAULT }),
    collectionsRouter,
  );
  workspaceScoped.use('/folders', express.json({ limit: JSON_LIMIT_DEFAULT }), foldersRouter);
  workspaceScoped.use('/requests', express.json({ limit: JSON_LIMIT_REQUESTS }), requestsRouter);
  // Assertions and tests live under a request's URL. A test runs through the same execution service.
  workspaceScoped.use(
    '/requests',
    express.json({ limit: JSON_LIMIT_DEFAULT }),
    createAssertionsRouter(createAssertionsService({ execution: executionService }), {
      rateLimitPerMinute: share(exec.rateLimitPerMinute),
    }),
  );
  workspaceScoped.use(
    '/executions',
    express.json({ limit: JSON_LIMIT_REQUESTS }),
    createExecutionRouter(executionService, { rateLimitPerMinute: share(exec.rateLimitPerMinute) }),
  );
  workspaceScoped.use('/history', historyRouter);
  workspaceScoped.use(
    '/imports',
    express.json({ limit: JSON_LIMIT_IMPORT }),
    createImportsRouter({ importsPerMinute: share(IMPORTS_PER_MINUTE) }),
  );
  workspaceScoped.use(
    '/environments',
    express.json({ limit: JSON_LIMIT_ENVIRONMENTS }),
    environmentsRouter,
  );
  app.use('/api/v1/workspaces/:workspaceId', workspaceScoped);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
