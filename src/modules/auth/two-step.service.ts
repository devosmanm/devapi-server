import { verifyPassword } from '../../infrastructure/crypto/password.js';
import {
  generateSessionToken,
  hashSessionToken,
} from '../../infrastructure/crypto/session-token.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import { EmailError, type EmailMessage, type Mailer } from '../../infrastructure/email/mailer.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { AppError } from '../../shared/errors/app-error.js';
import { backupCodeUsedEmail, twoStepChangedEmail, twoStepCodeEmail } from './account.emails.js';
import {
  emailCodeHash,
  newEmailCode,
  newRecoveryCode,
  readTypedCode,
  RECOVERY_CODE_COUNT,
  recoveryCodeHash,
  sameHash,
} from './two-step.codes.js';
import {
  countRecoveryCodes,
  createChallenge,
  disableTwoStep,
  enableTwoStep,
  findTwoStepAccount,
  finishChallenge,
  renewCode,
  renewRecoveryCodes,
  takeAttempt,
  consumeRecoveryCode,
} from './two-step.repository.js';

// Two-step sign-in: after the password, a code sent to the account's email address (or one of
// the backup codes made when it was switched on).

const MINUTE_MS = 60 * 1000;
export const CODE_MINUTES = 10;
/** Wrong tries allowed for one sign-in before it has to be started again. */
export const MAX_ATTEMPTS = 5;
/** Messages one sign-in may send (the first and two more). */
export const MAX_SENDS = 3;
/** Sign-ins an account may start in an hour: limits both guessing and mail. */
export const CHALLENGES_PER_HOUR = 10;

const startAgain = () =>
  new AppError(
    400,
    'VALIDATION_ERROR',
    'This code can no longer be used. Start again to get a new one.',
  );
const wrongCode = () =>
  new AppError(400, 'VALIDATION_ERROR', 'That code is not right.', [
    { field: 'code', message: 'That code is not right.' },
  ]);
const tooOften = () =>
  new AppError(
    429,
    'RATE_LIMITED',
    'Too many codes were requested for this account. Try again in an hour.',
  );

export type TwoStepService = ReturnType<typeof createTwoStepService>;

export function createTwoStepService(deps: { mailer: Mailer | null }) {
  /** True when the message left. A failure is logged by its safe code only. */
  async function send(message: EmailMessage, event: string): Promise<boolean> {
    if (!deps.mailer) return false;
    try {
      await deps.mailer.send(message);
      return true;
    } catch (err) {
      logger.error(
        {
          event,
          errorName: err instanceof Error ? err.name : 'UnknownError',
          ...(err instanceof EmailError ? { reason: err.reason } : {}),
        },
        'Could not send a two-step sign-in email',
      );
      return false;
    }
  }

  /** For notices: they must not delay or change the answer. */
  const notify = (message: EmailMessage) => void send(message, 'two_step_notice_failed');

  async function account(userId: string) {
    const found = await findTwoStepAccount(userId);
    if (!found) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    return found;
  }

  /** Changing this setting takes the password again: a stolen session alone cannot. */
  async function accountWithPassword(userId: string, password: string) {
    const found = await account(userId);
    if (!(await verifyPassword(found.passwordHash, password))) {
      throw new AppError(400, 'VALIDATION_ERROR', 'The password is not correct.', [
        { field: 'password', message: 'The password is not correct.' },
      ]);
    }
    return found;
  }

  async function startChallenge(userId: string, purpose: 'SIGN_IN' | 'ENABLE') {
    const token = generateSessionToken();
    const code = newEmailCode();
    const now = new Date();
    const created = await createChallenge({
      userId,
      purpose,
      tokenHash: hashSessionToken(token),
      codeHash: emailCodeHash(token, code),
      expiresAt: new Date(now.getTime() + CODE_MINUTES * MINUTE_MS),
      now,
      perHour: CHALLENGES_PER_HOUR,
    });
    if (!created) throw tooOften();
    return { token, code };
  }

  function newRecoverySet() {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    return { codes, hashes: codes.map(recoveryCodeHash) };
  }

  return {
    /**
     * After a correct password. The challenge is returned even if the message could not be sent,
     * so that a backup code still lets the owner in when mail is down.
     */
    async beginSignIn(user: { id: string; email: string }) {
      const { token, code } = await startChallenge(user.id, 'SIGN_IN');
      const codeSent = await send(
        twoStepCodeEmail(user.email, code, CODE_MINUTES, 'sign_in'),
        'two_step_code_failed',
      );
      return { challenge: token, codeSent };
    },

    /** The second step. Returns whose sign-in this is. */
    async completeSignIn(challenge: string, input: string): Promise<{ userId: string }> {
      const now = new Date();
      const tokenHash = hashSessionToken(challenge);
      const found = await takeAttempt(tokenHash, 'SIGN_IN', now, MAX_ATTEMPTS);
      if (!found) throw startAgain();

      const typed = readTypedCode(input);
      if (!typed) throw wrongCode();
      if (typed.kind === 'email') {
        if (!sameHash(emailCodeHash(challenge, typed.code), found.codeHash)) throw wrongCode();
      } else if (!(await consumeRecoveryCode(found.userId, recoveryCodeHash(typed.code), now))) {
        throw wrongCode();
      }
      if (!(await finishChallenge(prisma, tokenHash, now))) throw startAgain();

      if (typed.kind === 'recovery') {
        const user = await account(found.userId);
        notify(backupCodeUsedEmail(user.email, await countRecoveryCodes(found.userId)));
      }
      return { userId: found.userId };
    },

    async resendSignInCode(challenge: string): Promise<void> {
      const code = newEmailCode();
      const now = new Date();
      const renewed = await renewCode({
        tokenHash: hashSessionToken(challenge),
        codeHash: emailCodeHash(challenge, code),
        expiresAt: new Date(now.getTime() + CODE_MINUTES * MINUTE_MS),
        now,
        maxSends: MAX_SENDS,
      });
      if (!renewed) throw startAgain();
      const user = await account(renewed.userId);
      const sent = await send(
        twoStepCodeEmail(user.email, code, CODE_MINUTES, 'sign_in'),
        'two_step_code_failed',
      );
      if (!sent) {
        throw new AppError(503, 'EMAIL_UNAVAILABLE', 'The email could not be sent. Try again.');
      }
    },

    async status(userId: string) {
      const user = await account(userId);
      return {
        enabled: user.twoFactorEnabledAt !== null,
        recoveryCodesLeft: user.twoFactorEnabledAt ? await countRecoveryCodes(userId) : 0,
      };
    },

    /** Switching on, part one: prove that a code really arrives. */
    async startEnabling(userId: string, password: string): Promise<{ challenge: string }> {
      const user = await accountWithPassword(userId, password);
      if (!deps.mailer) {
        throw new AppError(503, 'EMAIL_UNAVAILABLE', 'This server cannot send email.');
      }
      if (!user.emailVerifiedAt) {
        throw new AppError(409, 'CONFLICT', 'Confirm your email address first.');
      }
      if (user.twoFactorEnabledAt) {
        throw new AppError(409, 'CONFLICT', 'Two-step sign-in is already on.');
      }
      const { token, code } = await startChallenge(userId, 'ENABLE');
      const sent = await send(
        twoStepCodeEmail(user.email, code, CODE_MINUTES, 'enable'),
        'two_step_code_failed',
      );
      if (!sent) {
        throw new AppError(503, 'EMAIL_UNAVAILABLE', 'The email could not be sent. Try again.');
      }
      return { challenge: token };
    },

    /** Part two. The backup codes are returned this once and never again. */
    async finishEnabling(args: {
      userId: string;
      sessionId: string;
      challenge: string;
      code: string;
    }): Promise<{ recoveryCodes: string[] }> {
      const now = new Date();
      const tokenHash = hashSessionToken(args.challenge);
      const found = await takeAttempt(tokenHash, 'ENABLE', now, MAX_ATTEMPTS);
      // A challenge belonging to someone else is treated like one that does not exist.
      if (!found || found.userId !== args.userId) throw startAgain();
      const typed = readTypedCode(args.code);
      if (typed?.kind !== 'email') throw wrongCode();
      if (!sameHash(emailCodeHash(args.challenge, typed.code), found.codeHash)) throw wrongCode();

      const { codes, hashes } = newRecoverySet();
      const enabled = await enableTwoStep({
        userId: args.userId,
        keepSessionId: args.sessionId,
        tokenHash,
        recoveryHashes: hashes,
        now,
      });
      if (!enabled) throw startAgain();
      notify(twoStepChangedEmail((await account(args.userId)).email, true));
      return { recoveryCodes: codes };
    },

    async disable(userId: string, password: string): Promise<void> {
      const user = await accountWithPassword(userId, password);
      if (!user.twoFactorEnabledAt) return;
      await disableTwoStep(userId);
      notify(twoStepChangedEmail(user.email, false));
    },

    async regenerateRecoveryCodes(userId: string, password: string) {
      const user = await accountWithPassword(userId, password);
      if (!user.twoFactorEnabledAt) {
        throw new AppError(409, 'CONFLICT', 'Two-step sign-in is off.');
      }
      const { codes, hashes } = newRecoverySet();
      await renewRecoveryCodes(userId, hashes);
      return { recoveryCodes: codes };
    },
  };
}
