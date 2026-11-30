import { REPORT_MAX_ISSUES } from '../../../shared/limits.js';
import { operationsOf, runChecks } from './checks.js';
import { parseOpenApiText } from './parse.js';
import type { Analysis, AnalysisReport, Issue, SourceFormatName } from './types.js';
import { schemaIssues } from './validate.js';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : null;

function emptyReport(over: Partial<AnalysisReport>): AnalysisReport {
  return {
    valid: false,
    format: null,
    openapiVersion: null,
    title: null,
    apiVersion: null,
    errors: [],
    warnings: [],
    unsupported: [],
    accepted: { paths: 0, operations: 0, schemas: 0, securitySchemes: 0, tags: 0, servers: 0 },
    truncated: false,
    ...over,
  };
}

function cap(issues: Issue[]): { list: Issue[]; truncated: boolean } {
  return { list: issues.slice(0, REPORT_MAX_ISSUES), truncated: issues.length > REPORT_MAX_ISSUES };
}

function versionProblem(document: Json): Issue | null {
  const version = document['openapi'];
  if (typeof version === 'string' && /^3\.1\.\d+/.test(version)) return null;
  if (typeof version === 'string' && /^3\.0\./.test(version)) {
    return {
      code: 'UNSUPPORTED_VERSION',
      message: `This is OpenAPI ${version.slice(0, 20)}. Only OpenAPI 3.1 is supported: convert the document to 3.1 and import it again.`,
      path: '/openapi',
    };
  }
  if (document['swagger'] !== undefined) {
    return {
      code: 'UNSUPPORTED_VERSION',
      message: 'This is a Swagger (OpenAPI 2.0) document. Only OpenAPI 3.1 is supported.',
      path: '/swagger',
    };
  }
  return {
    code: 'UNSUPPORTED_VERSION',
    message:
      typeof version === 'string'
        ? `OpenAPI version "${version.slice(0, 20)}" is not supported. Use 3.1.x.`
        : 'The "openapi" field is missing. Add `openapi: 3.1.0`.',
    path: '/openapi',
  };
}

/**
 * Reads, validates and describes an OpenAPI document without saving anything. The same function
 * decides what may be saved, so a preview and the real import can never disagree.
 */
export function analyzeOpenApi(source: string, hint?: SourceFormatName): Analysis {
  const parsed = parseOpenApiText(source, hint);
  if (!parsed.ok) {
    return {
      report: emptyReport({ format: parsed.format, errors: [parsed.issue] }),
      document: null,
      sizeBytes: parsed.sizeBytes,
    };
  }
  const { document, format, sizeBytes } = parsed;
  const info = isObject(document['info']) ? document['info'] : {};
  const base = {
    format,
    openapiVersion: text(document['openapi'], 20),
    title: text(info['title'], 500),
    apiVersion: text(info['version'], 100),
  };

  const wrongVersion = versionProblem(document);
  if (wrongVersion) {
    return { report: emptyReport({ ...base, errors: [wrongVersion] }), document: null, sizeBytes };
  }

  const structural = schemaIssues(document);
  const findings = runChecks(document);
  const errors = cap([...structural.issues, ...findings.errors]);
  const warnings = cap(findings.warnings);
  const unsupported = cap(findings.unsupported);

  const paths = isObject(document['paths']) ? document['paths'] : {};
  const components = isObject(document['components']) ? document['components'] : {};
  const count = (value: unknown) => (isObject(value) ? Object.keys(value).length : 0);
  const length = (value: unknown) => (Array.isArray(value) ? value.length : 0);

  const report: AnalysisReport = {
    ...emptyReport(base),
    valid: errors.list.length === 0,
    errors: errors.list,
    warnings: warnings.list,
    unsupported: unsupported.list,
    accepted: {
      paths: Object.keys(paths).length,
      operations: Object.values(paths).reduce<number>(
        (total, item) => total + operationsOf(item).length,
        0,
      ),
      schemas: count(components['schemas']),
      securitySchemes: count(components['securitySchemes']),
      tags: length(document['tags']),
      servers: length(document['servers']),
    },
    truncated:
      structural.truncated || errors.truncated || warnings.truncated || unsupported.truncated,
  };
  return { report, document: report.valid ? document : null, sizeBytes };
}
