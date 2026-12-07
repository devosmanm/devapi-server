import { renderEmail } from '../../infrastructure/email/layout.js';
import type { EmailMessage } from '../../infrastructure/email/mailer.js';

// The words of the account emails. The look is shared (infrastructure/email/layout.ts).

export function confirmationEmail(to: string, link: string, hours: number): EmailMessage {
  return {
    to,
    subject: 'Confirm your email address for DevAPI Studio',
    ...renderEmail({
      heading: 'Confirm your email address',
      preview: 'One click finishes setting up your account.',
      paragraphs: [
        'Welcome to DevAPI Studio.',
        'Please confirm your email address to finish setting up your account.',
      ],
      action: { label: 'Confirm email address', url: link },
      notes: [
        `The link works once, for ${hours} hours.`,
        'If you did not create an account, you can ignore this message.',
      ],
    }),
  };
}

export function passwordResetEmail(to: string, link: string, minutes: number): EmailMessage {
  return {
    to,
    subject: 'Reset your DevAPI Studio password',
    ...renderEmail({
      heading: 'Reset your password',
      preview: `Choose a new password. The link lasts ${minutes} minutes.`,
      paragraphs: [
        'We received a request to reset the password of your DevAPI Studio account.',
        'Use the button below to choose a new one.',
      ],
      action: { label: 'Choose a new password', url: link },
      notes: [
        `The link works once, for ${minutes} minutes.`,
        'If you did not ask for this, ignore this message: your password is unchanged.',
      ],
    }),
  };
}

export function passwordChangedEmail(to: string, resetPage: string): EmailMessage {
  return {
    to,
    subject: 'Your DevAPI Studio password was changed',
    ...renderEmail({
      heading: 'Your password was changed',
      preview: 'Every device was signed out.',
      paragraphs: ['Your password was just changed and every device was signed out.'],
      action: { label: 'Not you? Reset your password', url: resetPage },
      notes: ['If you made this change, there is nothing else to do.'],
    }),
  };
}

export function twoStepCodeEmail(
  to: string,
  code: string,
  minutes: number,
  purpose: 'sign_in' | 'enable',
): EmailMessage {
  const what =
    purpose === 'sign_in'
      ? 'Enter this code to finish signing in.'
      : 'Enter this code to switch on two-step sign-in.';
  return {
    to,
    // The code is not in the subject: subjects are often shown on locked screens.
    subject:
      purpose === 'sign_in'
        ? 'Your DevAPI Studio sign-in code'
        : 'Your code to switch on two-step sign-in',
    ...renderEmail({
      heading: purpose === 'sign_in' ? 'Your sign-in code' : 'Switch on two-step sign-in',
      preview: what,
      paragraphs: [what],
      code,
      notes: [
        `The code works once, for ${minutes} minutes. Never share it with anyone.`,
        'If this was not you, change your password now.',
      ],
    }),
  };
}

export function twoStepChangedEmail(to: string, enabled: boolean): EmailMessage {
  const state = enabled ? 'on' : 'off';
  return {
    to,
    subject: `Two-step sign-in is now ${state}`,
    ...renderEmail({
      heading: `Two-step sign-in is ${state}`,
      preview: 'A security setting of your account changed.',
      paragraphs: [
        enabled
          ? 'From now on, signing in needs your password and a code sent to this address.'
          : 'Signing in now needs only your password.',
      ],
      notes: ['If you did not make this change, reset your password at once.'],
    }),
  };
}

export function backupCodeUsedEmail(to: string, left: number): EmailMessage {
  return {
    to,
    subject: 'A backup code was used to sign in',
    ...renderEmail({
      heading: 'A backup code was used',
      preview: 'Someone signed in with one of your backup codes.',
      paragraphs: [
        'Someone just signed in to your account with a backup code.',
        `Backup codes left: ${left}. You can make new ones in Settings.`,
      ],
      notes: ['If this was not you, reset your password at once.'],
    }),
  };
}
