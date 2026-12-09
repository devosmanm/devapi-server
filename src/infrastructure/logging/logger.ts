import { pino } from 'pino';
import { env } from '../../config/env.js';
import { serializeError } from './http-serializers.js';

/**
 * Paths whose values must never reach the logs. The application does not log request
 * configurations, stored secrets or keys at all; this list is the safety net in case a future
 * change does, by mistake. Request and response HEADERS in general are never logged (see
 * http-serializers.ts), and anything that records them must use shared/redaction.ts.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.token',
  '*.apiKey',
  // A request configuration, wherever it appears: header values can be credentials.
  'config.headers[*].value',
  '*.config.headers[*].value',
  '*.*.config.headers[*].value',
  // Environment variables, wherever a list of them appears.
  'variables[*].value',
  '*.variables[*].value',
  // Stored secrets and the keys that protect them.
  '*.secret',
  '*.envelope',
  'ENCRYPTION_KEY',
  'SMTP_PASSWORD',
  '*.SMTP_PASSWORD',
  'BREVO_API_KEY',
  '*.BREVO_API_KEY',
  '*.ENCRYPTION_KEY',
  '*.ENCRYPTION_OLD_KEYS',
  '*.encryptionKey',
];

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  // Every { err } the application logs goes through the allow-list above.
  serializers: { err: serializeError },
  ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
});
