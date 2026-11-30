import { afterAll, describe, expect, it } from 'vitest';
import { AppError } from '../../../shared/errors/app-error.js';
import { analyzeOpenApi } from './analyze.js';
import {
  ANALYSIS_TIMEOUT_MS,
  analyzeOpenApiIsolated,
  stopAnalysisWorker,
} from './analyze-isolated.js';

afterAll(stopAnalysisWorker);

const small = (title = 'T') =>
  JSON.stringify({
    openapi: '3.1.0',
    info: { title, version: '1' },
    paths: { '/a': { get: { responses: { '200': { description: 'ok' } } } } },
  });

/** About 2 MB of tiny invalid operations: taking 6 seconds on the main thread before this guard. */
function hostileDocument(): string {
  const paths: Record<string, unknown> = {};
  let size = 0;
  for (let i = 0; size < 2 * 1024 * 1024 - 400; i++) {
    paths[`/p${i}`] = { get: { responses: 'x' } };
    size += `"/p${i}":{"get":{"responses":"x"}},`.length;
  }
  return JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1' }, paths });
}

describe('analysis in a worker thread', () => {
  it('gives exactly the same answer as analysing in place', async () => {
    for (const text of [small(), '{ not json', 'openapi: 3.0.0', '', small('Other')]) {
      expect(await analyzeOpenApiIsolated(text)).toEqual(analyzeOpenApi(text));
    }
  });

  it('keeps several documents apart when they are sent at once', async () => {
    const titles = Array.from({ length: 8 }, (_, i) => `Doc ${i}`);
    const results = await Promise.all(titles.map((title) => analyzeOpenApiIsolated(small(title))));
    expect(results.map((r) => r.report.title)).toEqual(titles);
  });

  it('refuses to queue without limit', async () => {
    const outcomes = await Promise.allSettled(
      Array.from({ length: 14 }, () => analyzeOpenApiIsolated(small())),
    );
    const refused = outcomes.filter((o) => o.status === 'rejected');
    expect(refused.length).toBeGreaterThan(0);
    for (const o of refused) {
      expect((o as PromiseRejectedResult).reason).toBeInstanceOf(AppError);
      expect(((o as PromiseRejectedResult).reason as AppError).status).toBe(429);
    }
    expect(outcomes.filter((o) => o.status === 'fulfilled').length).toBeGreaterThanOrEqual(10);
  });

  it('stops a hostile document at the time limit and never blocks the server meanwhile', async () => {
    const text = hostileDocument();
    // A heartbeat on the main thread: if the analysis ran here, it could not tick for seconds.
    let last = performance.now();
    let worstGap = 0;
    const heartbeat = setInterval(() => {
      const now = performance.now();
      worstGap = Math.max(worstGap, now - last);
      last = now;
    }, 20);

    const started = performance.now();
    const result = await analyzeOpenApiIsolated(text);
    const took = performance.now() - started;
    clearInterval(heartbeat);

    expect(result.report.valid).toBe(false);
    expect(result.report.errors[0]?.code).toBe('TOO_COMPLEX');
    expect(result.document).toBeNull();
    expect(took).toBeLessThan(ANALYSIS_TIMEOUT_MS + 3000);
    expect(worstGap).toBeLessThan(700);
  }, 30_000);

  it('works again right after a document was stopped', async () => {
    const after = await analyzeOpenApiIsolated(small('After'));
    expect(after.report).toMatchObject({ valid: true, title: 'After' });
  });

  it('starts a fresh worker if it was stopped', async () => {
    stopAnalysisWorker();
    expect((await analyzeOpenApiIsolated(small())).report.valid).toBe(true);
  });
});
