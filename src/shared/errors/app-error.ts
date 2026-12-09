export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'LIMIT_EXCEEDED'
  | 'PAYLOAD_TOO_LARGE'
  | 'EXECUTION_DISABLED'
  | 'TRIAL_DESTINATION'
  | 'TRIAL_ENDED'
  | 'TRIAL_LIMIT'
  | 'TRIAL_FULL'
  | 'EMAIL_UNAVAILABLE'
  | 'EMAIL_NOT_VERIFIED'
  | 'INTERNAL_ERROR';

export type FieldError = { field: string; message: string };

/** An expected, safe-to-show error. Anything else is treated as an unexpected 500. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: FieldError[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AppError';
  }
}
