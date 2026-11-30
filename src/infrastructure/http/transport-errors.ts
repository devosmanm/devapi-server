export type TransportErrorCode =
  | 'INVALID_URL'
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_SCHEME'
  | 'BLOCKED_DESTINATION'
  | 'DNS_FAILED'
  | 'CONNECTION_REFUSED'
  | 'CONNECTION_RESET'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'REDIRECT_LIMIT'
  | 'REDIRECT_BLOCKED'
  | 'INVALID_RESPONSE'
  | 'UNSUPPORTED_ENCODING'
  | 'ABORTED'
  | 'NETWORK_ERROR';

/** What the user may see. Deliberately generic: no resolved IP addresses, paths or stack traces. */
export type TransportError = { code: TransportErrorCode; message: string };

const MESSAGES: Record<TransportErrorCode, string> = {
  INVALID_URL: 'The URL is not valid.',
  INVALID_REQUEST: 'The request could not be built because a header or value is not valid.',
  UNSUPPORTED_SCHEME: 'Only http:// and https:// URLs are supported.',
  BLOCKED_DESTINATION:
    'This destination is not allowed. Requests to private, local or reserved addresses are blocked.',
  DNS_FAILED: 'The host name could not be found.',
  CONNECTION_REFUSED: 'The server refused the connection.',
  CONNECTION_RESET: 'The connection was closed unexpectedly.',
  TIMEOUT: 'The request took too long and was stopped.',
  TLS_ERROR: 'The secure connection failed or the certificate could not be verified.',
  REDIRECT_LIMIT: 'The server redirected too many times.',
  REDIRECT_BLOCKED: 'The server redirected to a destination that is not allowed.',
  INVALID_RESPONSE: 'The server sent a response that could not be read.',
  UNSUPPORTED_ENCODING: 'The response uses a content encoding that is not supported.',
  ABORTED: 'The request was cancelled.',
  NETWORK_ERROR: 'The connection failed.',
};

/** Thrown inside the transport. Carries only a code, never details from the network. */
export class TransportFailure extends Error {
  constructor(
    public readonly code: TransportErrorCode,
    options?: ErrorOptions,
  ) {
    super(MESSAGES[code], options);
    this.name = 'TransportFailure';
  }

  toTransportError(): TransportError {
    return { code: this.code, message: MESSAGES[this.code] };
  }
}

export function messageFor(code: TransportErrorCode): string {
  return MESSAGES[code];
}
