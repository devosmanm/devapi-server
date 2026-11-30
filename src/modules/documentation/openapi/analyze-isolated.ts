import { Worker } from 'node:worker_threads';
import { AppError } from '../../../shared/errors/app-error.js';
import type { Analysis, SourceFormatName } from './types.js';

// Reading an untrusted document (parsing and validating up to 2 MB) can take seconds for a hostile
// one: a document made of thousands of invalid items kept the whole server busy for 6 seconds, and
// Node has only one thread for everyone's requests. So the work runs in a worker thread, with a
// time limit and a memory limit. When a limit is hit the worker is stopped and the user gets a
// plain "too complex" error, while the rest of the server carries on as normal.

export const ANALYSIS_TIMEOUT_MS = 4000;
const MAX_WAITING = 10;
const WORKER_MEMORY_MB = 512;

type Job = {
  text: string;
  hint: SourceFormatName | undefined;
  resolve: (analysis: Analysis) => void;
  reject: (error: unknown) => void;
};

const tooComplex = (text: string): Analysis => ({
  report: {
    valid: false,
    format: null,
    openapiVersion: null,
    title: null,
    apiVersion: null,
    errors: [
      {
        code: 'TOO_COMPLEX',
        message:
          'The document is too complex to check (it took too long or used too much memory). Split it or remove very large repeated sections.',
        path: '',
      },
    ],
    warnings: [],
    unsupported: [],
    accepted: { paths: 0, operations: 0, schemas: 0, securitySchemes: 0, tags: 0, servers: 0 },
    truncated: false,
  },
  document: null,
  sizeBytes: Buffer.byteLength(text, 'utf8'),
});

// Under the TypeScript runners used in development and tests the worker file is .ts and needs the
// same loader; the built server runs the compiled .js with nothing extra.
const isTypeScript = import.meta.url.endsWith('.ts');
const workerUrl = new URL(`./analyze-worker.${isTypeScript ? 'ts' : 'js'}`, import.meta.url);

// Only where temporary files go (the TypeScript loader used in development needs it). Nothing else.
function workerEnvironment(): Record<string, string> {
  const keep: Record<string, string> = {};
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) {
    const value = process.env[name];
    if (value !== undefined) keep[name] = value;
  }
  return keep;
}

let worker: Worker | null = null;
let current: { job: Job; id: number; timer: NodeJS.Timeout } | null = null;
let nextId = 1;
const waiting: Job[] = [];

function stopWorker(): void {
  const old = worker;
  worker = null;
  if (old) void old.terminate();
}

function finish(result: Analysis | { error: unknown }): void {
  if (!current) return;
  const { job, timer } = current;
  current = null;
  clearTimeout(timer);
  if ('error' in result) job.reject(result.error);
  else job.resolve(result);
  next();
}

function startWorker(): Worker {
  const created = new Worker(workerUrl, {
    resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
    // Least privilege: the worker only reads documents, so it does not get the server's secrets
    // (database URL, encryption key) in its environment.
    env: workerEnvironment(),
    ...(isTypeScript ? { execArgv: ['--import', 'tsx'] } : {}),
  });
  created.unref(); // an idle worker must never keep the server process from exiting
  created.on('message', (message: { id: number; ok: boolean; analysis?: Analysis }) => {
    if (!current || message.id !== current.id) return; // an answer to a job we gave up on
    if (message.ok && message.analysis) finish(message.analysis);
    else finish(tooComplex(current.job.text));
  });
  const lost = () => {
    // Only the worker in use matters: one we stopped ourselves is already replaced.
    if (worker !== created) return;
    worker = null;
    if (current) finish(tooComplex(current.job.text)); // it died while working: out of memory, a crash
  };
  created.on('error', lost);
  created.on('exit', lost);
  return created;
}

function next(): void {
  if (current) return;
  const job = waiting.shift();
  if (!job) return;
  worker ??= startWorker();
  const id = nextId++;
  const timer = setTimeout(() => {
    // Too slow: stop the worker (and with it the work), and answer. A fresh one starts next time.
    stopWorker();
    finish(tooComplex(job.text));
  }, ANALYSIS_TIMEOUT_MS);
  timer.unref(); // never keeps the process alive by itself
  current = { job, id, timer };
  worker.postMessage({ id, text: job.text, hint: job.hint });
}

/**
 * Same result as analyzeOpenApi, but computed in a worker thread under a time and memory limit.
 * Documents are checked one at a time; a few can wait, and beyond that the caller is told to retry.
 */
export function analyzeOpenApiIsolated(text: string, hint?: SourceFormatName): Promise<Analysis> {
  if (waiting.length >= MAX_WAITING) {
    return Promise.reject(
      new AppError(
        429,
        'RATE_LIMITED',
        'Many documents are being checked right now. Try again in a moment.',
      ),
    );
  }
  return new Promise((resolve, reject) => {
    waiting.push({ text, hint, resolve, reject });
    next();
  });
}

/** For tests and shutdown: stops the worker. */
export function stopAnalysisWorker(): void {
  stopWorker();
}
