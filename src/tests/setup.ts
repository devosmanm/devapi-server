import { afterAll, beforeAll, vi } from 'vitest';
import { prisma } from '../infrastructure/database/prisma.js';
import { logger } from '../infrastructure/logging/logger.js';

// The logger is silent under test, so an unexpected server error (a 500) would leave no trace and
// a flaky failure could not be explained. Echo each one in a compact form: error name, code and
// message only, with any connection string removed. Expected errors (404, 422 and so on) are not
// logged by the error handler, so this prints nothing during a healthy run.
beforeAll(() => {
  vi.spyOn(logger, 'error').mockImplementation(((...args: unknown[]) => {
    const err = (
      args[0] as { err?: { name?: string; code?: string; message?: string } } | undefined
    )?.err;
    const message = String(err?.message ?? args[1] ?? '')
      .replace(/postgres(ql)?:\/\/\S+/g, '[connection string]')
      .slice(0, 500);
    process.stderr.write(
      `[server error during test] ${err?.name ?? 'Error'} ${err?.code ?? ''} ${message}\n`,
    );
  }) as never);
});

// Close database connections after every test file. The pooler only allows a limited number
// of connections in total, and unclosed pools from earlier files would starve later ones.
afterAll(async () => {
  await prisma.$disconnect();
});
