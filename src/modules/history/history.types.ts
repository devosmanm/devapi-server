export type RunOutcomeName = 'response' | 'transport_error';

/** What the API returns for one history entry. No headers, bodies or query strings exist here. */
export type RunDto = {
  id: string;
  savedRequestId: string | null;
  requestName: string;
  method: string;
  /** Origin and path only. */
  url: string;
  outcome: RunOutcomeName;
  statusCode: number | null;
  durationMs: number;
  responseBytes: number | null;
  bodyTruncated: boolean;
  errorCode: string | null;
  redirectCount: number;
  createdAt: string;
};

export type RunPageDto = { items: RunDto[]; nextCursor: string | null };
