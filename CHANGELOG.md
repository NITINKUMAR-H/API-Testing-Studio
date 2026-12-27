# ApiDiya changelog

## 0.3.6

- **Shareable HTML collection-run report:** "Export HTML report" on any recent test run saves one self-contained `.html` file (inline CSS, no scripts, no external resources) with pass/fail per request, method/URL, HTTP status, response times, assertion results, breaking-change counts and summary cards (average/slowest response, SLA violations highlighted). All request-derived text is HTML-escaped and no secrets are ever included. The Markdown report now also lists method/URL, response time and SLA violations. New MCP tool `apidiya_export_report_html` (18 tools).
- **Environment import/export with secrets excluded:** export all environments as JSON with secret-looking variables (token, secret, password, api key, auth, credential, …) redacted to empty and listed in `redactedKeys`; import merges by name (same name updates in place, new name is added) and reports which redacted values to re-enter. Real secrets stay in the request Auth field, in the OS keychain, local only.
- **Suite response-time SLA:** an optional SLA (ms) on a test suite; suite, data-driven and monitor runs fail any request slower than the limit ("SLA exceeded: 812 ms > 500 ms limit"), exactly equal passes, errored requests are not double-counted, and run summaries count SLA violations.

## 0.3.5

- **Scheduled test runs (monitors):** re-run a saved suite on a timer (15 min / 1 h / 6 h / daily) while the editor is open, with last status in the sidebar; each monitor run is recorded as a test run. 10 monitors at most; a monitor whose suite was deleted shows as broken.
- **OAuth2 login (authorization code + PKCE):** sign in through the system browser with a localhost redirect listener and state check; access token attached as Bearer, refreshed when expired. Client secret and tokens live only in the OS keychain.
- **AI-generated realistic test data:** generate a JSON body from a saved/pasted/inferred schema with local Ollama (rule-based fallback, labelled), shown for review before use. New MCP tool `apidiya_generate_test_data` (17 tools).
- **Multipart file-upload bodies:** text and file parts sent as real `multipart/form-data`; files are picked through the editor's file dialog only.

## 0.3.4

- **GraphQL requests:** query + variables boxes, POSTs `{"query", "variables"}`; fetch schema via introspection; a GraphQL `errors` array fails the result even on HTTP 200. New MCP tool `apidiya_send_graphql` (16 tools).
- **Response chaining:** capture a JSON-path value from a response as a `{{variable}}` (manually or by auto-capture rule); values live in the OS keychain and are shown masked.
- **Response-time trends** per request (fastest/slowest/average, direction vs previous run) and **compare last two responses** with a line diff.

## 0.3.3

- **Plain-words failure explanations** on every failed result (local Ollama, or the labelled rule-based explainer): What happened / Most likely cause / Check next.
- **Smart assertions** generated from a whole sample response (nested paths, array items, content-type), up to 15, each passing against the sample.
- **Regression tests** saved from past failures (snapshot without secrets), re-run to check Fixed / Still failing.
- **Exports:** Markdown test report per run and collection-as-OpenAPI export, neither containing secrets. MCP tools `apidiya_export_report` and `apidiya_export_openapi` (15 tools).

## 0.3.2

- **Breaking-change detection:** a request with a saved JSON Schema is checked against the live response on every send and test run — missing required fields, type changes and out-of-enum values are breaking; new optional properties are not. Save the current response as the baseline schema in one click. Suite and data-driven runs report breaking counts. MCP tool `apidiya_check_breaking_changes` (13 tools).

## 0.3.1

- **AI mock responses from an OpenAPI schema:** "Generate with AI" on any mock (sidebar, Mock server section) — or the `ApiDiya: Generate mock response with AI` command from the Command Palette — asks your local Ollama server for a realistic response body matching the endpoint's OpenAPI schema, and saves it as the mock's response.
  - The schema comes from the saved request for that endpoint: importing an OpenAPI 3 spec now captures the 2xx response's `application/json` schema onto each request (local `#/components/schemas/*` refs resolved inline), or paste a JSON Schema on the request by hand.
  - The generated body is validated against the schema before anything is saved — a body that does not fit is reported with its mismatches and never stored as a broken mock.
  - Graceful failures, one clear message each: no schema attached (import a spec or paste a schema first), Ollama unreachable, or an unparseable schema. No error popup storm.
  - Fully local only: the only network call is to the configured Ollama URL (`apidiya.ai.ollamaUrl`, default `http://localhost:11434`, model `apidiya.ai.model`, default `llama3.1:8b`). No cloud, no keys, and no auth token is ever put in a prompt.

## 0.3.0

- Data-driven collection runs from CSV/JSON rows, JSON Schema response validation, and import from cURL.

## 0.2.5

- Local AI test generation with Ollama (assertions, failure explanations, request from words), AI settings with a connection test, and the local MCP server with 12 tools.

## 0.2.3

- Code snippets (cURL / fetch / Python), WebSocket + SSE testing, and the local MCP server.

## 0.2.0

- Assertions, test suites, import/export (ApiDiya JSON, Postman v2.1, OpenAPI 3), and the local mock server.

## 0.1.x

- Request builder, collections, environments, history, and the seeded spec collections.
