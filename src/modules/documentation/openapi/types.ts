/** One finding in an import report. `path` is a JSON Pointer into the document ("" is the root). */
export type Issue = { code: string; message: string; path: string };

export type SourceFormatName = 'json' | 'yaml';

/** What an import found. Shown to the user before anything is saved. */
export type AnalysisReport = {
  /** True when there are no errors. Warnings and unsupported constructs do not block an import. */
  valid: boolean;
  format: SourceFormatName | null;
  openapiVersion: string | null;
  title: string | null;
  apiVersion: string | null;
  /** Problems that stop the import. */
  errors: Issue[];
  /** Suspicious but harmless: the document is still imported as written. */
  warnings: Issue[];
  /** Kept in the stored document exactly as written, but not interpreted by this app. */
  unsupported: Issue[];
  /** What the document contains (counts). */
  accepted: {
    paths: number;
    operations: number;
    schemas: number;
    securitySchemes: number;
    tags: number;
    servers: number;
  };
  /** True when a list above was cut at the limit. */
  truncated: boolean;
};

export type Analysis = {
  report: AnalysisReport;
  /** The parsed document, present only when `report.valid`. A plain JSON-compatible object. */
  document: Record<string, unknown> | null;
  sizeBytes: number;
};

export const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;
