import { envSchema, type Env } from './env.schema.js';

/** Parses and validates raw environment variables. Throws one readable error listing every problem. */
export function parseEnv(raw: NodeJS.ProcessEnv): Readonly<Env> {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return Object.freeze(result.data);
}

// Validated once at startup. Other modules import `env`, never `process.env`.
export const env: Readonly<Env> = parseEnv(process.env);
