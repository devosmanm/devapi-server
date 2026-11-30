// Initial numeric limits (accepted decision, 2026-11-27). One place, so the saved-request rules
// and the future execution engine cannot drift apart. These are proposed MVP thresholds, not
// measured guarantees.
export const MAX_URL_LENGTH = 8 * 1024; // 8 KB
export const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_HEADERS = 100;
export const MAX_QUERY_PARAMS = 100;

// Used by the execution engine (Phase 4). The engine must enforce them even when the front end
// sends different values.
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB after decompression
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 60_000;
export const MAX_REDIRECTS = 3;
export const MAX_CONCURRENT_EXECUTIONS_PER_USER = 5;
// Across all users on this server process. PROPOSED default (not in the accepted list).
export const MAX_CONCURRENT_EXECUTIONS_GLOBAL = 50;

// Request history (Phase 5). Both are PROPOSED defaults, tunable through the environment.
export const HISTORY_MAX_PER_USER = 500; // newest runs kept per user per workspace
export const HISTORY_RETENTION_DAYS = 30;
export const HISTORY_PAGE_SIZE_DEFAULT = 50;
export const HISTORY_PAGE_SIZE_MAX = 100;

// Environments (Phase 6). PROPOSED defaults.
export const MAX_ENVIRONMENTS_PER_WORKSPACE = 20;
export const MAX_VARIABLES_PER_ENVIRONMENT = 100;
export const MAX_VARIABLE_VALUE_LENGTH = 4096;

// Per-route JSON body limits for our own API (bytes of JSON text, not decoded content).
export const JSON_LIMIT_AUTH = '10kb';
export const JSON_LIMIT_DEFAULT = '100kb';
// A saved request may hold a 5 MB body, and JSON escaping adds a little overhead.
export const JSON_LIMIT_REQUESTS = '6mb';
// 100 variables of up to 4096 characters, plus JSON overhead.
export const JSON_LIMIT_ENVIRONMENTS = '1mb';

// OpenAPI documentation (Phase 7). PROPOSED defaults.
export const MAX_OPENAPI_BYTES = 2 * 1024 * 1024; // 2 MB of text
export const MAX_DOC_PROJECTS_PER_WORKSPACE = 10;
export const MAX_REVISIONS_PER_PROJECT = 20;
export const OPENAPI_MAX_DEPTH = 100; // nesting levels in the parsed document
export const OPENAPI_MAX_NODES = 300_000; // values in the parsed document
export const YAML_MAX_ALIASES = 50; // YAML anchors reused, a guard against expansion bombs
export const REPORT_MAX_ISSUES = 50; // per list in an import report
// A 2 MB document inside a JSON string, plus overhead.
export const JSON_LIMIT_DOCUMENTATION = '3mb';

// Assertions (Phase 8). PROPOSED defaults.
export const MAX_ASSERTIONS_PER_REQUEST = 50;
export const MAX_ASSERTION_TEXT_LENGTH = 1000; // an expected text
