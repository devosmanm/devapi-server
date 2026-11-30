import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client.js';
import type { SecretsService } from '../../infrastructure/crypto/secrets.js';
import type { Db } from '../../infrastructure/database/prisma.js';
import { storedConfigSchema, type StoredConfig } from './request-config.schema.js';
import { isSecretHeaderValue } from './request-secrets.js';

// One-time conversion of credentials that were saved as plain text before encryption existed
// (a typed Cookie header is the realistic case) into encrypted form.
//
// Safety rules, because this touches people's saved data:
//  - It only REPORTS by default. Nothing is written unless `apply` is true.
//  - Every conversion is checked by decrypting it again and comparing with the original value,
//    before the row is written and again after.
//  - A row is changed only if it has not been edited since it was read (matched on updatedAt).
//  - If the check after writing fails, the original row content is put back.
//  - Rows it does not recognise, and values that are already protected, are left alone.
//  - It is safe to run again: nothing is converted twice.
//  - No header value is ever printed or returned: the report has request ids and header NAMES.

export type MigrationOptions = {
  apply: boolean;
  secrets: SecretsService;
  db: Db;
  /** Limit the run to these requests (used by tests, and by operators who want to go step by step). */
  onlyRequestIds?: readonly string[] | undefined;
  batchSize?: number;
};

export type MigrationReport = {
  mode: 'report-only' | 'applied';
  requestsScanned: number;
  /** Requests holding at least one plain-text credential. */
  requestsNeedingMigration: number;
  /** Individual header values that need encrypting. */
  valuesNeedingMigration: number;
  requestsMigrated: number;
  /** The request was edited while the migration ran, so it was left alone; run again. */
  requestsChangedMeanwhile: number;
  /** The verification failed: the original was restored and nothing was lost. */
  requestsFailed: { requestId: string; reason: string }[];
  /** Which requests and which header names, never values. */
  details: { requestId: string; headerNames: string[] }[];
};

const toJson = (config: StoredConfig) =>
  JSON.parse(JSON.stringify(config)) as Prisma.InputJsonValue;

export async function migrateLegacyHeaderSecrets(
  options: MigrationOptions,
): Promise<MigrationReport> {
  const { apply, secrets, db, onlyRequestIds, batchSize = 100 } = options;
  const report: MigrationReport = {
    mode: apply ? 'applied' : 'report-only',
    requestsScanned: 0,
    requestsNeedingMigration: 0,
    valuesNeedingMigration: 0,
    requestsMigrated: 0,
    requestsChangedMeanwhile: 0,
    requestsFailed: [],
    details: [],
  };

  let cursor: string | undefined;
  for (;;) {
    const rows = await db.savedRequest.findMany({
      where: onlyRequestIds ? { id: { in: [...onlyRequestIds] } } : {},
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, configJson: true, updatedAt: true },
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]?.id;

    for (const row of rows) {
      report.requestsScanned += 1;
      const parsed = storedConfigSchema.safeParse(row.configJson);
      if (!parsed.success) continue; // not a shape we understand: never touch it

      const config = parsed.data;
      const legacyIndexes = config.headers.flatMap((header, index) =>
        !header.secret && isSecretHeaderValue(header.key, header.value) ? [index] : [],
      );
      if (legacyIndexes.length === 0) continue;

      report.requestsNeedingMigration += 1;
      report.valuesNeedingMigration += legacyIndexes.length;
      report.details.push({
        requestId: row.id,
        headerNames: legacyIndexes.map((i) => config.headers[i]?.key ?? ''),
      });
      if (!apply) continue;

      // Encrypt, and prove each value decrypts back to exactly what was there.
      const originals = new Map<string, string>(); // secret id -> original plaintext
      const converted: StoredConfig = {
        ...config,
        headers: config.headers.map((header, index) => {
          if (!legacyIndexes.includes(index)) return header;
          const id = randomUUID();
          const envelope = secrets.encrypt(header.value, 'request-header');
          if (secrets.decrypt(envelope, 'request-header') !== header.value) {
            throw new Error('Encryption check failed before writing; nothing was changed.');
          }
          originals.set(id, header.value);
          return { key: header.key, value: '', enabled: header.enabled, secret: { id, envelope } };
        }),
      };

      const write = await db.savedRequest.updateMany({
        where: { id: row.id, updatedAt: row.updatedAt },
        data: { configJson: toJson(converted) },
      });
      if (write.count === 0) {
        report.requestsChangedMeanwhile += 1;
        continue;
      }

      // Read it back from the database and check again.
      const after = await db.savedRequest.findUnique({
        where: { id: row.id },
        select: { configJson: true },
      });
      const reread = storedConfigSchema.safeParse(after?.configJson);
      let intact = reread.success;
      if (reread.success) {
        for (const [id, plaintext] of originals) {
          const header = reread.data.headers.find((h) => h.secret?.id === id);
          try {
            if (
              !header?.secret ||
              secrets.decrypt(header.secret.envelope, 'request-header') !== plaintext
            ) {
              intact = false;
            }
          } catch {
            intact = false;
          }
        }
        // The header list must be the same length, and every position that was converted must now
        // hold an encrypted secret with an empty plain value: nothing may be left readable.
        if (reread.data.headers.length !== config.headers.length) intact = false;
        for (const index of legacyIndexes) {
          const header = reread.data.headers[index];
          if (!header?.secret || header.value !== '') intact = false;
        }
      }

      if (!intact) {
        // Put back exactly what was there before. The original is held in memory from the read.
        await db.savedRequest.updateMany({
          where: { id: row.id },
          data: { configJson: row.configJson as Prisma.InputJsonValue },
        });
        report.requestsFailed.push({
          requestId: row.id,
          reason: 'Verification after writing failed; the original was restored.',
        });
        continue;
      }
      report.requestsMigrated += 1;
    }
  }
  return report;
}
