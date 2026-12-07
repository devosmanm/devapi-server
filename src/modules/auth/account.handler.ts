import type { Request, RequestHandler } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import type { AccountService } from './account.service.js';
import { clearSessionCookie } from './auth.cookie.js';
import {
  deleteAccountSchema,
  emailConfirmationSchema,
  passwordResetRequestSchema,
  passwordResetSchema,
} from './auth.schema.js';

// The user comes from the verified session, never from the request.
function userId(req: Request): string {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  return req.auth.userId;
}

export function createAccountHandlers(accounts: AccountService) {
  const requestPasswordReset: RequestHandler = (req, res) => {
    const { email } = passwordResetRequestSchema.parse(req.body);
    accounts.requestPasswordReset(email);
    // The same answer for every address. The usual envelope: the app expects a body.
    res.status(202).json({ data: null });
  };

  const resetPassword: RequestHandler = async (req, res) => {
    await accounts.resetPassword(passwordResetSchema.parse(req.body));
    // Every session ended, including one this browser may hold.
    clearSessionCookie(res);
    res.status(204).end();
  };

  const requestConfirmation: RequestHandler = async (req, res) => {
    await accounts.requestConfirmation(userId(req));
    res.status(202).json({ data: null });
  };

  const confirmEmail: RequestHandler = async (req, res) => {
    await accounts.confirmEmail(emailConfirmationSchema.parse(req.body).token);
    res.status(204).end();
  };

  const deleteAccount: RequestHandler = async (req, res) => {
    const id = userId(req);
    await accounts.deleteAccount(id, deleteAccountSchema.parse(req.body).password);
    clearSessionCookie(res);
    res.status(204).end();
  };

  return { requestPasswordReset, resetPassword, requestConfirmation, confirmEmail, deleteAccount };
}
