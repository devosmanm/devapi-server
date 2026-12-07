import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Some databases switch row-level security on by themselves, which hid that three tables did not
// ask for it. A new database may not, so every table must say so in its own migrations.
const MIGRATIONS = fileURLToPath(new URL('../../../prisma/migrations', import.meta.url));

describe('row-level security', () => {
  it('is switched on by a migration for every table the migrations create', () => {
    const sql = readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => readFileSync(join(MIGRATIONS, entry.name, 'migration.sql'), 'utf8'))
      .join('\n');
    const created = [...sql.matchAll(/CREATE TABLE "(\w+)"/g)].map((match) => match[1] as string);
    const protectedTables = new Set(
      [...sql.matchAll(/ALTER TABLE "(\w+)" ENABLE ROW LEVEL SECURITY/g)].map((match) => match[1]),
    );
    expect(created.length).toBeGreaterThan(10);
    expect(created.filter((table) => !protectedTables.has(table))).toEqual([]);
  });
});
