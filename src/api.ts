// Pure logic for API Testing Studio v0.1.
// This file intentionally has NO vscode import, so it can be unit/smoke
// tested with plain Node. No user-supplied script is ever executed here:
// request bodies are sent as data only, never evaluated.

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface HeaderPair { key: string; value: string; }
export interface ApiRequest {
  id: string; name: string; method: HttpMethod; url: string;
  headersText: string; queryText: string;
  authType: 'none' | 'bearer' | 'apiKey' | 'basic' | 'oauth2';
  authValue: string; authKeyName: string; body: string;
  collectionId: string;
  assertions?: Assertion[];
  /** Optional JSON Schema (as text) the response body is validated against. */
  jsonSchema?: string;
  /** 'rest' (default) or 'graphql'. A GraphQL request POSTs {"query","variables"} as JSON. */
  kind?: 'rest' | 'graphql';
  /** GraphQL query or mutation text (GraphQL requests only). */
  graphqlQuery?: string;
  /** GraphQL variables as a JSON object, as text (GraphQL requests only). */
  graphqlVariables?: string;
  /** Optional auto-capture rule: after every send, take the value at jsonPath and store it as {{variable}}. */
  captureRule?: { jsonPath: string; variable: string };
  // v0.3.5: OAuth2 (authorization code + PKCE). The config is saved on
  // the request; the client secret, access token and refresh token live
  // ONLY in the OS keychain — never here, never in history, never in
  // MCP results. oauth2ExpiresAt is a timestamp, not a secret, so it
  // may live on the request. oauth2ClientSecret is sent by the webview
  // only; the host stores it in the keychain and strips it before saving.
  oauth2AuthorizationUrl?: string;
  oauth2TokenUrl?: string;
  oauth2ClientId?: string;
  oauth2Scopes?: string;
  oauth2ClientSecret?: string;
  /** Epoch ms when the current OAuth2 access token expires, when known. */
  oauth2ExpiresAt?: number;
  // v0.3.5: multipart file-upload bodies. 'raw' (default) is the existing
  // JSON/raw body box; 'multipart' sends the parts below as
  // multipart/form-data. A file part's filePath comes ONLY from the
  // editor's file picker — the webview never lets a path be typed, and
  // the host never reads a path that was pasted.
  bodyMode?: 'raw' | 'multipart';
  multipartParts?: MultipartPart[];
  // v0.3.6: response-time SLA in milliseconds. When set, every test run
  // (single, suite, data-driven, monitor, regression) fails this request
  // if the response takes longer than the limit. Empty/0 = no SLA.
  slaMs?: number;
}

/** One part of a multipart/form-data body: a text field, or a file. */
export interface MultipartPart {
  name: string;
  kind: 'text' | 'file';
  /** Text fields only. */
  value?: string;
  /** File parts only: the path the user picked in the file dialog. */
  filePath?: string;
  /** File parts only: the file name sent in the part (defaults to the picked file's name). */
  fileName?: string;
}
export interface ApiCollection { id: string; name: string; requests: ApiRequest[]; }
export interface Environment { id: string; name: string; variables: Record<string, string>; }
export interface HistoryEntry {
  id: string; method: HttpMethod; url: string; status: number | null;
  durationMs: number; executedAt: string; error?: string;
  // Redacted headers only: secret values are replaced with "***".
  headers: HeaderPair[];
}
export interface HttpResult {
  status: number; statusText: string; timeMs: number; sizeBytes: number;
  headers: HeaderPair[]; bodyText: string;
}

let counter = 0;
export function newId(prefix: string): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter}`;
}

/**
 * Replace {{variable}} tokens from the active environment. Unknown tokens
 * are left as-is. v0.3.7: dynamic variables ({{$timestamp}} and friends,
 * Postman-style) are resolved here too, so they work everywhere
 * {{variables}} already resolve — URL, headers, query params, body,
 * GraphQL query/variables and multipart text parts — with a fresh value
 * on every send.
 */
export function substituteVariables(text: string, variables: Record<string, string>): string {
  const substituted = text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (whole, key: string) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : whole;
  });
  return resolveDynamicVariables(substituted);
}

// ---------------------------------------------------------------------------
// v0.3.7: dynamic variables. {{$timestamp}} (unix seconds),
// {{$isoTimestamp}}, {{$guid}} (UUID v4), {{$randomInt}} (0-1000) and
// {{$randomEmail}} are replaced with a fresh value at send time, each
// occurrence separately. An unknown {{$...}} token is left exactly as
// typed — never a crash, never silently emptied. The clock and random
// source are parameters so tests can pin them; production uses the real
// ones. Values are generated locally; nothing is sent anywhere to make
// them, and a generated email is a made-up example address, not a real
// person's.
// ---------------------------------------------------------------------------

export const DYNAMIC_VARIABLE_NAMES = ['$timestamp', '$isoTimestamp', '$guid', '$randomInt', '$randomEmail'];

function dynamicGuid(random: () => number): string {
  // UUID v4 shape: xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx.
  const hex = (n: number): string => {
    let out = '';
    for (let i = 0; i < n; i++) { out += Math.floor(random() * 16).toString(16); }
    return out;
  };
  const variant = '89ab'.charAt(Math.floor(random() * 4));
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${variant}${hex(3)}-${hex(12)}`;
}

/** Resolve {{$dynamic}} tokens. Unknown ones are left as-is. */
export function resolveDynamicVariables(
  text: string, now: Date = new Date(), random: () => number = Math.random,
): string {
  if (!text.includes('{{') || !text.includes('$')) { return text; }
  return text.replace(/\{\{\s*(\$[A-Za-z0-9_.-]+)\s*\}\}/g, (whole, name: string) => {
    switch (name) {
      case '$timestamp': return String(Math.floor(now.getTime() / 1000));
      case '$isoTimestamp': return now.toISOString();
      case '$guid': return dynamicGuid(random);
      case '$randomInt': return String(Math.floor(random() * 1001));
      case '$randomEmail': return `user${Math.floor(random() * 100000)}@example.com`;
      default: return whole;
    }
  });
}

/** Parse "Key: value" lines, one header per line. Lines without a colon are ignored. */
export function parseHeaders(text: string): HeaderPair[] {
  const out: HeaderPair[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) { continue; }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) { continue; }
    out.push({ key: trimmed.slice(0, colon).trim(), value: trimmed.slice(colon + 1).trim() });
  }
  return out;
}

/** Parse "key=value" lines, one query parameter per line. */
export function parseQueryParams(text: string): HeaderPair[] {
  const out: HeaderPair[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) { continue; }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) { out.push({ key: trimmed, value: '' }); }
    else { out.push({ key: trimmed.slice(0, eq).trim(), value: trimmed.slice(eq + 1).trim() }); }
  }
  return out;
}

/** Substitute variables, then append query parameters to the URL. */
export function buildFinalUrl(rawUrl: string, variables: Record<string, string>, queryText: string): string {
  const substituted = substituteVariables(rawUrl, variables);
  const params = parseQueryParams(substituteVariables(queryText, variables));
  if (params.length === 0) { return substituted; }
  const query = params.map((p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`).join('&');
  return substituted.includes('?') ? `${substituted}&${query}` : `${substituted}?${query}`;
}

const SECRET_HEADER_NAMES = new Set([
  'authorization', 'api-key', 'apikey', 'x-api-key', 'x-auth-token', 'cookie',
]);

/** Mask secret header values. Never store or display a full secret in history. */
export function redactHeaders(headers: HeaderPair[]): HeaderPair[] {
  return headers.map((h) => SECRET_HEADER_NAMES.has(h.key.toLowerCase())
    ? { key: h.key, value: '***' }
    : h);
}

/** Build the final header list for a request, including its auth setting. */
export function buildHeaders(req: ApiRequest): HeaderPair[] {
  const headers = parseHeaders(req.headersText);
  const has = (name: string) => headers.some((h) => h.key.toLowerCase() === name.toLowerCase());
  if (req.authType === 'bearer' && req.authValue && !has('Authorization')) {
    headers.push({ key: 'Authorization', value: `Bearer ${req.authValue}` });
  } else if (req.authType === 'apiKey' && req.authValue && !has(req.authKeyName || 'X-API-Key')) {
    headers.push({ key: req.authKeyName || 'X-API-Key', value: req.authValue });
  } else if (req.authType === 'basic' && req.authValue && !has('Authorization')) {
    // authValue is expected to be "username:password"; encode it, never log it raw.
    headers.push({ key: 'Authorization', value: `Basic ${Buffer.from(req.authValue, 'utf8').toString('base64')}` });
  }
  return headers;
}

/** Pretty-print JSON when possible; otherwise return the text unchanged. */
export function prettyPrint(bodyText: string): string {
  try { return JSON.stringify(JSON.parse(bodyText), null, 2); } catch { return bodyText; }
}

/** Send one HTTP request with a 30 second timeout. Body is data only, never executed. A Buffer body (multipart) is sent as-is. */
export async function sendHttp(
  method: HttpMethod, url: string, headers: HeaderPair[], body: string | Buffer | undefined,
): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method,
      headers: headers.map((h) => [h.key, h.value] as [string, string]),
      body: method === 'GET' || method === 'DELETE' ? undefined : body,
      signal: controller.signal,
    });
    const bodyText = await response.text();
    const responseHeaders: HeaderPair[] = [];
    response.headers.forEach((value, key) => responseHeaders.push({ key, value }));
    // v0.3.7: fetch combines multiple Set-Cookie headers into one
    // comma-joined value, which cannot be split back reliably (cookie
    // expiry dates contain commas). getSetCookie() returns them
    // separately, so the security-header check can read each cookie's
    // flags. When it is unavailable the combined value is kept as-is.
    const getSetCookie = (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    if (typeof getSetCookie === 'function') {
      const cookies = getSetCookie.call(response.headers);
      if (cookies.length > 0) {
        const rest = responseHeaders.filter((h) => h.key.toLowerCase() !== 'set-cookie');
        responseHeaders.length = 0;
        responseHeaders.push(...rest, ...cookies.map((value) => ({ key: 'set-cookie', value })));
      }
    }
    return {
      status: response.status, statusText: response.statusText,
      timeMs: Date.now() - started,
      sizeBytes: Buffer.byteLength(bodyText, 'utf8'),
      headers: responseHeaders, bodyText,
    };
  } finally { clearTimeout(timer); }
}

function req(collectionId: string, name: string, method: HttpMethod, url: string, body?: string): ApiRequest {
  return {
    id: newId('req'), name, method, url,
    headersText: method === 'GET' || method === 'DELETE' ? '' : 'Content-Type: application/json',
    queryText: '', authType: 'none', authValue: '', authKeyName: 'X-API-Key',
    body: body ?? '', collectionId,
  };
}

/** Seeded collections, exactly as listed in section 2 of the PDF spec. */
export function seedCollections(): ApiCollection[] {
  const collections: ApiCollection[] = [];
  const make = (name: string, build: (id: string) => ApiRequest[]): ApiCollection => {
    const id = newId('col');
    const collection: ApiCollection = { id, name, requests: build(id) };
    collections.push(collection);
    return collection;
  };
  make('Authentication', (id) => [
    req(id, 'Register User', 'POST', '{{baseUrl}}/auth/register', '{\n  "name": "Test User",\n  "email": "test@example.com"\n}'),
    req(id, 'Login User', 'POST', '{{baseUrl}}/auth/login', '{\n  "email": "test@example.com"\n}'),
    req(id, 'Logout User', 'POST', '{{baseUrl}}/auth/logout'),
    req(id, 'Refresh Token', 'POST', '{{baseUrl}}/auth/refresh'),
    req(id, 'Get Current User', 'GET', '{{baseUrl}}/auth/me'),
    req(id, 'Reset Password', 'POST', '{{baseUrl}}/auth/reset-password'),
    req(id, 'Verify Email', 'POST', '{{baseUrl}}/auth/verify-email'),
  ]);
  make('Users', (id) => [
    req(id, 'Get All Users', 'GET', '{{baseUrl}}/users'),
    req(id, 'Get User By ID', 'GET', '{{baseUrl}}/users/1'),
    req(id, 'Create User', 'POST', '{{baseUrl}}/users', '{\n  "name": "Test User",\n  "email": "test@example.com"\n}'),
    req(id, 'Update User', 'PUT', '{{baseUrl}}/users/1', '{\n  "name": "Updated User"\n}'),
    req(id, 'Update User Partially', 'PATCH', '{{baseUrl}}/users/1', '{\n  "name": "Updated User"\n}'),
    req(id, 'Delete User', 'DELETE', '{{baseUrl}}/users/1'),
  ]);
  make('Products', (id) => [
    req(id, 'Get Products', 'GET', '{{baseUrl}}/products'),
    req(id, 'Get Product By ID', 'GET', '{{baseUrl}}/products/1'),
    req(id, 'Create Product', 'POST', '{{baseUrl}}/products', '{\n  "name": "Sample Product"\n}'),
    req(id, 'Update Product', 'PUT', '{{baseUrl}}/products/1', '{\n  "name": "Updated Product"\n}'),
    req(id, 'Delete Product', 'DELETE', '{{baseUrl}}/products/1'),
    req(id, 'Search Products', 'GET', '{{baseUrl}}/products?search=sample'),
  ]);
  make('Orders', (id) => [
    req(id, 'Get All Orders', 'GET', '{{baseUrl}}/orders'),
    req(id, 'Get Order By ID', 'GET', '{{baseUrl}}/orders/1'),
    req(id, 'Create Order', 'POST', '{{baseUrl}}/orders', '{\n  "productId": 1,\n  "quantity": 1\n}'),
    req(id, 'Update Order', 'PUT', '{{baseUrl}}/orders/1', '{\n  "quantity": 2\n}'),
    req(id, 'Cancel Order', 'DELETE', '{{baseUrl}}/orders/1'),
  ]);
  make('Payments', (id) => [
    req(id, 'Create Payment', 'POST', '{{baseUrl}}/payments', '{\n  "orderId": 1,\n  "amount": 100\n}'),
    req(id, 'Get Payment', 'GET', '{{baseUrl}}/payments/1'),
    req(id, 'Verify Payment', 'POST', '{{baseUrl}}/payments/1/verify'),
    req(id, 'Refund Payment', 'POST', '{{baseUrl}}/payments/1/refund'),
  ]);
  make('File Upload', (id) => [
    req(id, 'Upload File', 'POST', '{{baseUrl}}/files'),
    req(id, 'Get Uploaded File', 'GET', '{{baseUrl}}/files/1'),
    req(id, 'Delete File', 'DELETE', '{{baseUrl}}/files/1'),
  ]);
  make('Custom', () => []);
  return collections;
}

/** Seeded environments from the PDF spec. Development uses localhost:3000. */
export function seedEnvironments(): Environment[] {
  return [
    { id: newId('env'), name: 'Development', variables: { baseUrl: 'http://localhost:3000', apiVersion: 'v1' } },
    { id: newId('env'), name: 'Testing', variables: { baseUrl: 'https://test.example.com', apiVersion: 'v1' } },
    { id: newId('env'), name: 'Staging', variables: { baseUrl: 'https://staging.example.com', apiVersion: 'v1' } },
    { id: newId('env'), name: 'Production', variables: { baseUrl: 'https://api.example.com', apiVersion: 'v1' } },
  ];
}

export function emptyRequest(collectionId: string): ApiRequest {
  return req(collectionId, 'Untitled Request', 'GET', '{{baseUrl}}/users');
}

// ---------------------------------------------------------------------------
// v0.2: assertions, test suites, import/export, mock matching.
// All pure: no vscode import, no user script is ever executed. Assertion
// "expected" values are compared as data only, never evaluated as code.
// ---------------------------------------------------------------------------

export type AssertionKind =
  | 'status' | 'timeUnder' | 'jsonEquals' | 'jsonContains'
  | 'headerEquals' | 'headerContains' | 'bodyContains' | 'schema';

export interface Assertion {
  id: string;
  kind: AssertionKind;
  /** JSON path for json kinds (dot notation, e.g. user.name or items[0].id). */
  path?: string;
  /** Header name for header kinds. */
  headerName?: string;
  /** Expected value, compared as a string (numbers compared by their text). */
  expected: string;
}

export interface AssertionResult { assertion: Assertion; passed: boolean; message: string; }

export interface TestSuite {
  id: string; name: string; requestIds: string[];
  /** v0.3.6: suite response-time SLA in ms. Empty/undefined = no SLA. */
  slaMs?: number;
}

export interface RequestTestResult {
  requestId: string; requestName: string;
  status: number | null; error?: string;
  passed: number; failed: number; details: AssertionResult[];
  /** v0.3.2: breaking-change detection result, when the request has a saved JSON Schema. */
  breakingChanges?: BreakingChangeResult;
  /** v0.3.6: measured response time and the SLA limit it was judged against, when set. */
  timeMs?: number;
  slaMs?: number;
  /** v0.3.6: true when the response time exceeded the SLA limit. */
  slaViolation?: boolean;
  /** v0.3.6: method + URL template, for reports (never the substituted URL). */
  method?: string;
  url?: string;
}

export interface MockEndpoint {
  id: string; method: HttpMethod; path: string; status: number; body: string;
}

/** Read a value from parsed JSON by dot path, supporting items[0].id style segments. */
export function getJsonValue(parsed: unknown, path: string): unknown {
  let current: unknown = parsed;
  const segments = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter((s) => s.length > 0);
  for (const seg of segments) {
    if (current === null || typeof current !== 'object') { return undefined; }
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function asText(value: unknown): string {
  if (value === undefined) { return '<missing>'; }
  if (typeof value === 'string') { return value; }
  try { return JSON.stringify(value); } catch { return String(value); }
}

function headerValue(headers: HeaderPair[], name: string): string | undefined {
  const found = headers.find((h) => h.key.toLowerCase() === name.toLowerCase());
  return found ? found.value : undefined;
}

/** Evaluate one assertion against a finished HTTP result. Never throws. */
export function evaluateAssertion(result: HttpResult, assertion: Assertion): AssertionResult {
  try {
    switch (assertion.kind) {
      case 'status': {
        const passed = result.status === Number(assertion.expected);
        return { assertion, passed, message: passed ? `status is ${result.status}` : `expected status ${assertion.expected}, got ${result.status}` };
      }
      case 'timeUnder': {
        const passed = result.timeMs < Number(assertion.expected);
        return { assertion, passed, message: passed ? `${result.timeMs}ms < ${assertion.expected}ms` : `${result.timeMs}ms is not under ${assertion.expected}ms` };
      }
      case 'jsonEquals':
      case 'jsonContains': {
        let parsed: unknown;
        try { parsed = JSON.parse(result.bodyText); } catch { return { assertion, passed: false, message: 'response body is not valid JSON' }; }
        const value = getJsonValue(parsed, assertion.path || '');
        if (value === undefined) { return { assertion, passed: false, message: `JSON path '${assertion.path || ''}' not found` }; }
        const text = asText(value);
        const passed = assertion.kind === 'jsonEquals' ? text === assertion.expected : text.includes(assertion.expected);
        return { assertion, passed, message: passed ? `${assertion.path || ''} = ${text}` : `${assertion.path || ''} is ${text}, expected ${assertion.kind === 'jsonEquals' ? 'exactly' : 'containing'} '${assertion.expected}'` };
      }
      case 'headerEquals':
      case 'headerContains': {
        const value = headerValue(result.headers, assertion.headerName || '');
        if (value === undefined) { return { assertion, passed: false, message: `header '${assertion.headerName || ''}' not present` }; }
        const passed = assertion.kind === 'headerEquals' ? value === assertion.expected : value.includes(assertion.expected);
        return { assertion, passed, message: passed ? `${assertion.headerName}: ${value}` : `${assertion.headerName} is '${value}', expected ${assertion.kind === 'headerEquals' ? 'exactly' : 'containing'} '${assertion.expected}'` };
      }
      case 'bodyContains': {
        const passed = result.bodyText.includes(assertion.expected);
        return { assertion, passed, message: passed ? `body contains '${assertion.expected}'` : `body does not contain '${assertion.expected}'` };
      }
      case 'schema': {
        const checked = validateResponseAgainstSchema(result.bodyText, assertion.expected);
        if (checked.parseError) { return { assertion, passed: false, message: checked.parseError }; }
        return {
          assertion, passed: checked.valid,
          message: checked.valid ? 'response matches the JSON Schema' : `schema mismatches: ${checked.errors.join('; ')}`,
        };
      }
      default:
        return { assertion, passed: false, message: 'unknown assertion kind' };
    }
  } catch (err) {
    return { assertion, passed: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export function evaluateAssertions(result: HttpResult, assertions: Assertion[]): AssertionResult[] {
  return assertions.map((a) => evaluateAssertion(result, a));
}

/**
 * v0.3.6: response-time SLA. A suite may carry an slaMs limit; every
 * request in a suite run (normal, data-driven, monitor) that completes
 * slower than the limit counts as a FAILED result. Exactly equal to the
 * limit passes; 1 ms over fails. A request that errors (no response,
 * timeMs null) returns null here — it keeps its existing failure
 * handling and is never double-counted as an SLA violation.
 */
export function slaViolationDetail(timeMs: number | null | undefined, slaMs: number | undefined): AssertionResult | null {
  const limit = Number(slaMs);
  if (!Number.isFinite(limit) || limit <= 0) { return null; }
  if (typeof timeMs !== 'number' || !Number.isFinite(timeMs)) { return null; }
  if (timeMs <= limit) { return null; }
  return {
    assertion: { id: 'sla', kind: 'timeUnder', expected: String(limit) },
    passed: false,
    message: `SLA exceeded: ${timeMs} ms > ${limit} ms limit`,
  };
}

/** Back-compat wrapper: SLA detail for a finished HTTP result, or null. */
export function evaluateSlaAssertion(result: HttpResult, slaMs: number | undefined): AssertionResult | null {
  return slaViolationDetail(result.timeMs, slaMs);
}

/** Normalise an SLA value coming from the webview or an import. */
export function sanitiseSlaMs(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) { return undefined; }
  return Math.min(Math.round(n), 600000);
}

// --- v0.3.3: smart assertions ------------------------------------------------
// Walk the whole response body (nested objects via dot paths, array items
// via [i] indices, max depth 4) and emit ONLY assertion kinds the
// evaluator can actually check: status equals, jsonEquals for primitives
// at any depth, headerEquals for content-type when present, and
// bodyContains for one distinctive string. Nulls are skipped, values
// whose string form is over 200 characters are skipped, and duplicate
// paths are never emitted. Total is capped at 15 assertions. Every
// assertion emitted here passes against the same response it was
// generated from: expected values are taken straight from the response
// (via asText, exactly as the evaluator compares them), and strings
// whose JSON escaping would change them in the raw body text are
// skipped, so a bodyContains value is always literally present.

const SMART_ASSERTION_CAP = 15;
const SMART_ASSERTION_MAX_DEPTH = 4;

export function generateSmartAssertions(result: HttpResult): Assertion[] {
  const out: Assertion[] = [{ id: newId('as'), kind: 'status', expected: String(result.status) }];
  const contentType = result.headers.find((h) => h.key.toLowerCase() === 'content-type');
  if (contentType && out.length < SMART_ASSERTION_CAP) {
    out.push({ id: newId('as'), kind: 'headerEquals', headerName: 'content-type', expected: contentType.value });
  }
  let bodyContains: string | undefined;
  try {
    const parsed = JSON.parse(result.bodyText);
    const seen = new Set<string>();
    const walk = (value: unknown, path: string, depth: number): void => {
      if (out.length >= SMART_ASSERTION_CAP) { return; }
      if (value === null || value === undefined) { return; }
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        const text = asText(value);
        if (text.length > 200) { return; }
        if (typeof value === 'string' && JSON.stringify(value) !== `"${value}"`) { return; }
        if (seen.has(path)) { return; }
        seen.add(path);
        out.push({ id: newId('as'), kind: 'jsonEquals', path, expected: text });
        if (bodyContains === undefined && typeof value === 'string' && value.length >= 4) {
          bodyContains = value;
        }
        return;
      }
      if (Array.isArray(value)) {
        if (depth >= SMART_ASSERTION_MAX_DEPTH || value.length === 0) { return; }
        walk(value[0], `${path}[0]`, depth + 1);
        return;
      }
      if (typeof value === 'object') {
        if (depth >= SMART_ASSERTION_MAX_DEPTH) { return; }
        for (const [key, sub] of Object.entries(value as Record<string, unknown>)) {
          if (out.length >= SMART_ASSERTION_CAP) { return; }
          walk(sub, path ? `${path}.${key}` : key, depth + 1);
        }
      }
    };
    if (parsed && typeof parsed === 'object') { walk(parsed, '', 0); }
  } catch { /* non-JSON body: status (+content-type) assertions alone are still useful */ }
  if (bodyContains !== undefined && out.length < SMART_ASSERTION_CAP) {
    out.push({ id: newId('as'), kind: 'bodyContains', expected: bodyContains });
  }
  return out;
}

/** Find a mock for a method + path (query string ignored, trailing slash ignored). */
export function findMock(mocks: MockEndpoint[], method: string, rawPath: string): MockEndpoint | undefined {
  const norm = (s: string) => {
    const noQuery = s.split('?')[0];
    return noQuery.length > 1 && noQuery.endsWith('/') ? noQuery.slice(0, -1) : noQuery;
  };
  const path = norm(rawPath);
  return mocks.find((m) => m.method === method && norm(m.path) === path);
}

// --- Import: ApiDiya native JSON, Postman v2.1 JSON, OpenAPI 3 JSON ---

function toMethod(value: unknown): HttpMethod {
  const m = String(value || 'GET').toUpperCase();
  return (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).includes(m as HttpMethod) ? (m as HttpMethod) : 'GET';
}

function importRequestFromPostman(item: Record<string, unknown>, collectionId: string): ApiRequest | null {
  const req = item.request as Record<string, unknown> | string | undefined;
  if (!req || typeof req === 'string') { return null; }
  const urlRaw = req.url;
  const url = typeof urlRaw === 'string' ? urlRaw : ((urlRaw as Record<string, unknown> | undefined)?.raw as string | undefined) || '';
  if (!url) { return null; }
  const headers = Array.isArray(req.header)
    ? (req.header as Array<Record<string, unknown>>).filter((h) => h.key).map((h) => `${h.key}: ${h.value ?? ''}`).join('\n')
    : '';
  const bodyRaw = (req.body as Record<string, unknown> | undefined)?.raw;
  return {
    id: newId('req'), name: String(item.name || 'Imported Request'),
    method: toMethod(req.method), url, headersText: headers, queryText: '',
    authType: 'none', authValue: '', authKeyName: 'X-API-Key',
    body: typeof bodyRaw === 'string' ? bodyRaw : '', collectionId,
  };
}

function collectPostmanItems(items: unknown[], out: ApiRequest[], collectionId: string): void {
  for (const item of items as Array<Record<string, unknown>>) {
    if (Array.isArray(item.item)) { collectPostmanItems(item.item, out, collectionId); }
    else {
      const r = importRequestFromPostman(item, collectionId);
      if (r) { out.push(r); }
    }
  }
}

// ---------------------------------------------------------------------------
// v0.3.1: OpenAPI response schemas. The 2xx response's application/json
// schema is captured on import so AI mock generation (and schema
// validation) can use it. Local #/components/schemas/* refs are resolved
// inline, recursively, with cycle protection; a ref that cannot be
// resolved (external file, unknown name, cycle) is left as-is and the
// schema validator reports $ref as unsupported rather than pretending
// the schema was fully checked.
// ---------------------------------------------------------------------------

const OPENAPI_SCHEMA_REF_PREFIX = '#/components/schemas/';

/** Resolve local #/components/schemas/* $refs inside a schema, inline. Cycle-safe. */
export function resolveOpenApiSchemaRef(schema: unknown, components: Record<string, unknown>, seen: Set<string> = new Set()): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) { return schema; }
  const s = schema as Record<string, unknown>;
  if (typeof s.$ref === 'string' && s.$ref.startsWith(OPENAPI_SCHEMA_REF_PREFIX)) {
    const name = s.$ref.slice(OPENAPI_SCHEMA_REF_PREFIX.length);
    if (!seen.has(name)) {
      const target = components[name];
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        const next = new Set(seen);
        next.add(name);
        const resolved = resolveOpenApiSchemaRef(target, components, next);
        const { $ref: _ignored, ...siblings } = s;
        if (Object.keys(siblings).length === 0) { return resolved; }
        if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
          return { ...(resolved as Record<string, unknown>), ...siblings };
        }
        return resolved;
      }
    }
    return schema; // Unresolvable or cyclic ref: leave it; the validator flags $ref.
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(s)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propKey, propValue] of Object.entries(value as Record<string, unknown>)) {
        props[propKey] = resolveOpenApiSchemaRef(propValue, components, seen);
      }
      out[key] = props;
    } else if ((key === 'items' || key === 'additionalProperties') && value && typeof value === 'object') {
      out[key] = resolveOpenApiSchemaRef(value, components, seen);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Extract the 2xx response's application/json schema from one OpenAPI
 * operation (lowest 2xx code wins, else "default"). Returns the schema as
 * pretty JSON text, or undefined when the operation has no JSON response
 * schema. Never throws.
 */
export function extractOpenApiResponseSchema(operation: Record<string, unknown>, components: Record<string, unknown>): string | undefined {
  try {
    const responses = operation.responses as Record<string, Record<string, unknown>> | undefined;
    if (!responses || typeof responses !== 'object') { return undefined; }
    const codes = Object.keys(responses).filter((c) => /^2\d\d$/.test(c)).sort();
    const code = codes[0] || (responses.default ? 'default' : undefined);
    if (!code) { return undefined; }
    const content = (responses[code] as Record<string, unknown> | undefined)?.content as Record<string, Record<string, unknown>> | undefined;
    const schema = content?.['application/json']?.schema;
    if (!schema) { return undefined; }
    return JSON.stringify(resolveOpenApiSchemaRef(schema, components), null, 2);
  } catch { return undefined; }
}

/**
 * Parse pasted JSON into collections. Accepts:
 *  - ApiDiya native: { apidiya: 1, collections: [...] }
 *  - Postman v2.1: { info: { schema: ...postman... }, item: [...] }
 *  - OpenAPI 3 JSON: { openapi: '3.x', paths: {...} }
 * Throws a plain Error with a readable message on bad input.
 */
export function parseImportedCollections(text: string): ApiCollection[] {
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new Error('That text is not valid JSON. Paste a full JSON document.'); }
  if (!json || typeof json !== 'object') { throw new Error('Expected a JSON object at the top level.'); }
  const obj = json as Record<string, unknown>;

  if (Array.isArray(obj.collections)) {
    // ApiDiya native export (or a plain { collections: [...] } document).
    const collections: ApiCollection[] = [];
    for (const raw of obj.collections as Array<Record<string, unknown>>) {
      const id = newId('col');
      const requests: ApiRequest[] = [];
      for (const r of (Array.isArray(raw.requests) ? raw.requests : []) as Array<Record<string, unknown>>) {
        if (typeof r.url !== 'string' || !r.url) { continue; }
        requests.push({
          id: newId('req'), name: String(r.name || 'Imported Request'), method: toMethod(r.method),
          url: r.url, headersText: String(r.headersText || ''), queryText: String(r.queryText || ''),
          authType: 'none', authValue: '', authKeyName: 'X-API-Key',
          body: String(r.body || ''), collectionId: id,
          assertions: Array.isArray(r.assertions) ? (r.assertions as Assertion[]) : undefined,
          jsonSchema: typeof r.jsonSchema === 'string' && r.jsonSchema.trim() ? r.jsonSchema : undefined,
          slaMs: sanitiseSlaMs(r.slaMs),
        });
      }
      collections.push({ id, name: String(raw.name || 'Imported Collection'), requests });
    }
    if (collections.length === 0) { throw new Error('No collections found in that JSON.'); }
    return collections;
  }

  if (Array.isArray(obj.item)) {
    // Postman collection (single collection document).
    const id = newId('col');
    const requests: ApiRequest[] = [];
    collectPostmanItems(obj.item, requests, id);
    return [{ id, name: String((obj.info as Record<string, unknown> | undefined)?.name || 'Imported Collection'), requests }];
  }

  if (typeof obj.openapi === 'string' && obj.paths && typeof obj.paths === 'object') {
    // OpenAPI 3: one collection per tag (first tag wins), untagged go to "OpenAPI".
    // v0.3.1: the 2xx response's application/json schema is captured on each
    // request as jsonSchema (local #/components/schemas/* refs resolved
    // inline), so AI mock generation and schema validation can use it.
    const components = ((obj.components as Record<string, unknown> | undefined)?.schemas || {}) as Record<string, unknown>;
    const byTag = new Map<string, ApiRequest[]>();
    const colIdByTag = new Map<string, string>();
    const ensureTag = (tag: string): string => {
      if (!colIdByTag.has(tag)) { colIdByTag.set(tag, newId('col')); byTag.set(tag, []); }
      return colIdByTag.get(tag) as string;
    };
    for (const [pathName, pathItem] of Object.entries(obj.paths as Record<string, Record<string, unknown>>)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method.toLowerCase())) { continue; }
        const op = (operation || {}) as Record<string, unknown>;
        const tag = Array.isArray(op.tags) && op.tags.length > 0 ? String(op.tags[0]) : 'OpenAPI';
        const colId = ensureTag(tag);
        (byTag.get(tag) as ApiRequest[]).push({
          id: newId('req'), name: String(op.operationId || op.summary || `${method.toUpperCase()} ${pathName}`),
          method: toMethod(method), url: `{{baseUrl}}${pathName}`, headersText: 'Content-Type: application/json',
          queryText: '', authType: 'none', authValue: '', authKeyName: 'X-API-Key', body: '', collectionId: colId,
          jsonSchema: extractOpenApiResponseSchema(op, components),
        });
      }
    }
    return [...colIdByTag.entries()].map(([tag, id]) => ({ id, name: tag, requests: byTag.get(tag) as ApiRequest[] }));
  }

  const log = obj.log as Record<string, unknown> | undefined;
  if (log && Array.isArray(log.entries)) {
    throw new Error('That looks like a HAR file. Use the "Import from HAR" box below instead — it masks the real tokens and cookies a HAR file contains.');
  }

  throw new Error('Unrecognised format. Export from ApiDiya, or paste a Postman v2.1 collection or an OpenAPI 3 JSON document.');
}

// ---------------------------------------------------------------------------
// v0.2.3: code snippets (curl / fetch / Python) and SSE parsing.
// Pure: no vscode import. Snippets are generated as text only — nothing is
// executed. A snippet for a request with auth set WILL contain its token,
// exactly as Postman's code generation does; the sidebar warns about that.
// ---------------------------------------------------------------------------

export type SnippetKind = 'curl' | 'fetch' | 'python';

/** Wrap a string in POSIX single quotes, escaping embedded single quotes. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A JSON string literal doubles as a valid JS and Python string literal. */
function quoted(s: string): string { return JSON.stringify(s); }

/**
 * Generate a code snippet for a request. `url` must already be final
 * (variables substituted, query params appended) and `headers` already
 * built (auth included). Bodies are included only for non-GET/DELETE.
 */
export function generateSnippet(kind: SnippetKind, method: HttpMethod, url: string, headers: HeaderPair[], body: string): string {
  const hasBody = method !== 'GET' && method !== 'DELETE' && body !== '';
  if (kind === 'curl') {
    const parts = [`curl -X ${method} ${shellQuote(url)}`];
    for (const h of headers) { parts.push(`  -H ${shellQuote(`${h.key}: ${h.value}`)}`); }
    if (hasBody) { parts.push(`  --data ${shellQuote(body)}`); }
    return parts.join(' \\\n');
  }
  if (kind === 'fetch') {
    const lines = [`const response = await fetch(${quoted(url)}, {`, `  method: ${quoted(method)},`];
    if (headers.length > 0) {
      lines.push(`  headers: {${headers.map((h) => `\n    ${quoted(h.key)}: ${quoted(h.value)}`).join(',')}\n  },`);
    }
    if (hasBody) { lines.push(`  body: ${quoted(body)},`); }
    lines.push('});');
    return lines.join('\n');
  }
  // python (requests library)
  const lines = ['import requests', '', `url = ${quoted(url)}`];
  if (headers.length > 0) {
    lines.push(`headers = {${headers.map((h) => `\n    ${quoted(h.key)}: ${quoted(h.value)}`).join(',')}\n}`);
  } else {
    lines.push('headers = {}');
  }
  lines.push(`response = requests.request(${quoted(method)}, url, headers=headers${hasBody ? `, data=${quoted(body)}` : ''})`);
  lines.push('print(response.status_code)');
  lines.push('print(response.text)');
  return lines.join('\n');
}

// --- SSE parsing ---------------------------------------------------------
// Parses a Server-Sent Events stream incrementally: feed() accepts arbitrary
// chunks (a chunk may split an event) and returns only complete events.
// Per the SSE spec: lines are field:value (leading space after ':' stripped),
// ':' lines are comments, a blank line dispatches the event, and data lines
// join with '\n'.

export interface SseEvent { event: string; data: string; id?: string; }

export class SseParser {
  private buffer = '';
  private dataLines: string[] = [];
  private eventName = 'message';
  private lastId: string | undefined;

  feed(chunk: string): SseEvent[] {
    const out: SseEvent[] = [];
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith('\r')) { line = line.slice(0, -1); }
      if (line === '') {
        if (this.dataLines.length > 0) {
          out.push({ event: this.eventName, data: this.dataLines.join('\n'), id: this.lastId });
        }
        this.dataLines = [];
        this.eventName = 'message';
        continue;
      }
      if (line.startsWith(':')) { continue; }
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) { value = value.slice(1); }
      if (field === 'data') { this.dataLines.push(value); }
      else if (field === 'event') { this.eventName = value; }
      else if (field === 'id' && !value.includes('\0')) { this.lastId = value; }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// v0.2.5: Markdown documentation for a collection (used by the MCP
// apidiya_generate_docs tool). Pure: data in, Markdown text out. Auth is
// described by type only — no token or key value is ever included.
// ---------------------------------------------------------------------------

/** Generate Markdown docs for one collection: requests, methods, URLs, auth type. */
export function generateCollectionDocs(collection: ApiCollection): string {
  const lines = [`# ${collection.name}`, ''];
  if (collection.requests.length === 0) {
    lines.push('_This collection has no requests yet._');
    return lines.join('\n');
  }
  lines.push('| Request | Method | URL | Auth |');
  lines.push('|---|---|---|---|');
  for (const r of collection.requests) {
    lines.push(`| ${r.name} | ${r.method} | \`${r.url}\` | ${r.authType} |`);
  }
  lines.push('');
  for (const r of collection.requests) {
    lines.push(`## ${r.name}`);
    lines.push('');
    lines.push(`- **Method:** ${r.method}`);
    lines.push(`- **URL:** \`${r.url}\``);
    lines.push(`- **Auth:** ${r.authType}`);
    // Redact secret header values: a token pasted into the headers box
    // must never end up in generated docs.
    const headers = redactHeaders(parseHeaders(r.headersText));
    if (headers.length > 0) {
      lines.push(`- **Headers:** ${headers.map((h) => `${h.key}: ${h.value}`).join(', ')}`);
    }
    if (r.queryText.trim()) {
      lines.push(`- **Query params:** ${r.queryText.split(/\r?\n/).filter(Boolean).join(', ')}`);
    }
    if (r.body.trim()) {
      lines.push('- **Body:**');
      lines.push('```json');
      lines.push(r.body);
      lines.push('```');
    }
    if (r.assertions && r.assertions.length > 0) {
      lines.push(`- **Assertions:** ${r.assertions.length} (${r.assertions.map((a) => a.kind).join(', ')})`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// v0.3.0: JSON Schema response validation, data-driven collection runs,
// and import from cURL. All pure: no vscode import, nothing executed.
// Schemas and data files are treated as data only. A data row's values are
// substituted into {{variables}} exactly like environment variables, and
// never stored anywhere — rows live only for the duration of the run.
// ---------------------------------------------------------------------------

// --- JSON Schema validation ----------------------------------------------
// A small, dependency-free validator for the subset of JSON Schema most
// APIs actually use: type, required, properties, items, enum, minimum /
// maximum, minLength / maxLength, pattern, minItems / maxItems, and
// additionalProperties: false. Unsupported keywords ($ref, allOf/anyOf/
// oneOf, format) are reported as a mismatch rather than silently ignored,
// so a schema that looks validated is never quietly half-checked.

function schemaTypeOf(value: unknown): string {
  if (value === null) { return 'null'; }
  if (Array.isArray(value)) { return 'array'; }
  if (typeof value === 'number') { return Number.isInteger(value) ? 'integer' : 'number'; }
  return typeof value;
}

function typeMatches(value: unknown, expected: string): boolean {
  if (expected === 'number') { return typeof value === 'number'; }
  if (expected === 'integer') { return typeof value === 'number' && Number.isInteger(value); }
  return schemaTypeOf(value) === expected;
}

/** Validate a parsed JSON value against a parsed schema. Returns mismatch messages (empty = valid). */
export function validateJsonSchema(value: unknown, schema: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (schema === true) { return errors; }
  if (schema === false) { return [`${path}: value is not allowed by this schema`]; }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return [`${path}: schema is not a valid JSON Schema object`];
  }
  const s = schema as Record<string, unknown>;

  if (s.$ref !== undefined) { errors.push(`${path}: $ref is not supported — inline the schema instead`); }
  for (const kw of ['allOf', 'anyOf', 'oneOf', 'not']) {
    if (s[kw] !== undefined) { errors.push(`${path}: ${kw} is not supported by this validator`); }
  }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${path}: expected type ${types.join(' or ')}, got ${schemaTypeOf(value)}`);
      return errors; // Further keyword checks would be misleading on the wrong type.
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not one of ${JSON.stringify(s.enum)}`);
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) { errors.push(`${path}: ${value} is below minimum ${s.minimum}`); }
    if (typeof s.maximum === 'number' && value > s.maximum) { errors.push(`${path}: ${value} is above maximum ${s.maximum}`); }
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum) { errors.push(`${path}: ${value} is not above exclusiveMinimum ${s.exclusiveMinimum}`); }
    if (s.exclusiveMinimum === true && typeof s.minimum === 'number' && value <= s.minimum) { errors.push(`${path}: ${value} is not above minimum ${s.minimum}`); }
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum) { errors.push(`${path}: ${value} is not below exclusiveMaximum ${s.exclusiveMaximum}`); }
    if (s.exclusiveMaximum === true && typeof s.maximum === 'number' && value >= s.maximum) { errors.push(`${path}: ${value} is not below maximum ${s.maximum}`); }
  }
  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength) { errors.push(`${path}: string length ${value.length} is below minLength ${s.minLength}`); }
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) { errors.push(`${path}: string length ${value.length} exceeds maxLength ${s.maxLength}`); }
    if (typeof s.pattern === 'string') {
      try {
        if (!new RegExp(s.pattern).test(value)) { errors.push(`${path}: "${value}" does not match pattern ${s.pattern}`); }
      } catch { errors.push(`${path}: schema pattern ${s.pattern} is not a valid regular expression`); }
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) { errors.push(`${path}: array has ${value.length} item(s), below minItems ${s.minItems}`); }
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) { errors.push(`${path}: array has ${value.length} item(s), above maxItems ${s.maxItems}`); }
    if (s.items && typeof s.items === 'object') {
      value.forEach((item, i) => errors.push(...validateJsonSchema(item, s.items, `${path}[${i}]`)));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const key of s.required as string[]) {
        if (!(key in obj) || obj[key] === undefined) { errors.push(`${path}: missing required property '${key}'`); }
      }
    }
    const props = (s.properties && typeof s.properties === 'object' ? s.properties : {}) as Record<string, unknown>;
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj) { errors.push(...validateJsonSchema(obj[key], sub, `${path}.${key}`)); }
    }
    if (s.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) { errors.push(`${path}: additional property '${key}' is not allowed`); }
      }
    }
  }
  return errors;
}

export interface SchemaCheckResult { valid: boolean; errors: string[]; parseError?: string; }

/** Validate a response body against a JSON Schema given as text. Never throws. */
export function validateResponseAgainstSchema(bodyText: string, schemaText: string): SchemaCheckResult {
  let parsedBody: unknown;
  try { parsedBody = JSON.parse(bodyText); } catch { return { valid: false, errors: [], parseError: 'response body is not valid JSON, so it cannot be checked against a JSON Schema' }; }
  let schema: unknown;
  try { schema = JSON.parse(schemaText); } catch { return { valid: false, errors: [], parseError: 'the JSON Schema itself is not valid JSON — fix the schema and try again' }; }
  const errors = validateJsonSchema(parsedBody, schema);
  return { valid: errors.length === 0, errors };
}

/** Evaluate the request's attached JSON Schema (if any) against a response. Returns null when no schema is set. */
export function evaluateJsonSchemaAssertion(result: HttpResult, jsonSchema: string | undefined): AssertionResult | null {
  if (!jsonSchema || !jsonSchema.trim()) { return null; }
  const schemaAssertion: Assertion = { id: 'as_schema', kind: 'schema', expected: jsonSchema };
  return evaluateAssertion(result, schemaAssertion);
}

// --- Data-driven runs ------------------------------------------------------
// Parse a data file into rows: CSV (first line = headers) or JSON (an array
// of objects, { "rows": [...] }, or a single object = one row). All values
// become strings, because they are substituted into {{variables}} as text.
// Throws a plain Error with a readable message on bad input.

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else { inQuotes = false; }
      } else { cur += ch; }
    } else if (ch === '"') { inQuotes = true; }
    else if (ch === ',') { out.push(cur); cur = ''; }
    else { cur += ch; }
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

export function parseDataRows(text: string): Array<Record<string, string>> {
  const trimmed = text.trim();
  if (!trimmed) { throw new Error('The data file is empty. Paste CSV (first line = column names) or a JSON array of objects.'); }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let json: unknown;
    try { json = JSON.parse(trimmed); } catch { throw new Error('That text starts like JSON but is not valid JSON.'); }
    let arr: unknown = json;
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const obj = json as Record<string, unknown>;
      if (Array.isArray(obj.rows)) { arr = obj.rows; }
      else { arr = [json]; }
    }
    if (!Array.isArray(arr)) { throw new Error('JSON data must be an array of objects, or an object with a "rows" array.'); }
    if (arr.length === 0) { throw new Error('The JSON data has no rows.'); }
    return arr.map((row, i) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error(`Row ${i + 1} is not an object — every row must be an object of column names to values.`);
      }
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
        out[k] = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
      }
      return out;
    });
  }
  // CSV
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) { throw new Error('CSV data needs a header line and at least one data row.'); }
  const headers = parseCsvLine(lines[0]);
  if (headers.some((h) => !h)) { throw new Error('CSV header line has an empty column name.'); }
  return lines.slice(1).map((line, i) => {
    const cells = parseCsvLine(line);
    if (cells.length !== headers.length) {
      throw new Error(`CSV row ${i + 2} has ${cells.length} value(s) but the header has ${headers.length} column(s).`);
    }
    const row: Record<string, string> = {};
    headers.forEach((h, j) => { row[h] = cells[j]; });
    return row;
  });
}

// --- Import from cURL ------------------------------------------------------
// Parse a cURL command into a request. This is the reverse of the code
// snippet export: paste what Postman / a browser / a doc gave you and get
// the request back. Tokenising honours single quotes, double quotes,
// backslash escapes and line continuations, so pasted multi-line commands
// work as-is. Auth from -u/--user becomes Basic auth; --data without -X
// implies POST, as curl does. Unknown flags are skipped, never executed.

function tokenizeCurl(text: string): string[] {
  const tokens: string[] = [];
  let cur = '', inSingle = false, inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !inSingle) {
      const next = text[i + 1];
      if (next === '\n' || next === '\r') { i++; continue; } // line continuation
      if (next !== undefined) { cur += next; i++; continue; }
      continue;
    }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r')) {
      if (cur !== '') { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur !== '') { tokens.push(cur); }
  return tokens;
}

export interface ParsedCurl {
  method: HttpMethod; url: string; headersText: string;
  body: string; authType: 'none' | 'basic'; authValue: string;
}

export function parseCurlCommand(text: string): ParsedCurl {
  const trimmed = text.trim();
  if (!trimmed) { throw new Error('Paste a cURL command first.'); }
  const tokens = tokenizeCurl(trimmed);
  const start = tokens[0] === 'curl' ? 1 : 0;
  if (tokens.length <= start) { throw new Error('That does not look like a cURL command — it should start with curl and include a URL.'); }
  // Flags that take a separate value argument (curl -X POST style).
  const valueFlags = new Set(['-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--json', '-u', '--user', '-A', '--user-agent', '-b', '--cookie', '--url', '-o', '--output', '--max-time', '--connect-timeout']);
  let method: HttpMethod | undefined;
  let url = '';
  const headers: HeaderPair[] = [];
  const dataParts: string[] = [];
  let authValue = '';
  const skipValueFlags = new Set(['-o', '--output', '--max-time', '--connect-timeout']);
  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i];
    let flag = tok, inlineValue: string | undefined;
    const eq = tok.indexOf('=');
    if (tok.startsWith('--') && eq > 2) { flag = tok.slice(0, eq); inlineValue = tok.slice(eq + 1); }
    const takeValue = (): string => {
      if (inlineValue !== undefined) { return inlineValue; }
      i++;
      if (i >= tokens.length) { throw new Error(`cURL flag ${flag} needs a value.`); }
      return tokens[i];
    };
    if (flag === '-X' || flag === '--request') {
      const m = takeValue().toUpperCase();
      method = (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).includes(m as HttpMethod) ? (m as HttpMethod) : undefined;
      if (!method) { throw new Error(`Unsupported HTTP method in the cURL command: ${m}. ApiDiya supports GET, POST, PUT, PATCH and DELETE.`); }
    } else if (flag === '-H' || flag === '--header') {
      const h = takeValue();
      const colon = h.indexOf(':');
      if (colon > 0) { headers.push({ key: h.slice(0, colon).trim(), value: h.slice(colon + 1).trim() }); }
    } else if (flag === '-d' || flag === '--data' || flag === '--data-raw' || flag === '--data-binary' || flag === '--data-ascii') {
      dataParts.push(takeValue());
    } else if (flag === '--json') {
      dataParts.push(takeValue());
      if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json' });
      }
    } else if (flag === '-u' || flag === '--user') {
      authValue = takeValue();
    } else if (flag === '-A' || flag === '--user-agent') {
      headers.push({ key: 'User-Agent', value: takeValue() });
    } else if (flag === '-b' || flag === '--cookie') {
      headers.push({ key: 'Cookie', value: takeValue() });
    } else if (flag === '--url') {
      url = takeValue();
    } else if (skipValueFlags.has(flag) || valueFlags.has(flag)) {
      takeValue(); // known flag whose value we do not need (output file, timeouts)
    } else if (flag.startsWith('-') && flag !== '-') {
      // Unknown flag (e.g. -k, -L, --compressed, -s, -i): skipped, never executed.
      continue;
    } else if (!url) {
      url = tok;
    }
    // Any further bare token after the URL is ignored (e.g. a trailing comment token).
  }
  if (!url) { throw new Error('No URL found in that cURL command.'); }
  if (!/^https?:\/\//i.test(url) && !url.startsWith('{{')) {
    throw new Error(`The URL "${url}" does not look like an http(s) URL.`);
  }
  return {
    method: method || (dataParts.length > 0 ? 'POST' : 'GET'),
    url,
    headersText: headers.map((h) => `${h.key}: ${h.value}`).join('\n'),
    body: dataParts.join('&'),
    authType: authValue ? 'basic' : 'none',
    authValue,
  };
}

// ---------------------------------------------------------------------------
// v0.3.2: breaking-change detection.
// Compare a live response against the request's saved JSON Schema (the
// baseline) and classify every difference as breaking or non-breaking.
//
// Honest limit, stated here and in the README: one sample cannot prove a
// field is always present. "Required" below means "required by the saved
// baseline schema", not "observed in every response". Detection is only
// as good as the baseline — a thin or stale baseline says little, and a
// field the baseline never mentions cannot be reported as removed.
// Numeric bounds (minimum/maximum) and patterns are NOT classified here;
// the existing JSON Schema assertion already reports those mismatches
// on every run, so detection sticks to shape: presence, type, and enum.
// ---------------------------------------------------------------------------

export type BreakingSeverity = 'breaking' | 'non-breaking';

export interface BreakingChange {
  /** JSON path, e.g. $.user.email or $.items[0].id. */
  path: string;
  kind: string;
  severity: BreakingSeverity;
  message: string;
}

export interface BreakingChangeResult {
  /** True when no breaking change was found (non-breaking additions do not affect it). */
  compatible: boolean;
  breaking: BreakingChange[];
  nonBreaking: BreakingChange[];
}

const SCHEMA_INFER_MAX_DEPTH = 10;
const SCHEMA_INFER_MAX_PROPS = 50;
const MAX_BREAKING_CHANGES = 50;

/**
 * Infer a minimal JSON Schema from a parsed JSON value. Objects become
 * {type:'object', properties:{...}, required:[keys actually present]},
 * arrays take the schema of their first element (or {} when empty),
 * primitives become string/number/integer/boolean/null. Recursion depth
 * and object width are capped so a huge response cannot blow up; beyond
 * the cap, objects collapse to {type:'object'} with no properties.
 * Never throws — on weird input it returns a permissive schema.
 */
export function inferSchemaFromValue(value: unknown, depth = 0): Record<string, unknown> {
  try {
    if (depth > SCHEMA_INFER_MAX_DEPTH) { return {}; }
    if (value === null) { return { type: 'null' }; }
    if (Array.isArray(value)) {
      if (value.length === 0) { return { type: 'array', items: {} }; }
      return { type: 'array', items: inferSchemaFromValue(value[0], depth + 1) };
    }
    switch (typeof value) {
      case 'string': return { type: 'string' };
      case 'boolean': return { type: 'boolean' };
      case 'number': return { type: Number.isInteger(value) ? 'integer' : 'number' };
      case 'object': {
        if (depth >= SCHEMA_INFER_MAX_DEPTH) { return { type: 'object' }; }
        const keys = Object.keys(value as Record<string, unknown>).slice(0, SCHEMA_INFER_MAX_PROPS);
        const properties: Record<string, unknown> = {};
        for (const key of keys) {
          properties[key] = inferSchemaFromValue((value as Record<string, unknown>)[key], depth + 1);
        }
        return { type: 'object', properties, required: keys };
      }
      default: return {};
    }
  } catch { return {}; }
}

/** Count the properties an inferred schema captured, recursively. */
export function countSchemaProperties(schema: unknown): number {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) { return 0; }
  const s = schema as Record<string, unknown>;
  let count = 0;
  const props = s.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    for (const sub of Object.values(props as Record<string, unknown>)) {
      count += 1 + countSchemaProperties(sub);
    }
  }
  if (s.items && typeof s.items === 'object') { count += countSchemaProperties(s.items); }
  return count;
}

function pushChange(list: BreakingChange[], path: string, kind: string, severity: BreakingSeverity, message: string): void {
  if (list.length < MAX_BREAKING_CHANGES) { list.push({ path, kind, severity, message }); }
}

function compareValue(
  schema: Record<string, unknown>, value: unknown, path: string,
  breaking: BreakingChange[], nonBreaking: BreakingChange[],
): void {
  // Type: an integer is a number, but a number is not an integer; null
  // only matches when the baseline already allows it.
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!types.some((t) => typeMatches(value, t))) {
      pushChange(breaking, path, 'type-changed', 'breaking',
        `${path}: type changed — the saved schema expects ${types.join(' or ')}, but the response has ${schemaTypeOf(value)}.`);
      return; // Deeper checks would be misleading on the wrong type.
    }
  }
  // Enum: a live value outside the saved enum can no longer happen.
  if (Array.isArray(schema.enum)) {
    const inEnum = (schema.enum as unknown[]).some((v) => JSON.stringify(v) === JSON.stringify(value));
    if (!inEnum) {
      pushChange(breaking, path, 'enum-value', 'breaking',
        `${path}: value ${JSON.stringify(value)} is not one of the saved enum values ${JSON.stringify(schema.enum)}.`);
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) {
        pushChange(breaking, `${path}.${key}`, 'missing-required', 'breaking',
          `${path}.${key}: required by the saved schema, but missing from the response.`);
      }
    }
    const props = (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties))
      ? (schema.properties as Record<string, unknown>) : {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj && obj[key] !== undefined && sub && typeof sub === 'object' && !Array.isArray(sub)) {
        compareValue(sub as Record<string, unknown>, obj[key], `${path}.${key}`, breaking, nonBreaking);
      }
    }
    for (const key of Object.keys(obj)) {
      if (!(key in props)) {
        if (schema.additionalProperties === false) {
          pushChange(breaking, `${path}.${key}`, 'new-property-forbidden', 'breaking',
            `${path}.${key}: new property, but the saved schema forbids additional properties.`);
        } else {
          pushChange(nonBreaking, `${path}.${key}`, 'new-property', 'non-breaking',
            `${path}.${key}: new property not mentioned in the saved schema.`);
        }
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      // Check the first few items only: enough to catch a shape break
      // without re-walking a thousand-element array.
      const limit = Math.min(value.length, 10);
      for (let i = 0; i < limit; i++) {
        compareValue(schema.items as Record<string, unknown>, value[i], `${path}[${i}]`, breaking, nonBreaking);
      }
    }
  }
}

/**
 * Compare a baseline schema against a live response body. `body` may be
 * an already-parsed JSON value or a raw string (parsed here). `baselineSchema`
 * may likewise be a parsed schema or its JSON text. Never throws:
 * a non-JSON body is one breaking change (kind 'non-json'), and an
 * unparseable or non-object baseline is one breaking change (kind
 * 'invalid-schema') saying the check could not run.
 */
export function detectBreakingChanges(baselineSchema: unknown, body: unknown): BreakingChangeResult {
  const breaking: BreakingChange[] = [];
  const nonBreaking: BreakingChange[] = [];
  let value: unknown = body;
  if (typeof body === 'string') {
    try { value = JSON.parse(body); }
    catch {
      pushChange(breaking, '$', 'non-json', 'breaking', 'Response is not JSON, so it cannot be checked against the saved schema.');
      return { compatible: false, breaking, nonBreaking };
    }
  }
  let schema: unknown = baselineSchema;
  if (typeof baselineSchema === 'string') {
    try { schema = JSON.parse(baselineSchema); }
    catch {
      pushChange(breaking, '$', 'invalid-schema', 'breaking', 'The saved JSON Schema is not valid JSON, so breaking changes cannot be checked.');
      return { compatible: false, breaking, nonBreaking };
    }
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    pushChange(breaking, '$', 'invalid-schema', 'breaking', 'The saved JSON Schema is not a JSON Schema object, so breaking changes cannot be checked.');
    return { compatible: false, breaking, nonBreaking };
  }
  compareValue(schema as Record<string, unknown>, value, '$', breaking, nonBreaking);
  return { compatible: breaking.length === 0, breaking, nonBreaking };
}

/**
 * Run breaking-change detection for a response body (text) against a
 * saved schema (text). Returns null when no schema is saved — nothing
 * to check, and the caller shows nothing rather than a false alarm.
 */
export function checkBreakingChangesAgainstSchema(bodyText: string, schemaText: string | undefined): BreakingChangeResult | null {
  if (!schemaText || !schemaText.trim()) { return null; }
  return detectBreakingChanges(schemaText, bodyText);
}

// ---------------------------------------------------------------------------
// v0.3.3: regression tests, test-report export, OpenAPI export.
// A regression test is a snapshot of a request that failed once: the
// request as it was sent (method, URL, headers, body, auth TYPE —
// never the secret value), the assertions it carried, and a short
// failure summary. Running one re-sends the snapshot, never the live
// edited request, and reports whether it is fixed or still failing.
// Exports are generated from saved data: a Markdown test report from a
// recorded run, and an OpenAPI 3 document from a collection. Neither
// ever includes a secret: no auth values, no secret header values, and
// assertion messages in a report are rendered without live values, so
// a token that happened to be in a response can never leak into a file
// the user shares.
// ---------------------------------------------------------------------------

export interface RegressionTest {
  id: string;
  requestName: string;
  method: HttpMethod;
  url: string;
  headersText: string;
  queryText: string;
  body: string;
  authType: 'none' | 'bearer' | 'apiKey' | 'basic' | 'oauth2';
  authKeyName: string;
  assertions: Assertion[];
  jsonSchema?: string;
  /** GraphQL requests keep their kind + query/variables so a re-run sends the same GraphQL body. */
  kind?: 'rest' | 'graphql';
  graphqlQuery?: string;
  graphqlVariables?: string;
  /** v0.3.6: response-time SLA of the original request, re-checked on re-run. */
  slaMs?: number;
  /** Id of the original saved request, when the snapshot came from one. Used only to re-read its keychain secret at run time. */
  originalRequestId?: string;
  failedAt: string;
  summary: string;
  /** v0.3.5: a multipart regression test re-sends the same parts (file paths are re-read from the picker-chosen files). */
  bodyMode?: 'raw' | 'multipart';
  multipartParts?: MultipartPart[];
  /** v0.3.5: an OAuth2 regression test re-resolves its tokens by the original request id; the expiry rides along so refresh can be decided. */
  oauth2ExpiresAt?: number;
}

/** One short line describing a failure: status/error plus the first failed assertions. Capped at 200 characters. */
export function summariseTestFailure(result: HttpResult | null, error: string | undefined, details: AssertionResult[]): string {
  let summary: string;
  if (error) {
    summary = `Send failed: ${error}`;
  } else if (result) {
    const failed = details.filter((d) => !d.passed);
    summary = failed.length > 0
      ? `HTTP ${result.status} ${result.statusText} — ${failed.slice(0, 2).map((d) => d.message).join('; ')}`
      : `HTTP ${result.status} ${result.statusText}`;
  } else {
    summary = 'Test failed';
  }
  return summary.length > 200 ? summary.slice(0, 197) + '…' : summary;
}

/**
 * Build a regression-test snapshot from a failed request. The auth
 * VALUE is never copied — only the auth type, so a re-run can re-read
 * the keychain secret for the original request id.
 */
export function buildRegressionEntry(
  request: ApiRequest, result: HttpResult | null, error: string | undefined, details: AssertionResult[],
): RegressionTest {
  return {
    id: newId('reg'),
    requestName: request.name || 'Untitled Request',
    method: request.method,
    url: request.url,
    headersText: request.headersText || '',
    queryText: request.queryText || '',
    body: request.body || '',
    authType: request.authType,
    authKeyName: request.authKeyName || 'X-API-Key',
    assertions: (request.assertions || []).map((a) => ({ ...a })),
    jsonSchema: request.jsonSchema,
    kind: request.kind,
    graphqlQuery: request.graphqlQuery,
    graphqlVariables: request.graphqlVariables,
    originalRequestId: request.id && !request.id.startsWith('tmp') ? request.id : undefined,
    failedAt: new Date().toISOString(),
    summary: summariseTestFailure(result, error, details),
    bodyMode: request.bodyMode,
    multipartParts: request.multipartParts ? request.multipartParts.map((p) => ({ ...p })) : undefined,
    slaMs: sanitiseSlaMs(request.slaMs),
    oauth2ExpiresAt: request.oauth2ExpiresAt,
  };
}

export interface RegressionRunOutcome { fixed: boolean; passed: number; failed: number; details: AssertionResult[]; }

/**
 * Evaluate a regression snapshot's assertions (+ its saved JSON Schema,
 * when set) against a fresh response. Fixed means every assertion
 * passes; a snapshot with no assertions is fixed when the request
 * itself now succeeds, because the original failure was the send.
 */
export function evaluateRegressionSnapshot(snapshot: RegressionTest, result: HttpResult): RegressionRunOutcome {
  const details = evaluateAssertions(result, snapshot.assertions || []);
  const schemaDetail = evaluateJsonSchemaAssertion(result, snapshot.jsonSchema);
  if (schemaDetail) { details.push(schemaDetail); }
  const slaDetail = evaluateSlaAssertion(result, snapshot.slaMs);
  if (slaDetail) { details.push(slaDetail); }
  const passed = details.filter((d) => d.passed).length;
  // A snapshot with no assertions is fixed only when the request itself
  // now succeeds — [].every() is true on its own, so a 500 with no
  // assertions must not count as fixed.
  const success = result.status < 400;
  return { fixed: success && details.every((d) => d.passed), passed, failed: details.length - passed, details };
}

// --- Test-report export --------------------------------------------------
// One assertion message rendered without live values, so a report never
// carries a secret that happened to be in a response. Status, time and
// body-contains messages carry no values at all; schema messages carry
// only mismatch descriptions (paths and expected types).

function reportAssertionLine(d: AssertionResult): string {
  const mark = d.passed ? '✓' : '✗';
  if (d.assertion.kind === 'headerEquals' || d.assertion.kind === 'headerContains') {
    return `- ${mark} header '${d.assertion.headerName || ''}' check ${d.passed ? 'passed' : 'failed'}`;
  }
  if (d.assertion.kind === 'jsonEquals' || d.assertion.kind === 'jsonContains') {
    return `- ${mark} JSON ${d.assertion.path || ''} ${d.assertion.kind === 'jsonEquals' ? 'equals' : 'contains'} '${d.assertion.expected}' — ${d.passed ? 'passed' : 'failed'}`;
  }
  return `- ${mark} ${d.message}`;
}

export interface TestRun {
  id: string; suiteName: string; executedAt: string;
  passed: number; failed: number; results: RequestTestResult[];
  /** v0.3.6: suite SLA limit for this run, and how many requests exceeded it. */
  slaMs?: number;
  slaViolations?: number;
}

/** Count SLA violations in a run's results (flag first, then time vs limit). */
export function countSlaViolations(results: RequestTestResult[]): number {
  return results.filter((r) => r.slaViolation === true
    || (typeof r.slaMs === 'number' && r.slaMs > 0 && typeof r.timeMs === 'number' && r.timeMs > r.slaMs)).length;
}

/** Redact secret-looking query parameter values in a URL for reports. */
export function redactUrlSecrets(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) { return url; }
  const base = url.slice(0, q);
  const pairs = url.slice(q + 1).split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0) { return pair; }
    const key = pair.slice(0, eq);
    let decoded = key;
    try { decoded = decodeURIComponent(key); } catch { /* keep raw key */ }
    return isSecretVariableName(decoded) ? `${key}=***` : pair;
  });
  return `${base}?${pairs.join('&')}`;
}

/** Render a recorded test run as Markdown. Never includes secrets (see reportAssertionLine). */
export function exportTestReportMarkdown(run: TestRun): string {
  const lines = [
    `# ApiDiya test report — ${run.suiteName}`,
    '',
    `Run: ${run.executedAt}`,
    `Result: ${run.passed} passed, ${run.failed} failed`,
    '',
  ];
  const slaViolations = typeof run.slaViolations === 'number' ? run.slaViolations : countSlaViolations(run.results);
  if (slaViolations > 0) {
    lines.splice(4, 0, `SLA violations: ${slaViolations}${typeof run.slaMs === 'number' ? ` (limit ${run.slaMs} ms)` : ''}`);
  }
  if (run.results.length === 0) {
    lines.push('_No requests in this run._');
    return lines.join('\n');
  }
  for (const r of run.results) {
    const status = r.error ? `error: ${r.error}` : `HTTP ${r.status ?? '?'}`;
    lines.push(`## ${r.requestName} — ${r.passed} passed, ${r.failed} failed (${status})`);
    if (r.method || r.url) { lines.push(`- ${r.method || ''} ${r.url ? redactUrlSecrets(r.url) : ''}`.trim()); }
    if (typeof r.timeMs === 'number') {
      const sla = typeof r.slaMs === 'number' && r.slaMs > 0
        ? (r.timeMs <= r.slaMs ? ` · SLA ${r.slaMs}ms met` : ` · SLA ${r.slaMs}ms BREACHED`)
        : '';
      lines.push(`- Response time: ${r.timeMs}ms${sla}`);
    }
    for (const d of r.details) { lines.push(reportAssertionLine(d)); }
    if (r.breakingChanges) {
      lines.push(`- Breaking changes: ${r.breakingChanges.breaking.length} breaking, ${r.breakingChanges.nonBreaking.length} non-breaking`);
      for (const c of r.breakingChanges.breaking) {
        lines.push(`  - [breaking] ${c.path}: ${c.message}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

// --- v0.3.6: shareable HTML collection-run report -------------------------
// One self-contained .html file: inline CSS, no scripts, no external
// resources, so it can be attached to a submission or sent to a teammate
// and opened anywhere. Everything from the run is HTML-escaped, and the
// report contains no secrets — assertion lines reuse the same redacted
// wording as the Markdown report (header/json values are never printed).

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Render a recorded test run as a standalone HTML report. Never includes secrets. */
export function exportTestReportHtml(run: TestRun): string {
  const totalRequests = run.results.length;
  const failedRequests = run.results.filter((r) => r.failed > 0 || r.error).length;
  const times = run.results.map((r) => r.timeMs).filter((n): n is number => typeof n === 'number');
  const avgMs = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
  const slowestMs = times.length ? Math.max(...times) : null;
  const slaBreaches = typeof run.slaViolations === 'number' ? run.slaViolations : countSlaViolations(run.results);
  const verdict = run.failed === 0 && failedRequests === 0 ? 'PASS' : 'FAIL';
  const rows = run.results.map((r) => {
    const ok = !r.error && r.failed === 0;
    const status = r.error ? `error: ${r.error}` : `HTTP ${r.status ?? '?'}`;
    const time = typeof r.timeMs === 'number' ? `${r.timeMs} ms` : '—';
    const violated = r.slaViolation === true
      || (typeof r.slaMs === 'number' && r.slaMs > 0 && typeof r.timeMs === 'number' && r.timeMs > r.slaMs);
    const sla = typeof r.slaMs === 'number' && r.slaMs > 0
      ? (violated
        ? `<span class="bad"><strong>SLA exceeded: ${r.timeMs} ms &gt; ${r.slaMs} ms limit</strong></span>`
        : `<span class="ok">SLA ${r.slaMs} ms met</span>`)
      : '—';
    const methodUrl = (r.method || r.url)
      ? `<div class="sub">${escapeHtml(r.method || '')} ${escapeHtml(r.url ? redactUrlSecrets(r.url) : '')}</div>`
      : '';
    const details = r.details.map((d) => {
      const line = reportAssertionLine(d).replace(/^- /, '');
      return `<li class="${d.passed ? 'ok' : 'bad'}">${escapeHtml(line)}</li>`;
    }).join('');
    const breaking = r.breakingChanges
      ? `<div>Breaking changes: ${r.breakingChanges.breaking.length} breaking, ${r.breakingChanges.nonBreaking.length} non-breaking</div>`
        + r.breakingChanges.breaking.map((c) => `<div class="bad">[breaking] ${escapeHtml(c.path)}: ${escapeHtml(c.message)}</div>`).join('')
      : '';
    return `<tr class="${violated ? 'rowfail sla-violation' : ok ? '' : 'rowfail'}"><td><strong>${escapeHtml(r.requestName)}</strong>${methodUrl}${details ? `<ul>${details}</ul>` : ''}${breaking}</td>`
      + `<td>${escapeHtml(status)}</td><td>${time}</td><td>${sla}</td>`
      + `<td>${r.passed} passed<br>${r.failed} failed</td>`
      + `<td class="${ok ? 'ok' : 'bad'}"><strong>${ok ? 'PASS' : 'FAIL'}</strong></td></tr>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ApiDiya test report — ${escapeHtml(run.suiteName)}</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:24px;color:#1c2430;background:#f7f8fa}
h1{font-size:20px;margin:0 0 4px}.sub{color:#5a6577;margin:0 0 16px}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.card{background:#fff;border:1px solid #dde2ea;border-radius:10px;padding:12px 16px;min-width:120px}
.card b{display:block;font-size:22px}.card span{color:#5a6577;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #dde2ea;border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid #e7ebf1;vertical-align:top;font-size:14px}
th{background:#eef1f6}.rowfail{background:#fff5f5}
.ok{color:#137333}.bad{color:#b3261e}.sla-violation{background:#fdecea;outline:2px solid #b3261e}ul{margin:6px 0 0;padding-left:18px}
footer{color:#5a6577;font-size:12px;margin-top:16px}
</style></head><body>
<h1>ApiDiya test report — ${escapeHtml(run.suiteName)}</h1>
<p class="sub">Run: ${escapeHtml(run.executedAt)} · Overall: <strong class="${verdict === 'PASS' ? 'ok' : 'bad'}">${verdict}</strong></p>
<div class="cards">
<div class="card"><b>${totalRequests}</b><span>Requests</span></div>
<div class="card"><b>${run.passed}</b><span>Assertions passed</span></div>
<div class="card"><b>${run.failed}</b><span>Assertions failed</span></div>
<div class="card"><b>${avgMs === null ? '—' : `${avgMs} ms`}</b><span>Average response</span></div>
<div class="card"><b>${slowestMs === null ? '—' : `${slowestMs} ms`}</b><span>Slowest response</span></div>
<div class="card"><b>${slaBreaches}</b><span>SLA violations</span></div>
</div>
${totalRequests === 0 ? '<p>No requests in this run.</p>' : `<table><thead><tr><th>Request</th><th>Status</th><th>Response time</th><th>SLA</th><th>Assertions</th><th>Result</th></tr></thead><tbody>\n${rows}\n</tbody></table>`}
<footer>Generated by ApiDiya. This report contains no secrets: auth values and secret-named headers are never included.</footer>
</body></html>`;
}

// --- v0.3.6: environment import/export, secrets excluded ------------------
// Environments are plain variables in local editor storage; real secrets
// belong in the Auth field, which lives in the OS keychain and is never
// part of an environment. Even so, a variable whose KEY looks like a
// secret (token, secret, password, api key, auth, credential, ...) is
// exported with an empty value and its key listed in redactedKeys, so a
// shared environment file can never carry a secret value by accident.
// On import the same rule applies: secret-looking values in the file are
// never imported — the key arrives empty and is reported as needing its
// value re-entered locally.

const SECRET_NAME_RE = /token|secret|password|passwd|api[-_]?key|auth|credential|private[-_]?key|access[-_]?key|session|cookie|bearer/i;

export function isSecretVariableName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

export interface ExportedEnvironment {
  name: string;
  variables: Record<string, string>;
  redactedKeys: string[];
}

/**
 * Export environments as a JSON string:
 * { "type": "apidiya-environments", "version": 1,
 *   "environments": [{ "name", "variables", "redactedKeys" }] }
 * Secret-looking keys are exported empty and listed in redactedKeys.
 */
export function exportEnvironments(environments: Environment[]): string {
  const exported: ExportedEnvironment[] = environments.map((env) => {
    const variables: Record<string, string> = {};
    const redactedKeys: string[] = [];
    for (const [key, value] of Object.entries(env.variables || {})) {
      if (isSecretVariableName(key)) { variables[key] = ''; redactedKeys.push(key); }
      else { variables[key] = value; }
    }
    return { name: env.name, variables, redactedKeys };
  });
  return JSON.stringify({ type: 'apidiya-environments', version: 1, environments: exported }, null, 2);
}

export interface EnvironmentImportResult {
  environments: Environment[];
  added: string[];
  updated: string[];
  /** "EnvironmentName.key" entries whose values must be re-entered locally. */
  redactedKeys: string[];
}

const MAX_IMPORTED_ENVIRONMENTS = 20;
const MAX_IMPORTED_VARIABLES = 200;

/**
 * Import an ApiDiya environments export and merge it into `existing`:
 * same name replaces that environment's variables in place (its id — and
 * therefore the active-environment selection — is preserved); a new name
 * is added. Returns the merged list plus a summary, or a plain error
 * string for invalid input, in which case nothing is changed. The
 * `existing` array and its environments are never mutated.
 */
export function importEnvironments(json: string, existing: Environment[]): EnvironmentImportResult | { error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return { error: 'That text is not valid JSON. Paste a full ApiDiya environments export.' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'Expected a JSON object from an ApiDiya environments export.' };
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.type !== 'apidiya-environments') {
    return { error: 'That is not an ApiDiya environments export (missing "type": "apidiya-environments"). Nothing was changed.' };
  }
  if (doc.version !== 1) {
    return { error: `Unsupported environments export version: ${String(doc.version)}. Nothing was changed.` };
  }
  if (!Array.isArray(doc.environments)) {
    return { error: 'The export has no "environments" list. Nothing was changed.' };
  }
  if (doc.environments.length > MAX_IMPORTED_ENVIRONMENTS) {
    return { error: `Too many environments in that file (max ${MAX_IMPORTED_ENVIRONMENTS}). Nothing was changed.` };
  }
  // Validate everything first, so a malformed entry changes nothing.
  const incoming: ExportedEnvironment[] = [];
  for (const raw of doc.environments as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: 'One environment entry is malformed. Nothing was changed.' };
    }
    const entry = raw as Record<string, unknown>;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name || name.length > 100) {
      return { error: 'One environment has no valid name. Nothing was changed.' };
    }
    if (!entry.variables || typeof entry.variables !== 'object' || Array.isArray(entry.variables)) {
      return { error: `Environment "${name}" has no variables object. Nothing was changed.` };
    }
    const rawVars = entry.variables as Record<string, unknown>;
    if (Object.keys(rawVars).length > MAX_IMPORTED_VARIABLES) {
      return { error: `Environment "${name}" has too many variables (max ${MAX_IMPORTED_VARIABLES}). Nothing was changed.` };
    }
    const variables: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawVars)) {
      if (!key || key.length > 100) { return { error: `Environment "${name}" has an invalid variable name. Nothing was changed.` }; }
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return { error: `Variable "${key}" in "${name}" is not a text value. Nothing was changed.` };
      }
      variables[key] = String(value).slice(0, 10000);
    }
    const redactedKeys = Array.isArray(entry.redactedKeys)
      ? (entry.redactedKeys as unknown[]).filter((k): k is string => typeof k === 'string')
      : [];
    incoming.push({ name, variables, redactedKeys });
  }
  if (incoming.length === 0) { return { error: 'No environments found in that export. Nothing was changed.' }; }

  const merged: Environment[] = existing.map((e) => ({ id: e.id, name: e.name, variables: { ...e.variables } }));
  const added: string[] = [];
  const updated: string[] = [];
  const redactedKeys: string[] = [];
  for (const entry of incoming) {
    const variables: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry.variables)) {
      if (isSecretVariableName(key)) {
        variables[key] = '';
        if (!redactedKeys.includes(`${entry.name}.${key}`)) { redactedKeys.push(`${entry.name}.${key}`); }
      } else {
        variables[key] = value;
      }
    }
    for (const key of entry.redactedKeys) {
      if (!(key in variables)) { variables[key] = ''; }
      if (!redactedKeys.includes(`${entry.name}.${key}`)) { redactedKeys.push(`${entry.name}.${key}`); }
    }
    const found = merged.find((e) => e.name === entry.name);
    if (found) {
      found.variables = variables;
      if (!updated.includes(entry.name)) { updated.push(entry.name); }
    } else {
      merged.push({ id: newId('env'), name: entry.name, variables });
      added.push(entry.name);
    }
  }
  return { environments: merged, added, updated, redactedKeys };
}

// --- OpenAPI export --------------------------------------------------------
// Build an OpenAPI 3 document from a collection. Paths come from request
// URLs with {{baseUrl}} (or any origin) stripped; query params become
// query parameters; {id} segments in a path become path parameters; a
// saved JSON body becomes a requestBody with its schema inferred and the
// body as the example. No auth and no headers are exported at all, so
// no secret can leak. lastStatuses (request id → last observed status,
// when known) adds that status as an extra response next to the generic
// 200. This is generated from saved requests, not a full spec round-trip:
// it does not reproduce the original spec's descriptions, servers, or
// security schemes.

function openApiPathOf(url: string): string {
  let s = url.replace(/^\{\{[^}]+\}\}/, '').replace(/^https?:\/\/[^/]+/i, '');
  const q = s.indexOf('?');
  if (q >= 0) { s = s.slice(0, q); }
  if (!s.startsWith('/')) { s = `/${s}`; }
  if (s.length > 1 && s.endsWith('/')) { s = s.slice(0, -1); }
  return s || '/';
}

/** Build an OpenAPI 3.0.3 JSON document (as pretty text) from one collection. */
export function exportCollectionOpenApi(collection: ApiCollection, lastStatuses?: Record<string, number>): string {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of collection.requests) {
    const path = openApiPathOf(r.url);
    const parameters: Array<Record<string, unknown>> = [];
    for (const m of path.matchAll(/\{([^}]+)\}/g)) {
      parameters.push({ name: m[1], in: 'path', required: true, schema: { type: 'string' } });
    }
    for (const p of parseQueryParams(r.queryText)) {
      parameters.push({ name: p.key, in: 'query', schema: { type: 'string' } });
    }
    // Query parameters written straight into the URL (e.g. /users?page=2)
    // count too — they are real parameters of the request, not just the
    // ones in the query-text box.
    const qAt = r.url.indexOf('?');
    if (qAt >= 0) {
      for (const [key] of new URLSearchParams(r.url.slice(qAt + 1))) {
        if (!parameters.some((p) => p.name === key)) {
          parameters.push({ name: key, in: 'query', schema: { type: 'string' } });
        }
      }
    }
    const responses: Record<string, unknown> = { '200': { description: 'OK' } };
    const last = lastStatuses?.[r.id];
    if (typeof last === 'number' && last !== 200) {
      responses[String(last)] = { description: 'Last observed status' };
    }
    const op: Record<string, unknown> = {
      summary: r.name,
      responses,
    };
    if (parameters.length > 0) { op.parameters = parameters; }
    if (r.body.trim()) {
      try {
        const parsedBody = JSON.parse(r.body);
        op.requestBody = {
          content: {
            'application/json': {
              schema: inferSchemaFromValue(parsedBody),
              example: parsedBody,
            },
          },
        };
      } catch {
        op.requestBody = { content: { 'text/plain': { example: r.body } } };
      }
    }
    if (!paths[path]) { paths[path] = {}; }
    paths[path][r.method.toLowerCase()] = op;
  }
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: collection.name, version: '1.0.0' },
    paths,
  }, null, 2);
}

// ---------------------------------------------------------------------------
// v0.3.4: GraphQL, response chaining (capture variables), response-time
// trends, and comparing two responses. All pure: no vscode import, no
// user script is ever executed. GraphQL bodies are sent as data only.
// Captured values are never handled here at all — the host stores them
// in the OS keychain; this file only extracts values from a response
// body and validates variable names. Trends keep just {ms, status, at}
// per send — no bodies, no headers. The diff is a plain line diff of
// the two pretty-printed bodies.
// ---------------------------------------------------------------------------

// --- GraphQL -------------------------------------------------------------
// A GraphQL request POSTs {"query": ..., "variables": ...} as JSON to the
// endpoint URL. The response flows through the same viewer, assertions,
// history and test-run machinery as REST — with one difference: a
// response carrying a GraphQL "errors" array counts as failed even when
// the HTTP status is 200, because the server is telling you the query
// itself failed.

/** The standard introspection query, trimmed to what the sidebar shows: type names and kinds. */
export const GRAPHQL_INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types { name kind description }
  }
}`;

/** Build the JSON body for a GraphQL send. Throws a readable Error on bad variables JSON. */
export function buildGraphqlBody(query: string, variablesText?: string): string {
  if (!query || !query.trim()) {
    throw new Error('Type a GraphQL query first — e.g. query { users { id name } }.');
  }
  let variables: unknown;
  if (variablesText && variablesText.trim()) {
    try { variables = JSON.parse(variablesText); } catch {
      throw new Error('GraphQL variables are not valid JSON — fix them and try again.');
    }
    if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
      throw new Error('GraphQL variables must be a JSON object, e.g. {"id": 1}.');
    }
  }
  return JSON.stringify(variables === undefined ? { query } : { query, variables });
}

/** The first GraphQL error message in a response body, or null when there is no errors array. Never throws. */
export function graphqlErrors(bodyText: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return null; }
  const errors = (parsed as Record<string, unknown>).errors;
  if (!Array.isArray(errors) || errors.length === 0) { return null; }
  const first = errors[0];
  if (typeof first === 'string') { return first; }
  if (first && typeof first === 'object' && typeof (first as Record<string, unknown>).message === 'string') {
    return (first as Record<string, unknown>).message as string;
  }
  return 'Unknown GraphQL error';
}

/**
 * An assertion-style detail for a GraphQL error, so it counts in
 * passed/failed tallies exactly like any other failed assertion. The
 * assertion object itself is only a carrier for the message — the
 * evaluator is never asked to check it.
 */
export function graphqlErrorDetail(result: HttpResult): AssertionResult | null {
  const message = graphqlErrors(result.bodyText);
  if (!message) { return null; }
  return {
    assertion: { id: 'as_gql_errors', kind: 'bodyContains', expected: '' },
    passed: false, message: `GraphQL error: ${message}`,
  };
}

/** Read the type names out of an introspection response. Capped at 100 types. Never throws. */
export function parseIntrospectionTypes(bodyText: string): { types: string[]; error?: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch {
    return { types: [], error: 'The introspection response is not valid JSON — this endpoint may not speak GraphQL.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { types: [], error: 'The introspection response is not a JSON object.' };
  }
  const data = (parsed as Record<string, unknown>).data as Record<string, unknown> | undefined;
  const errors = (parsed as Record<string, unknown>).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    const message = typeof first === 'string' ? first
      : (first && typeof first === 'object' && typeof (first as Record<string, unknown>).message === 'string'
        ? (first as Record<string, unknown>).message as string : 'Unknown GraphQL error');
    return { types: [], error: `Introspection failed: ${message}` };
  }
  const schema = data?.__schema as Record<string, unknown> | undefined;
  const types = schema?.types;
  if (!Array.isArray(types)) {
    return { types: [], error: 'This endpoint did not return a GraphQL schema — introspection may be disabled on this server.' };
  }
  const names = types
    .map((t) => (t && typeof t === 'object' ? (t as Record<string, unknown>).name : undefined))
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
    .slice(0, 100);
  return { types: names };
}

// --- Chaining: capture a value from a response ----------------------------
// A captured value is usually a token, so it is NEVER stored by this
// file or in globalState: the host puts it in the OS keychain and only
// a masked preview (first 4 characters + •••) is ever shown. This file
// only extracts the value and validates the variable name. Variable
// names must match the {{variable}} substitution pattern, or the value
// could never be used in a later request.

export function isValidVariableName(name: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(name);
}

/** First 4 characters + ••• — never the full value. Short values show only •••. */
export function maskCapturedValue(value: string): string {
  return value.length > 4 ? `${value.slice(0, 4)}•••` : '•••';
}

/**
 * Extract the value at a JSON path (e.g. $.token, $.data.user.id, or
 * data.user.id) from a response body. Objects/arrays come back as their
 * JSON text so they can still be substituted as {{variables}}. Returns
 * found: false when the body is not JSON or the path is missing.
 */
export function extractJsonPathValue(bodyText: string, jsonPath: string): { found: boolean; text?: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return { found: false }; }
  const path = jsonPath.trim().replace(/^\$\.?/, '');
  if (!path) { return { found: false }; }
  const value = getJsonValue(parsed, path);
  if (value === undefined) { return { found: false }; }
  return { found: true, text: asText(value) };
}

// --- Response-time trends -------------------------------------------------
// One entry per send: just the time, the status and the moment — no
// bodies, no headers. The host caps each request at 20 entries and the
// total across all requests at 500.

export interface ResponseTimeEntry { ms: number; status: number; at: string; }

/** Append one response-time entry, capped at 20 per request (oldest dropped). Pure. */
export function appendResponseTimeEntry(list: ResponseTimeEntry[], entry: ResponseTimeEntry): ResponseTimeEntry[] {
  const out = [...list, entry];
  if (out.length > 20) { out.splice(0, out.length - 20); }
  return out;
}

/**
 * Trim the total stored response-time entries across all requests to the
 * cap (default 500), dropping the oldest entries first. Mutates the map
 * in place (the host keeps the same object reference in state). Pure.
 */
export function trimResponseTimesTotal(times: Record<string, ResponseTimeEntry[]>, cap = 500): void {
  let total = Object.values(times).reduce((n, l) => n + l.length, 0);
  while (total > cap) {
    let oldestKey: string | undefined;
    let oldestAt = '';
    for (const [key, list] of Object.entries(times)) {
      if (list.length > 0 && (oldestAt === '' || list[0].at < oldestAt)) { oldestAt = list[0].at; oldestKey = key; }
    }
    if (!oldestKey) { break; }
    times[oldestKey].shift();
    total--;
  }
}

export type TrendVerdict = 'not-enough-data' | 'slower' | 'faster' | 'about the same';

export interface TrendSummary {
  count: number;
  fastest: number | null;
  slowest: number | null;
  average: number | null;
  verdict: TrendVerdict;
  /** Percentage change from the previous run to the latest, rounded. Null when it cannot be computed. */
  changePct: number | null;
}

/**
 * Fastest / slowest / average over the stored entries, and whether the
 * latest run is slower, faster or about the same as the one before it —
 * a change under 10% counts as about the same. With fewer than 2
 * entries there is no trend to report, so the verdict says so instead
 * of inventing one. Never throws.
 */
export function computeTrend(entries: ResponseTimeEntry[]): TrendSummary {
  const count = entries.length;
  if (count === 0) {
    return { count: 0, fastest: null, slowest: null, average: null, verdict: 'not-enough-data', changePct: null };
  }
  const times = entries.map((e) => e.ms);
  const fastest = Math.min(...times);
  const slowest = Math.max(...times);
  const average = Math.round(times.reduce((a, b) => a + b, 0) / count);
  if (count < 2) {
    return { count, fastest, slowest, average, verdict: 'not-enough-data', changePct: null };
  }
  const prev = entries[count - 2].ms;
  const latest = entries[count - 1].ms;
  const changePct = prev === 0 ? (latest === 0 ? 0 : 100) : Math.round(((latest - prev) / prev) * 100);
  const verdict: TrendVerdict = Math.abs(changePct) < 10 ? 'about the same' : (changePct > 0 ? 'slower' : 'faster');
  return { count, fastest, slowest, average, verdict, changePct };
}

// --- Compare two responses (diff) -----------------------------------------
// A line-based diff of the two pretty-printed bodies (or raw text lines
// for non-JSON). A run of removed lines followed by a run of added lines
// pairs up into "changed" lines — the usual way a diff shows an edited
// block. Diff lines are capped at 200 — when there are more, truncated
// is true and the counts cover only the lines returned. The comparison
// is only ever between the last two responses; older responses are not kept.

export interface DiffLine {
  kind: 'added' | 'removed' | 'changed';
  /** The new line (added / changed) or the removed line. */
  text: string;
  /** For a changed line, the old line it replaced. */
  prevText?: string;
  /** 1-based line number in the current response, when it has one. */
  line?: number;
  /** 1-based line number in the previous response, when it has one. */
  prevLine?: number;
}

export interface DiffResult {
  added: number;
  removed: number;
  changed: number;
  lines: DiffLine[];
  truncated: boolean;
}

const MAX_DIFF_LINES = 200;
const MAX_DIFF_CELLS = 250_000;

/** Diff two response bodies. Never throws. */
export function diffResponses(previousBody: string, currentBody: string): DiffResult {
  const prevLines = prettyPrint(previousBody).split('\n');
  const curLines = prettyPrint(currentBody).split('\n');
  // Trim the common prefix and suffix — only the middle can differ.
  let start = 0;
  while (start < prevLines.length && start < curLines.length && prevLines[start] === curLines[start]) { start++; }
  let endPrev = prevLines.length - 1;
  let endCur = curLines.length - 1;
  while (endPrev >= start && endCur >= start && prevLines[endPrev] === curLines[endCur]) { endPrev--; endCur--; }
  const midPrev = prevLines.slice(start, endPrev + 1);
  const midCur = curLines.slice(start, endCur + 1);

  // Longest-common-subsequence script over the middles ('same' /
  // 'removed' / 'added'). Guarded: when the table would be huge, skip
  // the LCS and treat the whole middle as removed + added.
  type Op = 'same' | 'removed' | 'added';
  const ops: Op[] = [];
  if (midPrev.length * midCur.length <= MAX_DIFF_CELLS) {
    const m = midPrev.length;
    const n = midCur.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midPrev[i] === midCur[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midPrev[i] === midCur[j]) { ops.push('same'); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push('removed'); i++; }
      else { ops.push('added'); j++; }
    }
    while (i < m) { ops.push('removed'); i++; }
    while (j < n) { ops.push('added'); j++; }
  } else {
    for (let i = 0; i < midPrev.length; i++) { ops.push('removed'); }
    for (let j = 0; j < midCur.length; j++) { ops.push('added'); }
  }

  // Walk the script into raw removed/added entries with line numbers.
  const raw: DiffLine[] = [];
  let mi = 0;
  let mj = 0;
  let p = start;
  let c = start;
  for (const op of ops) {
    if (op === 'same') { mi++; mj++; p++; c++; continue; }
    if (op === 'removed') { raw.push({ kind: 'removed', text: midPrev[mi], prevLine: p + 1 }); mi++; p++; }
    else { raw.push({ kind: 'added', text: midCur[mj], line: c + 1 }); mj++; c++; }
  }
  // Merge a run of removed lines followed by a run of added lines into
  // changed pairs — the usual way a diff shows an edited block. Any
  // leftover removed/added lines stay as they are.
  const merged: DiffLine[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i].kind === 'removed') {
      let j = i;
      while (j < raw.length && raw[j].kind === 'removed') { j++; }
      const removed = raw.slice(i, j);
      let k = j;
      while (k < raw.length && raw[k].kind === 'added') { k++; }
      const added = raw.slice(j, k);
      const paired = Math.min(removed.length, added.length);
      for (let t = 0; t < paired; t++) {
        merged.push({ kind: 'changed', text: added[t].text, prevText: removed[t].text, line: added[t].line, prevLine: removed[t].prevLine });
      }
      for (let t = paired; t < removed.length; t++) { merged.push(removed[t]); }
      for (let t = paired; t < added.length; t++) { merged.push(added[t]); }
      i = k;
    } else {
      merged.push(raw[i]);
      i++;
    }
  }
  // Diff lines are capped at 200 — when there are more, truncated is
  // true and the counts cover only the lines returned.
  const truncated = merged.length > MAX_DIFF_LINES;
  const lines = truncated ? merged.slice(0, MAX_DIFF_LINES) : merged;
  return {
    added: lines.filter((l) => l.kind === 'added').length,
    removed: lines.filter((l) => l.kind === 'removed').length,
    changed: lines.filter((l) => l.kind === 'changed').length,
    lines,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// v0.3.5: scheduled test runs (monitors), OAuth2 login (authorization
// code + PKCE), and multipart file-upload bodies. All pure: no vscode
// import, no user script is ever executed. The OAuth2 token exchange
// talks only to the provider's own token URL, and only the host ever
// holds tokens — this file only builds URLs, PKCE values and token
// request bodies. Multipart parts are data only: file bytes are read by
// the host from files the user picked in the file dialog, never from a
// pasted path.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';

// --- Monitors -------------------------------------------------------------
// A monitor runs a saved suite on a schedule while the editor is open.
// The host owns the timer and the running; this file only answers "is it
// due?" and enforces the cap, so both are unit-testable.

export interface Monitor {
  id: string;
  name: string;
  suiteId: string;
  /** Minutes between runs: 15, 60, 360 or 1440. */
  intervalMinutes: number;
  enabled: boolean;
  /** ISO timestamp of the last run, or null when it has never run. */
  lastRunAt: string | null;
  lastStatus: 'pass' | 'fail' | 'never';
  /** True when the suite it points at was deleted. Set by the host. */
  broken?: boolean;
}

export const MONITOR_INTERVALS = [15, 60, 360, 1440];
export const MAX_MONITORS = 10;

/** True when an enabled monitor is due to run now. Never throws. */
export function isMonitorDue(monitor: Monitor, nowMs: number = Date.now()): boolean {
  if (!monitor.enabled) { return false; }
  if (!monitor.lastRunAt) { return true; }
  const last = Date.parse(monitor.lastRunAt);
  if (Number.isNaN(last)) { return true; }
  return nowMs - last >= monitor.intervalMinutes * 60_000;
}

/** Append a monitor, enforcing the cap of 10. Returns added:false when full — nothing is dropped silently. */
export function appendMonitor(monitors: Monitor[], monitor: Monitor): { monitors: Monitor[]; added: boolean } {
  if (monitors.length >= MAX_MONITORS) { return { monitors, added: false }; }
  return { monitors: [...monitors, monitor], added: true };
}

/** The monitors whose suite no longer exists (by id), so the host can flag them as broken instead of failing silently. */
export function findBrokenMonitors(monitors: Monitor[], suiteIds: string[]): Monitor[] {
  const known = new Set(suiteIds);
  return monitors.filter((m) => !known.has(m.suiteId));
}

// --- OAuth2 (authorization code + PKCE) -----------------------------------
// Pure helpers only. The host owns the localhost callback listener, the
// browser redirect and the keychain storage. Nothing here ever holds a
// token: exchange/refresh take the values in and return the token out,
// and the host stores it.

export interface OAuth2Token {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms when the access token expires, or null when the provider gave no expiry. */
  expiresAt: number | null;
  tokenType: string;
}

/** A random PKCE code verifier: 43 characters from the unreserved set (RFC 7636 allows 43–128). 32 random bytes base64url-encoded without padding are exactly 43 characters. */
export function createPkceVerifier(): string {
  return base64UrlEncode(randomBytes(32));
}

/** base64url-encode bytes, with no padding (RFC 7636 §4.2). */
function base64UrlEncode(data: Buffer): string {
  return data.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The S256 code challenge for a verifier: base64url(SHA-256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return base64UrlEncode(createHash('sha256').update(verifier, 'utf8').digest());
}

/** Build the authorization URL the user's browser opens. The state value must be random per login; the host generates and checks it. */
export function buildOAuth2AuthorizeUrl(
  authorizationUrl: string, clientId: string, redirectUri: string, scopes: string, state: string, codeChallenge: string,
): string {
  const url = new URL(authorizationUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  if (scopes.trim()) { url.searchParams.set('scope', scopes.trim()); }
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/**
 * Parse the localhost callback URL after the provider redirects back.
 * Verifies the state matches the one sent (a mismatch means the redirect
 * did not come from this login — it is rejected, never trusted), surfaces
 * a provider error, and returns the authorization code. Throws a readable
 * Error on any problem.
 */
export function parseOAuth2CallbackUrl(callbackUrl: string, expectedState: string): { code: string } {
  let url: URL;
  try { url = new URL(callbackUrl); } catch { throw new Error('The OAuth2 callback URL could not be read.'); }
  const error = url.searchParams.get('error');
  if (error) {
    const detail = url.searchParams.get('error_description');
    throw new Error(`The provider refused the sign-in (${error}${detail ? `: ${detail}` : ''}).`);
  }
  const state = url.searchParams.get('state');
  if (state !== expectedState) {
    throw new Error('The sign-in reply did not match this login (state mismatch) — it was rejected. Try signing in again.');
  }
  const code = url.searchParams.get('code');
  if (!code) { throw new Error('The provider redirected back without an authorization code.'); }
  return { code };
}

/** True when the access token is expired (or expiring within the 30-second leeway). A token with no expiry never expires. */
export function isOAuth2TokenExpired(token: { expiresAt: number | null }, nowMs: number = Date.now()): boolean {
  if (token.expiresAt === null || token.expiresAt === undefined) { return false; }
  return nowMs >= token.expiresAt - 30_000;
}

export type OAuth2TokenResult = { ok: true; token: OAuth2Token } | { ok: false; error: string };

function parseOAuth2TokenResponse(bodyText: string, status: number): OAuth2TokenResult {
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch {
    return { ok: false, error: `The token endpoint answered with HTTP ${status} and a body that is not JSON.` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `The token endpoint answered with HTTP ${status} and an unexpected body.` };
  }
  const rec = parsed as Record<string, unknown>;
  if (status < 200 || status >= 300) {
    const code = typeof rec.error === 'string' ? rec.error : `HTTP ${status}`;
    const detail = typeof rec.error_description === 'string' ? rec.error_description : '';
    return { ok: false, error: `The token endpoint refused the request (${code}${detail ? `: ${detail}` : ''}).` };
  }
  if (typeof rec.access_token !== 'string' || !rec.access_token) {
    return { ok: false, error: 'The token endpoint answered without an access token.' };
  }
  const expiresIn = typeof rec.expires_in === 'number' ? rec.expires_in : null;
  return {
    ok: true,
    token: {
      accessToken: rec.access_token,
      refreshToken: typeof rec.refresh_token === 'string' ? rec.refresh_token : undefined,
      expiresAt: expiresIn !== null ? Date.now() + expiresIn * 1000 : null,
      tokenType: typeof rec.token_type === 'string' ? rec.token_type : 'Bearer',
    },
  };
}

async function postOAuth2TokenRequest(
  tokenUrl: string, params: Record<string, string>,
): Promise<OAuth2TokenResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const body = new URLSearchParams(params).toString();
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    return parseOAuth2TokenResponse(await response.text(), response.status);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not reach the token endpoint at ${tokenUrl} (${message}).` };
  } finally { clearTimeout(timer); }
}

/** Exchange an authorization code for tokens (authorization_code grant). */
export async function exchangeOAuth2Code(
  tokenUrl: string,
  opts: { clientId: string; clientSecret?: string; code: string; redirectUri: string; codeVerifier: string },
): Promise<OAuth2TokenResult> {
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
    code_verifier: opts.codeVerifier,
  };
  if (opts.clientSecret) { params.client_secret = opts.clientSecret; }
  return postOAuth2TokenRequest(tokenUrl, params);
}

/** Get a fresh access token from a refresh token (refresh_token grant). */
export async function refreshOAuth2Token(
  tokenUrl: string,
  opts: { clientId: string; clientSecret?: string; refreshToken: string },
): Promise<OAuth2TokenResult> {
  const params: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
  };
  if (opts.clientSecret) { params.client_secret = opts.clientSecret; }
  return postOAuth2TokenRequest(tokenUrl, params);
}

// --- Multipart file-upload bodies ----------------------------------------
// Build a real multipart/form-data body from text and file parts. The
// caller supplies file bytes (read by the host from files the user
// picked in the file dialog); this function only assembles the body.
// Names and file names are stripped of quotes and line breaks so a
// part can never break out of its own headers. A fixed boundary can be
// passed in (tests do); otherwise one is generated.

export type MultipartInputPart =
  | { name: string; value: string }
  | { name: string; fileName: string; contentType: string; content: Buffer };

function multipartSafe(value: string): string {
  return value.replace(/["\r\n]/g, '');
}

function randomBoundary(): string {
  return `----apidiya-${randomBytes(16).toString('hex')}`;
}

/** Assemble a multipart/form-data body. Returns the raw bytes and the Content-Type header value. */
export function buildMultipartBody(
  parts: MultipartInputPart[], boundary: string = randomBoundary(),
): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const name = multipartSafe(part.name);
    if (!name) { continue; }
    if ('value' in part) {
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${part.value}\r\n`,
        'utf8',
      ));
    } else {
      const fileName = multipartSafe(part.fileName || 'file');
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${fileName}"\r\nContent-Type: ${part.contentType || 'application/octet-stream'}\r\n\r\n`,
        'utf8',
      ));
      chunks.push(part.content);
      chunks.push(Buffer.from('\r\n', 'utf8'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------------------------------------------------------------------------
// v0.3.7: load test statistics. The host sends one request N times with
// a chosen concurrency (worker pool in extension.ts); everything here is
// pure maths over the samples. Safety caps are hard: at most 200 total
// requests and at most 20 at once, so a typo can never turn ApiDiya into
// a traffic cannon against somebody's server. Percentiles use the
// nearest-rank method over the requests that got a response (a refused
// connection is fast for the wrong reason and would flatter the numbers);
// failed means no response at all, or an HTTP status of 400 or above.
// ---------------------------------------------------------------------------

export const MAX_LOAD_TEST_REQUESTS = 200;
export const MAX_LOAD_TEST_CONCURRENCY = 20;
export const DEFAULT_LOAD_TEST_COUNT = 20;
export const DEFAULT_LOAD_TEST_CONCURRENCY = 5;

export interface LoadTestOptions {
  count: number;
  concurrency: number;
  /** Plain-words notes for every value that had to be capped or fixed. */
  capped: string[];
}

/** Clamp load-test count/concurrency into the safe range, saying what changed. */
export function sanitiseLoadTestOptions(count: unknown, concurrency: unknown): LoadTestOptions {
  const capped: string[] = [];
  let n = Math.floor(Number(count));
  if (!Number.isFinite(n) || n < 1) {
    n = DEFAULT_LOAD_TEST_COUNT;
    capped.push(`Request count was missing or invalid, so ${DEFAULT_LOAD_TEST_COUNT} was used.`);
  } else if (n > MAX_LOAD_TEST_REQUESTS) {
    capped.push(`Request count capped at ${MAX_LOAD_TEST_REQUESTS} (you asked for ${n}) — ApiDiya never sends more than ${MAX_LOAD_TEST_REQUESTS} load-test requests at a time.`);
    n = MAX_LOAD_TEST_REQUESTS;
  }
  let c = Math.floor(Number(concurrency));
  if (!Number.isFinite(c) || c < 1) {
    c = DEFAULT_LOAD_TEST_CONCURRENCY;
    capped.push(`Concurrency was missing or invalid, so ${DEFAULT_LOAD_TEST_CONCURRENCY} was used.`);
  } else if (c > MAX_LOAD_TEST_CONCURRENCY) {
    capped.push(`Concurrency capped at ${MAX_LOAD_TEST_CONCURRENCY} (you asked for ${c}) — ApiDiya never sends more than ${MAX_LOAD_TEST_CONCURRENCY} requests at once.`);
    c = MAX_LOAD_TEST_CONCURRENCY;
  }
  if (c > n) { c = n; }
  return { count: n, concurrency: c, capped };
}

export interface LoadTestSample {
  /** HTTP status, or null when no response arrived (network error/timeout). */
  status: number | null;
  timeMs: number;
  error?: string;
}

export interface LoadTestSummary {
  total: number;
  /** Responses received with a status below 400. */
  succeeded: number;
  /** No response, or a status of 400 or above. */
  failed: number;
  /** Failed as a percentage of total, one decimal place. */
  errorRate: number;
  /** "200": 18, "500": 2, "error": 1 — sorted by status, errors last. */
  statusCounts: Record<string, number>;
  /** Over the requests that got a response; null when none did. */
  minMs: number | null;
  maxMs: number | null;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /** Plain-words verdict. */
  verdict: string;
}

/** Nearest-rank percentile of an ascending-sorted list. Empty list → null. */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) { return null; }
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  const index = Math.min(sortedAsc.length - 1, Math.max(0, rank - 1));
  return sortedAsc[index];
}

function loadTestVerdict(total: number, failed: number, errorRate: number, p95: number | null): string {
  if (total === 0) { return 'No requests were sent.'; }
  if (failed === total) {
    return 'Every request failed — check the URL, the auth, and that the server is actually up before reading anything into the timings.';
  }
  const speed = p95 === null ? ''
    : p95 < 200 ? 'Fast: 95% of responses came back in under 200 ms.'
    : p95 < 500 ? 'Reasonably fast: 95% of responses came back in under half a second.'
    : p95 < 1000 ? 'A bit slow under this load: the slowest 5% took over half a second.'
    : p95 < 3000 ? 'Slow under this load: the slowest 5% took over a second — worth profiling before real users hit it.'
    : 'Very slow under this load: the slowest 5% took over 3 seconds.';
  if (errorRate === 0) { return `No errors at all. ${speed}`; }
  if (errorRate <= 5) { return `Mostly stable — ${errorRate}% of requests failed, which is worth a look but not a collapse. ${speed}`; }
  if (errorRate <= 25) { return `Struggling — ${errorRate}% of requests failed under this load. ${speed}`; }
  return `Breaking under this load — ${errorRate}% of requests failed. ${speed}`;
}

/** Summarise load-test samples into counts, percentiles and a verdict. */
export function summariseLoadTest(samples: LoadTestSample[]): LoadTestSummary {
  const total = samples.length;
  const responded = samples.filter((s) => s.status !== null);
  const failed = samples.filter((s) => s.status === null || (s.status as number) >= 400).length;
  const succeeded = total - failed;
  const errorRate = total === 0 ? 0 : Math.round((failed / total) * 1000) / 10;
  const counts = new Map<string, number>();
  for (const s of samples) {
    const key = s.status === null ? 'error' : String(s.status);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const statusCounts: Record<string, number> = {};
  for (const key of [...counts.keys()].sort((a, b) => (a === 'error' ? 1 : b === 'error' ? -1 : Number(a) - Number(b)))) {
    statusCounts[key] = counts.get(key) as number;
  }
  const times = responded.map((s) => s.timeMs).sort((a, b) => a - b);
  const p95 = percentile(times, 95);
  return {
    total, succeeded, failed, errorRate, statusCounts,
    minMs: times.length ? times[0] : null,
    maxMs: times.length ? times[times.length - 1] : null,
    avgMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    p50Ms: percentile(times, 50),
    p95Ms: p95,
    p99Ms: percentile(times, 99),
    verdict: loadTestVerdict(total, failed, errorRate, p95),
  };
}

/** Plain-text load-test report (MCP tool output; the sidebar renders the summary itself). */
export function formatLoadTestSummary(
  summary: LoadTestSummary, opts: { requestName?: string; count: number; concurrency: number; capped?: string[] },
): string {
  const ms = (v: number | null): string => (v === null ? '—' : `${v} ms`);
  const lines = [
    `Load test${opts.requestName ? ` — ${opts.requestName}` : ''}: ${opts.count} request(s), ${opts.concurrency} at a time.`,
    ...(opts.capped || []).map((note) => `Note: ${note}`),
    `Succeeded: ${summary.succeeded} · Failed: ${summary.failed} · Error rate: ${summary.errorRate}%`,
    `Status codes: ${Object.entries(summary.statusCounts).map(([k, v]) => `${k} × ${v}`).join(', ') || 'none'}`,
    `Response time (requests that got a response): min ${ms(summary.minMs)} · average ${ms(summary.avgMs)} · p50 ${ms(summary.p50Ms)} · p95 ${ms(summary.p95Ms)} · p99 ${ms(summary.p99Ms)} · max ${ms(summary.maxMs)}`,
    `Verdict: ${summary.verdict}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// v0.3.7: security header check. Reads the headers of one normal
// response — the last send, or one fresh send — and reports in plain
// words what protection is present, missing or weak, and what to add.
// It never sends attack traffic, probes, or payloads of any kind; it
// only reads. Cookie VALUES are never included in the report, only the
// cookie name and which flags are missing. Header values that are shown
// (e.g. a leaking Server version) are truncated and must be escaped by
// whatever displays them.
// ---------------------------------------------------------------------------

export type SecurityFindingStatus = 'ok' | 'missing' | 'weak' | 'info';

export interface SecurityFinding {
  header: string;
  status: SecurityFindingStatus;
  title: string;
  /** Why it matters, in plain words. */
  detail: string;
  /** What to add or change. Empty when nothing needs doing. */
  fix: string;
}

export interface SecurityHeaderReport {
  findings: SecurityFinding[];
  /** Of the core protections checked, how many are properly present. */
  present: number;
  checked: number;
  verdict: string;
}

function headerValues(headers: HeaderPair[], name: string): string[] {
  return headers.filter((h) => h.key.toLowerCase() === name).map((h) => h.value);
}

function shortValue(value: string): string {
  const v = value.trim();
  return v.length > 80 ? `${v.slice(0, 80)}…` : v;
}

/** Analyse a response's headers for the standard browser protections. */
export function analyseSecurityHeaders(headers: HeaderPair[], url?: string): SecurityHeaderReport {
  const findings: SecurityFinding[] = [];
  const isHttps = typeof url === 'string' && /^https:/i.test(url);
  const first = (name: string): string | undefined => headerValues(headers, name)[0];
  let present = 0;
  let checked = 0;
  const core = (ok: boolean): void => { checked += 1; if (ok) { present += 1; } };

  // Strict-Transport-Security (HSTS): browsers must use HTTPS for this host.
  const hsts = first('strict-transport-security');
  if (hsts === undefined) {
    core(false);
    findings.push({
      header: 'Strict-Transport-Security', status: 'missing',
      title: 'HSTS is missing',
      detail: isHttps
        ? 'Without HSTS, a browser can be tricked into loading this site over plain HTTP first, where traffic can be read or changed in transit.'
        : 'HSTS only works over HTTPS. Once this API is served over HTTPS, add it so browsers refuse plain HTTP for the host.',
      fix: 'Add: Strict-Transport-Security: max-age=31536000; includeSubDomains',
    });
  } else {
    const maxAge = /max-age\s*=\s*(\d+)/i.exec(hsts);
    const seconds = maxAge ? Number(maxAge[1]) : 0;
    if (seconds < 15552000) {
      core(false);
      findings.push({
        header: 'Strict-Transport-Security', status: 'weak',
        title: 'HSTS is present but short-lived',
        detail: `max-age is ${seconds} seconds (under 180 days), so the HTTPS-only rule expires quickly and the downgrade window opens again.`,
        fix: 'Raise it to at least max-age=31536000 (one year), with includeSubDomains.',
      });
    } else {
      core(true);
      findings.push({
        header: 'Strict-Transport-Security', status: 'ok',
        title: 'HSTS is set',
        detail: 'Browsers will only talk to this host over HTTPS.',
        fix: '',
      });
    }
  }

  // Content-Security-Policy: which sources scripts/styles/etc. may load from.
  const csp = first('content-security-policy');
  if (csp === undefined) {
    core(false);
    findings.push({
      header: 'Content-Security-Policy', status: 'missing',
      title: 'Content-Security-Policy is missing',
      detail: 'Without a CSP, if any page from this origin ever reflects user input, injected scripts run with full access to the page. A CSP is the safety net that limits where scripts may come from.',
      fix: "Start strict and loosen only what breaks, e.g. Content-Security-Policy: default-src 'self'",
    });
  } else if (/'unsafe-inline'|'unsafe-eval'/i.test(csp)) {
    core(false);
    findings.push({
      header: 'Content-Security-Policy', status: 'weak',
      title: "CSP allows 'unsafe-inline' or 'unsafe-eval'",
      detail: 'Those two keywords switch off much of the protection a CSP gives against injected scripts — inline script blocks and eval() are allowed again.',
      fix: 'Move inline scripts into files and drop \'unsafe-inline\'/\'unsafe-eval\' from script-src (a nonce or hash works for the few inline blocks you truly need).',
    });
  } else {
    core(true);
    findings.push({
      header: 'Content-Security-Policy', status: 'ok',
      title: 'Content-Security-Policy is set',
      detail: 'Script and resource sources are restricted by policy.',
      fix: '',
    });
  }

  // X-Content-Type-Options: nosniff — browsers must trust the declared type.
  const xcto = first('x-content-type-options');
  if (xcto === undefined || xcto.trim().toLowerCase() !== 'nosniff') {
    core(false);
    findings.push({
      header: 'X-Content-Type-Options', status: xcto === undefined ? 'missing' : 'weak',
      title: xcto === undefined ? 'X-Content-Type-Options is missing' : 'X-Content-Type-Options is not "nosniff"',
      detail: 'Without nosniff, a browser may guess a response is HTML or script even when the server said otherwise — an uploaded file can then run as a page.',
      fix: 'Add: X-Content-Type-Options: nosniff',
    });
  } else {
    core(true);
    findings.push({
      header: 'X-Content-Type-Options', status: 'ok',
      title: 'X-Content-Type-Options: nosniff is set',
      detail: 'Browsers will trust the declared content type instead of guessing.',
      fix: '',
    });
  }

  // Clickjacking: X-Frame-Options, or CSP frame-ancestors.
  const xfo = first('x-frame-options');
  const frameAncestors = csp !== undefined && /frame-ancestors/i.test(csp);
  if (frameAncestors || (xfo !== undefined && /^(deny|sameorigin)$/i.test(xfo.trim()))) {
    core(true);
    findings.push({
      header: 'X-Frame-Options', status: 'ok',
      title: 'Clickjacking protection is set',
      detail: frameAncestors
        ? 'The CSP frame-ancestors directive controls who may embed this in a frame.'
        : `X-Frame-Options: ${shortValue(xfo as string)} stops other sites framing this page.`,
      fix: '',
    });
  } else {
    core(false);
    findings.push({
      header: 'X-Frame-Options', status: xfo === undefined ? 'missing' : 'weak',
      title: xfo === undefined ? 'No clickjacking protection' : 'X-Frame-Options value is not DENY or SAMEORIGIN',
      detail: 'Without it, another site can embed this page in an invisible frame and trick a signed-in user into clicking things (clickjacking).',
      fix: 'Add X-Frame-Options: DENY (or SAMEORIGIN), or a CSP frame-ancestors directive.',
    });
  }

  // Referrer-Policy: how much of the URL leaks to other sites.
  const referrer = first('referrer-policy');
  if (referrer === undefined) {
    core(false);
    findings.push({
      header: 'Referrer-Policy', status: 'missing',
      title: 'Referrer-Policy is missing',
      detail: 'By default the browser may send the full page URL to other sites when a link is followed — URLs sometimes carry ids or tokens that should stay private.',
      fix: 'Add: Referrer-Policy: strict-origin-when-cross-origin (or no-referrer for an API).',
    });
  } else if (/unsafe-url/i.test(referrer)) {
    core(false);
    findings.push({
      header: 'Referrer-Policy', status: 'weak',
      title: 'Referrer-Policy is unsafe-url',
      detail: 'unsafe-url sends the full URL, including path and query, to every site linked from here — the leakiest possible setting.',
      fix: 'Change it to strict-origin-when-cross-origin or no-referrer.',
    });
  } else {
    core(true);
    findings.push({
      header: 'Referrer-Policy', status: 'ok',
      title: 'Referrer-Policy is set',
      detail: `Referrer-Policy: ${shortValue(referrer)} limits what URL information leaves this origin.`,
      fix: '',
    });
  }

  // Permissions-Policy: browser features (camera, mic, geolocation…).
  const permissions = first('permissions-policy');
  if (permissions === undefined) {
    findings.push({
      header: 'Permissions-Policy', status: 'info',
      title: 'Permissions-Policy is not set (optional)',
      detail: 'Without it, pages from this origin may ask for camera, microphone or location. For a pure API this rarely matters; for anything serving pages it is worth locking down.',
      fix: 'Optionally add: Permissions-Policy: camera=(), microphone=(), geolocation=()',
    });
  } else {
    findings.push({
      header: 'Permissions-Policy', status: 'ok',
      title: 'Permissions-Policy is set',
      detail: 'Browser feature access is restricted by policy.',
      fix: '',
    });
  }

  // Cookies: Secure / HttpOnly / SameSite flags. Names only, never values.
  for (const cookie of headerValues(headers, 'set-cookie')) {
    const name = (cookie.split('=')[0] || '').trim() || '(unnamed)';
    const attrs = cookie.toLowerCase();
    const missing: string[] = [];
    if (!/;\s*secure\b/.test(attrs)) { missing.push('Secure (cookie can travel over plain HTTP)'); }
    if (!/;\s*httponly\b/.test(attrs)) { missing.push('HttpOnly (page scripts can read the cookie)'); }
    if (!/;\s*samesite\s*=/.test(attrs)) { missing.push('SameSite (cookie is sent on cross-site requests, which helps CSRF attacks)'); }
    if (missing.length === 0) {
      findings.push({
        header: 'Set-Cookie', status: 'ok',
        title: `Cookie "${name}" has Secure, HttpOnly and SameSite`,
        detail: 'This cookie is protected on all three flags.',
        fix: '',
      });
    } else {
      findings.push({
        header: 'Set-Cookie', status: 'weak',
        title: `Cookie "${name}" is missing ${missing.length} protection flag(s)`,
        detail: `Missing: ${missing.join('; ')}.`,
        fix: `Set the cookie with: ${name}=…; Secure; HttpOnly; SameSite=Lax (use SameSite=Strict for session cookies that never need cross-site sending).`,
      });
    }
  }

  // Version leaks: Server / X-Powered-By / X-AspNet-Version etc.
  const server = first('server');
  if (server !== undefined) {
    if (/\d+\.\d+/.test(server)) {
      findings.push({
        header: 'Server', status: 'weak',
        title: 'Server header leaks its version',
        detail: `Server: ${shortValue(server)} tells an attacker exactly which software and version to look up known holes for.`,
        fix: 'Remove the version (or the whole Server header) in the server/proxy config.',
      });
    } else {
      findings.push({
        header: 'Server', status: 'info',
        title: 'Server header is present without a version',
        detail: `Server: ${shortValue(server)} — no version number, so the leak is minor.`,
        fix: 'Optionally remove the Server header entirely.',
      });
    }
  }
  for (const leakName of ['x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version', 'x-generator']) {
    const value = first(leakName);
    if (value !== undefined) {
      findings.push({
        header: leakName, status: 'weak',
        title: `${leakName} header leaks the stack`,
        detail: `${leakName}: ${shortValue(value)} advertises the framework behind the API, which helps an attacker pick known exploits.`,
        fix: `Remove the ${leakName} header in the framework/server config.`,
      });
    }
  }

  const missingCore = checked - present;
  const verdict = missingCore === 0
    ? `All ${checked} core protections are in place. Check the cookie and version-leak notes below for the smaller things.`
    : present === 0
      ? `None of the ${checked} core protections are set. Start with HSTS, nosniff and clickjacking protection — they are one line each in most servers.`
      : `${present} of ${checked} core protections are in place; ${missingCore} still missing or weak. Each one below says what to add.`;
  return { findings, present, checked, verdict };
}

/** Plain-text security-header report. */
export function formatSecurityHeaderReport(report: SecurityHeaderReport): string {
  const mark = (s: SecurityFindingStatus): string =>
    s === 'ok' ? '✓' : s === 'missing' ? '✗' : s === 'weak' ? '⚠' : 'ℹ';
  const lines = [`Security headers: ${report.present}/${report.checked} core protections in place.`, report.verdict, ''];
  for (const f of report.findings) {
    lines.push(`${mark(f.status)} ${f.title}`);
    lines.push(`  ${f.detail}`);
    if (f.fix) { lines.push(`  Fix: ${f.fix}`); }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// v0.3.7: HAR import. A .har file is the JSON a browser's DevTools
// exports ("Save all as HAR"): log.entries[], each with the request that
// was really sent — including real Authorization and Cookie headers.
// Those secrets must never land in plain local state: a Bearer/Basic
// Authorization becomes the request's auth with the secret returned
// SEPARATELY for the host to put in the OS keychain (the same pattern
// as cURL import), and every other secret-looking header or query value
// is dropped/emptied and reported so the user can re-enter it. The
// stored collection therefore contains no secret at all. Non-HTTP
// entries (data:, blob:, extension URLs) and methods ApiDiya cannot
// send are skipped and counted; at most 200 entries are imported.
// ---------------------------------------------------------------------------

export const MAX_HAR_ENTRIES = 200;

export interface HarImportResult {
  collection: ApiCollection;
  /** Auth secrets to store in the keychain, by the new request id. Never stored on the requests. */
  secrets: Array<{ requestId: string; authValue: string }>;
  imported: number;
  skipped: number;
  totalEntries: number;
  capped: boolean;
  /** Plain-words notes about every secret that was masked or moved to the keychain. */
  masked: string[];
}

const HAR_DROP_HEADERS = new Set([
  'host', 'content-length', 'connection', 'accept-encoding', 'keep-alive',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function harHeaderPairs(raw: unknown): HeaderPair[] {
  if (!Array.isArray(raw)) { return []; }
  const out: HeaderPair[] = [];
  for (const h of raw as Array<Record<string, unknown>>) {
    const name = String(h?.name || '').trim();
    if (!name || name.startsWith(':')) { continue; } // HTTP/2 pseudo-headers
    out.push({ key: name, value: String(h?.value ?? '') });
  }
  return out;
}

/** Parse a HAR document into one collection. Throws a readable Error on bad input. */
export function parseHarImport(text: string): HarImportResult {
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new Error('That text is not valid JSON. Paste the full contents of a .har file.'); }
  const log = (json as Record<string, unknown> | null)?.log as Record<string, unknown> | undefined;
  const entries = log?.entries;
  if (!Array.isArray(entries)) {
    throw new Error('That does not look like a HAR file — no log.entries list. In DevTools, right-click a request and choose "Save all as HAR with content", then paste that file here.');
  }
  const collectionId = newId('col');
  const requests: ApiRequest[] = [];
  const secrets: Array<{ requestId: string; authValue: string }> = [];
  const masked: string[] = [];
  let skipped = 0;
  let firstHost = '';
  for (const rawEntry of entries as Array<Record<string, unknown>>) {
    if (requests.length >= MAX_HAR_ENTRIES) { break; }
    const req = (rawEntry?.request || {}) as Record<string, unknown>;
    const methodRaw = String(req.method || '').toUpperCase();
    const urlRaw = String(req.url || '');
    if (!/^https?:\/\//i.test(urlRaw)) { skipped += 1; continue; }
    if (!(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).includes(methodRaw as HttpMethod)) { skipped += 1; continue; }
    let parsedUrl: URL;
    try { parsedUrl = new URL(urlRaw); } catch { skipped += 1; continue; }
    if (!firstHost) { firstHost = parsedUrl.host; }

    // Query params: from the HAR list when present, else the URL itself.
    // Secret-looking values are emptied and reported, never stored.
    const queryPairs: HeaderPair[] = [];
    const harQuery = Array.isArray(req.queryString) ? harHeaderPairs(req.queryString) : [];
    const rawQuery = harQuery.length > 0
      ? harQuery
      : [...parsedUrl.searchParams.entries()].map(([key, value]) => ({ key, value }));
    for (const pair of rawQuery) {
      if (pair.value && isSecretVariableName(pair.key)) {
        masked.push(`Query parameter "${pair.key}" on ${methodRaw} ${parsedUrl.pathname} had its value removed — re-enter it before sending.`);
        queryPairs.push({ key: pair.key, value: '' });
      } else {
        queryPairs.push(pair);
      }
    }
    // URL userinfo (https://user:password@host) is a secret too.
    if (parsedUrl.username || parsedUrl.password) {
      masked.push(`The URL for ${methodRaw} ${parsedUrl.pathname} contained a username/password — removed; use the Auth setting instead.`);
      parsedUrl.username = '';
      parsedUrl.password = '';
    }
    const cleanUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;

    // Headers: drop hop-by-hop noise; move Authorization to auth +
    // keychain; drop every other secret-looking header and report it.
    let authType: ApiRequest['authType'] = 'none';
    let authValue = '';
    const keptHeaders: HeaderPair[] = [];
    for (const header of harHeaderPairs(req.headers)) {
      const lower = header.key.toLowerCase();
      if (HAR_DROP_HEADERS.has(lower)) { continue; }
      if (lower === 'authorization') {
        const bearer = /^Bearer\s+(.+)$/i.exec(header.value.trim());
        const basic = /^Basic\s+(.+)$/i.exec(header.value.trim());
        if (bearer) {
          authType = 'bearer';
          authValue = bearer[1].trim();
          masked.push(`Bearer token on ${methodRaw} ${parsedUrl.pathname} was moved to the OS keychain (Auth setting), not stored in the request.`);
        } else if (basic) {
          authType = 'basic';
          try { authValue = Buffer.from(basic[1].trim(), 'base64').toString('utf8'); } catch { authValue = ''; }
          masked.push(`Basic credentials on ${methodRaw} ${parsedUrl.pathname} were moved to the OS keychain (Auth setting), not stored in the request.`);
        } else {
          masked.push(`Authorization header on ${methodRaw} ${parsedUrl.pathname} was removed — re-add it under Auth if the request needs it.`);
        }
        continue;
      }
      if (isSecretVariableName(header.key) || SECRET_HEADER_NAMES.has(lower)) {
        masked.push(`Header "${header.key}" on ${methodRaw} ${parsedUrl.pathname} was removed because it looks secret — re-add it if the request needs it.`);
        continue;
      }
      keptHeaders.push(header);
    }

    // Body: postData.text, or form params joined as urlencoded.
    const postData = (req.postData || {}) as Record<string, unknown>;
    let body = typeof postData.text === 'string' ? postData.text : '';
    if (!body && Array.isArray(postData.params)) {
      body = (postData.params as Array<Record<string, unknown>>)
        .filter((p) => p?.name)
        .map((p) => `${encodeURIComponent(String(p.name))}=${encodeURIComponent(String(p.value ?? ''))}`)
        .join('&');
    }
    const mimeType = typeof postData.mimeType === 'string' ? postData.mimeType.split(';')[0].trim() : '';
    if (body && mimeType && !keptHeaders.some((h) => h.key.toLowerCase() === 'content-type')) {
      keptHeaders.push({ key: 'Content-Type', value: mimeType });
    }

    const namePath = parsedUrl.pathname.length > 70 ? `${parsedUrl.pathname.slice(0, 70)}…` : parsedUrl.pathname;
    const request: ApiRequest = {
      id: newId('req'), name: `${methodRaw} ${namePath}`,
      method: methodRaw as HttpMethod, url: cleanUrl,
      headersText: keptHeaders.map((h) => `${h.key}: ${h.value}`).join('\n'),
      queryText: queryPairs.map((p) => `${p.key}=${p.value}`).join('\n'),
      authType, authValue: '', authKeyName: 'X-API-Key',
      body, collectionId,
    };
    if (authValue) { secrets.push({ requestId: request.id, authValue }); }
    requests.push(request);
  }
  const capped = entries.length > MAX_HAR_ENTRIES && requests.length >= MAX_HAR_ENTRIES;
  if (requests.length === 0) {
    throw new Error(`No importable HTTP requests in that HAR file (${entries.length} entries, all skipped — non-HTTP URLs or unsupported methods).`);
  }
  return {
    collection: {
      id: collectionId,
      name: firstHost ? `HAR import (${firstHost})` : 'HAR import',
      requests,
    },
    secrets,
    imported: requests.length,
    skipped,
    totalEntries: entries.length,
    capped,
    masked,
  };
}
