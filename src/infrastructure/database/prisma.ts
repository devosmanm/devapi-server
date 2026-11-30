import { PrismaPg } from '@prisma/adapter-pg';
import { env } from '../../config/env.js';
import { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { logger } from '../logging/logger.js';

// One shared client for the whole process. It connects lazily on the first query.
export const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    // Without these, a connection that dies silently (a network drop, a pooler restart) makes
    // the next query wait until the operating system gives up, about five minutes. These make
    // it fail in seconds instead, so a request returns an error rather than hanging.
    connectionTimeoutMillis: 15_000, // waiting for a free or new connection
    query_timeout: 25_000, // a single query with no answer
    keepAlive: true, // notice a dead connection even while it is idle
    keepAliveInitialDelayMillis: 10_000,
  }),
});

/** A database handle: the shared client or the client inside a transaction. */
export type Db = Prisma.TransactionClient;

/** Generous limits because the database may be a remote hosted service. */
export const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

/** True when the database answers a trivial query. Never throws and never exposes details. */
export async function pingDatabase(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch (err) {
    logger.error({ err }, 'Database health check failed');
    return false;
  }
}

/**
 * Locks one row until the transaction ends, so concurrent requests that change the same
 * collection (adding folders, moving folders, enforcing limits) run one after another.
 */
export async function lockCollectionRow(db: Db, collectionId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM "Collection" WHERE id = ${collectionId}::uuid FOR UPDATE`;
}

export async function lockWorkspaceRow(db: Db, workspaceId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId}::uuid FOR UPDATE`;
}
