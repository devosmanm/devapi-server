import { parentPort } from 'node:worker_threads';
import { analyzeOpenApi } from './analyze.js';
import type { SourceFormatName } from './types.js';

// Runs in a worker thread (see analyze-isolated.ts). It receives the text of an untrusted document,
// does all the parsing and validation, and sends back the result. Nothing here touches the
// database, the configuration or the network.

type Job = { id: number; text: string; hint?: SourceFormatName };

if (!parentPort) throw new Error('This file must run as a worker thread.');
const port = parentPort;

port.on('message', (job: Job) => {
  try {
    port.postMessage({ id: job.id, ok: true, analysis: analyzeOpenApi(job.text, job.hint) });
  } catch {
    // Never send details of what went wrong while reading untrusted text.
    port.postMessage({ id: job.id, ok: false });
  }
});
