import type { SafeHttpClient } from '../../infrastructure/http/safe-http-client.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import { resolveEnvironmentVariables, setVariableValues } from '../environments/index.js';
import type { HistoryRecorder } from '../history/index.js';
import { resolveExecutionSource, type ExtractRule } from '../requests/index.js';
import type { ConcurrencyLimiter } from './concurrency-limiter.js';
import type { ExecutionRequestInput } from './execution.schema.js';
import { pullValues, type ExtractionDto, type ResponseForExtraction } from './extract-values.js';
import type { ExecutionResultDto } from './execution.types.js';
import { prepareRequest } from './prepare-request.js';
import { describeBody } from './response-body.js';
import { redactResponseHeaders } from './response-headers.js';
import { isTrialHost, trialDestinationError, type TrialGate } from './trial.js';

/** The limits that apply to every execution. Built from validated server configuration. */
export type ExecutionLimits = {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
};

export type ExecutionDeps = {
  httpClient: SafeHttpClient;
  limiter: ConcurrencyLimiter;
  limits: ExecutionLimits;
  /** The master switch. When false nothing is ever sent, whatever else is configured. */
  enabled: boolean;
  /** Saves a sanitized record of each run. Failing to save never changes what the user gets. */
  recordRun: HistoryRecorder;
  /** When given, answers whether this user's account may send yet (address confirmation). */
  maySend?: (userId: string) => Promise<boolean>;
  /**
   * The free trial for a public demo. When given, every account that is not listed as full access
   * is limited to a short window, a few requests and approved test sites, with no redirects.
   */
  trial?: TrialGate;
};

type ExecuteArgs = {
  userId: string;
  workspaceId: string;
  input: ExecutionRequestInput;
  /** Aborted when the caller goes away, so the outbound request is stopped too. */
  signal: AbortSignal;
};

/** The host of an address, or an empty text when it cannot be read (which no list contains). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Only the kind of error is logged: its message could echo values from the query that failed.
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'UnknownError';
}

/**
 * Copies the values the request's "save from response" rows point at into the selected
 * environment. Best effort, like history: the user already has the response, so a problem here is
 * reported per row and never turns a good response into an error.
 */
async function saveExtractions(
  args: { workspaceId: string; userId: string; environmentId: string | undefined },
  rules: readonly ExtractRule[],
  response: ResponseForExtraction,
): Promise<ExtractionDto[]> {
  const pulled = pullValues(rules, response);
  const entries = pulled.flatMap((item) =>
    item.ok ? [{ key: item.rule.variable, value: item.value, isSecret: item.rule.secret }] : [],
  );
  let saved = new Map<string, 'saved' | 'limit' | 'failed'>();
  let failed = false;
  if (args.environmentId !== undefined && entries.length > 0) {
    try {
      saved = await setVariableValues(args.workspaceId, args.environmentId, entries);
    } catch (err) {
      failed = true;
      // Only the kind of error: its message could echo a value.
      logger.error(
        {
          event: 'extraction_save_failed',
          userId: args.userId,
          workspaceId: args.workspaceId,
          errorName: errorName(err),
        },
        'Could not save values from a response',
      );
    }
  }
  return pulled.map((item): ExtractionDto => {
    const base = { variable: item.rule.variable, secret: item.rule.secret };
    if (!item.ok) return { ...base, status: item.status };
    if (args.environmentId === undefined) return { ...base, status: 'no_environment' };
    return { ...base, status: failed ? 'failed' : (saved.get(item.rule.variable) ?? 'failed') };
  });
}

export function createExecutionService(deps: ExecutionDeps) {
  async function execute({
    userId,
    workspaceId,
    input,
    signal,
  }: ExecuteArgs): Promise<ExecutionResultDto> {
    if (!deps.enabled) {
      throw new AppError(
        503,
        'EXECUTION_DISABLED',
        'Sending requests is turned off on this server.',
      );
    }

    if (deps.maySend && !(await deps.maySend(userId))) {
      throw new AppError(
        403,
        'EMAIL_NOT_VERIFIED',
        'Confirm your email address before sending requests. You can ask for a new link in Settings.',
      );
    }

    // Decided from the verified session's account, before anything is read or decrypted.
    const trial = deps.trial && !(await deps.trial.isFullAccess(userId)) ? deps.trial : null;

    // Take a slot BEFORE touching any stored credential, so a refused call never decrypts anything.
    const release = deps.limiter.acquire(userId);
    if (!release) {
      throw new AppError(
        429,
        'RATE_LIMITED',
        'Too many requests are already running. Wait for one to finish and try again.',
      );
    }

    let source: Awaited<ReturnType<typeof resolveExecutionSource>>;
    let prepared: ReturnType<typeof prepareRequest>;
    let result: Awaited<ReturnType<SafeHttpClient['execute']>>;
    try {
      // What to send: a saved request or the snapshot of the editor. The workspace comes from the
      // verified session, and stored credentials are decrypted here, in memory, only now.
      source = await resolveExecutionSource(workspaceId, input);
      // Environment secrets are decrypted here too, in memory, only now.
      const environment =
        input.environmentId !== undefined
          ? await resolveEnvironmentVariables(workspaceId, input.environmentId)
          : null;
      prepared = prepareRequest({
        ...(environment
          ? { variables: environment.variables, environmentName: environment.name }
          : {}),
        method: source.method,
        urlTemplate: source.urlTemplate,
        config: source.config,
        timeouts: { defaultMs: deps.limits.defaultTimeoutMs, maxMs: deps.limits.maxTimeoutMs },
      });

      // A trial account reaches approved test sites only. This is checked on the final address
      // (after variables), before the request is counted against the trial.
      if (trial) {
        if (!isTrialHost(hostOf(prepared.url), trial.settings.hosts)) {
          throw trialDestinationError(trial.settings);
        }
        await trial.consume(userId);
      }

      result = await deps.httpClient.execute(
        {
          method: prepared.method,
          url: prepared.url,
          headers: prepared.headers,
          body: prepared.body,
          // Headers the auth setting added: dropped on a redirect to another origin.
          credentialHeaders: prepared.credentialHeaders,
        },
        {
          timeoutMs: prepared.timeoutMs,
          maxResponseBytes: deps.limits.maxResponseBytes,
          // No redirects in a trial: an approved site must not be able to send the request on to
          // another one. The 3xx answer is shown as it is.
          maxRedirects: trial ? 0 : deps.limits.maxRedirects,
        },
        signal,
      );
    } finally {
      release();
    }

    // One audit line per execution. Host only: no path, query string, headers or bodies,
    // because any of those can hold credentials.
    logger.info(
      {
        event: 'request_executed',
        userId,
        workspaceId,
        method: prepared.method,
        // A secret variable in the URL could be part of the host: then nothing is logged.
        host: prepared.secretInUrl ? '[hidden]' : new URL(prepared.url).hostname,
        outcome: result.ok ? 'response' : 'transport_error',
        ...(result.ok
          ? { statusCode: result.response.statusCode, sizeBytes: result.response.sizeBytes }
          : { errorCode: result.error.code }),
        durationMs: result.durationMs,
      },
      'Request executed',
    );

    // Best effort: the user already has their answer, so a history problem must not take it away.
    // Only fixed, non-sensitive fields are passed; the history module keeps origin and path only.
    try {
      await deps.recordRun({
        workspaceId,
        userId,
        savedRequest: source.savedRequest,
        method: source.method,
        url: prepared.historyUrl, // never `prepared.url`: it may hold secret variable values
        outcome: result.ok ? 'response' : 'transport_error',
        statusCode: result.ok ? result.response.statusCode : null,
        durationMs: result.durationMs,
        responseBytes: result.ok ? result.response.sizeBytes : null,
        bodyTruncated: result.ok ? result.response.bodyTruncated : false,
        errorCode: result.ok ? null : result.error.code,
        redirectCount: result.redirects.length,
      });
    } catch (err) {
      logger.error(
        { event: 'history_record_failed', userId, workspaceId, errorName: errorName(err) },
        'Could not save request history',
      );
    }

    if (!result.ok) {
      return {
        outcome: 'transport_error',
        durationMs: result.durationMs,
        redirects: result.redirects,
        transportError: result.error,
      };
    }

    const { response } = result;
    const contentType = response.headers.find((h) => h.name.toLowerCase() === 'content-type');
    const rules = source.config.extract ?? [];
    const extractions =
      rules.length > 0
        ? await saveExtractions(
            { workspaceId, userId, environmentId: input.environmentId },
            rules,
            {
              headers: response.headers,
              body: response.body,
              bodyTruncated: response.bodyTruncated,
              contentType: contentType?.value ?? null,
            },
          )
        : undefined;
    const body = describeBody(response.body, contentType?.value ?? null);
    return {
      outcome: 'response',
      durationMs: result.durationMs,
      redirects: result.redirects,
      response: {
        statusCode: response.statusCode,
        statusText: response.statusText,
        // Credentials in response headers (Set-Cookie and others) never leave the server.
        headers: redactResponseHeaders(response.headers),
        contentType: contentType?.value ?? null,
        bodyText: body.text,
        bodyIsBinary: body.isBinary,
        bodyTruncated: response.bodyTruncated,
        sizeBytes: response.sizeBytes,
        finalUrl: response.finalUrl,
      },
      ...(extractions ? { extractions } : {}),
    };
  }

  return { execute };
}

export type ExecutionService = ReturnType<typeof createExecutionService>;
