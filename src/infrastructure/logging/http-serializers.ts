// What the access log records about a request and response. An allow-list: anything not named
// here (headers, cookies, query strings, bodies, IP addresses) is never written.

export function serializeRequest(req: { id: unknown; method: string; url: string }) {
  return {
    id: req.id,
    method: req.method,
    // The path only. The query string can carry API keys.
    path: req.url.split('?')[0],
  };
}

export function serializeResponse(res: { statusCode: number }) {
  return { statusCode: res.statusCode };
}

// What the logs record about an error. An allow-list too.
//
// A database error carries the row or the query it failed on: Postgres adds "Failing row contains
// (...)" with every value, and Prisma keeps it in `meta` and `cause`. Written to the logs, that
// would copy plain variable values, request configurations or whole OpenAPI documents. So only
// the kind of error, its code, its message and its stack are kept. (The message of a Prisma error
// shows the code that failed, never the values.)
const SAFE_ERROR_KEYS = ['code', 'errno', 'syscall', 'clientVersion'] as const;

export function serializeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: 'NonError' };
  const result: Record<string, unknown> = {
    type: err.name,
    message: err.message,
    ...(err.stack ? { stack: err.stack } : {}),
  };
  for (const key of SAFE_ERROR_KEYS) {
    const value = (err as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string' || typeof value === 'number') result[key] = value;
  }
  // Which table was involved is useful and is not data.
  const meta = (err as { meta?: { modelName?: unknown } }).meta;
  if (typeof meta?.modelName === 'string') result['model'] = meta.modelName;
  return result;
}
