import type { TransportError } from '../../infrastructure/http/transport-errors.js';
import type { ExtractionDto } from './extract-values.js';

export type ExecutionResponseDto = {
  statusCode: number;
  statusText: string;
  /** Every header, in order, repeated headers (such as Set-Cookie) kept separate. */
  headers: { name: string; value: string }[];
  contentType: string | null;
  /** The body as text. Null for binary content, which is not shown. */
  bodyText: string | null;
  bodyIsBinary: boolean;
  bodyTruncated: boolean;
  sizeBytes: number;
  /** Where the response came from after redirects: origin and path only, never a query string. */
  finalUrl: string;
};

/**
 * "response": the server answered (any status, including 404 and 500).
 * "transport_error": no answer could be obtained (blocked, DNS, timeout, TLS, and so on).
 * Both are returned with HTTP 200 from our API; the field tells them apart.
 */
export type ExecutionResultDto = {
  outcome: 'response' | 'transport_error';
  durationMs: number;
  redirects: { statusCode: number; url: string }[];
  response?: ExecutionResponseDto;
  transportError?: TransportError;
  /** What happened to each "save a value from the response" row, when the request has any. */
  extractions?: ExtractionDto[];
};
