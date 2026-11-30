// Encrypts credentials that were saved as plain text before encryption existed.
//
//   npm run secrets:migrate -w server             report only: shows what WOULD change
//   npm run secrets:migrate -w server -- --apply  actually converts (needs ENCRYPTION_KEY)
//
// It never prints a header value. See docs/secrets-management.md.
import { secrets } from '../src/infrastructure/crypto/secrets-instance.js';
import { prisma } from '../src/infrastructure/database/prisma.js';
import { migrateLegacyHeaderSecrets } from '../src/modules/requests/secrets-migration.js';

const apply = process.argv.includes('--apply');
const out = (text: string) => process.stdout.write(`${text}\n`);

try {
  const report = await migrateLegacyHeaderSecrets({ apply, secrets, db: prisma });

  out(`Mode: ${report.mode}`);
  out(`Saved requests scanned: ${report.requestsScanned}`);
  out(
    `Requests holding plain-text credentials: ${report.requestsNeedingMigration} ` +
      `(${report.valuesNeedingMigration} values)`,
  );
  for (const item of report.details) {
    out(`  - request ${item.requestId}: headers ${item.headerNames.join(', ')}`);
  }

  if (!apply) {
    out(
      report.requestsNeedingMigration === 0
        ? 'Nothing to do.'
        : 'Run again with --apply to convert them.',
    );
  } else {
    out(`Converted: ${report.requestsMigrated}`);
    if (report.requestsChangedMeanwhile > 0) {
      out(`Edited while running, left alone (run again): ${report.requestsChangedMeanwhile}`);
    }
    for (const failure of report.requestsFailed) {
      out(`FAILED ${failure.requestId}: ${failure.reason}`);
    }
    if (report.requestsFailed.length > 0) process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}
