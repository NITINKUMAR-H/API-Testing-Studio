<div align="center">

# 🪔 ApiDiya — API testing workspace for VS Code and Antigravity
### Send requests, save collections, run test suites, and mock APIs locally — with no cloud and no account

**A Postman-style testing workspace for VS Code and Antigravity — send requests, save collections, run test suites, and mock APIs locally, with no cloud and no account.**

[![Open VSX](https://img.shields.io/badge/Open_VSX-apidiya.api--testing--studio-0d9488?style=for-the-badge)](https://open-vsx.org/extension/apidiya/api-testing-studio)
[![Version](https://img.shields.io/badge/Version-v0.3.7-8b5cf6?style=for-the-badge)](https://github.com/1nc24cs146-cmyk/API-Testing-Studio)
[![Downloads](https://img.shields.io/badge/Downloads-2300%2B-10b981?style=for-the-badge)](https://open-vsx.org/extension/apidiya/api-testing-studio)
[![Privacy](https://img.shields.io/badge/Storage-Local_only-0f172a?style=for-the-badge)](#-privacy--stored-on-your-device-only)

**Version 0.3.7 · Open VSX: `apidiya.api-testing-studio` · MIT License © 2026 NitinKumar Hiremath**

[⬇️ Install](#-install-in-vs-code-or-antigravity) •
[✨ What it does](#-what-it-does) •
[🔒 Privacy](#-privacy--stored-on-your-device-only) •
[🔨 Build](#-build-from-source)

</div>

---

## 📊 At a glance

| | |
|---|---|
| **Extension** | `nitinkumarhiremath.api-testing-studio` (this build) — live on Open VSX as `apidiya.api-testing-studio` |
| **Version** | 0.3.7 |
| **Downloads** | 2,300+ on Open VSX (27 Dec 2026) |
| **Editors** | VS Code and Antigravity — the same VSIX installs in either |
| **Storage** | Local only. No account, no cloud database, no telemetry, no analytics |
| **Formerly** | API Testing Studio — same extension, new name; existing installs update normally |

This is the same extension for both editors: it uses only the standard VS Code extension API (sidebar webview, commands, stored state), with no Antigravity-only or VS Code-only features.

Original code, built from the PDF spec in the project brief (milestone 1 only). It is not a copy of Thunder Client, Postman, or any other extension.

## ⬇️ Install in VS Code or Antigravity

1. Open VS Code or Antigravity.
2. Open Extensions, then `...` (more actions) → **Install from VSIX…**
3. Choose `apidiya-vscode-0.3.7.vsix / apidiya-antigravity-0.3.7.vsix` from this folder.
4. Click the ApiDiya icon in the activity bar, or run the command **ApiDiya: Open** from the Command Palette.

To publish it later, use this same VSIX for both stores: the VS Code Marketplace for VS Code users, and Open VSX for Antigravity users (Antigravity installs from Open VSX, not the VS Code Marketplace).

## ✨ What it does

### What's new in v0.3.7: load testing, security header check, dynamic variables, HAR import

- **Load test:** the **Load test** section sends the request in the builder many times — you choose how many requests and how many at once — and reports succeeded/failed counts, error rate, a status-code breakdown, min/average/p50/p95/p99/max response times and a plain-words verdict ("Fast and stable", "Struggling — 18% failed", …), with progress while it runs. Hard safety caps: **200 requests total, 20 at once**; bigger numbers are capped and the result says so. Every send behaves exactly like a manual Send — auth from the keychain, environments, captured variables, dynamic variables — and nothing from a load test is stored in history or response-time trends. Only load-test APIs you own or are allowed to test.
- **Security header check:** **Check security headers** (next to the response) reads the last response's headers — or **Send fresh & check** sends the request once, normally — and reports in plain words: HSTS, Content-Security-Policy (including the `'unsafe-inline'`/`'unsafe-eval'` weakening), `X-Content-Type-Options: nosniff`, clickjacking protection (`X-Frame-Options` or CSP `frame-ancestors`), `Referrer-Policy`, `Permissions-Policy`, each cookie's Secure/HttpOnly/SameSite flags (cookie names only, never values), and `Server`/`X-Powered-By` version leaks. Every finding says what is missing, why it matters, and the exact header to add. It only reads headers from one normal response — it never sends probes, payloads or attack traffic.
- **Dynamic variables:** `{{$timestamp}}` (unix seconds), `{{$isoTimestamp}}`, `{{$guid}}` (UUID v4), `{{$randomInt}}` (0–1000) and `{{$randomEmail}}` work anywhere `{{variables}}` work — URL, headers, query params, body, GraphQL query/variables, multipart text parts — with a fresh value for each occurrence on every send, Postman-style. An unknown `{{$...}}` token is left exactly as typed.
- **HAR import:** in **Import / Export**, paste a browser DevTools HAR export ("Save all as HAR with content") and it becomes a new collection — method, URL, headers, query params and body per entry, at most 200 requests, non-HTTP entries skipped and counted. A HAR file contains your real tokens and cookies, so Bearer/Basic auth is moved to your **OS keychain** and every other secret-looking header or query value is removed and listed for you to re-enter. No secret is stored in the imported collection.
- **MCP — 19 tools:** one new tool, `apidiya_load_test` (a requestId, optional count/concurrency; caps applied and reported; returns the counts, percentiles and verdict as text). Tool results never include secrets.
- **Honest limits:** a load test from one laptop measures your machine and network too, not just the server — treat the percentiles as a smoke signal, not a capacity proof, and the caps (200/20) are deliberately small. The security check reads one response's headers; it is a checklist, not a penetration test, and a header present here can still be wrong on other routes. HAR import keeps the requests, not the responses, and anything secret-looking must be re-entered by hand.

### HTML run reports, environment import/export, suite response-time SLA (v0.3.6)

- **Shareable HTML collection-run report:** every recent test run gets an **Export HTML report** button next to the Markdown **Export report** — it saves one self-contained `.html` file through the editor's save dialog: run name and date, pass/fail summary, per-request method/URL, HTTP status, response time, assertion results, breaking-change counts, and summary cards (requests, assertions passed/failed, average and slowest response, SLA violations highlighted). Inline CSS only: no scripts, no external resources, so the file opens anywhere and is safe to attach to a submission or send to a teammate. All request-derived text is HTML-escaped, and it contains no secrets — auth values and secret-named headers are never included, same as the Markdown report (which now also lists response times, method/URL and SLA violations).
- **Environment import/export, secrets excluded:** in the **Environment** section, **Export environments (secrets redacted)** copies all environments as JSON (`type: apidiya-environments`). Any variable whose key looks like a secret (`token`, `secret`, `password`, `api_key`, `auth`, `credential`, …) is exported with an empty value and its key listed in `redactedKeys`. **Import environments** merges a pasted export by name — same name updates that environment in place (keeping it active if it was), a new name is added — and the summary names the redacted keys whose values must be re-entered locally. Secret-looking values inside an imported file are never stored. Real secrets stay where they belong: the request Auth field, in your OS keychain, local only.
- **Suite response-time SLA:** when creating a suite, set an optional **SLA (ms)**. In every suite run — normal, data-driven and monitor runs — a request that completes slower than the limit counts as a failed result with a plain "SLA exceeded: 812 ms > 500 ms limit" message, and the run summary counts SLA violations (shown in the sidebar and both reports). Exactly equal to the limit passes. A request that errors keeps its normal failure and is not double-counted. The limit shows next to the suite in the suite list. (A per-request SLA in the Assertions section also works as a fallback when the suite has none, and the existing "Response time under" assertion is unchanged.)
- **MCP — 18 tools:** one new tool, `apidiya_export_report_html` (a run id, or the latest run when omitted; returns the self-contained HTML report as text). Tool results never include secrets.
- **Honest limits:** the HTML report is a static snapshot of one recorded run — response times and method/URL appear for runs recorded from v0.3.6 onward. Environment export redacts secret-looking values by key name, so they must be re-entered after import, and a secret hiding under an innocent name (e.g. `config2`) would still be exported — keep real secrets in the Auth field. The SLA applies to suite runs and a request must complete to be measured; it is one limit checked against each measured response time, not a percentile or a load test.

### Scheduled test runs, OAuth2 login, AI test data, multipart uploads (v0.3.5)

- **Scheduled test runs (monitors):** the **Monitors** section re-runs a saved test suite on a timer while the editor is open — every 15 minutes, every hour, every 6 hours, or daily. Create one from any saved suite, then the list shows the last status (green pass / red fail + when it last ran), with **Run now**, **Enable / Disable** and **Delete** on each monitor. Each monitor run is recorded as a test run, exactly like a manual suite run. 10 monitors at most. A monitor whose suite was deleted shows as broken ("its suite was deleted") instead of failing silently. No popups or notification spam — the status lives in the sidebar only.
- **OAuth2 login (authorization code + PKCE):** pick **OAuth2 (authorization code + PKCE)** in the Auth dropdown and fill in the authorization URL, token URL, client ID and scopes (space-separated); the client secret is optional. **Sign in with OAuth2** opens the provider in your system browser with a PKCE S256 code challenge and a random state; a localhost listener on 127.0.0.1 catches the redirect, verifies the state, exchanges the code for tokens and stops right after. The sidebar shows the token status (signed in / expires in), and **Sign out** clears the tokens. Sending a request with OAuth2 auth attaches the access token as a Bearer token, refreshing it first when it is expired and a refresh token exists; if the refresh fails, the request fails with a plain message saying to sign in again. The client secret, access token and refresh token live **only in your OS keychain** — never in saved requests, history or MCP results.
- **AI-generated realistic test data:** **Generate test data** sits next to the request body box. It takes the request's saved JSON Schema when one is present, otherwise a pasted schema from the JSON Schema box, otherwise a schema inferred from the last response, and asks your local Ollama for a realistic JSON body matching it — believable names, emails, dates and numbers that fit the field names. When Ollama is unavailable the rule-based fallback generates simple plausible values from the schema and says so. The generated JSON is shown for review first and is applied to the body only when you press **Use this body** — never auto-applied. MCP tool `apidiya_generate_test_data` does the same (schema text, or a request id) and returns the JSON as text.
- **Multipart file-upload bodies:** pick **Multipart (form-data)** in the body mode dropdown and add part rows — a text field (name + value) or a file (name + a file chosen with the editor's file dialog). Sending builds a real `multipart/form-data` body — boundary, text parts, file parts with filename and content type — and the response flows through the same viewer, assertions, history and test runs as any other body. `{{variables}}` substitute in part names and text values, the same as in the URL and body.
- **MCP — 17 tools:** one new tool, `apidiya_generate_test_data` (a JSON Schema as text, or a requestId of a saved request with a saved schema; returns the generated JSON as text for review). Tool results never include secrets.
- **Honest limits:** monitors run only while the editor is open — they do not run when the editor is closed, and a monitor that came due while it was closed runs within a minute of the sidebar opening. OAuth2 needs a provider that supports authorization code + PKCE and a localhost redirect; some providers do not, and ApiDiya cannot sign in to those. The generated test data is generated — check it before using it, especially for required fields and formats. Multipart files must be picked through the file dialog; the extension never reads arbitrary paths, and a file that was moved or deleted after picking must be picked again.

### GraphQL, response chaining, response-time trends, response diffs (v0.3.4)

- **GraphQL support:** a request can now be a GraphQL request instead of REST — pick GraphQL in the builder and you get a Query box (query or mutation) and a Variables box (a JSON object) instead of the body box. Sending POSTs `{"query": ..., "variables": ...}` as JSON to the endpoint URL, and the response flows through the same viewer, assertions, history and test runs as REST. **Fetch schema (introspection)** sends the standard introspection query to the same endpoint and lists the type names it finds (100 at most). An endpoint that refuses introspection says so plainly. A response with a GraphQL `errors` array counts as a failed result for assertions and test runs even when the HTTP status is 200 — the failure summary names the first GraphQL error message.
- **Chain responses into the next request:** after any send, **Capture as variable** takes a JSON path of the last response (e.g. `$.token`, `$.data.user.id`) and a variable name, and that value becomes a `{{variable}}` usable in any later request's URL, headers, query or body. A request can also carry one **auto-capture rule** (JSON path → variable name) that runs automatically after every send of that request; the sidebar shows it and lets you remove it. Captured values win over environment values, and data-driven row values win over both. A captured value is usually a token, so it is stored in your **OS keychain** — never in saved requests, history or test runs — and the sidebar shows only the first 4 characters + •••. The **Captured variables** list has a delete action per variable. Deleting a request deletes its auto-capture rule.
- **Response-time trends per request:** every send appends one small entry (time, status, moment — no bodies, no headers) to that request's history, 20 entries per request and 500 in total, oldest dropped first. The sidebar shows the fastest, slowest and average time for the selected request, and whether the latest run is slower, faster or about the same as the one before it (a change under 10% counts as about the same). With fewer than 2 runs it says there is not enough data yet instead of inventing a trend.
- **Compare two responses:** the sidebar keeps the previous response alongside the last one (in memory only), and **Compare with previous response** diffs the last two responses line by line — added, removed and changed lines with their line numbers, capped at 200 diff lines — with the counts ("12 lines changed: 5 added, 4 removed, 3 changed") and the status/time change between the two runs. With only one response it says there is nothing to compare yet.
- **MCP — 16 tools:** one new tool, `apidiya_send_graphql` (endpoint URL, query string, optional variables as JSON text; sends it the same way the sidebar does and returns the result). Tool results never include secrets.
- **Honest limits:** GraphQL introspection depends on the server allowing it — many production servers disable it, and ApiDiya says so instead of guessing a schema. Chaining only works with values the response actually contains, and captured tokens live in the OS keychain — clear a captured variable from the list and it is gone from the keychain too. Trends need at least 2 runs before they can say anything about direction. The diff compares only the last two responses and is in-memory — restart the editor and the previous response is gone.

### Plain-words failure explanations, smart assertions, regression tests, exports (v0.3.3)

- **Explain a failed request in plain words — where the failure happened:** every failed result now gets an "Explain this failure" button right under it — a single test result and every failed request inside a suite run. The explanation has exactly three short sections — **What happened**, **Most likely cause**, **Check next** — in plain language, no code, no JSON. It comes from your local Ollama when it answers; when Ollama is unavailable the same three sections come from the rule-based explainer, clearly labelled as such. The sidebar "Explain last failure" button still works as before.
- **Smart assertions from a sample response:** "Generate from last response" now walks the whole response body — nested objects by dot path (`data.user.email`), array items (`items[0].id`), the content-type header, and one distinctive string — up to 15 assertions, and the sidebar reports how many were created. Only assertion kinds the evaluator can actually check are emitted, so every generated assertion passes against the response it was generated from. Nulls, very long values and duplicate paths are skipped.
- **Regression tests from past failures:** any failed result — single or in a suite — gets a "Save as regression test" button. It stores a snapshot of the failed request (method, URL, headers, body, auth type — never the secret value), the request name, when it failed, and a short failure summary. The new "Regression tests" section lists them (20 at most, oldest dropped) with **Run** and **Delete**. Running one re-sends the saved snapshot with its saved assertions and reports **Fixed ✓** when it passes now or **Still failing** with the failure summary. Running never modifies the original request or collection; the auth secret is re-read from the OS keychain at run time.
- **Export test reports and docs:** every recent test run gets an "Export report" button that puts a Markdown report (title, date, suite/request name, totals, per-request pass/fail with assertion results, breaking-change counts) into the export box and copies it. "Export collection as OpenAPI" in Import / Export builds an OpenAPI 3 document from a collection — paths from request URLs, operations by method, query parameters, request bodies from saved JSON bodies or saved JSON Schemas, and the last observed status next to the generic 200 response. Neither export ever includes a secret: no auth values and no secret-named headers.
- **MCP — 15 tools:** two new tools, `apidiya_export_report` (a run id, or the latest run when omitted) and `apidiya_export_openapi` (a collection id or name). Tool results never include secrets.
- **Honest limits:** explanations are only as good as the last response or error available — they explain what the server said, not why the server did it. Smart assertions only cover what the evaluator can check (status, JSON values, content-type, one distinctive string); they cannot assert on a shape the response does not show. Regression tests re-send a snapshot, not the live edited request — edit the original and the regression test still runs the old snapshot. OpenAPI export is generated from saved requests, not a full spec round-trip: it has no auth, no response schemas beyond the last status, and no servers block.

### Breaking-change detection (v0.3.2)

- **Breaking-change detection:** when a request has a saved JSON Schema (pasted by hand, or captured from the 2xx response on OpenAPI import), ApiDiya checks the live response against it after every send and every test run — and says plainly whether the API broke its contract. **Breaking:** a required field is missing, a field's type changed (integer → string, string → null, object → array), a value falls outside the saved enum, or the response is not JSON at all. **Non-breaking:** a new optional property appears, or new optional fields appear inside array items. A request with no saved schema gets no check and no noise.
- **Save current response as baseline:** one button under the JSON Schema box infers a schema from the last response and saves it as the request's JSON Schema, reporting how many properties it captured. No last response, or a non-JSON response, gets a clear message instead of an empty schema.
- **Suite runs report it too:** the suite summary line says how many requests had breaking changes, each per-request result carries its counts, and data-driven runs report breaking requests per row. Recent test runs keep the detection result with the run.
- **MCP — 13 tools:** `apidiya_check_breaking_changes` sends a saved request and returns compatible / breaking / non-breaking. If the request has no saved schema it says so and suggests saving a baseline first — it never invents one. Tool results never include secrets.
- **Honest limit:** detection is only as good as the saved baseline. One sample cannot prove a field is always present — "required" means required by the saved schema, not observed in every response. A thin or stale baseline says little, and a field the baseline never mentions cannot be reported as removed. Numeric bounds (minimum/maximum) and patterns are left to the JSON Schema assertion, which already reports them.

### AI mock responses from an OpenAPI schema (v0.3.1)

- **AI mock responses:** "Generate with AI" on any mock in the Mock server section — or the `ApiDiya: Generate mock response with AI` command from the Command Palette — asks your local Ollama server for a realistic response body for that endpoint and saves it as the mock's response. The schema comes from the endpoint's saved request: importing an OpenAPI 3 spec now captures the 2xx response's `application/json` schema onto each request (local `#/components/schemas/*` refs resolved inline), or you can paste a JSON Schema on the request by hand. The generated body is validated against the schema before it is saved — a body that does not fit is reported with its mismatches and never stored as a broken mock. No schema, an unparseable schema, or Ollama being down each get one clear message instead of generated garbage or an error popup storm. Fully local only: the only network call is to your configured Ollama URL, no cloud, no keys, and no auth token is ever put in a prompt.

### Data-driven runs, JSON Schema validation, cURL import (v0.3.0)

- **Data-driven collection runs:** paste CSV (first line = column names) or a JSON array of objects into the "Data-driven runs" section, pick a saved suite, and ApiDiya runs the suite once per row, substituting each row's values into `{{variables}}` in the URL, headers, query params and body. Row values win over the active environment's variables. Every row gets its own per-row pass/fail result (which requests passed/failed in that row) plus a totals line, and each row is recorded as its own test run. Rows are used only for the run and are never stored.
- **JSON Schema response validation:** paste a JSON Schema into the "JSON Schema" box under Assertions for any request and it is saved with the request. On every test run (single request or suite) the response body is checked against it as an extra assertion, and "Validate last response against schema" checks it on demand. Mismatches are reported plainly, e.g. `$.id: expected type integer, got string` or `missing required property 'email'`. The validator covers type, required, properties, items, enum, minimum/maximum, minLength/maxLength, pattern, minItems/maxItems and `additionalProperties: false`; `$ref` and `allOf`/`anyOf`/`oneOf` are reported as unsupported rather than silently half-checked, and a non-JSON body or a malformed schema gives a clear error instead of a pass.
- **Import from cURL:** paste a cURL command (multi-line pastes work) into the "Import from cURL" box and ApiDiya creates the request from it — the reverse of the code-snippet export. It understands `-X`/`--request`, `-H`/`--header` (including `--header=value`), `-d`/`--data`/`--data-raw` (which implies POST, as curl does), `--json`, `-A`/`--user-agent`, `-b`/`--cookie` and `--url`; `-u`/`--user` becomes Basic auth and the password goes to the OS keychain, never into the request. Unknown flags (`-k`, `-L`, `--compressed`, …) are skipped. Honest limit: `--data @file` is pasted literally, not read from disk.

### AI test generation + 12 MCP tools (v0.2.5)

- **AI test generation, local only:** "Generate tests with AI" in the sidebar asks your own Ollama server for assertions in ApiDiya's format, using the last response when there is one. Every suggestion is validated against the assertion schema before use — invalid ones are dropped and counted, and the report says how many were kept vs dropped. No cloud model, no API key: AI runs on your machine via Ollama, and nothing leaves the device.
- **Explain last failure:** asks Ollama for a plain-words explanation of the last failure; when Ollama is not available, a rule-based explanation is shown instead, clearly labelled as such.
- **Create a request from words:** type what you want ("GET the list of users") and AI proposes one request — shown for review with Use / Discard buttons. It is never sent until you press Use.
- **AI settings:** Ollama URL (default `http://localhost:11434`) and model (default `llama3.1:8b`) are settings (`apidiya.ai.ollamaUrl`, `apidiya.ai.model`), editable from the sidebar, with a "Test connection" button that reports whether Ollama answers and whether the model is pulled.
- **Ollama setup:** install Ollama, run `ollama pull llama3.1:8b` (or set another model), then start it with `ollama serve`. Honest limit: AI needs Ollama running locally with a model pulled — without that, the AI buttons report it clearly instead of failing silently.
- **MCP server now has 12 tools** (the spec's 10, plus the 2 earlier extras): list collections, list requests, send a saved request, send a one-off request, create a request, save (upsert) a request, get the last response, import OpenAPI 3, generate tests, run a test suite, explain a failure, generate Markdown docs for a collection. The AI tools use local Ollama when it answers and fall back to the rule-based versions (labelled) otherwise. Tool results never include secrets.

### Snippets, WebSocket + SSE, MCP server (v0.2.3)

- Code snippets: one click copies the current request as cURL, JavaScript fetch, or Python (requests). Snippets are generated as text only and include your auth token if one is set — treat a pasted snippet like a password.
- WebSocket testing: connect to a ws:// or wss:// URL in the sidebar, send messages, and watch replies in the log. SSE testing: start a stream from an http(s) URL and watch events arrive (streamed through the extension host, so the sidebar's content policy stays tight).
- MCP server: a local Streamable HTTP server on 127.0.0.1 (default port 3102, started from the sidebar) exposing four tools at the time — list collections, list requests, send a saved request, send a one-off request (now 12 tools in v0.2.5, see above). Point an MCP host at `http://localhost:3102/mcp`; tool results never include secrets. Installing ApiDiya does not auto-connect it to any other extension: the host's MCP config must point at this URL, and the server must be running in the editor.

### Live download count in the sidebar (v0.2.2)

- ApiDiya shows its Open VSX download count (labelled 'downloads on Antigravity') at the top of the sidebar, fetched from the registry when the sidebar opens. Note: Antigravity's own Installation panel has no Downloads row and cannot be changed by an extension — the count lives in the sidebar instead.

### Assertions, suites, import/export, mock server (v0.2.0)

- Assertions: status, response time, JSON value, header and body checks — evaluated as data, never as a script.
- Test suites: tick requests, save a suite, run it, and keep the last 20 test runs.
- Generate assertions from the last response (status + top-level JSON fields).
- Import collections from ApiDiya JSON, Postman v2.1 JSON, or OpenAPI 3 JSON; export any collection as ApiDiya JSON.
- Local mock server: add method + path + status + body mocks and serve them on http://localhost:3101 (or your chosen port).
- AI-model generation arrived in v0.2.5 (above) — local Ollama only. The MCP server in v0.2.3 is the local HTTP server described above, not a stdio server — a separate stdio process could not read the editor's local state.

### Request builder, collections, history (v0.1.6)

- Logo: `media/icon.png` (1024x1024 PNG, amber curly braces {} with a white lightning bolt on deep charcoal) is now the extension icon shown in the store and editor. The previous teal plug logo is kept as `media/icon-old-teal.png`.
- Sidebar webview with a dark developer UI.
- Send GET, POST, PUT, PATCH and DELETE requests (Node fetch, 30 second timeout).
- Request builder: URL, headers (one `Key: value` per line), query params (one `key=value` per line), auth (None / Bearer token / API key / Basic), and a JSON/raw body editor. Bodies are sent as data only — they are never executed as code.
- Response viewer: HTTP status, response time in ms, size in bytes, response headers, pretty-printed JSON, and Copy response body.
- Environment variable substitution, e.g. `{{baseUrl}}/users`. Seeded environments: Development (`http://localhost:3000`), Testing, Staging and Production. Edit an environment's variables in the sidebar; Testing/Staging/Production URLs are placeholders — replace them with your own servers.
- Collections and folders seeded from the spec: Authentication (Register, Login, Logout, Refresh Token, Get Current User, Reset Password, Verify Email), Users, Products, Orders, Payments, File Upload, plus an empty Custom collection. You can create, save, duplicate and delete requests and collections.
- Request history (method, URL, status, duration, time) with re-run. Authorization and API-key values are masked as `***` in history and are not stored there; bodies are not stored in history either. So re-running an authenticated request from history sends it without auth — re-enter the token in the builder first if it needs one.

### Skills and requirements

- Agent/developer skills: see `plugin/skills/` — request builder, collections, environments, and history are implemented; testing assertions and MCP integration are planned for v0.2 and are marked as planned in their skill files.
- Full requirements (editor, build tools, developer skills, publishing): see `REQUIREMENTS.md`.

### What v0.1.6 did not have

- No AI features and no MCP server — planned for v0.2.
- No mock server and no OpenAPI/Swagger import — planned for v0.3 (both arrived in v0.2.0, above).
- No script execution from imported collections, by design. There is no collection import in v0.1 at all.
- No team sharing, analytics, or test suites yet (suites arrived in v0.2.0, above).

## 🔒 Privacy — stored on your device only

- Collections, environments, test suites, test runs, mocks and history are stored in the editor's local storage on your device only. ApiDiya never calls setKeysForSync, so VS Code/Antigravity Settings Sync never uploads this data to a cloud.
- Saved auth tokens and API keys are stored in your operating system's keychain (VS Code SecretStorage), not in the extension's stored data and never in history (history shows only `***`).
- There is no account, no cloud database, no telemetry and no analytics. The only network traffic is the request you press Send/Run on, sent to the URL you typed, plus the local mock server on your own machine — and, when you use the AI buttons, calls to your own Ollama server on localhost (never a cloud model, no API key).
- Tip: put secrets in the Auth field, not in environment variables — environment variables are stored locally too, but as plain text in local editor storage, not in the keychain.

## 🔨 Build from source

```bash
npm install
npm run compile
npx vsce package
```

The packaged file is `apidiya-vscode-0.3.7.vsix / apidiya-antigravity-0.3.7.vsix`.

---

*ApiDiya — Developed by NitinKumar Hiremath.*
