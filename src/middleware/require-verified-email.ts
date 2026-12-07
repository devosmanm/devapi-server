import type { RequestHandler } from 'express';
import { AppError } from '../shared/errors/app-error.js';

/**
 * Keeps an account that has not confirmed its address away from all workspace data. Runs after
 * requireAuth, which reads the confirmation from the database with the session, so nothing the
 * browser says can change the answer. `required` is false only when the server cannot send mail
 * (nobody could ever confirm) or the operator switched the rule off.
 */
export function createRequireVerifiedEmail(required: boolean): RequestHandler {
  return (req, _res, next) => {
    if (required && !req.auth?.emailVerified) {
      next(
        new AppError(403, 'EMAIL_NOT_VERIFIED', 'Confirm your email address to use DevAPI Studio.'),
      );
      return;
    }
    next();
  };
}
