import { hashPassword, verifyPassword } from '../../infrastructure/crypto/password.js';
import {
  generateSessionToken,
  hashSessionToken,
} from '../../infrastructure/crypto/session-token.js';
import { prisma, TRANSACTION_OPTIONS } from '../../infrastructure/database/prisma.js';
import { EmailError, type Mailer } from '../../infrastructure/email/mailer.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import { deleteWorkspacesCreatedBy } from '../workspaces/index.js';
import {
  confirmEmailWithToken,
  deleteUserRow,
  findAccountByEmail,
  findAccountById,
  findUsableToken,
  lockUserRow,
  replaceToken,
  resetPasswordWithToken,
} from './account.repository.js';
import { confirmationEmail, passwordChangedEmail, passwordResetEmail } from './account.emails.js';
import type { PasswordResetInput } from './auth.schema.js';
import { createTwoStepService } from './two-step.service.js';

const MINUTE_MS = 60 * 1000;
export const RESET_LINK_MINUTES = 30;
export const CONFIRM_LINK_HOURS = 24;
/** Links of one kind an account can ask for in an hour, so a mailbox cannot be flooded. */
export const LINKS_PER_HOUR = 3;

const badLink = () =>
  new AppError(
    400,
    'VALIDATION_ERROR',
    'This link is not valid or has expired. Ask for a new one.',
  );

// Only the kind of error, and a mailer's safe code: a message could echo an address or a value.
const failure = (err: unknown) => ({
  errorName: err instanceof Error ? err.name : 'UnknownError',
  ...(err instanceof EmailError ? { reason: err.reason } : {}),
});

export type AccountService = ReturnType<typeof createAccountService>;

export function createAccountService(deps: {
  /** Null when this server cannot send mail. */
  mailer: Mailer | null;
  appOrigin: string;
  requireVerifiedEmail: boolean;
}) {
  const emailEnabled = deps.mailer !== null;

  function mailer(): Mailer {
    if (!deps.mailer) {
      throw new AppError(
        503,
        'EMAIL_UNAVAILABLE',
        'This server cannot send email. Ask whoever runs it for help.',
      );
    }
    return deps.mailer;
  }

  const appAddress = deps.appOrigin.replace(/\/+$/, '');

  /**
   * The token travels in the part after "#", which browsers never send to a server, so it does
   * not end up in access logs or Referer headers.
   */
  const linkTo = (path: string, token: string) => `${appAddress}${path}#token=${token}`;

  /** A new link of one kind, or null when the account has asked too often. */
  async function newToken(
    userId: string,
    purpose: 'PASSWORD_RESET' | 'EMAIL_VERIFICATION',
    lifetimeMs: number,
  ): Promise<string | null> {
    const token = generateSessionToken();
    const now = new Date();
    const stored = await replaceToken({
      userId,
      purpose,
      tokenHash: hashSessionToken(token),
      expiresAt: new Date(now.getTime() + lifetimeMs),
      now,
      perHour: LINKS_PER_HOUR,
    });
    return stored ? token : null;
  }

  /** For work whose outcome must not change (or delay) the answer. Failures are only logged. */
  function inBackground(event: string, work: () => Promise<void>): void {
    work().catch((err: unknown) => {
      logger.error({ event, ...failure(err) }, 'Could not send an account email');
    });
  }

  async function sendConfirmation(userId: string): Promise<'sent' | 'already' | 'too_often'> {
    const sender = mailer();
    const user = await findAccountById(userId);
    if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    if (user.emailVerifiedAt) return 'already';
    const token = await newToken(userId, 'EMAIL_VERIFICATION', CONFIRM_LINK_HOURS * 60 * MINUTE_MS);
    if (!token) return 'too_often';
    try {
      await sender.send(
        confirmationEmail(user.email, linkTo('/verify-email', token), CONFIRM_LINK_HOURS),
      );
    } catch (err) {
      logger.error(
        { event: 'confirmation_email_failed', ...failure(err) },
        'Could not send an account email',
      );
      throw new AppError(503, 'EMAIL_UNAVAILABLE', 'The email could not be sent. Try again later.');
    }
    return 'sent';
  }

  return {
    emailEnabled,
    twoStep: createTwoStepService({ mailer: deps.mailer }),
    verificationRequired: deps.requireVerifiedEmail,

    /** After registering: the account exists whether or not the message gets through. */
    welcome(userId: string): void {
      if (!emailEnabled) return;
      inBackground('confirmation_email_failed', async () => {
        await sendConfirmation(userId);
      });
    },

    async requestConfirmation(userId: string): Promise<void> {
      if ((await sendConfirmation(userId)) === 'too_often') {
        throw new AppError(
          429,
          'RATE_LIMITED',
          'Several links were sent already. Check your inbox, or try again in an hour.',
        );
      }
    },

    async confirmEmail(token: string): Promise<void> {
      if (!(await confirmEmailWithToken(hashSessionToken(token), new Date()))) throw badLink();
    },

    /**
     * Always answers the same, at once, whether or not an account exists for the address: the
     * looking up and sending happen afterwards, so neither the reply nor its timing tells.
     */
    requestPasswordReset(email: string): void {
      const sender = mailer();
      inBackground('password_reset_email_failed', async () => {
        const user = await findAccountByEmail(email);
        if (!user) return;
        const token = await newToken(user.id, 'PASSWORD_RESET', RESET_LINK_MINUTES * MINUTE_MS);
        if (!token) return;
        const link = linkTo('/reset-password', token);
        await sender.send(passwordResetEmail(user.email, link, RESET_LINK_MINUTES));
      });
    },

    async resetPassword(input: PasswordResetInput): Promise<void> {
      const tokenHash = hashSessionToken(input.token);
      // Checked first so that a made-up link never costs a password hash.
      if (!(await findUsableToken(tokenHash, 'PASSWORD_RESET', new Date()))) throw badLink();
      const passwordHash = await hashPassword(input.password);
      const user = await resetPasswordWithToken(tokenHash, passwordHash, new Date());
      if (!user) throw badLink();
      if (deps.mailer) {
        const sender = deps.mailer;
        const resetPage = `${appAddress}/forgot-password`;
        inBackground('password_changed_email_failed', () =>
          sender.send(passwordChangedEmail(user.email, resetPage)),
        );
      }
    },

    /**
     * Deletes the account and everything in the workspaces it created, in one transaction. There
     * is no way back, so the password is asked for again: a stolen session alone cannot do it.
     */
    async deleteAccount(userId: string, password: string): Promise<void> {
      const user = await findAccountById(userId);
      if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
      if (!(await verifyPassword(user.passwordHash, password))) {
        throw new AppError(400, 'VALIDATION_ERROR', 'The password is not correct.', [
          { field: 'password', message: 'The password is not correct.' },
        ]);
      }
      await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        await deleteWorkspacesCreatedBy(tx, userId);
        await deleteUserRow(tx, userId);
      }, TRANSACTION_OPTIONS);
    },

    /** The account's address (stored lowercase), or null when the account no longer exists. */
    emailOf: async (userId: string): Promise<string | null> => {
      const user = await findAccountById(userId);
      return user?.email ?? null;
    },

    /** Whether this account may send requests yet. */
    maySend: async (userId: string): Promise<boolean> => {
      if (!deps.requireVerifiedEmail) return true;
      const user = await findAccountById(userId);
      return user?.emailVerifiedAt != null;
    },
  };
}
