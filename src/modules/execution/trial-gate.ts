import { consumeTrialSend } from './trial.repository.js';
import type { TrialGate, TrialSettings } from './trial.js';

/**
 * Connects the trial rules to the stored counts and to the list of full-access accounts. The
 * address comes from the stored account of the signed-in user, never from the request.
 */
export function createTrialGate(args: {
  settings: TrialSettings;
  /** Lowercase addresses that are not limited by the trial. */
  fullAccessEmails: readonly string[];
  emailOf: (userId: string) => Promise<string | null>;
}): TrialGate {
  return {
    settings: args.settings,
    isFullAccess: async (userId) => {
      if (args.fullAccessEmails.length === 0) return false;
      const email = await args.emailOf(userId);
      return email !== null && args.fullAccessEmails.includes(email.toLowerCase());
    },
    consume: (userId) => consumeTrialSend(userId, args.settings),
  };
}
