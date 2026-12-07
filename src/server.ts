import { createApp } from './app.js';
import { env } from './config/env.js';
import { prisma } from './infrastructure/database/prisma.js';
import { logger } from './infrastructure/logging/logger.js';

// Without a way to send mail, addresses cannot be confirmed, so nobody can be asked to.
if (
  env.NODE_ENV === 'production' &&
  (env.EMAIL_PROVIDER === 'none' || !env.REQUIRE_VERIFIED_EMAIL)
) {
  logger.warn('New accounts can use the app WITHOUT confirming their email address.');
}

const server = createApp().listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'Server listening');
});

function shutdown(signal: string): void {
  logger.info({ signal }, 'Shutting down');
  server.close(() => {
    prisma
      .$disconnect()
      .catch((err: unknown) => logger.error({ err }, 'Database disconnect failed'))
      .finally(() => process.exit(0));
  });
  // Force exit if connections do not drain in time.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
