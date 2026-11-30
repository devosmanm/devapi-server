import { env } from '../../config/env.js';
import type { HttpMethod } from '../../generated/prisma/client.js';
import { prisma } from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { urlForHistory } from '../../shared/redaction.js';
import { decodeCursor, encodeCursor } from './history.cursor.js';
import {
  createRunRow,
  deleteAllRuns,
  deleteRun,
  findRuns,
  pruneRuns,
} from './history.repository.js';
import type { ListHistoryQuery } from './history.schema.js';
import type { RunDto, RunPageDto } from './history.types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

type Scope = { workspaceId: string; userId: string };

/**
 * Everything the history may know about one run. There is deliberately no field for headers,
 * bodies or query strings: a caller cannot hand them over, so they cannot be stored.
 */
export type RecordRunInput = {
  workspaceId: string;
  userId: string;
  savedRequest: { id: string; name: string } | null;
  method: HttpMethod;
  /** The full URL that was requested. Only origin and path are kept (see urlForHistory). */
  url: string;
  outcome: 'response' | 'transport_error';
  statusCode: number | null;
  durationMs: number;
  responseBytes: number | null;
  bodyTruncated: boolean;
  errorCode: string | null;
  redirectCount: number;
};

export type HistoryRecorder = (input: RecordRunInput) => Promise<void>;

/** Saves one run, then deletes whatever the retention rules say is no longer kept. */
export const recordRun: HistoryRecorder = async (input) => {
  const isResponse = input.outcome === 'response';
  await createRunRow(prisma, {
    workspaceId: input.workspaceId,
    createdById: input.userId,
    savedRequestId: input.savedRequest?.id ?? null,
    requestName: (input.savedRequest?.name ?? '').slice(0, 120),
    method: input.method,
    url: urlForHistory(input.url),
    outcome: isResponse ? 'RESPONSE' : 'TRANSPORT_ERROR',
    statusCode: isResponse ? input.statusCode : null,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    responseBytes: isResponse ? input.responseBytes : null,
    bodyTruncated: isResponse ? input.bodyTruncated : false,
    errorCode: isResponse ? null : input.errorCode,
    redirectCount: Math.min(20, Math.max(0, input.redirectCount)),
  });
  await pruneRuns(
    prisma,
    { workspaceId: input.workspaceId, userId: input.userId },
    {
      olderThan: new Date(Date.now() - env.HISTORY_RETENTION_DAYS * DAY_MS),
      keep: env.HISTORY_MAX_PER_USER,
    },
  );
};

type Row = Awaited<ReturnType<typeof findRuns>>[number];

function toDto(row: Row): RunDto {
  return {
    id: row.id,
    savedRequestId: row.savedRequestId,
    requestName: row.requestName,
    method: row.method,
    url: row.url,
    outcome: row.outcome === 'RESPONSE' ? 'response' : 'transport_error',
    statusCode: row.statusCode,
    durationMs: row.durationMs,
    responseBytes: row.responseBytes,
    bodyTruncated: row.bodyTruncated,
    errorCode: row.errorCode,
    redirectCount: row.redirectCount,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A user sees only their own runs, inside the workspace the verified session selected. */
export async function listHistory(scope: Scope, query: ListHistoryQuery): Promise<RunPageDto> {
  const after = query.cursor ? decodeCursor(query.cursor) : null;
  const rows = await findRuns(prisma, scope, query.limit + 1, after);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > query.limit && last
      ? encodeCursor({ createdAt: last.createdAt, id: last.id })
      : null;
  return { items: page.map(toDto), nextCursor };
}

export async function deleteHistoryEntry(scope: Scope, runId: string): Promise<void> {
  // Same answer for "does not exist" and "belongs to someone else".
  const count = await deleteRun(prisma, scope, runId);
  if (count === 0) throw new AppError(404, 'NOT_FOUND', 'History entry not found.');
}

export async function clearHistory(scope: Scope): Promise<number> {
  return deleteAllRuns(prisma, scope);
}
