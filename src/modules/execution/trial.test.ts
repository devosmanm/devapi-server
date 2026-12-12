import { describe, expect, it } from 'vitest';
import {
  assertTrialAllows,
  currentTrialState,
  isTrialHost,
  trialDestinationError,
  utcDayStart,
  type TrialSettings,
} from './trial.js';

const SETTINGS: TrialSettings = {
  minutes: 15,
  maxRequests: 20,
  dailyLimit: 500,
  hosts: ['httpbin.org', 'jsonplaceholder.typicode.com'],
};
const START = new Date('2026-12-09T10:00:00.000Z');
const minutesLater = (minutes: number) => new Date(START.getTime() + minutes * 60_000);

const refusal = (args: Parameters<typeof assertTrialAllows>[0]) => {
  try {
    assertTrialAllows(args);
    return null;
  } catch (err) {
    return err;
  }
};

describe('isTrialHost', () => {
  it('accepts exactly the listed names, in any letter case and with a trailing dot', () => {
    expect(isTrialHost('httpbin.org', SETTINGS.hosts)).toBe(true);
    expect(isTrialHost('HTTPBIN.ORG', SETTINGS.hosts)).toBe(true);
    expect(isTrialHost('httpbin.org.', SETTINGS.hosts)).toBe(true);
  });

  it('refuses look-alikes, subdomains, addresses and empty names', () => {
    for (const host of [
      'evil.com',
      'httpbin.org.evil.com',
      'evilhttpbin.org',
      'sub.httpbin.org',
      'httpbin.org.example',
      '127.0.0.1',
      '[::1]',
      '93.184.216.34',
      'localhost',
      '',
    ]) {
      expect(isTrialHost(host, SETTINGS.hosts), host).toBe(false);
    }
  });
});

describe('trialDestinationError', () => {
  it('names the allowed sites so the person knows what to use', () => {
    const error = trialDestinationError(SETTINGS);
    expect(error).toMatchObject({ status: 403, code: 'TRIAL_DESTINATION' });
    expect(error.message).toContain('httpbin.org');
    expect(error.message).toContain('jsonplaceholder.typicode.com');
  });
});

describe('assertTrialAllows', () => {
  it('lets the first request of an account through', () => {
    expect(refusal({ now: START, state: null, dailyTotal: 0, settings: SETTINGS })).toBeNull();
  });

  it('lets requests through inside the window and below the count', () => {
    const state = { startedAt: START, sendCount: 19 };
    expect(
      refusal({ now: minutesLater(14.9), state, dailyTotal: 19, settings: SETTINGS }),
    ).toBeNull();
  });

  it("ends today's window when it is over, even with requests left, and says it renews tomorrow", () => {
    const error = refusal({
      now: minutesLater(15),
      state: { startedAt: START, sendCount: 1 },
      dailyTotal: 1,
      settings: SETTINGS,
    });
    expect(error).toMatchObject({ status: 403, code: 'TRIAL_ENDED' });
    expect((error as Error).message).toBe(
      'Your free trial window for today (15 minutes) has ended. It starts again tomorrow (00:00 UTC). The rest of the app keeps working.',
    );
  });

  it("refuses a request beyond today's count and says it renews tomorrow", () => {
    const error = refusal({
      now: minutesLater(1),
      state: { startedAt: START, sendCount: 20 },
      dailyTotal: 20,
      settings: SETTINGS,
    });
    expect(error).toMatchObject({ status: 429, code: 'TRIAL_LIMIT' });
    expect((error as Error).message).toBe(
      'You have used all 20 trial requests for today. They start again tomorrow (00:00 UTC).',
    );
  });

  it('says "ended" rather than "limit" when both are true', () => {
    const error = refusal({
      now: minutesLater(60),
      state: { startedAt: START, sendCount: 20 },
      dailyTotal: 20,
      settings: SETTINGS,
    });
    expect(error).toMatchObject({ code: 'TRIAL_ENDED' });
  });

  it('refuses a new account once the whole server reached its daily limit', () => {
    const error = refusal({ now: START, state: null, dailyTotal: 500, settings: SETTINGS });
    expect(error).toMatchObject({ status: 429, code: 'TRIAL_FULL' });
    expect(refusal({ now: START, state: null, dailyTotal: 499, settings: SETTINGS })).toBeNull();
  });

  it('also stops an account inside its window when the daily limit is reached', () => {
    const error = refusal({
      now: minutesLater(1),
      state: { startedAt: START, sendCount: 3 },
      dailyTotal: 500,
      settings: SETTINGS,
    });
    expect(error).toMatchObject({ code: 'TRIAL_FULL' });
  });
});

describe('utcDayStart', () => {
  it('is 00:00:00.000 UTC of the same calendar day, whatever the time of day', () => {
    for (const time of ['00:00:00.000', '10:30:15.250', '23:59:59.999']) {
      expect(utcDayStart(new Date(`2026-12-09T${time}Z`)).toISOString()).toBe(
        '2026-12-09T00:00:00.000Z',
      );
    }
  });

  it('follows UTC, not the time zone of the server', () => {
    // 23:30 on 9 December in UTC-5 is already 10 December in UTC.
    expect(utcDayStart(new Date('2026-12-09T23:30:00-05:00')).toISOString()).toBe(
      '2026-12-10T00:00:00.000Z',
    );
  });
});

describe('currentTrialState: the trial renews every UTC day', () => {
  const stored = { startedAt: new Date('2026-12-09T23:50:00.000Z'), sendCount: 20 };

  it('has nothing for an account that has not started', () => {
    expect(currentTrialState(null, START)).toBeNull();
  });

  it('keeps the stored row for the rest of the day it started on', () => {
    expect(currentTrialState(stored, new Date('2026-12-09T23:59:59.999Z'))).toBe(stored);
    expect(currentTrialState(stored, new Date('2026-12-09T23:50:00.000Z'))).toBe(stored);
  });

  it('ignores a row from an earlier day from 00:00:00.000 UTC on, even a minute old', () => {
    expect(currentTrialState(stored, new Date('2026-12-10T00:00:00.000Z'))).toBeNull();
    expect(currentTrialState(stored, new Date('2026-12-10T09:00:00.000Z'))).toBeNull();
    expect(currentTrialState(stored, new Date('2027-01-05T00:00:00.000Z'))).toBeNull();
  });

  it('gives the same allowance again: today with no state, the full count is allowed', () => {
    const today = new Date('2026-12-10T08:00:00.000Z');
    const state = currentTrialState(stored, today);
    expect(refusal({ now: today, state, dailyTotal: 0, settings: SETTINGS })).toBeNull();
  });

  it('does not renew early because of a start time slightly ahead of the clock', () => {
    const ahead = { startedAt: new Date('2026-12-09T10:00:01.000Z'), sendCount: 3 };
    expect(currentTrialState(ahead, new Date('2026-12-09T10:00:00.000Z'))).toBe(ahead);
  });
});
