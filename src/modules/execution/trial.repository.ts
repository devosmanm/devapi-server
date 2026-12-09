import { prisma, TRANSACTION_OPTIONS } from '../../infrastructure/database/prisma.js';
import { assertTrialAllows, type TrialSettings } from './trial.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Counts one request against the account's trial, or throws the error to show. The first request
 * starts the account's window. All accounts take turns here (one lock), so two requests at the
 * same moment can never both use the last place, and the server-wide daily limit is exact.
 */
export async function consumeTrialSend(
  userId: string,
  settings: TrialSettings,
  now: Date = new Date(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('execution-trial', 0))`;
    const state = await tx.executionTrial.findUnique({
      where: { userId },
      select: { startedAt: true, sendCount: true },
    });
    // Every request of an account falls inside its 15-minute window, so the accounts whose window
    // started in the last 24 hours are the requests sent in about the last 24 hours.
    const total = await tx.executionTrial.aggregate({
      where: { startedAt: { gte: new Date(now.getTime() - DAY_MS) } },
      _sum: { sendCount: true },
    });

    assertTrialAllows({ now, state, dailyTotal: total._sum.sendCount ?? 0, settings });

    if (state) {
      await tx.executionTrial.update({ where: { userId }, data: { sendCount: { increment: 1 } } });
    } else {
      await tx.executionTrial.create({ data: { userId, startedAt: now, sendCount: 1 } });
    }
  }, TRANSACTION_OPTIONS);
}
