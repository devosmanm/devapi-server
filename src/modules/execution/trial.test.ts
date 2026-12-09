import { describe, expect, it } from 'vitest';
import {
  assertTrialAllows,
  isTrialHost,
  trialDestinationError,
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

  it('ends the trial when the window is over, even with requests left', () => {
    const error = refusal({
      now: minutesLater(15),
      state: { startedAt: START, sendCount: 1 },
      dailyTotal: 1,
      settings: SETTINGS,
    });
    expect(error).toMatchObject({ status: 403, code: 'TRIAL_ENDED' });
  });

  it('refuses a request beyond the count', () => {
    const error = refusal({
      now: minutesLater(1),
      state: { startedAt: START, sendCount: 20 },
      dailyTotal: 20,
      settings: SETTINGS,
    });
    expect(error).toMatchObject({ status: 429, code: 'TRIAL_LIMIT' });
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
