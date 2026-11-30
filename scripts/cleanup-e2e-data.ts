// Removes the accounts created by ONE browser-test run, and everything inside their workspaces.
//
//   npx tsx --env-file-if-exists=.env scripts/cleanup-e2e-data.ts <runId>
//
// A run id is 8 hex characters. Only users whose email ends with "@run-<runId>.example.test" are
// touched, so it can never remove real development data or records from other runs. It never
// truncates a table. It prints counts only, never an email or a value.
import { prisma } from '../src/infrastructure/database/prisma.js';

const runId = process.argv[2] ?? '';
const out = (text: string) => process.stdout.write(`${text}\n`);

if (!/^[a-f0-9]{8}$/.test(runId)) {
  process.stderr.write('Usage: cleanup-e2e-data.ts <8-hex-character run id>\n');
  process.exit(2);
}

try {
  const domain = `@run-${runId}.example.test`;
  const users = await prisma.user.findMany({
    where: { email: { endsWith: domain } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length > 0) {
    await prisma.workspace.deleteMany({ where: { createdById: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
  out(`Browser-test cleanup for run ${runId}: removed ${ids.length} account(s).`);
} finally {
  await prisma.$disconnect();
}
