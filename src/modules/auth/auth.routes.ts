import type { Request } from 'express';
import { Router } from 'express';
import { env } from '../../config/env.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { createAccountHandlers } from './account.handler.js';
import type { AccountService } from './account.service.js';
import { createAuthHandlers, logout, putPassword } from './auth.handler.js';
import { createTwoStepHandlers } from './two-step.handler.js';

/** The email of a sign-in attempt, as the account is looked up. Empty when there is none. */
function emailOf(req: Request): string {
  const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
}

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export function createAuthRouter(accounts: AccountService): Router {
  const router = Router();
  const handlers = createAuthHandlers(accounts);
  const account = createAccountHandlers(accounts);
  const twoStep = createTwoStepHandlers(accounts.twoStep);

  const limiter = () =>
    createRateLimiter({ windowMs: FIFTEEN_MINUTES_MS, limit: env.AUTH_RATE_LIMIT_MAX });
  const credentialLimiter = limiter();
  // Wrong passwords are also counted per email, so guessing from many addresses does not help.
  // Unknown emails are counted the same way, so this never tells who has an account.
  const accountLimiter = createRateLimiter({
    windowMs: FIFTEEN_MINUTES_MS,
    limit: env.AUTH_ACCOUNT_RATE_LIMIT_MAX,
    key: emailOf,
    skip: (req) => emailOf(req) === '',
    countOnlyStatus: 401,
  });
  // Counted apart, so asking for a reset link does not use up sign-in attempts.
  const recoveryLimiter = limiter();
  // The code step has its own count; each sign-in also allows only a few tries (the service).
  const codeLimiter = limiter();

  router.post('/register', credentialLimiter, handlers.register);
  router.post('/login', credentialLimiter, accountLimiter, handlers.login);
  router.post('/logout', logout);
  router.get('/me', requireAuth, handlers.me);
  // Guessing the current password is rate limited like signing in.
  router.put('/password', requireAuth, credentialLimiter, putPassword);

  router.post('/password-reset/request', recoveryLimiter, account.requestPasswordReset);
  router.post('/password-reset/confirm', recoveryLimiter, account.resetPassword);
  router.post(
    '/email-confirmation/request',
    requireAuth,
    recoveryLimiter,
    account.requestConfirmation,
  );
  router.post('/email-confirmation/confirm', recoveryLimiter, account.confirmEmail);
  router.post('/account/delete', requireAuth, credentialLimiter, account.deleteAccount);

  router.post('/login/code', codeLimiter, twoStep.signInWithCode);
  router.post('/login/code/resend', codeLimiter, twoStep.resendCode);
  router.get('/two-step', requireAuth, twoStep.status);
  router.post('/two-step/start', requireAuth, credentialLimiter, twoStep.start);
  router.post('/two-step/enable', requireAuth, codeLimiter, twoStep.enable);
  router.post('/two-step/disable', requireAuth, credentialLimiter, twoStep.disable);
  router.post('/two-step/recovery-codes', requireAuth, credentialLimiter, twoStep.recoveryCodes);
  return router;
}
