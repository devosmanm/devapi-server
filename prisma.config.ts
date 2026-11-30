import { defineConfig } from 'prisma/config';

// Prisma does not load .env files by itself. Load it if present (CI sets real env vars instead).
try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: rely on variables already in the environment.
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` does not need a database, so a missing URL is allowed here.
  // Commands that do need it (migrate) fail with Prisma's own clear error.
  datasource: process.env['DATABASE_URL'] ? { url: process.env['DATABASE_URL'] } : {},
});
