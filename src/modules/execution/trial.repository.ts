import { prisma, TRANSACTION_OPTIONS } from '../../infrastructure/database/prisma.js';
import { assertTrialAllows, currentTrialState, type TrialSettings } from './trial.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Counts one request against the account's trial for today (UTC), or throws the error to show.
 * The account's first request of a UTC day starts its window: a row from an earlier day is
 * renewed in place (new start time, count 1), never deleted. All accounts take turns here (one
 * lock), so two requests at the same moment can never both use the last place, and the
 * server-wide daily limit is exact.
 */
export async function consumeTrialSend(
  userId: string,
  settings: TrialSettings,
  now: Date = new Date(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('execution-trial', 0))`;
    const stored = await tx.executionTrial.findUnique({
      where: { userId },
      select: { startedAt: true, sendCount: true },
    });
    const state = currentTrialState(stored, now);
    // Every request of an account falls inside its short window, so the rows whose window started
    // in the last 24 hours add up to the requests sent in about the last 24 hours. A renewed row
    // counts once, with its new count; the earlier day's count it replaced is no longer in the
    // sum, so the total can read a little low just after midnight UTC. It is a coarse guard
    // against many throwaway accounts, not an accounting figure.
    const total = await tx.executionTrial.aggregate({
      where: { startedAt: { gte: new Date(now.getTime() - DAY_MS) } },
      _sum: { sendCount: true },
    });

    assertTrialAllows({ now, state, dailyTotal: total._sum.sendCount ?? 0, settings });

    if (state) {
      await tx.executionTrial.update({ where: { userId }, data: { sendCount: { increment: 1 } } });
    } else if (stored) {
      // First request of a new UTC day: start a fresh window with the same allowance.
      await tx.executionTrial.update({ where: { userId }, data: { startedAt: now, sendCount: 1 } });
    } else {
      await tx.executionTrial.create({ data: { userId, startedAt: now, sendCount: 1 } });
    }
  }, TRANSACTION_OPTIONS);
}
