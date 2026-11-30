import http from 'node:http';
import https from 'node:https';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { isSensitiveHeaderName } from '../../shared/sensitive-names.js';
import { createDnsResolver, type ResolveFn } from './dns-resolver.js';
import {
  checkDestination,
  sanitizeUrl,
  STRICT_POLICY,
  stripBrackets,
  type DestinationPolicy,
} from './destination-policy.js';
import {
  TransportFailure,
  type TransportError,
  type TransportErrorCode,
} from './transport-errors.js';

// ---- Public types --------------------------------------------------------------------------

export type HttpRequestInput = {
  method: string;
  url: string;
  headers: Record<string, string | string[]>;
  body: Buffer | null;
  /**
   * Names of headers that carry a credential for THIS request (an API key header with a custom
   * name, for example). They are dropped, like Authorization and Cookie, when a redirect leaves
   * the origin they were meant for.
   */
  credentialHeaders?: readonly string[];
};

export type HttpLimits = {
  /** Covers everything: DNS, connecting, TLS, sending, waiting and reading, across all redirects. */
  timeoutMs: number;
  /** Maximum body bytes kept, measured after decompression. */
  maxResponseBytes: number;
  maxRedirects: number;
};

export type RedirectHop = { statusCode: number; url: string };

export type HttpResponse = {
  statusCode: number;
  statusText: string;
  headers: { name: string; value: string }[];
  body: Buffer;
  bodyTruncated: boolean;
  sizeBytes: number;
  finalUrl: string;
};

export type TransportResult =
  | { ok: true; response: HttpResponse; redirects: RedirectHop[]; durationMs: number }
  | { ok: false; error: TransportError; redirects: RedirectHop[]; durationMs: number };

export type { ResolveFn } from './dns-resolver.js';

export type ClientOptions = {
  /** Tests only: a looser policy. The application always uses the default strict policy. */
  policy?: DestinationPolicy;
  /** Tests only: a fake DNS resolver. */
  resolve?: ResolveFn;
  /** Tests only: an extra trusted certificate authority. Certificate checks are never switched off. */
  tlsCa?: string | Buffer;
};

export type SafeHttpClient = {
  execute: (
    input: HttpRequestInput,
    limits: HttpLimits,
    signal?: AbortSignal,
  ) => Promise<TransportResult>;
};

// ---- Helpers -------------------------------------------------------------------------------

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DESTINATION_PROBLEMS = new Set<TransportErrorCode>([
  'BLOCKED_DESTINATION',
  'INVALID_URL',
  'UNSUPPORTED_SCHEME',
]);
const HOP_BY_HOP_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding']);

const defaultResolve: ResolveFn = createDnsResolver();

const TLS_ERROR_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'EPROTO',
]);

/** Turns anything thrown by Node's networking into one of our safe, generic error codes. */
function classifyError(error: unknown): TransportFailure {
  if (error instanceof TransportFailure) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  const name = (error as Error | undefined)?.name ?? '';

  let mapped: TransportErrorCode = 'NETWORK_ERROR';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA') mapped = 'DNS_FAILED';
  else if (code === 'ECONNREFUSED') mapped = 'CONNECTION_REFUSED';
  else if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED')
    mapped = 'CONNECTION_RESET';
  else if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') mapped = 'TIMEOUT';
  else if (TLS_ERROR_CODES.has(code) || code.startsWith('ERR_SSL')) mapped = 'TLS_ERROR';
  else if (code.startsWith('HPE_')) mapped = 'INVALID_RESPONSE';
  else if (code === 'ERR_INVALID_CHAR' || code === 'ERR_INVALID_HTTP_TOKEN')
    mapped = 'INVALID_REQUEST';
  else if (name === 'AbortError') mapped = 'ABORTED';
  return new TransportFailure(mapped, { cause: error });
}

/**
 * The only place a hostname becomes an IP address for an outbound connection. Resolution and
 * validation happen together, here, and the address returned is the address connected to. There
 * is no second lookup, so a DNS answer cannot change between the check and the connection
 * (DNS rebinding). If any answer is not allowed, the whole host is refused.
 */
function createLookup(resolve: ResolveFn, policy: DestinationPolicy) {
  return (
    hostname: string,
    options: LookupOptions,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    resolve(hostname).then(
      (answers) => {
        if (answers.length === 0) {
          const notFound: NodeJS.ErrnoException = new Error('not found');
          notFound.code = 'ENOTFOUND';
          callback(notFound, []);
          return;
        }
        if (!answers.every((answer) => policy.isAddressAllowed(answer.address))) {
          callback(new TransportFailure('BLOCKED_DESTINATION'), []);
          return;
        }
        const wanted = options.family === 4 || options.family === 6 ? options.family : 0;
        const usable = wanted === 0 ? answers : answers.filter((a) => a.family === wanted);
        const first = usable[0];
        if (!first) {
          const notFound: NodeJS.ErrnoException = new Error('no address of that family');
          notFound.code = 'ENOTFOUND';
          callback(notFound, []);
          return;
        }
        if (options.all)
          callback(
            null,
            usable.map((a) => ({ address: a.address, family: a.family })),
          );
        else callback(null, first.address, first.family);
      },
      (error: unknown) => callback(error as NodeJS.ErrnoException, []),
    );
  };
}

function isSameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port;
}

function headerNames(headers: Record<string, unknown>): string[] {
  return Object.keys(headers).map((name) => name.toLowerCase());
}

function withDefaultHeaders(
  headers: Record<string, string | string[]>,
  body: Buffer | null,
): Record<string, string | string[]> {
  const present = new Set(headerNames(headers));
  const result: Record<string, string | string[]> = { ...headers };
  if (!present.has('user-agent')) result['User-Agent'] = 'DevAPI-Studio/1.0';
  if (!present.has('accept')) result['Accept'] = '*/*';
  // Only encodings we can decode, with a hard cap on the decoded size.
  result['Accept-Encoding'] = 'gzip, deflate, br';
  result['Connection'] = 'close'; // one request per connection: nothing is reused across destinations
  if (body) result['Content-Length'] = String(body.length);
  return result;
}

// ---- One request, no redirects -------------------------------------------------------------

type OnceOutcome =
  | { kind: 'redirect'; statusCode: number; location: string }
  | {
      kind: 'response';
      statusCode: number;
      statusText: string;
      headers: { name: string; value: string }[];
      body: Buffer;
      truncated: boolean;
    };

function decoderFor(layer: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  switch (layer) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'identity':
    case '':
      return null;
    default:
      throw new TransportFailure('UNSUPPORTED_ENCODING');
  }
}

/** Reads the body, decompressing, and stops as soon as `maxBytes` of decoded data is reached. */
function readBody(
  response: http.IncomingMessage,
  maxBytes: number,
): Promise<{ body: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
    const layers = encoding
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .reverse();
    if (layers.length > 2) {
      reject(new TransportFailure('UNSUPPORTED_ENCODING'));
      return;
    }

    const streams: Readable[] = [response];
    let source: Readable = response;
    try {
      for (const layer of layers) {
        const decoder = decoderFor(layer);
        if (!decoder) continue;
        decoder.on('error', (error) =>
          finish(new TransportFailure('INVALID_RESPONSE', { cause: error })),
        );
        source = source.pipe(decoder);
        streams.push(decoder);
      }
    } catch (error) {
      reject(error);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    function finish(error?: unknown, truncated = false): void {
      if (settled) return;
      settled = true;
      for (const stream of streams) stream.destroy();
      if (error) reject(error);
      else resolve({ body: Buffer.concat(chunks), truncated });
    }

    source.on('data', (chunk: Buffer) => {
      const room = maxBytes - total;
      if (chunk.length > room) {
        // More data than allowed: keep what fits, stop reading, and report truncation.
        if (room > 0) chunks.push(chunk.subarray(0, room));
        total += Math.max(room, 0);
        finish(undefined, true);
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    source.on('end', () => finish());
    source.on('error', (error) => finish(error));
    response.on('error', (error) => finish(error));
    response.on('aborted', () => finish(new TransportFailure('CONNECTION_RESET')));
  });
}

function requestOnce(
  url: URL,
  input: { method: string; headers: Record<string, string | string[]>; body: Buffer | null },
  maxResponseBytes: number,
  deps: { policy: DestinationPolicy; resolve: ResolveFn; tlsCa: string | Buffer | undefined },
  signal: AbortSignal,
): Promise<OnceOutcome> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const hostname = stripBrackets(url.hostname);
    const port = url.port === '' ? (isHttps ? 443 : 80) : Number(url.port);

    let request: http.ClientRequest;
    try {
      request = (isHttps ? https : http).request(
        {
          hostname,
          port,
          path: `${url.pathname}${url.search}`,
          method: input.method,
          headers: withDefaultHeaders(input.headers, input.body),
          agent: false, // a fresh connection, never shared
          lookup: createLookup(deps.resolve, deps.policy),
          signal,
          ...(isHttps && deps.tlsCa ? { ca: deps.tlsCa } : {}),
        },
        (response) => {
          const statusCode = response.statusCode ?? 0;
          const location = response.headers.location;
          if (REDIRECT_STATUSES.has(statusCode) && typeof location === 'string') {
            response.destroy(); // the redirect body is not needed
            resolve({ kind: 'redirect', statusCode, location });
            return;
          }

          readBody(response, maxResponseBytes).then(({ body, truncated }) => {
            const headers: { name: string; value: string }[] = [];
            for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
              const name = response.rawHeaders[i] as string;
              if (!HOP_BY_HOP_RESPONSE_HEADERS.has(name.toLowerCase())) {
                headers.push({ name, value: response.rawHeaders[i + 1] as string });
              }
            }
            resolve({
              kind: 'response',
              statusCode,
              statusText: response.statusMessage ?? '',
              headers,
              body,
              truncated,
            });
          }, reject);
        },
      );
    } catch (error) {
      reject(error);
      return;
    }

    // Second line of defence: confirm the address actually connected to is allowed, before any
    // request data is sent. For IP-literal URLs this is the only DNS-free check at connect time.
    request.on('socket', (socket) => {
      socket.once('connect', () => {
        const remote = socket.remoteAddress;
        if (remote && !deps.policy.isAddressAllowed(remote)) {
          request.destroy(new TransportFailure('BLOCKED_DESTINATION'));
        }
      });
    });
    request.on('error', reject);
    request.end(input.body ?? undefined);
  });
}

// ---- The client: redirects, deadline, cancellation -----------------------------------------

export function createSafeHttpClient(options: ClientOptions = {}): SafeHttpClient {
  const policy = options.policy ?? STRICT_POLICY;
  const resolve = options.resolve ?? defaultResolve;
  const tlsCa = options.tlsCa;

  async function execute(
    input: HttpRequestInput,
    limits: HttpLimits,
    externalSignal?: AbortSignal,
  ): Promise<TransportResult> {
    const startedAt = performance.now();
    const redirects: RedirectHop[] = [];
    const elapsed = () => Math.round(performance.now() - startedAt);

    // One deadline for the whole operation, plus cancellation by the caller.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new TransportFailure('TIMEOUT')),
      limits.timeoutMs,
    );
    const onCallerAbort = () => controller.abort(new TransportFailure('ABORTED'));
    if (externalSignal?.aborted) onCallerAbort();
    else externalSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      let method = input.method;
      let body = input.body;
      let headers = { ...input.headers };
      const extraCredentialHeaders = new Set(
        (input.credentialHeaders ?? []).map((n) => n.toLowerCase()),
      );
      let current = input.url;

      for (let hop = 0; hop <= limits.maxRedirects; hop += 1) {
        // Every hop, the original request and each redirect target, gets the full check.
        let url: URL;
        let outcome: OnceOutcome;
        try {
          url = checkDestination(current, policy);
          outcome = await requestOnce(
            url,
            { method, headers, body },
            limits.maxResponseBytes,
            { policy, resolve, tlsCa },
            controller.signal,
          );
        } catch (error) {
          // A redirect that leads somewhere refused is reported as such, whichever check caught it
          // (the URL rules before connecting, or the address check at connection time).
          const failure = classifyError(error);
          if (hop > 0 && DESTINATION_PROBLEMS.has(failure.code)) {
            throw new TransportFailure('REDIRECT_BLOCKED', { cause: error });
          }
          throw failure;
        }

        if (outcome.kind === 'response') {
          return {
            ok: true,
            response: {
              statusCode: outcome.statusCode,
              statusText: outcome.statusText,
              headers: outcome.headers,
              body: outcome.body,
              bodyTruncated: outcome.truncated,
              sizeBytes: outcome.body.length,
              finalUrl: sanitizeUrl(url),
            },
            redirects,
            durationMs: elapsed(),
          };
        }

        // A redirect. Follow it by hand, so each target is checked like a brand-new request.
        if (hop === limits.maxRedirects) throw new TransportFailure('REDIRECT_LIMIT');
        redirects.push({ statusCode: outcome.statusCode, url: sanitizeUrl(url) });

        let next: URL;
        try {
          next = new URL(outcome.location, url);
        } catch {
          throw new TransportFailure('INVALID_RESPONSE');
        }

        // Method and body rules follow what browsers do.
        const turnsIntoGet =
          outcome.statusCode === 303
            ? method !== 'HEAD'
            : (outcome.statusCode === 301 || outcome.statusCode === 302) && method === 'POST';
        if (turnsIntoGet) {
          method = 'GET';
          body = null;
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => !['content-type', 'content-length'].includes(name.toLowerCase()),
            ),
          );
        }
        // Credentials stay with the origin they were meant for. "Credential" is the same shared
        // definition used for storing and redacting (Authorization, Cookie, API-key headers...).
        if (!isSameOrigin(url, next)) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) =>
                !isSensitiveHeaderName(name) && !extraCredentialHeaders.has(name.toLowerCase()),
            ),
          );
        }
        current = next.href;
      }
      throw new TransportFailure('REDIRECT_LIMIT'); // unreachable, keeps the compiler honest
    } catch (error) {
      // If the deadline or the caller stopped us, report that, whatever error Node raised.
      const failure =
        controller.signal.aborted && controller.signal.reason instanceof TransportFailure
          ? controller.signal.reason
          : classifyError(error);
      return { ok: false, error: failure.toTransportError(), redirects, durationMs: elapsed() };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  return { execute };
}
