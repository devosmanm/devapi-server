import { AppError } from '../../shared/errors/app-error.js';

// The free trial of sending requests, for a public demo (docs/threat-model-execution.md).
// Each account gets a short window and a small number of requests per day, and only approved test
// sites. A day is a calendar day in UTC: the allowance starts again for an account's first request
// on a later UTC day (00:00 UTC), with the same numbers. This file holds the rules only; the
// counting is stored by trial.repository.ts.

export type TrialSettings = {
  /** How long the window lasts after the account's first request of the UTC day. */
  minutes: number;
  /** Requests one account may send per UTC day, inside its window. */
  maxRequests: number;
  /** Trial requests for all accounts together in any 24 hours. */
  dailyLimit: number;
  /** The only host names a trial account may reach. */
  hosts: readonly string[];
};

/** What the database holds about one account's trial for the current UTC day. Null: not started today. */
export type TrialState = { startedAt: Date; sendCount: number } | null;

/** What the execution service needs to apply the trial. Absent: no trial, every account is equal. */
export type TrialGate = {
  settings: TrialSettings;
  /** True for the accounts the operator listed: not limited by the trial. */
  isFullAccess: (userId: string) => Promise<boolean>;
  /** Counts one request against the account's trial, or throws when it is not allowed. */
  consume: (userId: string) => Promise<void>;
};

const MINUTE_MS = 60 * 1000;

/** 00:00:00.000 UTC of the calendar day that contains `date`. */
export function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * The stored trial row counts only for the UTC day it started on. A row from an earlier day is
 * ignored (null), so the account's first request today starts a fresh window and count. The row
 * itself is renewed by the repository; nothing is deleted.
 */
export function currentTrialState(stored: TrialState, now: Date): TrialState {
  if (!stored) return null;
  return stored.startedAt.getTime() < utcDayStart(now).getTime() ? null : stored;
}

function hostName(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

/** An exact match: a listed host does not open its subdomains, and an address never matches. */
export function isTrialHost(hostname: string, hosts: readonly string[]): boolean {
  return hosts.includes(hostName(hostname));
}

export function trialDestinationError(settings: TrialSettings): AppError {
  return new AppError(
    403,
    'TRIAL_DESTINATION',
    `During the free trial you can only send requests to: ${settings.hosts.join(', ')}.`,
  );
}

/**
 * Decides whether one more request may be counted. Throws the error to show when it may not.
 * The account's own window and count are checked first, so the message matches what the person
 * has actually used; the server-wide daily limit comes last. `state` is today's state, from
 * currentTrialState(): null when the account has not sent anything yet today.
 */
export function assertTrialAllows(args: {
  now: Date;
  state: TrialState;
  /** Requests counted for every account whose window started in the last 24 hours. */
  dailyTotal: number;
  settings: TrialSettings;
}): void {
  const { now, state, dailyTotal, settings } = args;
  if (state) {
    if (now.getTime() >= state.startedAt.getTime() + settings.minutes * MINUTE_MS) {
      throw new AppError(
        403,
        'TRIAL_ENDED',
        `Your free trial window for today (${settings.minutes} minutes) has ended. It starts again tomorrow (00:00 UTC). The rest of the app keeps working.`,
      );
    }
    if (state.sendCount >= settings.maxRequests) {
      throw new AppError(
        429,
        'TRIAL_LIMIT',
        `You have used all ${settings.maxRequests} trial requests for today. They start again tomorrow (00:00 UTC).`,
      );
    }
  }
  if (dailyTotal >= settings.dailyLimit) {
    throw new AppError(
      429,
      'TRIAL_FULL',
      'The free trial is full for today. Please try again tomorrow.',
    );
  }
}
