import { randomUUID } from 'node:crypto';
import { MAX_HEADERS, MAX_QUERY_PARAMS, MAX_REPORTED_VARIABLES } from '../../shared/limits.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';
import { isSensitiveQueryName } from '../../shared/sensitive-names.js';
import { DESCRIPTION_MAX_LENGTH, NAME_MAX_LENGTH } from '../../shared/validation/fields.js';
import { VARIABLE_NAME, VARIABLE_PLACEHOLDER } from '../../shared/variables.js';
import {
  MAX_FOLDER_DEPTH,
  MAX_FOLDERS_PER_COLLECTION,
  MAX_REQUESTS_PER_COLLECTION,
  type ImportedFolder,
} from '../collections/index.js';
import {
  authConflicts,
  HTTP_METHODS,
  isLiteralSecretValue,
  requestContentSchema,
  type ApiAuth,
  type ImportedRequest,
  type RequestContent,
} from '../requests/index.js';

// Turns a Postman collection file (format v2.0 or v2.1) into what this app saves.
//
// The file is untrusted. It is only READ: no script in it is run, no file it names is opened and
// no address in it is contacted. Every request is checked with the same rules as one saved by
// hand, and anything that cannot be carried over is listed in the notes instead of being dropped
// silently. Notes never repeat a value from the file, only request names.

export type ImportPlan = {
  name: string;
  description: string | null;
  folders: ImportedFolder[];
  requests: ImportedRequest[];
  /** Names used as {{placeholders}}, so the user knows what to define in an environment. */
  variables: string[];
  warnings: string[];
};

export type ConvertResult =
  | { ok: true; plan: ImportPlan }
  | { ok: false; code: 'VALIDATION_ERROR' | 'LIMIT_EXCEEDED'; message: string };

type Json = Record<string, unknown>;
type Row = { key: string; value: string; enabled: boolean };
type Body = RequestContent['config']['body'];

const MAX_KEY_LENGTH = 200;
const MAX_VALUE_LENGTH = 4096;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Text that the database accepts: no NUL characters and no half of a surrogate pair. */
function text(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return '';
  return value.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '�');
}

/** Cuts to a length without leaving half of a character behind. */
const cut = (value: string, max: number) => value.slice(0, max).replace(/\p{Surrogate}/gu, '');

const nameFrom = (value: unknown, fallback: string) =>
  cut(text(value).trim(), NAME_MAX_LENGTH).trim() || fallback;

/** Postman descriptions are a string or { content }. */
function descriptionFrom(value: unknown): string | null {
  const raw = isObject(value) ? value['content'] : value;
  return cut(text(raw).trim(), DESCRIPTION_MAX_LENGTH).trim() || null;
}

// ---- Notes -------------------------------------------------------------------------------------

class Notes {
  private readonly found = new Map<string, Set<string>>();

  add(message: string, requestName?: string): void {
    const names = this.found.get(message) ?? new Set<string>();
    if (requestName !== undefined) names.add(requestName);
    this.found.set(message, names);
  }

  toList(): string[] {
    return [...this.found].map(([message, names]) => {
      if (names.size === 0) return message;
      const shown = [...names].slice(0, 3).join(', ');
      const more = names.size > 3 ? ` and ${names.size - 3} more` : '';
      return `${message} (${shown}${more})`;
    });
  }
}

// ---- Rows --------------------------------------------------------------------------------------

/** Key/value rows from a Postman list; rows this app cannot hold are skipped with a note. */
function rowsFrom(value: unknown, what: string, notes: Notes, requestName: string): Row[] {
  const rows: Row[] = [];
  for (const entry of list(value)) {
    if (!isObject(entry)) continue;
    const key = text(entry['key']);
    const rowValue = text(entry['value']);
    if (key === '' && rowValue === '') continue;
    if (key.length > MAX_KEY_LENGTH || rowValue.length > MAX_VALUE_LENGTH) {
      notes.add(`A ${what} that was too long was skipped`, requestName);
      continue;
    }
    if (rowValue === SECRET_MASK) {
      notes.add(`A ${what} with a hidden value was skipped`, requestName);
      continue;
    }
    rows.push({ key, value: rowValue, enabled: entry['disabled'] !== true });
  }
  return rows;
}

function limitRows(
  rows: Row[],
  max: number,
  what: string,
  notes: Notes,
  requestName: string,
): Row[] {
  if (rows.length <= max) return rows;
  notes.add(`Only the first ${max} ${what} were kept`, requestName);
  return rows.slice(0, max);
}

function headersFrom(value: unknown, notes: Notes, requestName: string): Row[] {
  // Old exports may hold the headers as one "Name: value" text.
  const entries =
    typeof value === 'string'
      ? value.split(/\r?\n/).flatMap((line) => {
          const at = line.indexOf(':');
          return at <= 0
            ? []
            : [{ key: line.slice(0, at).trim(), value: line.slice(at + 1).trim() }];
        })
      : value;
  const rows = rowsFrom(entries, 'header', notes, requestName).filter(
    // Worked out again when the request is sent.
    (row) => row.key.trim().toLowerCase() !== 'content-length',
  );
  return limitRows(rows, MAX_HEADERS, 'headers', notes, requestName);
}

// ---- Address -----------------------------------------------------------------------------------

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

function queryFromText(query: string): { key: string; value: string }[] {
  return query
    .split('&')
    .filter((part) => part !== '')
    .map((part) => {
      const at = part.indexOf('=');
      return at < 0
        ? { key: part, value: '' }
        : { key: part.slice(0, at), value: part.slice(at + 1) };
    });
}

/** The address from the parts of a URL object that has no "raw" text. */
function joinUrlParts(url: Json): string {
  const joined = (value: unknown, separator: string) =>
    Array.isArray(value)
      ? value.map((part) => text(isObject(part) ? part['value'] : part)).join(separator)
      : text(value);
  const protocol = text(url['protocol']);
  const host = joined(url['host'], '.');
  const port = text(url['port']);
  const path = joined(url['path'], '/');
  if (host === '') return '';
  return (
    (protocol ? `${protocol}://` : '') +
    host +
    (port ? `:${port}` : '') +
    (path ? `/${path.replace(/^\//, '')}` : '')
  );
}

/** Postman's "/users/:id" becomes the saved example value, or the variable {{id}}. */
function fillPathVariables(base: string, url: unknown): string {
  const values = new Map<string, string>();
  if (isObject(url)) {
    for (const entry of list(url['variable'])) {
      if (isObject(entry)) values.set(text(entry['key']), text(entry['value']));
    }
  }
  return base
    .split('/')
    .map((segment, index) => {
      const name = /^:([A-Za-z_][A-Za-z0-9_-]*)$/.exec(segment)?.[1];
      if (index === 0 || name === undefined) return segment;
      const value = values.get(name) ?? '';
      if (value === '') return `{{${name}}}`;
      return value.includes('{{') ? value : encodeURIComponent(value);
    })
    .join('/');
}

type Address =
  | { ok: true; base: string; query: Row[]; login: { username: string; password: string } | null }
  | { ok: false; reason: string };

function readAddress(url: unknown, notes: Notes, requestName: string): Address {
  let raw = '';
  if (typeof url === 'string') raw = text(url);
  else if (isObject(url)) raw = text(url['raw']) || joinUrlParts(url);
  raw = raw.trim();

  const hash = raw.indexOf('#');
  if (hash >= 0) raw = raw.slice(0, hash);
  const questionMark = raw.indexOf('?');
  let base = questionMark < 0 ? raw : raw.slice(0, questionMark);

  // The parameter list (when there is one) also says which parameters are switched off.
  const listed = isObject(url) && Array.isArray(url['query']) ? url['query'] : null;
  const entries = listed ?? (questionMark < 0 ? [] : queryFromText(raw.slice(questionMark + 1)));
  const query = limitRows(
    rowsFrom(entries, 'query parameter', notes, requestName).map((row) => ({
      key: decode(row.key),
      value: decode(row.value),
      enabled: row.enabled,
    })),
    MAX_QUERY_PARAMS,
    'query parameters',
    notes,
    requestName,
  );

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(base);
  if (hasScheme && !/^https?:\/\//i.test(base)) {
    return { ok: false, reason: 'Skipped: only http:// and https:// addresses are supported' };
  }
  if (!hasScheme && base !== '' && !base.startsWith('{{') && !base.startsWith('/')) {
    base = `http://${base}`;
    notes.add('http:// was added to an address that had none (as Postman does)', requestName);
  }

  // user:password@host moves into the login setting: an address is shown and logged too widely.
  let login: { username: string; password: string } | null = null;
  const credentials = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)@/i.exec(base);
  if (credentials) {
    const [whole, scheme = '', userInfo = ''] = credentials;
    const colon = userInfo.indexOf(':');
    login = {
      username: decode(colon < 0 ? userInfo : userInfo.slice(0, colon)),
      password: colon < 0 ? '' : decode(userInfo.slice(colon + 1)),
    };
    base = scheme + base.slice(whole.length);
  }

  // A secret typed into a parameter is not stored: it becomes a variable of the same name.
  for (const row of query) {
    if (isSensitiveQueryName(row.key) && isLiteralSecretValue(row.value)) {
      row.value = `{{${row.key.trim()}}}`;
      notes.add(
        'A secret typed into a query parameter was not imported; it now uses a variable',
        requestName,
      );
    }
  }

  return { ok: true, base: fillPathVariables(base, url), query, login };
}

// ---- Authentication ----------------------------------------------------------------------------

/** v2.1 holds the settings of an auth type as a list of {key, value}; v2.0 as an object. */
function authValue(auth: Json, type: string, key: string): string {
  const section = auth[type];
  if (Array.isArray(section)) {
    const entry = section.find((item) => isObject(item) && item['key'] === key);
    return isObject(entry) ? text(entry['value']) : '';
  }
  return isObject(section) ? text(section[key]) : '';
}

function readAuth(auth: unknown, notes: Notes, requestName: string): ApiAuth | undefined {
  if (!isObject(auth)) return undefined;
  const type = text(auth['type']);
  const usable = (...values: string[]) => {
    if (values.every((value) => value.length <= MAX_VALUE_LENGTH && value !== SECRET_MASK)) {
      return true;
    }
    notes.add('A login with a value that cannot be kept was left out', requestName);
    return false;
  };

  switch (type) {
    case '':
    case 'noauth':
      return undefined;
    case 'bearer': {
      const token = authValue(auth, type, 'token');
      return usable(token) ? { type: 'bearer', token: { value: token } } : undefined;
    }
    case 'basic': {
      const username = authValue(auth, type, 'username');
      const password = authValue(auth, type, 'password');
      if (username.includes(':') || username.length > MAX_KEY_LENGTH) {
        notes.add('A Basic login with an unsupported username was left out', requestName);
        return undefined;
      }
      return usable(password)
        ? { type: 'basic', username, password: { value: password } }
        : undefined;
    }
    case 'apikey': {
      const name = authValue(auth, type, 'key').trim();
      const value = authValue(auth, type, 'value');
      const place = authValue(auth, type, 'in') === 'query' ? 'query' : 'header';
      const validName =
        name !== '' &&
        name.length <= MAX_KEY_LENGTH &&
        (place === 'query' || /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name));
      if (!validName) {
        notes.add('An API key with a missing or invalid name was left out', requestName);
        return undefined;
      }
      return usable(value) ? { type: 'apiKey', in: place, name, value: { value } } : undefined;
    }
    case 'oauth2': {
      const token = authValue(auth, type, 'accessToken');
      if (token !== '' && usable(token)) {
        notes.add('OAuth 2.0 was imported as its current access token (Bearer)', requestName);
        return { type: 'bearer', token: { value: token } };
      }
      notes.add('OAuth 2.0 sign-in is not supported, so the login was left out', requestName);
      return undefined;
    }
    default:
      notes.add(`The "${cut(type, 30)}" login type is not supported and was left out`, requestName);
      return undefined;
  }
}

// ---- Body --------------------------------------------------------------------------------------

const RAW_CONTENT_TYPES: Record<string, string> = {
  xml: 'application/xml',
  html: 'text/html',
  javascript: 'application/javascript',
};

function parsesAsJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** The body, and any header it needs. `headers` is added to when the body type implies one. */
function readBody(body: unknown, headers: Row[], notes: Notes, requestName: string): Body {
  const none: Body = { type: 'none' };
  if (!isObject(body) || body['disabled'] === true) return none;
  const contentType =
    headers.find((row) => row.enabled && row.key.trim().toLowerCase() === 'content-type')?.value ??
    '';

  switch (text(body['mode'])) {
    case 'raw': {
      const content = text(body['raw']);
      if (content === '') return none;
      const options = isObject(body['options']) ? body['options'] : {};
      const language = isObject(options['raw']) ? text(options['raw']['language']) : '';
      const looksJson = /^\s*[[{]/.test(content) && parsesAsJson(content);
      if (
        language === 'json' ||
        contentType.toLowerCase().includes('json') ||
        (language === '' && contentType === '' && looksJson)
      ) {
        return { type: 'json', content };
      }
      const implied = RAW_CONTENT_TYPES[language];
      if (contentType === '' && implied && headers.length < MAX_HEADERS) {
        headers.push({ key: 'Content-Type', value: implied, enabled: true });
      }
      return { type: 'text', content };
    }
    case 'urlencoded': {
      const fields = limitRows(
        rowsFrom(body['urlencoded'], 'form field', notes, requestName),
        MAX_QUERY_PARAMS,
        'form fields',
        notes,
        requestName,
      );
      return fields.length === 0 ? none : { type: 'form', fields };
    }
    case 'graphql': {
      const graphql = isObject(body['graphql']) ? body['graphql'] : {};
      const query = text(graphql['query']);
      if (query === '') return none;
      const variables = text(graphql['variables']).trim();
      let tail = '';
      if (variables !== '') {
        if (parsesAsJson(variables)) tail = `,\n  "variables": ${variables}`;
        else notes.add('GraphQL variables that are not valid JSON were left out', requestName);
      }
      return { type: 'json', content: `{\n  "query": ${JSON.stringify(query)}${tail}\n}` };
    }
    case 'formdata':
      if (list(body['formdata']).length > 0) {
        notes.add('A multipart form body is not supported yet and was left out', requestName);
      }
      return none;
    case 'file':
      notes.add('A body read from a file cannot be imported', requestName);
      return none;
    default:
      return none;
  }
}

// ---- One request -------------------------------------------------------------------------------

function readRequest(
  item: Json,
  name: string,
  inheritedAuth: unknown,
  notes: Notes,
): RequestContent | null {
  const source = typeof item['request'] === 'string' ? { url: item['request'] } : item['request'];
  if (!isObject(source)) {
    notes.add('Skipped: not a request this app can read', name);
    return null;
  }

  const address = readAddress(source['url'], notes, name);
  if (!address.ok) {
    notes.add(address.reason, name);
    return null;
  }

  let method = text(source['method']).trim().toUpperCase() || 'GET';
  if (!(HTTP_METHODS as readonly string[]).includes(method)) {
    notes.add('An unsupported method was changed to GET', name);
    method = 'GET';
  }

  const headers = headersFrom(source['header'], notes, name);
  const body = readBody(source['body'], headers, notes, name);

  // No "auth" on a request means it uses the folder's or the collection's.
  let auth = readAuth(isObject(source['auth']) ? source['auth'] : inheritedAuth, notes, name);
  if (address.login) {
    if (auth) notes.add('A login written in the address was dropped for the auth setting', name);
    else {
      auth = {
        type: 'basic',
        username: cut(address.login.username, MAX_KEY_LENGTH),
        password: { value: cut(address.login.password, MAX_VALUE_LENGTH) },
      };
      notes.add('A login written in the address was moved to the auth setting', name);
    }
  }
  if (auth && authConflicts({ headers, queryParams: address.query, auth }).length > 0) {
    notes.add('The login was left out because a header or parameter already sets it', name);
    auth = undefined;
  }

  const checked = requestContentSchema.safeParse({
    name,
    method,
    urlTemplate: address.base,
    description: descriptionFrom(source['description'] ?? item['description']),
    config: { queryParams: address.query, headers, body, ...(auth ? { auth } : {}) },
  });
  if (!checked.success) {
    // For example an address over the length limit.
    notes.add('Skipped: it breaks a limit of this app (such as the address length)', name);
    return null;
  }
  return checked.data;
}

// ---- The whole file ----------------------------------------------------------------------------

function variablesIn(requests: readonly ImportedRequest[], notes: Notes): string[] {
  const names = new Set<string>();
  const scan = (value: string, requestName: string) => {
    for (const match of value.matchAll(VARIABLE_PLACEHOLDER)) {
      const name = (match[1] ?? '').trim();
      if (VARIABLE_NAME.test(name)) names.add(name);
      else {
        notes.add(
          'Some {{placeholders}} are not usable variable names here (such as Postman’s {{$guid}})',
          requestName,
        );
      }
    }
  };
  for (const { content } of requests) {
    const { config } = content;
    const values = [content.urlTemplate];
    for (const row of [...config.queryParams, ...config.headers]) {
      if (row.enabled) values.push(row.key, row.value);
    }
    if (config.body.type === 'json' || config.body.type === 'text') {
      values.push(config.body.content);
    } else if (config.body.type === 'form') {
      for (const row of config.body.fields) if (row.enabled) values.push(row.key, row.value);
    }
    const { auth } = config;
    if (auth?.type === 'bearer') values.push(auth.token.value);
    if (auth?.type === 'basic') values.push(auth.username, auth.password.value);
    if (auth?.type === 'apiKey') values.push(auth.value.value);
    for (const value of values) scan(value, content.name);
  }
  return [...names].sort().slice(0, MAX_REPORTED_VARIABLES);
}

const refuse = (message: string): ConvertResult => ({
  ok: false,
  code: 'VALIDATION_ERROR',
  message,
});

function wrongFile(file: Json): string {
  if ('openapi' in file || 'swagger' in file) {
    return 'This is an OpenAPI document, not a Postman collection.';
  }
  if (Array.isArray(file['values'])) {
    return 'This looks like a Postman environment, not a collection. Export the collection instead.';
  }
  if (Array.isArray(file['requests'])) {
    return 'This is an old Postman v1 export. Export it again as "Collection v2.1".';
  }
  return 'This is not a Postman collection. Export one from Postman as "Collection v2.1".';
}

type Pending = {
  item: unknown;
  /** The folder it goes into, and how deep that folder is (0 = top of the collection). */
  folderId: string | null;
  depth: number;
  prefix: string;
  auth: unknown;
  scripts: boolean;
};

export function convertPostman(input: unknown): ConvertResult {
  if (!isObject(input)) return refuse(wrongFile({}));
  // The Postman API wraps the export in { "collection": ... }.
  const file = !('info' in input) && isObject(input['collection']) ? input['collection'] : input;
  const info = file['info'];
  if (!isObject(info) || !Array.isArray(file['item'])) return refuse(wrongFile(file));
  if (/\/v1[./]/.test(text(info['schema']))) return refuse(wrongFile({ requests: [] }));

  const notes = new Notes();
  const folders: ImportedFolder[] = [];
  const requests: ImportedRequest[] = [];
  const folderPositions = new Map<string | null, number>();
  const requestPositions = new Map<string | null, number>();
  const nextPosition = (positions: Map<string | null, number>, parent: string | null) => {
    const position = positions.get(parent) ?? 0;
    positions.set(parent, position + 1);
    return position;
  };
  const hasScripts = (owner: Json) =>
    list(owner['event']).some((event) => {
      if (!isObject(event) || !isObject(event['script'])) return false;
      const exec = event['script']['exec'];
      return (Array.isArray(exec) ? exec.map(text).join('') : text(exec)).trim() !== '';
    });

  let scripts = hasScripts(file);
  let examples = false;

  // A stack rather than recursion, so a very deeply nested file cannot overflow.
  const stack: Pending[] = [];
  const push = (items: unknown[], context: Omit<Pending, 'item'>) => {
    for (let i = items.length - 1; i >= 0; i -= 1) stack.push({ item: items[i], ...context });
  };
  push(file['item'], {
    folderId: null,
    depth: 0,
    prefix: '',
    auth: file['auth'],
    scripts: false,
  });

  while (stack.length > 0) {
    const { item, folderId, depth, prefix, auth } = stack.pop() as Pending;
    if (!isObject(item)) continue;
    scripts ||= hasScripts(item);

    if (Array.isArray(item['item'])) {
      const name = nameFrom(item['name'], 'Folder');
      const childAuth = isObject(item['auth']) ? item['auth'] : auth;
      if (depth >= MAX_FOLDER_DEPTH) {
        // Too deep for this app: its requests stay in the last folder, with the path in the name.
        notes.add(`Folders deeper than ${MAX_FOLDER_DEPTH} levels were merged into their parent`);
        push(item['item'], {
          folderId,
          depth,
          prefix: `${prefix}${name} / `,
          auth: childAuth,
          scripts: false,
        });
        continue;
      }
      if (folders.length >= MAX_FOLDERS_PER_COLLECTION) {
        return {
          ok: false,
          code: 'LIMIT_EXCEEDED',
          message: `This collection has more than ${MAX_FOLDERS_PER_COLLECTION} folders. Split it in Postman and import the parts.`,
        };
      }
      const id = randomUUID();
      folders.push({
        id,
        parentFolderId: folderId,
        name,
        sortOrder: nextPosition(folderPositions, folderId),
      });
      push(item['item'], {
        folderId: id,
        depth: depth + 1,
        prefix: '',
        auth: childAuth,
        scripts: false,
      });
      continue;
    }

    if (item['request'] === undefined) {
      notes.add('Entries that are neither a folder nor a request were skipped');
      continue;
    }
    if (requests.length >= MAX_REQUESTS_PER_COLLECTION) {
      return {
        ok: false,
        code: 'LIMIT_EXCEEDED',
        message: `This collection has more than ${MAX_REQUESTS_PER_COLLECTION} requests. Split it in Postman and import the parts.`,
      };
    }
    examples ||= list(item['response']).length > 0;
    const name = nameFrom(`${prefix}${text(item['name'])}`, 'Request');
    const content = readRequest(item, name, auth, notes);
    if (content) {
      requests.push({ folderId, sortOrder: nextPosition(requestPositions, folderId), content });
    }
  }

  const variables = variablesIn(requests, notes);
  if (scripts) notes.add('Scripts (pre-request and tests) were not imported or run');
  if (examples) notes.add('Saved example responses were not imported');
  if (list(file['variable']).length > 0) {
    notes.add('The collection’s own variable values were not imported: add them to an environment');
  }

  return {
    ok: true,
    plan: {
      name: nameFrom(info['name'], 'Imported collection'),
      description: descriptionFrom(info['description'] ?? file['description']),
      folders,
      requests,
      variables,
      warnings: notes.toList(),
    },
  };
}
