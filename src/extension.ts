import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ApiCollection, ApiRequest, Assertion, BreakingChangeResult, DiffResult, Environment, HistoryEntry, HttpResult,
  LoadTestSample, MockEndpoint, Monitor, MultipartInputPart, RegressionTest, RequestTestResult, ResponseTimeEntry, SseParser, TestRun, TestSuite, analyseSecurityHeaders, buildFinalUrl,
  buildGraphqlBody, buildHeaders, buildMultipartBody, buildOAuth2AuthorizeUrl, buildRegressionEntry, checkBreakingChangesAgainstSchema,
  countSchemaProperties, createPkceVerifier, diffResponses, evaluateAssertions, evaluateJsonSchemaAssertion,
  countSlaViolations, evaluateRegressionSnapshot, exchangeOAuth2Code, evaluateSlaAssertion, exportCollectionOpenApi, exportEnvironments, exportTestReportHtml, exportTestReportMarkdown, extractJsonPathValue, formatLoadTestSummary, importEnvironments, slaViolationDetail,
  findBrokenMonitors, findMock, generateCollectionDocs, generateSmartAssertions, generateSnippet, graphqlErrorDetail,
  inferSchemaFromValue, isMonitorDue, isOAuth2TokenExpired, isValidVariableName, maskCapturedValue, newId, parseCurlCommand, parseDataRows,
  parseHarImport, parseHeaders, parseImportedCollections, parseIntrospectionTypes, parseOAuth2CallbackUrl, pkceChallenge, prettyPrint, redactHeaders,
  refreshOAuth2Token, sanitiseLoadTestOptions, sanitiseSlaMs, seedCollections, seedEnvironments, sendHttp, substituteVariables, summariseLoadTest, trimResponseTimesTotal,
  validateResponseAgainstSchema, appendMonitor, appendResponseTimeEntry,
  GRAPHQL_INTROSPECTION_QUERY, MONITOR_INTERVALS,
} from './api';
import {
  DEFAULT_MODEL, DEFAULT_OLLAMA_URL, OllamaSettings,
  buildExplainPrompt, buildRequestGenPrompt, buildTestGenPrompt, callOllama,
  checkOllama, explainFailureRuleBased, generateAiMockBody, generateTestData, parseGeneratedAssertions, parseGeneratedRequest,
} from './ai';
import { McpContext, handleMcpMessage } from './mcp';

interface State {
  collections: ApiCollection[];
  environments: Environment[];
  activeEnvId: string;
  history: HistoryEntry[];
  suites: TestSuite[];
  testRuns: TestRun[];
  mocks: MockEndpoint[];
  // v0.3.3: regression tests — snapshots of requests that failed once.
  regressionTests: RegressionTest[];
  // v0.3.4: captured variables — metadata only (name, source, masked
  // preview). The VALUES live in the OS keychain, never in this state.
  capturedVariables: CapturedVariableMeta[];
  // v0.3.4: response-time history per request id. Just {ms, status, at}
  // — no bodies, no headers. 20 entries per request, 500 total.
  responseTimes: Record<string, ResponseTimeEntry[]>;
  // v0.3.5: scheduled test runs (monitors). 10 at most; the host runs
  // due ones on a timer while the editor is open.
  monitors: Monitor[];
}

/** Metadata for one captured variable. The value itself is in the keychain; preview is first 4 chars + •••. */
export interface CapturedVariableMeta { name: string; source: string; at: string; preview: string; }

const MAX_HISTORY = 100;

/** Content-Type for a picked file, guessed from its extension. Unknown extensions are generic binary. */
function contentTypeForFile(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case '.json': return 'application/json';
    case '.png': return 'image/png';
    case '.jpg': case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.pdf': return 'application/pdf';
    case '.txt': return 'text/plain';
    case '.csv': return 'text/csv';
    case '.xml': return 'application/xml';
    case '.zip': return 'application/zip';
    default: return 'application/octet-stream';
  }
}

function randomNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) { out += chars.charAt(Math.floor(Math.random() * chars.length)); }
  return out;
}

class ApiStudioProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private mockServer: http.Server | undefined;
  private mockPort = 0;
  // v0.2.3: local MCP server (Streamable HTTP, localhost only) + SSE stream.
  private mcpServer: http.Server | undefined;
  private mcpPort = 0;
  private sseController: AbortController | undefined;
  // v0.2.5: last response per saved request id (in memory only), for the
  // MCP apidiya_get_response / apidiya_generate_tests / apidiya_explain_failure
  // tools. Bodies are stored as received; tool output truncates them.
  // v0.3.4: previousResult keeps the response before the last one, so the
  // sidebar can diff the last two responses. In-memory only, same cap.
  private lastResponses = new Map<string, { result?: HttpResult; error?: string; previousResult?: HttpResult }>();
  // v0.3.5: monitor timer (runs due monitors while the editor is open)
  // and the in-progress OAuth2 sign-in listener (one at a time).
  private monitorTimer: NodeJS.Timeout | undefined;
  private monitorRunning = false;
  private oauth2Listener: http.Server | undefined;
  // v0.3.7: one load test at a time — a second press while one runs is
  // refused with a plain message instead of doubling the traffic.
  private loadTestRunning = false;
  constructor(private readonly context: vscode.ExtensionContext, private state: State) {
    this.monitorTimer = setInterval(() => { void this.runDueMonitors(); }, 60_000);
  }

  public stopMonitors(): void {
    if (this.monitorTimer) { clearInterval(this.monitorTimer); this.monitorTimer = undefined; }
  }

  // v0.3.5: run every due monitor. A monitor whose suite was deleted is
  // flagged broken (and left alone) instead of failing silently. Runs
  // are recorded as test runs exactly like manual suite runs. Overlapping
  // timer ticks are skipped — one monitor sweep at a time.
  private async runDueMonitors(): Promise<void> {
    if (this.monitorRunning) { return; }
    this.monitorRunning = true;
    try {
      const now = Date.now();
      for (const monitor of this.state.monitors) {
        if (!monitor.enabled || !isMonitorDue(monitor, now)) { continue; }
        const suite = this.state.suites.find((s) => s.id === monitor.suiteId);
        if (!suite) {
          monitor.broken = true;
          await this.save();
          this.postState();
          continue;
        }
        monitor.broken = false;
        const summary = await this.runSuiteInternal(suite);
        monitor.lastRunAt = new Date().toISOString();
        monitor.lastStatus = summary.failed > 0 ? 'fail' : 'pass';
        await this.save();
        this.postState();
      }
    } finally { this.monitorRunning = false; }
  }

  // v0.3.5: OAuth2 keychain keys. The client secret, access token and
  // refresh token live here only — never in state, requests or history.
  private oauth2Key(id: string, part: string): string { return `apidiya.oauth2.${id}.${part}`; }

  private async saveOAuth2ClientSecret(id: string, value: string): Promise<void> {
    if (!value) { return; }
    try { await this.context.secrets.store(this.oauth2Key(id, 'clientSecret'), value); } catch { /* keychain unavailable */ }
  }

  /**
   * Resolve an OAuth2 request's access token from the keychain, refreshing
   * it first when it is expired and a refresh token exists. Returns a
   * Bearer copy of the request on success, or a plain "sign in again"
   * error — never a send without auth.
   */
  private async resolveOAuth2Token(requestId: string | undefined, expiresAt: number | undefined): Promise<{ token: string } | { error: string }> {
    if (!requestId) { return { error: 'Not signed in with OAuth2 yet — save the request, then press "Sign in with OAuth2".' }; }
    let access: string | undefined;
    try { access = await this.context.secrets.get(this.oauth2Key(requestId, 'access')); } catch { /* keychain unavailable */ }
    if (!access) { return { error: 'Not signed in with OAuth2 yet — press "Sign in with OAuth2" on this request first.' }; }
    if (!isOAuth2TokenExpired({ expiresAt: expiresAt ?? null })) { return { token: access }; }
    let refresh: string | undefined;
    try { refresh = await this.context.secrets.get(this.oauth2Key(requestId, 'refresh')); } catch { /* ignore */ }
    if (!refresh) { return { error: 'Your OAuth2 access token expired — sign in again.' }; }
    const saved = this.findRequest(requestId);
    if (!saved || !saved.oauth2TokenUrl || !saved.oauth2ClientId) {
      return { error: 'Your OAuth2 access token expired — sign in again.' };
    }
    let clientSecret: string | undefined;
    try { clientSecret = await this.context.secrets.get(this.oauth2Key(requestId, 'clientSecret')); } catch { /* no secret stored */ }
    const refreshed = await refreshOAuth2Token(saved.oauth2TokenUrl, { clientId: saved.oauth2ClientId, clientSecret, refreshToken: refresh });
    if (!refreshed.ok) { return { error: 'Your OAuth2 access token expired and could not be refreshed — sign in again.' }; }
    try {
      await this.context.secrets.store(this.oauth2Key(requestId, 'access'), refreshed.token.accessToken);
      if (refreshed.token.refreshToken) {
        await this.context.secrets.store(this.oauth2Key(requestId, 'refresh'), refreshed.token.refreshToken);
      }
    } catch { /* keychain unavailable: the new token cannot be kept */ }
    if (refreshed.token.expiresAt !== null) {
      saved.oauth2ExpiresAt = refreshed.token.expiresAt;
      await this.save();
    }
    return { token: refreshed.token.accessToken };
  }

  private async resolveOAuth2(request: ApiRequest): Promise<{ request: ApiRequest } | { error: string }> {
    const saved = request.id ? this.findRequest(request.id) : undefined;
    const resolved = await this.resolveOAuth2Token(request.id, saved?.oauth2ExpiresAt ?? request.oauth2ExpiresAt);
    if ('error' in resolved) { return resolved; }
    return { request: { ...request, authType: 'bearer', authValue: resolved.token } };
  }

  /**
   * Sign in with OAuth2 (authorization code + PKCE). Opens the provider's
   * authorization URL in the system browser, catches the redirect on a
   * localhost listener that lives only for this login, verifies the state,
   * exchanges the code for tokens and stores them in the keychain. The
   * listener is stopped right after — success, failure or timeout.
   */
  private async oauth2SignIn(req: ApiRequest): Promise<{ ok: true; expiresInMs: number | null } | { ok: false; error: string }> {
    const authorizationUrl = (req.oauth2AuthorizationUrl || '').trim();
    const tokenUrl = (req.oauth2TokenUrl || '').trim();
    const clientId = (req.oauth2ClientId || '').trim();
    if (!authorizationUrl || !tokenUrl || !clientId) {
      return { ok: false, error: 'Fill in the authorization URL, token URL and client ID first.' };
    }
    if (!req.id) { return { ok: false, error: 'Save the request first, then sign in.' }; }
    if (this.oauth2Listener) { return { ok: false, error: 'A sign-in is already in progress — finish it or wait for it to time out.' }; }
    const verifier = createPkceVerifier();
    const challenge = pkceChallenge(verifier);
    const state = randomNonce();
    const server = http.createServer();
    this.oauth2Listener = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        return { ok: false, error: 'Could not start the local sign-in listener.' };
      }
      const redirectUri = `http://127.0.0.1:${address.port}/callback`;
      const authorizeUrl = buildOAuth2AuthorizeUrl(authorizationUrl, clientId, redirectUri, req.oauth2Scopes || '', state, challenge);
      const code = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Sign-in timed out after 5 minutes — try again.'));
        }, 300_000);
        server.on('request', (reqMsg, res) => {
          const url = new URL(reqMsg.url || '/', redirectUri);
          if (url.pathname !== '/callback') { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
          clearTimeout(timer);
          try {
            const parsed = parseOAuth2CallbackUrl(url.toString(), state);
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<h1>Signed in — you can close this tab and go back to the editor.</h1>');
            resolve(parsed.code);
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end('<h1>Sign-in failed — you can close this tab.</h1>');
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });
      let clientSecret: string | undefined;
      try { clientSecret = await this.context.secrets.get(this.oauth2Key(req.id, 'clientSecret')); } catch { /* no secret stored */ }
      const exchanged = await exchangeOAuth2Code(tokenUrl, { clientId, clientSecret, code, redirectUri, codeVerifier: verifier });
      if (!exchanged.ok) { return { ok: false, error: exchanged.error }; }
      try {
        await this.context.secrets.store(this.oauth2Key(req.id, 'access'), exchanged.token.accessToken);
        if (exchanged.token.refreshToken) {
          await this.context.secrets.store(this.oauth2Key(req.id, 'refresh'), exchanged.token.refreshToken);
        }
      } catch { /* keychain unavailable: the tokens cannot be kept */ }
      const saved = this.findRequest(req.id);
      if (saved && exchanged.token.expiresAt !== null) {
        saved.oauth2ExpiresAt = exchanged.token.expiresAt;
        await this.save();
        this.postState();
      }
      return { ok: true, expiresInMs: exchanged.token.expiresAt !== null ? exchanged.token.expiresAt - Date.now() : null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      try { server.close(); } catch { /* ignore */ }
      if (this.oauth2Listener === server) { this.oauth2Listener = undefined; }
    }
  }

  // v0.3.5: build a multipart/form-data body from the request's parts.
  // Text values substitute {{variables}} like everything else; file
  // bytes are read here, from paths the user picked in the file dialog.
  // A missing file or an unreadable one is a plain error, not a send.
  private async buildMultipartBodyFor(req: ApiRequest): Promise<{ body: Buffer; contentType: string } | { error: string }> {
    const parts: MultipartInputPart[] = [];
    for (const part of req.multipartParts || []) {
      if (!part.name.trim()) { continue; }
      if (part.kind === 'file') {
        if (!part.filePath) {
          return { error: `File part "${part.name}" has no file chosen — pick one with the file dialog.` };
        }
        let content: Buffer;
        try { content = fs.readFileSync(part.filePath); } catch {
          return { error: `Could not read the file for part "${part.name}" — pick it again with the file dialog.` };
        }
        const fileName = part.fileName || path.basename(part.filePath);
        parts.push({ name: part.name, fileName, contentType: contentTypeForFile(fileName), content });
      } else {
        parts.push({ name: part.name, value: part.value || '' });
      }
    }
    return buildMultipartBody(parts);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
    const nonce = randomNonce();
    const htmlPath = path.join(this.context.extensionPath, 'media', 'webview.html');
    view.webview.html = fs.readFileSync(htmlPath, 'utf8').replace(/__NONCE__/g, nonce);
    view.webview.onDidReceiveMessage((msg) => { void this.handleMessage(msg); });
    void this.fetchDownloadCount();
    // v0.3.5: a monitor that came due while the editor was closed runs
    // within a minute of the sidebar opening (the timer checks every minute after that).
    void this.runDueMonitors();
  }

  // Live download count for the sidebar, shown inside Antigravity/VS Code.
  // The editor's own Installation panel has no Downloads row and cannot be
  // changed by an extension, so the count lives here instead. It is read
  // from the Open VSX registry for this build's own publisher/name (so the
  // apidiya build shows the live apidiya listing count), and only this one
  // registry call is made — nothing else about the user is sent anywhere.
  private async fetchDownloadCount(): Promise<void> {
    const pkg = this.context.extension.packageJSON as { publisher?: string; name?: string };
    if (!pkg.publisher || !pkg.name) { return; }
    try {
      const res = await fetch(`https://open-vsx.org/api/${pkg.publisher}/${pkg.name}`, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) { return; }
      const data = await res.json() as { downloadCount?: number };
      if (typeof data.downloadCount === 'number') {
        this.view?.webview.postMessage({ type: 'downloadCount', count: data.downloadCount });
      }
    } catch { /* offline or registry unreachable: sidebar keeps its fallback text */ }
  }

  private async save(): Promise<void> {
    await this.context.globalState.update('apiStudio.state', this.state);
  }

  private postState(): void {
    this.view?.webview.postMessage({ type: 'state', state: this.state });
  }

  private envVars(): Record<string, string> {
    const env = this.state.environments.find((e) => e.id === this.state.activeEnvId);
    return env ? env.variables : {};
  }

  // v0.3.4: captured values live in the OS keychain (never in state),
  // keyed apidiya.captured.<name>. The sidebar shows only the masked
  // preview from the metadata. A captured value wins over an environment
  // value with the same name; a data-driven row value wins over both.
  private capturedKey(name: string): string { return `apidiya.captured.${name}`; }

  private async capturedVarValues(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const meta of this.state.capturedVariables) {
      try {
        const value = await this.context.secrets.get(this.capturedKey(meta.name));
        if (value !== undefined) { out[meta.name] = value; }
      } catch { /* keychain unavailable: that variable stays unset */ }
    }
    return out;
  }

  private async varsFor(extraVars: Record<string, string> = {}): Promise<Record<string, string>> {
    return { ...this.envVars(), ...(await this.capturedVarValues()), ...extraVars };
  }

  /** Store one captured value: secret in the keychain, metadata (with masked preview) in state. */
  private async storeCapturedValue(name: string, value: string, source: string): Promise<void> {
    try { await this.context.secrets.store(this.capturedKey(name), value); } catch { return; }
    const meta: CapturedVariableMeta = {
      name, source, at: new Date().toISOString(), preview: maskCapturedValue(value),
    };
    const existing = this.state.capturedVariables.find((v) => v.name === name);
    if (existing) { Object.assign(existing, meta); } else { this.state.capturedVariables.unshift(meta); }
    this.state.capturedVariables = this.state.capturedVariables.slice(0, 50);
    await this.save();
  }

  // v0.3.4: run a request's auto-capture rule after a send. A missing
  // path or an unreadable keychain is silent — a capture is a bonus, not
  // a failure of the send itself.
  private async applyAutoCapture(req: ApiRequest, result: HttpResult): Promise<void> {
    const rule = req.captureRule;
    if (!rule || !rule.variable || !rule.jsonPath) { return; }
    if (!isValidVariableName(rule.variable)) { return; }
    const extracted = extractJsonPathValue(result.bodyText, rule.jsonPath);
    if (!extracted.found || extracted.text === undefined) { return; }
    await this.storeCapturedValue(rule.variable, extracted.text, `${req.name || 'request'} (${rule.jsonPath})`);
  }

  // v0.3.4: response-time history. One entry per successful HTTP send
  // (any status — a 500 still took time). 20 per request, 500 total,
  // oldest entries dropped first.
  private recordResponseTime(requestId: string | undefined, result: HttpResult): void {
    if (!requestId) { return; }
    this.state.responseTimes[requestId] = appendResponseTimeEntry(
      this.state.responseTimes[requestId] || [],
      { ms: result.timeMs, status: result.status, at: new Date().toISOString() },
    );
    trimResponseTimesTotal(this.state.responseTimes);
  }

  // v0.2.5: local AI settings (Ollama). Read from workspace configuration;
  // the sidebar edits them. Defaults: localhost Ollama, llama3.1:8b.
  private aiSettings(): OllamaSettings {
    const cfg = vscode.workspace.getConfiguration('apidiya.ai');
    return {
      url: String(cfg.get('ollamaUrl') || DEFAULT_OLLAMA_URL),
      model: String(cfg.get('model') || DEFAULT_MODEL),
    };
  }

  private recordLastResponse(id: string | undefined, entry: { result?: HttpResult; error?: string }): void {
    if (!id) { return; }
    if (this.lastResponses.size >= 200) {
      const first = this.lastResponses.keys().next().value;
      if (first) { this.lastResponses.delete(first); }
    }
    // v0.3.4: the response being replaced becomes the previous one, so
    // the sidebar can diff the last two responses.
    const prev = this.lastResponses.get(id);
    this.lastResponses.set(id, { ...entry, previousResult: prev?.result });
  }

  // v0.3.2: breaking-change detection. Only runs when the request has a
  // saved JSON Schema; otherwise returns null and the sidebar shows
  // nothing — no noise, no false alarm.
  private breakingCheckFor(req: ApiRequest, result: HttpResult): BreakingChangeResult | null {
    return checkBreakingChangesAgainstSchema(result.bodyText, req.jsonSchema);
  }

  private static validMethod(m: string): ApiRequest['method'] {
    const upper = m.toUpperCase();
    return (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).includes(upper as ApiRequest['method'])
      ? (upper as ApiRequest['method']) : 'GET';
  }

  private findCollection(idOrName: string): ApiCollection | undefined {
    return this.state.collections.find((c) => c.id === idOrName)
      || this.state.collections.find((c) => c.name.toLowerCase() === idOrName.toLowerCase());
  }

  // --- Local-only storage -----------------------------------------------
  // Everything ApiDiya stores lives on this device only:
  //  - collections, environments, suites, test runs, mocks, history:
  //    VS Code/Antigravity local globalState. We never call
  //    no sync keys are ever marked, so Settings Sync never uploads it to a cloud.
  //  - saved auth tokens/keys: the operating system's keychain via
  //    vscode SecretStorage (also on-device, encrypted by the OS), never
  //    in globalState and never in history.
  // There is no account, no cloud database, no telemetry and no analytics.
  // The only network traffic is the request you press Send/Run on, sent
  // to the URL you typed, the local mock server on your own machine, the
  // one Open VSX registry call for the sidebar download count, and (v0.2.5)
  // AI calls to the user's own Ollama server on localhost — never a cloud
  // model, and no API key anywhere.
  private secretKey(id: string): string { return `apidiya.auth.${id}`; }

  private async authFor(request: ApiRequest): Promise<ApiRequest> {
    if (request.authValue) { return request; }
    if (!request.id) { return request; }
    try {
      const secret = await this.context.secrets.get(this.secretKey(request.id));
      return secret ? { ...request, authValue: secret } : request;
    } catch { return request; }
  }

  private async saveAuthSecret(id: string, value: string): Promise<void> {
    // A blank auth field in the builder (the UI blanks it on load) must
    // NOT wipe a previously saved secret: only a non-blank value replaces it.
    if (!value) { return; }
    try { await this.context.secrets.store(this.secretKey(id), value); } catch { /* keychain unavailable: send still works from the builder value */ }
  }

  private async recordAndSend(request: ApiRequest, storeAsId?: string): Promise<void> {
    const vars = await this.varsFor();
    let substituted: ApiRequest = {
      ...request,
      url: substituteVariables(request.url, vars),
      headersText: substituteVariables(request.headersText, vars),
      queryText: substituteVariables(request.queryText, vars),
      body: substituteVariables(request.body, vars),
      graphqlQuery: request.graphqlQuery ? substituteVariables(request.graphqlQuery, vars) : undefined,
      graphqlVariables: request.graphqlVariables ? substituteVariables(request.graphqlVariables, vars) : undefined,
      multipartParts: request.multipartParts?.map((p) => ({
        ...p,
        name: substituteVariables(p.name, vars),
        value: p.value !== undefined ? substituteVariables(p.value, vars) : undefined,
      })),
    };
    // v0.3.4: a GraphQL request always POSTs {"query","variables"} as JSON.
    let method = substituted.method;
    let body: string | Buffer | undefined = substituted.body;
    if (substituted.kind === 'graphql') {
      method = 'POST';
      try { body = buildGraphqlBody(substituted.graphqlQuery || '', substituted.graphqlVariables); }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.view?.webview.postMessage({ type: 'response', error: message });
        return;
      }
      if (!parseHeaders(substituted.headersText).some((h) => h.key.toLowerCase() === 'content-type')) {
        substituted.headersText = substituted.headersText
          ? `${substituted.headersText}\nContent-Type: application/json`
          : 'Content-Type: application/json';
      }
    }
    // v0.3.5: OAuth2 — resolve the access token (refreshing first when
    // expired) and send it as a Bearer token. A failure to resolve is a
    // plain message, not a send without auth.
    if (substituted.authType === 'oauth2') {
      const resolved = await this.resolveOAuth2(substituted);
      if ('error' in resolved) {
        this.view?.webview.postMessage({ type: 'response', error: resolved.error });
        return;
      }
      substituted = resolved.request;
    }
    // v0.3.5: multipart — build the real form-data body from the parts.
    // GraphQL requests keep their JSON body; multipart applies to REST.
    if (substituted.kind !== 'graphql' && substituted.bodyMode === 'multipart') {
      const built = await this.buildMultipartBodyFor(substituted);
      if ('error' in built) {
        this.view?.webview.postMessage({ type: 'response', error: built.error });
        return;
      }
      body = built.body;
      if (!parseHeaders(substituted.headersText).some((h) => h.key.toLowerCase() === 'content-type')) {
        substituted.headersText = substituted.headersText
          ? `${substituted.headersText}\nContent-Type: ${built.contentType}`
          : `Content-Type: ${built.contentType}`;
      }
    }
    const finalUrl = buildFinalUrl(substituted.url, vars, substituted.queryText);
    const headers = buildHeaders(substituted);
    const started = Date.now();
    try {
      const result = await sendHttp(method, finalUrl, headers, body);
      this.recordLastResponse(storeAsId, { result });
      this.recordResponseTime(storeAsId, result);
      const saved = storeAsId ? this.findRequest(storeAsId) : undefined;
      // v0.3.4: the auto-capture rule on the saved request wins; the
      // builder's rule (possibly not yet saved) is the fallback.
      await this.applyAutoCapture(saved || substituted, result);
      this.state.history.push({
        id: newId('hist'), method, url: finalUrl, status: result.status,
        durationMs: Date.now() - started, executedAt: new Date().toISOString(),
        headers: redactHeaders(headers),
      });
      this.trimHistory();
      await this.save();
      // v0.3.2: breaking-change detection on the saved request's schema.
      const breaking = saved ? this.breakingCheckFor(saved, result) : null;
      this.view?.webview.postMessage({ type: 'response', result, prettyBody: prettyPrint(result.bodyText), breaking });
      this.postState();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.recordLastResponse(storeAsId, { error: message });
      this.state.history.push({
        id: newId('hist'), method, url: finalUrl, status: null,
        durationMs: Date.now() - started, executedAt: new Date().toISOString(),
        error: message, headers: redactHeaders(headers),
      });
      this.trimHistory();
      await this.save();
      this.view?.webview.postMessage({ type: 'response', error: message });
      this.postState();
    }
  }

  // v0.3.7: opts.record === false is the load-test path — the send is
  // identical (auth, variables incl. dynamic ones, GraphQL, OAuth2,
  // multipart) but nothing is recorded: no last-response overwrite, no
  // response-time history pollution, no auto-capture, 200 times over.
  private async executeRequest(
    request: ApiRequest, extraVars: Record<string, string> = {}, opts: { record?: boolean } = {},
  ): Promise<{ result: HttpResult } | { error: string }> {
    const withAuth = await this.authFor(request);
    // v0.3.0: data-driven rows substitute {{variables}} into the URL,
    // headers, query params and body, on top of the active environment.
    // v0.3.4: captured variables sit between the environment and the row
    // values — captured wins over the environment, the row wins over both.
    const vars = await this.varsFor(extraVars);
    let substituted: ApiRequest = {
      ...withAuth,
      url: substituteVariables(withAuth.url, vars),
      headersText: substituteVariables(withAuth.headersText, vars),
      queryText: substituteVariables(withAuth.queryText, vars),
      body: substituteVariables(withAuth.body, vars),
      graphqlQuery: withAuth.graphqlQuery ? substituteVariables(withAuth.graphqlQuery, vars) : undefined,
      graphqlVariables: withAuth.graphqlVariables ? substituteVariables(withAuth.graphqlVariables, vars) : undefined,
      multipartParts: withAuth.multipartParts?.map((p) => ({
        ...p,
        name: substituteVariables(p.name, vars),
        value: p.value !== undefined ? substituteVariables(p.value, vars) : undefined,
      })),
    };
    // v0.3.4: a GraphQL request always POSTs {"query","variables"} as JSON.
    let method = substituted.method;
    let body: string | Buffer | undefined = substituted.body;
    if (substituted.kind === 'graphql') {
      method = 'POST';
      try { body = buildGraphqlBody(substituted.graphqlQuery || '', substituted.graphqlVariables); }
      catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }
      if (!parseHeaders(substituted.headersText).some((h) => h.key.toLowerCase() === 'content-type')) {
        substituted.headersText = substituted.headersText
          ? `${substituted.headersText}\nContent-Type: application/json`
          : 'Content-Type: application/json';
      }
    }
    // v0.3.5: OAuth2 — resolve the access token (refreshing first when
    // expired) and send it as a Bearer token.
    if (substituted.authType === 'oauth2') {
      const resolved = await this.resolveOAuth2(substituted);
      if ('error' in resolved) { return { error: resolved.error }; }
      substituted = resolved.request;
    }
    // v0.3.5: multipart — build the real form-data body from the parts.
    if (substituted.kind !== 'graphql' && substituted.bodyMode === 'multipart') {
      const built = await this.buildMultipartBodyFor(substituted);
      if ('error' in built) { return { error: built.error }; }
      body = built.body;
      if (!parseHeaders(substituted.headersText).some((h) => h.key.toLowerCase() === 'content-type')) {
        substituted.headersText = substituted.headersText
          ? `${substituted.headersText}\nContent-Type: ${built.contentType}`
          : `Content-Type: ${built.contentType}`;
      }
    }
    const finalUrl = buildFinalUrl(substituted.url, vars, substituted.queryText);
    const headers = buildHeaders(substituted);
    try {
      const result = await sendHttp(method, finalUrl, headers, body);
      if (opts.record !== false) {
        this.recordLastResponse(request.id, { result });
        this.recordResponseTime(request.id, result);
        await this.applyAutoCapture(request, result);
      }
      return { result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.record !== false) { this.recordLastResponse(request.id, { error: message }); }
      return { error: message };
    }
  }

  // v0.3.7: load test — send one request count times with a worker pool
  // of `concurrency` senders. Count and concurrency are hard-capped by
  // sanitiseLoadTestOptions (200 / 20) and the caller reports any cap.
  // Each send goes through executeRequest, so auth, environments,
  // captured variables and dynamic variables behave exactly as a manual
  // Send — a fresh {{$guid}} per request included. Samples are only
  // {status, timeMs}; bodies are discarded, nothing is stored.
  private async runLoadTestInternal(
    request: ApiRequest, count: number, concurrency: number,
    onProgress?: (done: number, total: number) => void,
  ): Promise<LoadTestSample[]> {
    const samples: LoadTestSample[] = [];
    let next = 0;
    let done = 0;
    const worker = async (): Promise<void> => {
      while (next < count) {
        next += 1;
        const started = Date.now();
        const outcome = await this.executeRequest(request, {}, { record: false });
        if ('error' in outcome) {
          samples.push({ status: null, timeMs: Date.now() - started, error: outcome.error });
        } else {
          samples.push({ status: outcome.result.status, timeMs: outcome.result.timeMs });
        }
        done += 1;
        if (onProgress) { onProgress(done, count); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => worker()));
    return samples;
  }

  // Run one suite and record the run (last 20 kept). Shared by the sidebar
  // handler and the MCP apidiya_run_tests tool. v0.3.0: extraVars lets a
  // data-driven run substitute one row's values per run; runLabel names
  // the recorded run (e.g. "Smoke — row 2"). A request's attached JSON
  // Schema, when set, is checked as an extra assertion on every run.
  // v0.3.2: the same schema also drives breaking-change detection, stored
  // on each per-request result and counted in the returned summary.
  private async runSuiteInternal(suite: TestSuite, extraVars: Record<string, string> = {}, runLabel?: string): Promise<{ suiteName: string; passed: number; failed: number; breakingRequests: number; slaViolations: number; results: RequestTestResult[] }> {
    const results: RequestTestResult[] = [];
    for (const reqId of suite.requestIds) {
      const req = this.findRequest(reqId);
      if (!req) { continue; }
      const outcome = await this.executeRequest(req, extraVars);
      if ('error' in outcome) {
        // Errored request: existing failure handling only — no SLA
        // violation is counted for a request that never completed.
        results.push({ requestId: req.id, requestName: req.name, status: null, error: outcome.error, passed: 0, failed: 0, details: [], method: req.method, url: req.url });
      } else {
        const details = evaluateAssertions(outcome.result, req.assertions || []);
        const schemaDetail = evaluateJsonSchemaAssertion(outcome.result, req.jsonSchema);
        if (schemaDetail) { details.push(schemaDetail); }
        // v0.3.6: suite SLA (suite limit wins; a per-request limit is
        // the fallback). Over the limit = one failed result; exactly
        // equal passes. One detail at most — never double-counted.
        const slaLimit = sanitiseSlaMs(suite.slaMs) ?? sanitiseSlaMs(req.slaMs);
        const slaDetail = slaViolationDetail(outcome.result.timeMs, slaLimit);
        if (slaDetail) { details.push(slaDetail); }
        // v0.3.4: a GraphQL "errors" array fails the result even on HTTP 200.
        const gqlDetail = req.kind === 'graphql' ? graphqlErrorDetail(outcome.result) : null;
        if (gqlDetail) { details.push(gqlDetail); }
        const breaking = this.breakingCheckFor(req, outcome.result);
        results.push({
          requestId: req.id, requestName: req.name, status: outcome.result.status,
          passed: details.filter((d) => d.passed).length, failed: details.filter((d) => !d.passed).length, details,
          breakingChanges: breaking ?? undefined,
          timeMs: outcome.result.timeMs,
          slaMs: sanitiseSlaMs(suite.slaMs) ?? sanitiseSlaMs(req.slaMs),
          slaViolation: slaDetail !== null,
          method: req.method, url: req.url,
        });
      }
    }
    const passed = results.reduce((n, r) => n + r.passed, 0);
    const failed = results.reduce((n, r) => n + r.failed, 0);
    const breakingRequests = results.filter((r) => r.breakingChanges && !r.breakingChanges.compatible).length;
    const slaViolations = countSlaViolations(results);
    this.state.testRuns.unshift({
      id: newId('run'), suiteName: runLabel || suite.name, executedAt: new Date().toISOString(), passed, failed, results,
      slaMs: sanitiseSlaMs(suite.slaMs), slaViolations,
    });
    this.state.testRuns = this.state.testRuns.slice(0, 20);
    await this.save();
    this.postState();
    return { suiteName: runLabel || suite.name, passed, failed, breakingRequests, slaViolations, results };
  }

  private findRequest(id: string): ApiRequest | undefined {
    for (const col of this.state.collections) {
      const found = col.requests.find((r) => r.id === id);
      if (found) { return found; }
    }
    return undefined;
  }

  // v0.3.3: shared failure explanation for the sidebar button and the
  // per-failure "Explain this failure" actions. AI (local Ollama) when it
  // answers, otherwise the labelled rule-based explanation.
  private async explainFor(request: ApiRequest, result: HttpResult | null, error?: string): Promise<{ source: 'ai' | 'rule-based'; text: string }> {
    const ai = await callOllama(this.aiSettings(), buildExplainPrompt(request, result, error));
    if (ai.ok && ai.text.trim()) { return { source: 'ai', text: ai.text.trim() }; }
    return { source: 'rule-based', text: explainFailureRuleBased(request, result, error) };
  }

  // v0.3.3: run one regression-test snapshot. The snapshot is re-sent as
  // stored — never the live edited request — and the keychain secret for
  // the original request id is re-read when the snapshot's auth needs it.
  // The run result is returned, not stored as a test run: a regression
  // re-check is not a suite run.
  private async runRegressionTestInternal(entry: RegressionTest): Promise<{ fixed: boolean; passed: number; failed: number; error?: string; details: { passed: boolean; message: string }[] }> {
    const snapshot: ApiRequest = {
      id: newId('reg'), name: entry.requestName, method: entry.method, url: entry.url,
      headersText: entry.headersText, queryText: entry.queryText,
      authType: entry.authType, authValue: '', authKeyName: entry.authKeyName,
      body: entry.body, collectionId: '',
      assertions: entry.assertions.map((a) => ({ ...a })), jsonSchema: entry.jsonSchema,
      // v0.3.4: a GraphQL regression test re-sends the same GraphQL body.
      kind: entry.kind, graphqlQuery: entry.graphqlQuery, graphqlVariables: entry.graphqlVariables,
      // v0.3.5: a multipart regression test re-sends the same parts.
      bodyMode: entry.bodyMode,
      multipartParts: entry.multipartParts ? entry.multipartParts.map((p) => ({ ...p })) : undefined,
    };
    // v0.3.5: an OAuth2 regression test re-resolves its tokens by the
    // original request id (refreshing first when expired). The tokens
    // belong to the original login, so the snapshot becomes a Bearer
    // request carrying the resolved token.
    if (entry.authType === 'oauth2' && entry.originalRequestId) {
      const resolved = await this.resolveOAuth2Token(entry.originalRequestId, entry.oauth2ExpiresAt);
      if ('error' in resolved) {
        return { fixed: false, passed: 0, failed: 0, error: resolved.error, details: [] };
      }
      snapshot.authType = 'bearer';
      snapshot.authValue = resolved.token;
    } else if (entry.authType !== 'none' && entry.originalRequestId) {
      try {
        const secret = await this.context.secrets.get(this.secretKey(entry.originalRequestId));
        if (secret) { snapshot.authValue = secret; }
      } catch { /* keychain unavailable: run goes without auth */ }
    }
    const outcome = await this.executeRequest(snapshot);
    if ('error' in outcome) {
      return { fixed: false, passed: 0, failed: 0, error: outcome.error, details: [] };
    }
    const evaluated = evaluateRegressionSnapshot(entry, outcome.result);
    // v0.3.4: a GraphQL "errors" array fails the re-check even on HTTP 200.
    const details = [...evaluated.details];
    const gqlDetail = entry.kind === 'graphql' ? graphqlErrorDetail(outcome.result) : null;
    if (gqlDetail) { details.push(gqlDetail); }
    const passed = details.filter((d) => d.passed).length;
    return {
      fixed: evaluated.fixed && !gqlDetail, passed, failed: details.length - passed,
      details: details.map((d) => ({ passed: d.passed, message: d.message })),
    };
  }

  // --- v0.3.1: AI mock responses ----------------------------------------
  // A mock is tied to an endpoint by method + path. Its schema comes from
  // the saved request for that endpoint (jsonSchema, set by an OpenAPI
  // import or pasted by hand); an explicit request id wins when given.
  // The generated body is validated against the schema before it is
  // saved, so a broken mock is never stored. One clear message reports
  // the outcome — no error popup storm.
  private static normalisePath(raw: string): string {
    let s = raw.split('?')[0];
    s = s.replace(/^\{\{[^}]+\}\}/, ''); // strip a {{baseUrl}} prefix
    s = s.replace(/^https?:\/\/[^/]+/i, ''); // strip an origin
    if (s.length > 1 && s.endsWith('/')) { s = s.slice(0, -1); }
    return s || '/';
  }

  private findRequestForMock(mock: MockEndpoint): ApiRequest | undefined {
    const path = ApiStudioProvider.normalisePath(mock.path);
    const matches = this.state.collections.flatMap((c) => c.requests)
      .filter((r) => r.method === mock.method && ApiStudioProvider.normalisePath(r.url) === path);
    return matches.find((r) => r.jsonSchema && r.jsonSchema.trim()) || matches[0];
  }

  /** Generate + validate an AI mock body and save it on the mock. Only saves when the body is valid. */
  public async generateAiMockBodyFor(mock: MockEndpoint, requestId?: string): Promise<{ ok: boolean; body?: string; error?: string }> {
    const request = (requestId ? this.findRequest(requestId) : undefined)
      || this.findRequestForMock(mock);
    if (!request) {
      return { ok: false, error: `No saved request matches ${mock.method} ${mock.path}. Save a request for this endpoint (or import its OpenAPI spec) first, so the mock has a schema to generate against.` };
    }
    const result = await generateAiMockBody(this.aiSettings(), request, request.jsonSchema);
    if (!result.ok) { return { ok: false, error: result.error }; }
    mock.body = result.body;
    await this.save();
    this.postState();
    return { ok: true, body: result.body };
  }

  public stopMockServer(): void {
    if (this.mockServer) { this.mockServer.close(); this.mockServer = undefined; this.mockPort = 0; }
  }

  public stopMcpServer(): void {
    if (this.mcpServer) { this.mcpServer.close(); this.mcpServer = undefined; this.mcpPort = 0; }
  }

  public stopSse(): void {
    if (this.sseController) { this.sseController.abort(); this.sseController = undefined; }
  }

  private postMcpStatus(error?: string): void {
    this.view?.webview.postMessage({
      type: 'mcpStatus', running: !!this.mcpServer, port: this.mcpPort, error,
      config: this.mcpServer
        ? JSON.stringify({ mcpServers: { apidiya: { url: `http://localhost:${this.mcpPort}/mcp` } } }, null, 2)
        : '',
    });
  }

  // MCP context: live local state only. Tool results never include secrets:
  // list tools return ids/names/methods/URLs, and send uses the keychain
  // token exactly as a manual Send would — the tool output is status + body.
  // v0.2.5: all 12 tools (the spec's 10 + the 2 earlier extras), plus the
  // v0.3.2 breaking-change check (13), the v0.3.3 report + OpenAPI
  // exports (15), the v0.3.4 GraphQL send (16), the v0.3.5 test-data
  // generator (17), the v0.3.6 HTML report export (18) and the v0.3.7
  // load test (19). The AI tools
  // call the same local Ollama helpers as
  // the sidebar; when Ollama is down they fall back to the rule-based
  // versions and say so.
  private mcpContext(): McpContext {
    return {
      version: '0.3.7',
      listCollections: () => this.state.collections.map((c) => ({
        id: c.id, name: c.name,
        requests: c.requests.map((r) => ({ id: r.id, name: r.name, method: r.method, url: r.url })),
      })),
      sendRequest: async (requestId: string) => {
        const req = this.findRequest(requestId);
        if (!req) { return { error: 'No saved request with that id' }; }
        const outcome = await this.executeRequest(req);
        return 'error' in outcome
          ? { error: outcome.error }
          : { status: outcome.result.status, statusText: outcome.result.statusText, bodyText: outcome.result.bodyText };
      },
      sendCustom: async (method: string, url: string, headersText: string, body: string) => {
        const m = ApiStudioProvider.validMethod(method);
        const request: ApiRequest = {
          id: newId('tmp'), name: '', method: m, url, headersText, queryText: '',
          authType: 'none', authValue: '', authKeyName: 'X-API-Key', body, collectionId: '',
        };
        const finalUrl = buildFinalUrl(url, this.envVars(), '');
        const headers = buildHeaders(request);
        try {
          const result = await sendHttp(m, finalUrl, headers, body);
          return { status: result.status, statusText: result.statusText, bodyText: result.bodyText };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },
      // v0.3.4: send a one-off GraphQL query. The query and variables
      // substitute environment + captured variables, exactly like a
      // sidebar send; the body is {"query","variables"} as JSON. Tool
      // output is status + body, never a secret.
      sendGraphql: async (url, query, variablesText) => {
        if (!url.trim()) { return { error: 'url is required' }; }
        if (!query.trim()) { return { error: 'query is required' }; }
        const vars = await this.varsFor();
        let body: string;
        try {
          body = buildGraphqlBody(
            substituteVariables(query, vars),
            variablesText ? substituteVariables(variablesText, vars) : undefined,
          );
        } catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }
        const finalUrl = buildFinalUrl(substituteVariables(url, vars), vars, '');
        try {
          const result = await sendHttp('POST', finalUrl, [{ key: 'Content-Type', value: 'application/json' }], body);
          return { status: result.status, statusText: result.statusText, bodyText: result.bodyText };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },
      createRequest: async (collectionId, name, method, url, headersText, body) => {
        const col = this.findCollection(collectionId);
        if (!col) { return { error: 'Unknown collection — pass a collection id or name' }; }
        if (!url.trim()) { return { error: 'url is required' }; }
        const req: ApiRequest = {
          id: newId('req'), name: name.trim() || 'Untitled Request',
          method: ApiStudioProvider.validMethod(method), url,
          headersText: headersText || '', queryText: '',
          authType: 'none', authValue: '', authKeyName: 'X-API-Key',
          body: body || '', collectionId: col.id,
        };
        col.requests.push(req);
        await this.save(); this.postState();
        return { id: req.id };
      },
      saveRequest: async (input) => {
        if (!input.url || !input.url.trim()) { return { error: 'url is required' }; }
        const method = ApiStudioProvider.validMethod(input.method || 'GET');
        const target = input.collectionId ? this.findCollection(input.collectionId) : undefined;
        if (input.collectionId && !target) { return { error: 'Unknown collection — pass a collection id or name' }; }
        if (input.id) {
          const existing = this.findRequest(input.id);
          if (existing) {
            existing.name = input.name ?? existing.name;
            existing.method = method;
            existing.url = input.url;
            existing.headersText = input.headersText ?? existing.headersText;
            existing.queryText = input.queryText ?? existing.queryText;
            existing.body = input.body ?? existing.body;
            if (input.authType && ['none', 'bearer', 'apiKey', 'basic', 'oauth2'].includes(input.authType)) {
              existing.authType = input.authType as ApiRequest['authType'];
            }
            if (input.authKeyName) { existing.authKeyName = input.authKeyName; }
            if (input.authValue) { await this.saveAuthSecret(existing.id, input.authValue); }
            if (target && target.id !== existing.collectionId) {
              for (const col of this.state.collections) {
                col.requests = col.requests.filter((r) => r.id !== existing.id);
              }
              existing.collectionId = target.id;
              target.requests.push(existing);
            }
            await this.save(); this.postState();
            return { id: existing.id };
          }
        }
        const col = target || this.state.collections[0];
        if (!col) { return { error: 'No collection exists yet' }; }
        const req: ApiRequest = {
          id: input.id || newId('req'), name: input.name || 'Untitled Request', method,
          url: input.url, headersText: input.headersText || '', queryText: input.queryText || '',
          authType: (['none', 'bearer', 'apiKey', 'basic', 'oauth2'].includes(input.authType || '') ? input.authType : 'none') as ApiRequest['authType'],
          authValue: '', authKeyName: input.authKeyName || 'X-API-Key',
          body: input.body || '', collectionId: col.id,
        };
        if (input.authValue) { await this.saveAuthSecret(req.id, input.authValue); }
        col.requests.push(req);
        await this.save(); this.postState();
        return { id: req.id };
      },
      getLastResponse: (requestId) => {
        const last = this.lastResponses.get(requestId);
        if (!last) { return null; }
        return last.result
          ? { status: last.result.status, statusText: last.result.statusText, timeMs: last.result.timeMs, bodyText: last.result.bodyText }
          : { status: null, statusText: '', timeMs: 0, bodyText: '', error: last.error };
      },
      importOpenApi: async (text) => {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return { error: 'That text is not valid JSON. Paste a full OpenAPI 3 JSON document.' }; }
        if (!parsed || typeof parsed !== 'object' || typeof (parsed as Record<string, unknown>).openapi !== 'string') {
          return { error: 'That JSON is not an OpenAPI 3 document (no "openapi" field).' };
        }
        try {
          const imported = parseImportedCollections(text);
          this.state.collections.push(...imported);
          await this.save(); this.postState();
          return { added: imported.reduce((n, c) => n + c.requests.length, 0), collections: imported.map((c) => c.name) };
        } catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }
      },
      generateTests: async (requestId) => {
        const req = this.findRequest(requestId);
        if (!req) { return { error: 'No saved request with that id' }; }
        const last = this.lastResponses.get(requestId);
        const settings = this.aiSettings();
        const ai = await callOllama(settings, buildTestGenPrompt(req, last?.result));
        if (ai.ok) {
          const parsed = parseGeneratedAssertions(ai.text);
          if (parsed.assertions.length > 0) {
            req.assertions = parsed.assertions;
            await this.save(); this.postState();
            return { source: 'ai' as const, kept: parsed.kept, dropped: parsed.dropped, assertions: parsed.assertions };
          }
          // AI answered but produced nothing usable — fall through to rule-based.
        }
        if (last?.result) {
          const assertions = generateSmartAssertions(last.result);
          req.assertions = assertions;
          await this.save(); this.postState();
          return {
            source: 'rule-based' as const, kept: assertions.length, dropped: 0, assertions,
            note: ai.ok
              ? 'AI answered but produced no usable assertions, so smart rule-based assertions were used.'
              : `AI unavailable (${ai.error}), so smart rule-based assertions were used.`,
          };
        }
        return { error: 'No response yet for this request — send it first, or start Ollama for AI generation.' };
      },
      listSuites: () => this.state.suites.map((s) => ({ id: s.id, name: s.name, requestIds: s.requestIds.slice(), slaMs: s.slaMs })),
      runSuite: async (nameOrId) => {
        const suite = this.state.suites.find((s) => s.id === nameOrId)
          || this.state.suites.find((s) => s.name.toLowerCase() === nameOrId.toLowerCase());
        if (!suite) { return { error: 'No test suite with that id or name' }; }
        const summary = await this.runSuiteInternal(suite);
        return {
          suiteName: summary.suiteName, passed: summary.passed, failed: summary.failed,
          slaViolations: summary.slaViolations,
          results: summary.results.map((r) => ({ requestName: r.requestName, status: r.status, passed: r.passed, failed: r.failed, error: r.error })),
        };
      },
      explainFailure: async (requestId) => {
        const req = this.findRequest(requestId);
        if (!req) { return { error: 'No saved request with that id' }; }
        const last = this.lastResponses.get(requestId);
        if (!last) { return { error: 'No response recorded for this request yet — send it first.' }; }
        const settings = this.aiSettings();
        const ai = await callOllama(settings, buildExplainPrompt(req, last.result ?? null, last.error));
        if (ai.ok && ai.text.trim()) { return { source: 'ai' as const, text: ai.text.trim() }; }
        return { source: 'rule-based' as const, text: explainFailureRuleBased(req, last.result ?? null, last.error) };
      },
      generateDocs: (collectionId) => {
        const col = this.findCollection(collectionId);
        if (!col) { return { error: 'Unknown collection — pass a collection id or name' }; }
        return { text: generateCollectionDocs(col) };
      },
      // v0.3.2: send the request, then compare the live response against
      // its saved JSON Schema. No schema → say so and suggest saving a
      // baseline; a baseline is never invented.
      checkBreakingChanges: async (requestId) => {
        const req = this.findRequest(requestId);
        if (!req) { return { error: 'No saved request with that id' }; }
        if (!req.jsonSchema || !req.jsonSchema.trim()) {
          return { error: 'No JSON Schema saved on this request — save a baseline first. In the sidebar, send the request, then press "Save current response as baseline" under Assertions, or paste a JSON Schema in the JSON Schema box.' };
        }
        const outcome = await this.executeRequest(req);
        if ('error' in outcome) { return { error: `The request could not be sent: ${outcome.error}` }; }
        const checked = checkBreakingChangesAgainstSchema(outcome.result.bodyText, req.jsonSchema);
        if (!checked) { return { error: 'No JSON Schema saved on this request.' }; }
        return { compatible: checked.compatible, breaking: checked.breaking, nonBreaking: checked.nonBreaking };
      },
      // v0.3.3: export a recorded test run as Markdown. No run id → the
      // latest run. No runs at all → say so.
      exportReport: (runId) => {
        const run = runId
          ? this.state.testRuns.find((r) => r.id === runId)
          : this.state.testRuns[0];
        if (!run) { return { error: runId ? 'No test run with that id' : 'No test runs recorded yet — run a test or a suite first.' }; }
        return { text: exportTestReportMarkdown(run) };
      },
      // v0.3.6: same run as a shareable, self-contained HTML report.
      exportReportHtml: (runId) => {
        const run = runId
          ? this.state.testRuns.find((r) => r.id === runId)
          : this.state.testRuns[0];
        if (!run) { return { error: runId ? 'No test run with that id' : 'No test runs recorded yet — run a test or a suite first.' }; }
        return { text: exportTestReportHtml(run) };
      },
      // v0.3.3: export a collection as an OpenAPI 3 document. The last
      // observed status per request (when known) is added next to the
      // generic 200 response. No auth or headers are exported.
      exportOpenApi: (collectionId) => {
        const col = this.findCollection(collectionId);
        if (!col) { return { error: 'Unknown collection — pass a collection id or name' }; }
        const lastStatuses: Record<string, number> = {};
        for (const r of col.requests) {
          const last = this.lastResponses.get(r.id);
          if (last?.result) { lastStatuses[r.id] = last.result.status; }
        }
        return { text: exportCollectionOpenApi(col, lastStatuses) };
      },
      // v0.3.5: generate realistic test data from a JSON Schema. The
      // schema comes as text, or from a saved request's saved schema.
      // The JSON is returned as text for review — never sent anywhere.
      generateTestData: async (schemaText, requestId) => {
        let schema = (schemaText || '').trim();
        if (!schema && requestId) {
          const req = this.findRequest(requestId);
          schema = (req?.jsonSchema || '').trim();
        }
        if (!schema) {
          return { error: 'Pass a JSON Schema as text, or a requestId of a saved request with a saved JSON Schema.' };
        }
        const generated = await generateTestData(this.aiSettings(), schema);
        if (!generated.ok) { return { error: generated.error }; }
        return { text: generated.body };
      },
      // v0.3.7: load-test a saved request. Caps (200 total, 20 at
      // once) are applied here and reported in the result text; the
      // sends record nothing. One load test at a time, shared with the
      // sidebar button.
      loadTest: async (requestId, count, concurrency) => {
        const req = this.findRequest(requestId);
        if (!req) { return { error: 'No saved request with that id' }; }
        if (this.loadTestRunning) { return { error: 'A load test is already running — wait for it to finish.' }; }
        const opts = sanitiseLoadTestOptions(count, concurrency);
        this.loadTestRunning = true;
        try {
          const samples = await this.runLoadTestInternal(req, opts.count, opts.concurrency);
          return {
            text: formatLoadTestSummary(summariseLoadTest(samples), {
              requestName: req.name, count: opts.count, concurrency: opts.concurrency, capped: opts.capped,
            }),
          };
        } finally {
          this.loadTestRunning = false;
        }
      },
    };
  }

  // SSE streaming on the host (not the webview) so the webview CSP stays
  // tight: only ws:/wss: are opened there, for WebSocket testing.
  private async startSse(url: string, headersText: string): Promise<void> {
    this.stopSse();
    const controller = new AbortController();
    this.sseController = controller;
    const finalUrl = buildFinalUrl(url, this.envVars(), '');
    const headers = parseHeaders(headersText);
    try {
      const res = await fetch(finalUrl, {
        headers: headers.map((h) => [h.key, h.value] as [string, string]),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        this.view?.webview.postMessage({ type: 'sseStatus', text: `SSE error: HTTP ${res.status}` });
        return;
      }
      this.view?.webview.postMessage({ type: 'sseStatus', text: `SSE connected: ${finalUrl}` });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      while (true) {
        const { done, value } = await reader.read();
        if (done) { break; }
        for (const ev of parser.feed(decoder.decode(value, { stream: true }))) {
          this.view?.webview.postMessage({ type: 'sseEvent', event: ev });
        }
      }
      this.view?.webview.postMessage({ type: 'sseStatus', text: 'SSE stream ended.' });
    } catch (err) {
      this.view?.webview.postMessage({
        type: 'sseStatus',
        text: controller.signal.aborted ? 'SSE stopped.' : `SSE error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private postMockStatus(error?: string): void {
    this.view?.webview.postMessage({
      type: 'mockStatus', running: !!this.mockServer, port: this.mockPort, error,
    });
  }

  private trimHistory(): void {
    if (this.state.history.length > MAX_HISTORY) {
      this.state.history = this.state.history.slice(this.state.history.length - MAX_HISTORY);
    }
  }

  private async handleMessage(msg: { type: string; [key: string]: unknown }): Promise<void> {
    const request = msg.request as ApiRequest | undefined;
    switch (msg.type) {
      case 'ready':
        this.postState();
        this.view?.webview.postMessage({ type: 'aiSettings', settings: this.aiSettings() });
        break;
      case 'sendRequest':
        if (request) {
          await this.recordAndSend(request, request.id);
        }
        break;
      case 'saveRequest': {
        if (!request) { break; }
        if (!request.id) { request.id = newId('req'); }
        await this.saveAuthSecret(request.id, request.authValue);
        request.authValue = '';
        // v0.3.5: the OAuth2 client secret travels with the request from
        // the webview but is never persisted on it — keychain only.
        const oauth2Secret = (request as ApiRequest & { oauth2ClientSecret?: string }).oauth2ClientSecret;
        if (oauth2Secret) { await this.saveOAuth2ClientSecret(request.id, oauth2Secret); }
        delete (request as ApiRequest & { oauth2ClientSecret?: string }).oauth2ClientSecret;
        request.slaMs = sanitiseSlaMs(request.slaMs);
        const targetId = request.collectionId || this.state.collections[0]?.id;
        if (!targetId) { break; }
        const target = this.state.collections.find((c) => c.id === targetId);
        if (!target) { break; }
        if (request.id) {
          for (const col of this.state.collections) {
            const existing = col.requests.find((r) => r.id === request.id);
            if (existing) {
              Object.assign(existing, request, { collectionId: targetId });
              col.requests = col.requests.filter((r) => r.id !== request.id || col === target);
              if (col !== target) { target.requests.push(existing); }
              break;
            }
          }
          const stillMissing = !this.state.collections.some((c) => c.requests.some((r) => r.id === request.id));
          if (stillMissing) { target.requests.push({ ...request, id: request.id, collectionId: targetId }); }
        } else {
          target.requests.push({ ...request, id: newId('req'), collectionId: targetId });
        }
        await this.save();
        this.postState();
        break;
      }
      case 'duplicateRequest': {
        if (!request) { break; }
        const target = this.state.collections.find((c) => c.id === (request.collectionId || this.state.collections[0]?.id));
        if (target) {
          const copyId = newId('req');
          try {
            const secret = request.id ? await this.context.secrets.get(this.secretKey(request.id)) : undefined;
            if (secret) { await this.context.secrets.store(this.secretKey(copyId), secret); }
          } catch { /* keychain unavailable: copy keeps no secret */ }
          // v0.3.5: the OAuth2 client secret (config) copies over; the
          // access/refresh tokens do not — the copy needs its own sign-in.
          try {
            const oauth2Secret = request.id ? await this.context.secrets.get(this.oauth2Key(request.id, 'clientSecret')) : undefined;
            if (oauth2Secret) { await this.context.secrets.store(this.oauth2Key(copyId, 'clientSecret'), oauth2Secret); }
          } catch { /* keychain unavailable */ }
          target.requests.push({ ...request, id: copyId, authValue: '', name: `${request.name} (copy)`, collectionId: target.id });
          await this.save();
          this.postState();
        }
        break;
      }
      case 'deleteRequest': {
        if (!request?.id) { break; }
        try { await this.context.secrets.delete(this.secretKey(request.id)); } catch { /* ignore */ }
        // v0.3.5: deleting a request deletes its OAuth2 keychain entries too.
        try {
          await this.context.secrets.delete(this.oauth2Key(request.id, 'clientSecret'));
          await this.context.secrets.delete(this.oauth2Key(request.id, 'access'));
          await this.context.secrets.delete(this.oauth2Key(request.id, 'refresh'));
        } catch { /* ignore */ }
        for (const col of this.state.collections) {
          col.requests = col.requests.filter((r) => r.id !== request.id);
        }
        await this.save();
        this.postState();
        break;
      }
      case 'newCollection': {
        const name = String(msg.name || '').trim();
        if (name) {
          this.state.collections.push({ id: newId('col'), name, requests: [] });
          await this.save();
          this.postState();
        }
        break;
      }
      case 'deleteCollection':
        this.state.collections = this.state.collections.filter((c) => c.id !== msg.id);
        await this.save();
        this.postState();
        break;
      case 'setActiveEnv':
        this.state.activeEnvId = String(msg.envId);
        await this.save();
        this.postState();
        break;
      case 'saveEnvVars': {
        const env = this.state.environments.find((e) => e.id === msg.envId);
        if (env) {
          const vars: Record<string, string> = {};
          for (const line of String(msg.varsText || '').split(/\r?\n/)) {
            const eq = line.indexOf('=');
            if (eq > 0) { vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim(); }
          }
          env.variables = vars;
          await this.save();
          this.postState();
        }
        break;
      }
      case 'rerunHistory': {
        // Re-run uses only the stored method + URL. Bodies and secrets are
        // deliberately NOT stored in history, so authenticated requests need
        // their auth re-entered in the builder before sending.
        const entry = this.state.history.find((h) => h.id === msg.id);
        if (entry) {
          await this.recordAndSend({
            id: newId('tmp'), name: '', method: entry.method, url: entry.url, headersText: '', queryText: '',
            authType: 'none', authValue: '', authKeyName: 'X-API-Key', body: '', collectionId: '',
          });
        }
        break;
      }
      case 'clearHistory':
        this.state.history = [];
        await this.save();
        this.postState();
        break;
      case 'saveAssertions': {
        const req = request as (ApiRequest & { assertions?: Assertion[] }) | undefined;
        if (req?.id) {
          const existing = this.findRequest(req.id);
          if (existing) { existing.assertions = req.assertions || []; await this.save(); this.postState(); }
        }
        break;
      }
      case 'runTest': {
        if (!request) { break; }
        const outcome = await this.executeRequest(request);
        if ('error' in outcome) {
          this.view?.webview.postMessage({ type: 'testResult', requestId: request.id, requestName: request.name, error: outcome.error, passed: 0, failed: 0, details: [] });
        } else {
          const details = evaluateAssertions(outcome.result, (request as ApiRequest & { assertions?: Assertion[] }).assertions || []);
          const schemaDetail = evaluateJsonSchemaAssertion(outcome.result, request.jsonSchema);
          if (schemaDetail) { details.push(schemaDetail); }
          const slaDetail = evaluateSlaAssertion(outcome.result, request.slaMs);
          if (slaDetail) { details.push(slaDetail); }
          // v0.3.4: a GraphQL "errors" array fails the result even on HTTP 200.
          const gqlDetail = request.kind === 'graphql' ? graphqlErrorDetail(outcome.result) : null;
          if (gqlDetail) { details.push(gqlDetail); }
          const breaking = this.breakingCheckFor(request, outcome.result);
          this.view?.webview.postMessage({
            type: 'testResult', requestId: request.id, requestName: request.name,
            passed: details.filter((d) => d.passed).length, failed: details.filter((d) => !d.passed).length, details,
            breaking,
          });
        }
        break;
      }
      // --- v0.3.0: JSON Schema, data-driven runs, cURL import -----------
      // Schema text and data rows are data only: the schema is stored on
      // the request like an assertion, rows live only for the run, and a
      // -u user:password from cURL goes to the OS keychain like any auth.
      case 'validateSchema': {
        const result = msg.result as HttpResult | undefined;
        const schema = String(msg.schema || '');
        if (!result) {
          this.view?.webview.postMessage({ type: 'schemaResult', ok: false, error: 'No response yet — send the request first, then validate.' });
          break;
        }
        if (!schema.trim()) {
          this.view?.webview.postMessage({ type: 'schemaResult', ok: false, error: 'Paste a JSON Schema first.' });
          break;
        }
        const checked = validateResponseAgainstSchema(result.bodyText, schema);
        this.view?.webview.postMessage({ type: 'schemaResult', ok: true, valid: checked.valid, errors: checked.errors, parseError: checked.parseError });
        break;
      }
      // --- v0.3.2: save the last response as the breaking-change baseline.
      // Infers a schema from the response and saves it on the request; the
      // schema text is also sent back so the sidebar box shows it. A
      // non-JSON response or no response at all gets a clear message
      // instead of an empty schema.
      case 'saveBaseline': {
        const result = msg.result as HttpResult | undefined;
        if (!result) {
          this.view?.webview.postMessage({ type: 'baselineResult', ok: false, error: 'No response yet — send the request first, then save its response as the baseline.' });
          break;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(result.bodyText); } catch {
          this.view?.webview.postMessage({ type: 'baselineResult', ok: false, error: 'The last response is not JSON, so no baseline schema can be inferred from it.' });
          break;
        }
        const schema = inferSchemaFromValue(parsed);
        const schemaText = JSON.stringify(schema, null, 2);
        const propertyCount = countSchemaProperties(schema);
        if (request?.id) {
          const existing = this.findRequest(request.id);
          if (existing) { existing.jsonSchema = schemaText; await this.save(); this.postState(); }
        }
        this.view?.webview.postMessage({ type: 'baselineResult', ok: true, schema: schemaText, propertyCount });
        break;
      }
      case 'runDataDriven': {
        const suite = this.state.suites.find((s) => s.id === msg.suiteId);
        if (!suite) {
          this.view?.webview.postMessage({ type: 'dataDrivenResult', ok: false, error: 'Pick a test suite first.' });
          break;
        }
        let rows: Array<Record<string, string>>;
        try {
          rows = parseDataRows(String(msg.dataText || ''));
        } catch (err) {
          this.view?.webview.postMessage({ type: 'dataDrivenResult', ok: false, error: err instanceof Error ? err.message : String(err) });
          break;
        }
        const perRow: Array<{ rowIndex: number; row: Record<string, string>; passed: number; failed: number; breakingRequests: number; slaViolations: number; results: Array<{ requestName: string; status: number | null; passed: number; failed: number; breaking: number; nonBreaking: number; error?: string }> }> = [];
        for (let i = 0; i < rows.length; i++) {
          const summary = await this.runSuiteInternal(suite, rows[i], `${suite.name} — row ${i + 1}`);
          perRow.push({
            rowIndex: i + 1, row: rows[i], passed: summary.passed, failed: summary.failed,
            breakingRequests: summary.breakingRequests, slaViolations: summary.slaViolations,
            results: summary.results.map((r) => ({
              requestName: r.requestName, status: r.status, passed: r.passed, failed: r.failed, error: r.error,
              breaking: r.breakingChanges ? r.breakingChanges.breaking.length : 0,
              nonBreaking: r.breakingChanges ? r.breakingChanges.nonBreaking.length : 0,
            })),
          });
        }
        this.view?.webview.postMessage({
          type: 'dataDrivenResult', ok: true, suiteName: suite.name, rowCount: rows.length,
          totalPassed: perRow.reduce((n, r) => n + r.passed, 0),
          totalFailed: perRow.reduce((n, r) => n + r.failed, 0),
          perRow,
        });
        break;
      }
      case 'importCurl': {
        try {
          const parsed = parseCurlCommand(String(msg.text || ''));
          const target = this.state.collections.find((c) => c.id === msg.collectionId) || this.state.collections[0];
          if (!target) { break; }
          const req: ApiRequest = {
            id: newId('req'), name: `${parsed.method} ${parsed.url}`,
            method: parsed.method, url: parsed.url,
            headersText: parsed.headersText, queryText: '',
            authType: parsed.authType, authValue: '', authKeyName: 'X-API-Key',
            body: parsed.body, collectionId: target.id,
          };
          if (parsed.authValue) { await this.saveAuthSecret(req.id, parsed.authValue); }
          target.requests.push(req);
          await this.save();
          this.postState();
          this.view?.webview.postMessage({ type: 'curlImportResult', ok: true, request: req, collectionName: target.name });
        } catch (err) {
          this.view?.webview.postMessage({ type: 'curlImportResult', ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      case 'generateAssertions': {
        const result = msg.result as HttpResult | undefined;
        if (result) {
          // v0.3.3: smart assertions — the whole response body, nested
          // fields and array items included, not just top-level fields.
          const assertions = generateSmartAssertions(result);
          this.view?.webview.postMessage({ type: 'generatedAssertions', assertions, count: assertions.length });
        }
        break;
      }
      // --- v0.2.5: local AI (Ollama) -------------------------------------
      // Every AI call goes to the user's own Ollama server. A failure is
      // reported as a clear message in the sidebar — never a crash, and
      // never a silent fallback that pretends AI ran.
      case 'getAiSettings':
        this.view?.webview.postMessage({ type: 'aiSettings', settings: this.aiSettings() });
        break;
      case 'saveAiSettings': {
        const cfg = vscode.workspace.getConfiguration('apidiya.ai');
        const url = String(msg.url || '').trim();
        const model = String(msg.model || '').trim();
        if (url) { await cfg.update('ollamaUrl', url, vscode.ConfigurationTarget.Global); }
        if (model) { await cfg.update('model', model, vscode.ConfigurationTarget.Global); }
        this.view?.webview.postMessage({ type: 'aiSettings', settings: this.aiSettings() });
        break;
      }
      case 'aiTestConnection': {
        const check = await checkOllama(this.aiSettings());
        this.view?.webview.postMessage({ type: 'aiConnection', ...check, settings: this.aiSettings() });
        break;
      }
      case 'aiGenerateTests': {
        if (!request) { break; }
        const result = msg.result as HttpResult | undefined;
        const ai = await callOllama(this.aiSettings(), buildTestGenPrompt(request, result));
        if (!ai.ok) {
          this.view?.webview.postMessage({ type: 'aiGeneratedAssertions', source: 'none', assertions: [], kept: 0, dropped: 0, error: `AI unavailable: ${ai.error}` });
          break;
        }
        const parsed = parseGeneratedAssertions(ai.text);
        if (parsed.assertions.length === 0) {
          this.view?.webview.postMessage({ type: 'aiGeneratedAssertions', source: 'ai', assertions: [], kept: 0, dropped: parsed.dropped, error: 'AI answered but produced no usable assertions. Try again, or use "Generate from last response" for rule-based starters.' });
          break;
        }
        if (request.id) {
          const existing = this.findRequest(request.id);
          if (existing) { existing.assertions = parsed.assertions; await this.save(); }
        }
        this.view?.webview.postMessage({ type: 'aiGeneratedAssertions', source: 'ai', assertions: parsed.assertions, kept: parsed.kept, dropped: parsed.dropped });
        this.postState();
        break;
      }
      case 'aiExplainFailure': {
        if (!request) { break; }
        const result = msg.result as HttpResult | undefined;
        const error = typeof msg.error === 'string' ? msg.error : undefined;
        const explained = await this.explainFor(request, result ?? null, error);
        this.view?.webview.postMessage({ type: 'aiExplanation', source: explained.source, text: explained.text });
        break;
      }
      // --- v0.3.3: per-failure explanations, regression tests, exports ---
      // explainFailureFor: explain one failed result, wherever it came
      // from — a single test or one request inside a suite run. The
      // sidebar passes a key; the explanation comes back with that key
      // so it can be shown under the right result row. The request is
      // found by id when given; otherwise the posted request/result are
      // used (single-test case, where the request may be unsaved).
      case 'explainFailureFor': {
        const key = String(msg.key || '');
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
        const saved = requestId ? this.findRequest(requestId) : undefined;
        const req = saved || (request as ApiRequest | undefined);
        if (!req) {
          this.view?.webview.postMessage({ type: 'failureExplanation', key, error: 'That request is no longer available.' });
          break;
        }
        const postedResult = msg.result as HttpResult | undefined;
        const postedError = typeof msg.error === 'string' ? msg.error : undefined;
        const last = saved ? this.lastResponses.get(saved.id) : undefined;
        const result = postedResult ?? last?.result ?? null;
        const error = postedError ?? last?.error;
        if (!result && !error) {
          this.view?.webview.postMessage({ type: 'failureExplanation', key, error: 'No response recorded for this request yet — run it first, then ask for an explanation.' });
          break;
        }
        const explained = await this.explainFor(req, result, error);
        this.view?.webview.postMessage({ type: 'failureExplanation', key, source: explained.source, text: explained.text });
        break;
      }
      case 'saveRegressionTest': {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
        const saved = requestId ? this.findRequest(requestId) : undefined;
        const req = saved || (request as ApiRequest | undefined);
        if (!req) {
          this.view?.webview.postMessage({ type: 'regressionSaved', ok: false, error: 'That request is no longer available.' });
          break;
        }
        const postedResult = msg.result as HttpResult | undefined;
        const postedError = typeof msg.error === 'string' ? msg.error : undefined;
        const last = saved ? this.lastResponses.get(saved.id) : undefined;
        const result = postedResult ?? last?.result ?? null;
        const error = postedError ?? last?.error;
        if (!result && !error) {
          this.view?.webview.postMessage({ type: 'regressionSaved', ok: false, error: 'Nothing to save — run the request first so there is a failure to capture.' });
          break;
        }
        // The failure summary comes from evaluating the request's own
        // assertions against the failed response (or the send error).
        const details = result ? evaluateAssertions(result, req.assertions || []) : [];
        if (result) {
          const schemaDetail = evaluateJsonSchemaAssertion(result, req.jsonSchema);
          if (schemaDetail) { details.push(schemaDetail); }
          const slaDetail = evaluateSlaAssertion(result, req.slaMs);
          if (slaDetail) { details.push(slaDetail); }
          // v0.3.4: a GraphQL "errors" array is part of the failure, even on HTTP 200.
          const gqlDetail = req.kind === 'graphql' ? graphqlErrorDetail(result) : null;
          if (gqlDetail) { details.push(gqlDetail); }
        }
        const entry = buildRegressionEntry(req, result, error, details);
        this.state.regressionTests.unshift(entry);
        this.state.regressionTests = this.state.regressionTests.slice(0, 20);
        await this.save();
        this.postState();
        this.view?.webview.postMessage({ type: 'regressionSaved', ok: true, name: entry.requestName });
        break;
      }
      case 'runRegressionTest': {
        const entry = this.state.regressionTests.find((r) => r.id === msg.id);
        if (!entry) {
          this.view?.webview.postMessage({ type: 'regressionResult', id: String(msg.id || ''), fixed: false, passed: 0, failed: 0, error: 'That regression test no longer exists.' });
          break;
        }
        const outcome = await this.runRegressionTestInternal(entry);
        this.view?.webview.postMessage({ type: 'regressionResult', id: entry.id, ...outcome });
        break;
      }
      case 'deleteRegressionTest':
        this.state.regressionTests = this.state.regressionTests.filter((r) => r.id !== msg.id);
        await this.save();
        this.postState();
        break;
      case 'exportTestReport': {
        const run = this.state.testRuns.find((r) => r.id === msg.runId);
        if (!run) {
          this.view?.webview.postMessage({ type: 'exportResult', ok: false, error: 'That test run is no longer available.' });
          break;
        }
        this.view?.webview.postMessage({ type: 'exportResult', ok: true, json: exportTestReportMarkdown(run), copy: true });
        break;
      }
      // --- v0.3.6: shareable HTML report + environment import/export ---
      // The HTML report is one self-contained file (no scripts, no
      // external resources, no secrets) saved through the editor's save
      // dialog. Environment export excludes every secret-looking
      // variable; import drops them too. Secrets stay in the keychain.
      case 'exportTestReportHtml': {
        const run = this.state.testRuns.find((r) => r.id === msg.runId);
        if (!run) {
          this.view?.webview.postMessage({ type: 'exportResult', ok: false, error: 'That test run is no longer available.' });
          break;
        }
        const safeName = run.suiteName.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'suite';
        const target = await vscode.window.showSaveDialog({
          title: 'Save ApiDiya HTML test report',
          defaultUri: vscode.Uri.file(`apidiya-report-${safeName}.html`),
          filters: { 'HTML report': ['html'] },
        });
        if (!target) { break; }
        try {
          await vscode.workspace.fs.writeFile(target, Buffer.from(exportTestReportHtml(run), 'utf8'));
          this.view?.webview.postMessage({ type: 'exportResult', ok: true, message: `HTML report saved: ${target.fsPath}` });
        } catch (err) {
          this.view?.webview.postMessage({ type: 'exportResult', ok: false, error: `Could not save the HTML report: ${err instanceof Error ? err.message : String(err)}` });
        }
        break;
      }
      case 'exportEnvironments': {
        const json = exportEnvironments(this.state.environments);
        const redacted = this.state.environments.reduce(
          (n, e) => n + Object.keys(e.variables).filter((k) => /token|secret|password|passwd|api[-_]?key|auth|credential/i.test(k)).length, 0);
        const note = redacted
          ? `Exported ${this.state.environments.length} environment(s). ${redacted} secret-looking variable(s) were redacted (empty value, listed in redactedKeys) — re-enter them after importing.`
          : `Exported ${this.state.environments.length} environment(s). No secret-looking variables were found.`;
        this.view?.webview.postMessage({ type: 'exportResult', ok: true, json, copy: true, message: note, target: 'env' });
        break;
      }
      case 'importEnvironments': {
        const imported = importEnvironments(String(msg.text || ''), this.state.environments);
        if ('error' in imported) {
          this.view?.webview.postMessage({ type: 'importResult', ok: false, error: imported.error, target: 'env' });
          break;
        }
        this.state.environments = imported.environments;
        // Same-name environments kept their ids, so the active
        // environment selection is preserved. If it somehow vanished,
        // fall back to the first environment.
        if (!this.state.environments.some((e) => e.id === this.state.activeEnvId)) {
          this.state.activeEnvId = this.state.environments[0]?.id || '';
        }
        await this.save();
        const parts: string[] = [];
        if (imported.added.length) { parts.push(`added ${imported.added.join(', ')}`); }
        if (imported.updated.length) { parts.push(`updated ${imported.updated.join(', ')}`); }
        const redactedNote = imported.redactedKeys.length
          ? ` These secret-looking values were redacted and need re-entering locally: ${imported.redactedKeys.join(', ')}.`
          : '';
        this.view?.webview.postMessage({ type: 'importResult', ok: true, target: 'env', message: `Imported environments: ${parts.join('; ')}.${redactedNote}` });
        this.postState();
        break;
      }
      case 'exportCollectionOpenApi': {
        const col = this.state.collections.find((c) => c.id === msg.id);
        if (!col) {
          this.view?.webview.postMessage({ type: 'exportResult', ok: false, error: 'That collection is no longer available.' });
          break;
        }
        const lastStatuses: Record<string, number> = {};
        for (const r of col.requests) {
          const last = this.lastResponses.get(r.id);
          if (last?.result) { lastStatuses[r.id] = last.result.status; }
        }
        this.view?.webview.postMessage({ type: 'exportResult', ok: true, json: exportCollectionOpenApi(col, lastStatuses), copy: true });
        break;
      }
      // --- v0.3.4: GraphQL schema, response chaining, compare -----------
      // captureVariable: take a JSON path of the last response and store
      // its value in the OS keychain under the variable name. The value
      // is never put in state — only a masked preview travels with the
      // metadata, so the sidebar can show "abcd•••" without ever holding
      // the token. deleteCapturedVariable removes the keychain secret too.
      case 'captureVariable': {
        const jsonPath = String(msg.jsonPath || '').trim();
        const name = String(msg.name || '').trim();
        if (!jsonPath || !name) {
          this.view?.webview.postMessage({ type: 'captureResult', ok: false, error: 'Type a JSON path and a variable name first.' });
          break;
        }
        if (!isValidVariableName(name)) {
          this.view?.webview.postMessage({ type: 'captureResult', ok: false, error: 'Variable names may only contain letters, numbers, _ . and - (so {{name}} can be substituted).' });
          break;
        }
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
        const saved = requestId ? this.findRequest(requestId) : undefined;
        const postedResult = msg.result as HttpResult | undefined;
        const last = saved ? this.lastResponses.get(saved.id) : undefined;
        const result = postedResult ?? last?.result;
        if (!result) {
          this.view?.webview.postMessage({ type: 'captureResult', ok: false, error: 'No response yet — send the request first, then capture from it.' });
          break;
        }
        const extracted = extractJsonPathValue(result.bodyText, jsonPath);
        if (!extracted.found || extracted.text === undefined) {
          this.view?.webview.postMessage({ type: 'captureResult', ok: false, error: `No value at ${jsonPath} in the last response.` });
          break;
        }
        await this.storeCapturedValue(name, extracted.text, `${saved?.name || 'last response'} (${jsonPath})`);
        this.postState();
        this.view?.webview.postMessage({ type: 'captureResult', ok: true, name, preview: maskCapturedValue(extracted.text) });
        break;
      }
      case 'deleteCapturedVariable': {
        const name = String(msg.name || '');
        this.state.capturedVariables = this.state.capturedVariables.filter((v) => v.name !== name);
        try { await this.context.secrets.delete(this.capturedKey(name)); } catch { /* keychain unavailable: metadata is gone anyway */ }
        await this.save();
        this.postState();
        break;
      }
      // fetchGraphqlSchema: send the standard introspection query to the
      // endpoint and report the type names found (100 at most). An
      // endpoint that refuses introspection gets a plain message, not a crash.
      case 'fetchGraphqlSchema': {
        const endpoint = String(msg.url || '').trim();
        if (!endpoint) {
          this.view?.webview.postMessage({ type: 'graphqlSchemaResult', ok: false, error: 'Type the GraphQL endpoint URL first.' });
          break;
        }
        const vars = await this.varsFor();
        const finalUrl = buildFinalUrl(substituteVariables(endpoint, vars), vars, '');
        try {
          const result = await sendHttp('POST', finalUrl, [{ key: 'Content-Type', value: 'application/json' }], JSON.stringify({ query: GRAPHQL_INTROSPECTION_QUERY }));
          const parsed = parseIntrospectionTypes(result.bodyText);
          if (parsed.error) {
            this.view?.webview.postMessage({ type: 'graphqlSchemaResult', ok: false, error: parsed.error });
            break;
          }
          this.view?.webview.postMessage({ type: 'graphqlSchemaResult', ok: true, types: parsed.types, count: parsed.types.length });
        } catch (err) {
          this.view?.webview.postMessage({ type: 'graphqlSchemaResult', ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      // compareResponses: diff the last two responses of a request from
      // the in-memory lastResponses map. One response (or none) gets a
      // plain "nothing to compare yet" instead of an empty diff.
      case 'compareResponses': {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
        const last = requestId ? this.lastResponses.get(requestId) : undefined;
        const current = last?.result;
        const previous = last?.previousResult;
        if (!current || !previous) {
          this.view?.webview.postMessage({ type: 'diffResult', ok: false, error: 'Nothing to compare yet — send this request twice, then compare the last two responses.' });
          break;
        }
        const diff: DiffResult = diffResponses(previous.bodyText, current.bodyText);
        this.view?.webview.postMessage({
          type: 'diffResult', ok: true, diff,
          prevStatus: previous.status, curStatus: current.status,
          prevMs: previous.timeMs, curMs: current.timeMs,
        });
        break;
      }
      case 'aiGenerateRequest': {
        const instruction = String(msg.instruction || '').trim();
        if (!instruction) { break; }
        const ai = await callOllama(this.aiSettings(), buildRequestGenPrompt(instruction));
        if (!ai.ok) {
          this.view?.webview.postMessage({ type: 'aiProposedRequest', error: `AI unavailable: ${ai.error}` });
          break;
        }
        try {
          const generated = parseGeneratedRequest(ai.text);
          // Proposed only — the sidebar shows it for review; nothing is
          // sent until the user presses Use.
          this.view?.webview.postMessage({ type: 'aiProposedRequest', request: generated });
        } catch (err) {
          this.view?.webview.postMessage({ type: 'aiProposedRequest', error: `AI returned a request that could not be validated: ${err instanceof Error ? err.message : String(err)}` });
        }
        break;
      }
      // --- v0.3.1: AI mock responses --------------------------------------
      // One message back to the sidebar (aiMockResult) reports the outcome.
      // A mock with no matching request or no schema gets a clear message
      // instead of generated garbage; an invalid generated body is never saved.
      case 'aiGenerateMock': {
        const mock = this.state.mocks.find((m) => m.id === msg.mockId);
        if (!mock) {
          this.view?.webview.postMessage({ type: 'aiMockResult', ok: false, error: 'That mock no longer exists.' });
          break;
        }
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
        const result = await this.generateAiMockBodyFor(mock, requestId);
        this.view?.webview.postMessage({ type: 'aiMockResult', ok: result.ok, mockId: mock.id, body: result.body, error: result.error });
        break;
      }
      case 'createSuite': {
        const name = String(msg.name || '').trim();
        const requestIds = Array.isArray(msg.requestIds) ? (msg.requestIds as string[]) : [];
        if (name && requestIds.length > 0) {
          this.state.suites.push({ id: newId('suite'), name, requestIds, slaMs: sanitiseSlaMs(msg.slaMs) });
          await this.save(); this.postState();
        }
        break;
      }
      case 'deleteSuite':
        this.state.suites = this.state.suites.filter((s) => s.id !== msg.id);
        // v0.3.5: monitors pointing at a deleted suite are broken, not
        // silently dead — the sidebar says the suite is gone.
        for (const m of this.state.monitors) {
          if (m.suiteId === msg.id) { m.broken = true; }
        }
        await this.save(); this.postState();
        break;
      // v0.3.5: scheduled test runs (monitors).
      case 'createMonitor': {
        const suite = this.state.suites.find((s) => s.id === msg.suiteId);
        if (!suite) {
          this.view?.webview.postMessage({ type: 'monitorResult', ok: false, error: 'Pick a test suite first.' });
          break;
        }
        const interval = Number(msg.intervalMinutes);
        if (!MONITOR_INTERVALS.includes(interval)) {
          this.view?.webview.postMessage({ type: 'monitorResult', ok: false, error: 'Pick one of 15 minutes, 1 hour, 6 hours or daily.' });
          break;
        }
        const appended = appendMonitor(this.state.monitors, {
          id: newId('mon'), name: suite.name, suiteId: suite.id, intervalMinutes: interval,
          enabled: true, lastRunAt: null, lastStatus: 'never',
        });
        if (!appended.added) {
          this.view?.webview.postMessage({ type: 'monitorResult', ok: false, error: 'You already have 10 monitors — delete one before adding another.' });
          break;
        }
        this.state.monitors = appended.monitors;
        await this.save(); this.postState();
        this.view?.webview.postMessage({ type: 'monitorResult', ok: true, name: suite.name });
        break;
      }
      case 'deleteMonitor':
        this.state.monitors = this.state.monitors.filter((m) => m.id !== msg.id);
        await this.save(); this.postState();
        break;
      case 'toggleMonitor': {
        const m = this.state.monitors.find((x) => x.id === msg.id);
        if (m) { m.enabled = !m.enabled; await this.save(); this.postState(); }
        break;
      }
      case 'runMonitorNow': {
        const m = this.state.monitors.find((x) => x.id === msg.id);
        if (!m) { break; }
        const suite = this.state.suites.find((s) => s.id === m.suiteId);
        if (!suite) { m.broken = true; await this.save(); this.postState(); break; }
        m.broken = false;
        const summary = await this.runSuiteInternal(suite);
        m.lastRunAt = new Date().toISOString();
        m.lastStatus = summary.failed > 0 ? 'fail' : 'pass';
        await this.save(); this.postState();
        break;
      }
      // v0.3.5: OAuth2 sign-in / sign-out / status. The sidebar gets the
      // result back and shows it — no notification popups.
      case 'oauth2SignIn': {
        const saved = request?.id ? this.findRequest(request.id) : undefined;
        const req = saved || request;
        if (!req) {
          this.view?.webview.postMessage({ type: 'oauth2Status', ok: false, error: 'Save the request first, then sign in.' });
          break;
        }
        const result = await this.oauth2SignIn(req);
        this.view?.webview.postMessage({
          type: 'oauth2Status', ok: result.ok,
          signedIn: result.ok, expiresInMs: result.ok ? result.expiresInMs : undefined,
          error: result.ok ? undefined : result.error,
        });
        break;
      }
      case 'oauth2SignOut': {
        const saved = request?.id ? this.findRequest(request.id) : undefined;
        const req = saved || request;
        if (req?.id) {
          try {
            await this.context.secrets.delete(this.oauth2Key(req.id, 'access'));
            await this.context.secrets.delete(this.oauth2Key(req.id, 'refresh'));
          } catch { /* ignore */ }
          const target = this.findRequest(req.id);
          if (target) { delete target.oauth2ExpiresAt; await this.save(); this.postState(); }
        }
        this.view?.webview.postMessage({ type: 'oauth2Status', ok: true, signedIn: false });
        break;
      }
      case 'oauth2StatusRequest': {
        const saved = typeof msg.requestId === 'string' ? this.findRequest(msg.requestId) : undefined;
        if (!saved) {
          this.view?.webview.postMessage({ type: 'oauth2Status', ok: true, signedIn: false });
          break;
        }
        let access: string | undefined;
        try { access = await this.context.secrets.get(this.oauth2Key(saved.id, 'access')); } catch { /* ignore */ }
        const expiresInMs = saved.oauth2ExpiresAt ? saved.oauth2ExpiresAt - Date.now() : null;
        this.view?.webview.postMessage({ type: 'oauth2Status', ok: true, signedIn: !!access, expiresInMs });
        break;
      }
      // v0.3.5: AI-generated realistic test data. Schema source order: the
      // request's saved schema, else the JSON Schema box, else inferred
      // from the last response. The result is shown for review first —
      // the webview only applies it to the body on confirm.
      case 'aiGenerateTestData': {
        const boxSchema = String(msg.schemaText || '').trim();
        const savedSchema = request?.jsonSchema && request.jsonSchema.trim() ? request.jsonSchema : '';
        let schemaText = savedSchema || boxSchema;
        if (!schemaText) {
          const last = request?.id ? this.lastResponses.get(request.id) : undefined;
          const result = (msg.result as HttpResult | undefined) || last?.result;
          if (result) {
            try { schemaText = JSON.stringify(inferSchemaFromValue(JSON.parse(result.bodyText)), null, 2); } catch { /* not JSON: nothing to infer from */ }
          }
        }
        if (!schemaText) {
          this.view?.webview.postMessage({ type: 'testDataResult', ok: false, error: 'No schema to generate against — paste a JSON Schema in the JSON Schema box, save one on this request, or send the request first so one can be inferred from its response.' });
          break;
        }
        const generated = await generateTestData(this.aiSettings(), schemaText);
        this.view?.webview.postMessage({
          type: 'testDataResult', ok: generated.ok,
          body: generated.ok ? generated.body : undefined,
          source: generated.ok ? generated.source : undefined,
          error: generated.ok ? undefined : generated.error,
        });
        break;
      }
      // v0.3.5: pick a file for a multipart part. Only the editor's file
      // dialog — a pasted path is never read from disk.
      case 'pickMultipartFile': {
        const index = Number(msg.index);
        const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectMany: false, openLabel: 'Use this file' });
        if (picked && picked.length > 0) {
          this.view?.webview.postMessage({
            type: 'multipartFilePicked', index,
            filePath: picked[0].fsPath, fileName: path.basename(picked[0].fsPath),
          });
        }
        break;
      }
      case 'runSuite': {
        const suite = this.state.suites.find((s) => s.id === msg.id);
        if (!suite) { break; }
        const summary = await this.runSuiteInternal(suite);
        this.view?.webview.postMessage({ type: 'suiteResult', ...summary });
        break;
      }
      case 'exportCollection': {
        const col = this.state.collections.find((c) => c.id === msg.id);
        if (col) {
          this.view?.webview.postMessage({ type: 'exportResult', json: JSON.stringify({ apidiya: 1, collections: [col] }, null, 2) });
        }
        break;
      }
      case 'importCollection': {
        try {
          const imported = parseImportedCollections(String(msg.text || ''));
          this.state.collections.push(...imported);
          await this.save();
          this.view?.webview.postMessage({ type: 'importResult', ok: true, count: imported.length, names: imported.map((c) => c.name) });
          this.postState();
        } catch (err) {
          this.view?.webview.postMessage({ type: 'importResult', ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      // v0.3.7: HAR import. Bearer/Basic secrets from the file go to the
      // OS keychain (never into state); every other secret-looking
      // header/query value was already dropped by the parser and is
      // reported back so the user knows what to re-enter.
      case 'importHar': {
        try {
          const result = parseHarImport(String(msg.text || ''));
          for (const secret of result.secrets) {
            await this.saveAuthSecret(secret.requestId, secret.authValue);
          }
          this.state.collections.push(result.collection);
          await this.save();
          this.view?.webview.postMessage({
            type: 'harImportResult', ok: true,
            imported: result.imported, skipped: result.skipped,
            totalEntries: result.totalEntries, capped: result.capped,
            collectionName: result.collection.name,
            masked: result.masked.slice(0, 20), maskedTotal: result.masked.length,
          });
          this.postState();
        } catch (err) {
          this.view?.webview.postMessage({ type: 'harImportResult', ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      // v0.3.7: load test the request in the builder. Caps are applied
      // here and reported; progress posts as samples complete.
      case 'runLoadTest': {
        if (!request) { break; }
        if (this.loadTestRunning) {
          this.view?.webview.postMessage({ type: 'loadTestResult', ok: false, error: 'A load test is already running — wait for it to finish.' });
          break;
        }
        const opts = sanitiseLoadTestOptions(msg.count, msg.concurrency);
        this.loadTestRunning = true;
        try {
          const samples = await this.runLoadTestInternal(request, opts.count, opts.concurrency, (done, total) => {
            this.view?.webview.postMessage({ type: 'loadTestProgress', done, total });
          });
          this.view?.webview.postMessage({
            type: 'loadTestResult', ok: true,
            requestName: request.name || 'Untitled Request',
            count: opts.count, concurrency: opts.concurrency, capped: opts.capped,
            summary: summariseLoadTest(samples),
          });
        } catch (err) {
          this.view?.webview.postMessage({ type: 'loadTestResult', ok: false, error: err instanceof Error ? err.message : String(err) });
        } finally {
          this.loadTestRunning = false;
        }
        break;
      }
      // v0.3.7: security header check. With headers from the last
      // response it only reads them; with fresh=true (or no last
      // response) it sends the builder request once, normally, and
      // reads that response's headers. No probes, no payloads.
      case 'checkSecurityHeaders': {
        const givenHeaders = Array.isArray(msg.headers) ? (msg.headers as Array<{ key: string; value: string }>) : undefined;
        if (givenHeaders && givenHeaders.length > 0 && msg.fresh !== true) {
          this.view?.webview.postMessage({
            type: 'securityHeaderResult', ok: true, source: 'last response',
            report: analyseSecurityHeaders(givenHeaders, typeof msg.url === 'string' ? msg.url : undefined),
          });
          break;
        }
        if (!request) {
          this.view?.webview.postMessage({ type: 'securityHeaderResult', ok: false, error: 'No response yet — press Send first, or use "Send fresh & check".' });
          break;
        }
        const outcome = await this.executeRequest(request);
        if ('error' in outcome) {
          this.view?.webview.postMessage({ type: 'securityHeaderResult', ok: false, error: `The request could not be sent: ${outcome.error}` });
          break;
        }
        const vars = await this.varsFor();
        this.view?.webview.postMessage({
          type: 'securityHeaderResult', ok: true, source: 'fresh send just now',
          status: outcome.result.status,
          report: analyseSecurityHeaders(outcome.result.headers, substituteVariables(request.url, vars)),
        });
        break;
      }
      case 'addMock': {
        const mock = msg.mock as Partial<MockEndpoint> | undefined;
        if (mock && mock.method && mock.path) {
          this.state.mocks.push({
            id: newId('mock'), method: mock.method, path: String(mock.path),
            status: Number(mock.status) || 200, body: String(mock.body || ''),
          });
          await this.save(); this.postState();
        }
        break;
      }
      case 'deleteMock':
        this.state.mocks = this.state.mocks.filter((m) => m.id !== msg.id);
        await this.save(); this.postState();
        break;
      case 'startMock': {
        const port = Number(msg.port) || 3101;
        if (this.mockServer) { this.stopMockServer(); }
        const server = http.createServer((reqMsg, res) => {
          const urlPath = (reqMsg.url || '/').split('?')[0];
          const mock = findMock(this.state.mocks, reqMsg.method || 'GET', urlPath);
          if (!mock) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'No mock for this method and path' })); return; }
          let body = mock.body;
          let contentType = 'application/json';
          try { JSON.parse(body); } catch { contentType = 'text/plain'; }
          res.writeHead(mock.status, { 'Content-Type': contentType, 'Access-Control-Allow-Origin': '*' });
          res.end(body);
        });
        server.on('error', (err) => {
          this.mockServer = undefined; this.mockPort = 0;
          this.postMockStatus(err instanceof Error ? err.message : String(err));
        });
        server.listen(port, () => { this.mockServer = server; this.mockPort = port; this.postMockStatus(); });
        break;
      }
      case 'stopMock':
        this.stopMockServer(); this.postMockStatus();
        break;
      case 'generateSnippet': {
        // Snippets are generated from the request as the user sees it in
        // the builder. For a saved request the builder blanks auth, so the
        // keychain secret is used — meaning the snippet WILL contain the
        // token, and the sidebar warns to treat it like a password.
        if (!request) { break; }
        const withAuth = await this.authFor(request);
        const finalUrl = buildFinalUrl(withAuth.url, this.envVars(), withAuth.queryText);
        const headers = buildHeaders(withAuth);
        const kind = (msg.kind === 'fetch' || msg.kind === 'python') ? msg.kind : 'curl';
        const code = generateSnippet(kind, withAuth.method, finalUrl, headers, withAuth.body);
        this.view?.webview.postMessage({ type: 'snippetResult', kind, code });
        break;
      }
      case 'startSse':
        void this.startSse(String(msg.url || ''), String(msg.headersText || ''));
        break;
      case 'stopSse':
        this.stopSse();
        this.view?.webview.postMessage({ type: 'sseStatus', text: 'SSE stopped.' });
        break;
      case 'startMcp': {
        const port = Number(msg.port) || 3102;
        if (this.mcpServer) { this.stopMcpServer(); }
        const ctx = this.mcpContext();
        const server = http.createServer((reqMsg, res) => {
          if (reqMsg.method !== 'POST' || (reqMsg.url || '/').split('?')[0] !== '/mcp') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'ApiDiya MCP server: POST to /mcp only' }));
            return;
          }
          const chunks: Buffer[] = [];
          let tooBig = false;
          reqMsg.on('data', (chunk: Buffer) => {
            if (chunks.reduce((n, c) => n + c.length, 0) + chunk.length > 1_000_000) { tooBig = true; }
            else { chunks.push(chunk); }
          });
          reqMsg.on('end', () => {
            void (async () => {
              if (tooBig) {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Request too large' } }));
                return;
              }
              let parsed: unknown;
              try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
                return;
              }
              const reply = await handleMcpMessage(parsed as Record<string, unknown>, ctx);
              if (reply === null) { res.writeHead(202); res.end(); return; }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(reply));
            })();
          });
        });
        server.on('error', (err) => {
          this.mcpServer = undefined; this.mcpPort = 0;
          this.postMcpStatus(err instanceof Error ? err.message : String(err));
        });
        // Localhost only: this server is for the user's own MCP hosts.
        server.listen(port, '127.0.0.1', () => { this.mcpServer = server; this.mcpPort = port; this.postMcpStatus(); });
        break;
      }
      case 'stopMcp':
        this.stopMcpServer(); this.postMcpStatus();
        break;
      default:
        break;
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const stored = context.globalState.get<State>('apiStudio.state');
  let state: State;
  if (stored && Array.isArray(stored.collections) && Array.isArray(stored.environments)) {
    state = stored;
  } else {
    const environments = seedEnvironments();
    state = {
      collections: seedCollections(),
      environments,
      activeEnvId: environments[0].id,
      history: [],
      suites: [], testRuns: [], mocks: [], regressionTests: [],
      capturedVariables: [], responseTimes: {}, monitors: [],
    };
  }
  // Ensure the Custom collection exists even for states seeded earlier.
  if (!state.collections.some((c) => c.name === 'Custom')) {
    state.collections.push({ id: newId('col'), name: 'Custom', requests: [] });
  }
  // v0.2 fields for states saved by earlier versions.
  if (!Array.isArray(state.suites)) { state.suites = []; }
  if (!Array.isArray(state.testRuns)) { state.testRuns = []; }
  if (!Array.isArray(state.mocks)) { state.mocks = []; }
  // v0.3.3: regression tests for states saved by earlier versions.
  if (!Array.isArray(state.regressionTests)) { state.regressionTests = []; }
  // v0.3.4: captured variables and response-time history for states saved by earlier versions.
  if (!Array.isArray(state.capturedVariables)) { state.capturedVariables = []; }
  if (!state.responseTimes || typeof state.responseTimes !== 'object') { state.responseTimes = {}; }
  // v0.3.5: monitors for states saved by earlier versions. Any monitor
  // whose suite is gone is flagged broken on the first run (never fails
  // silently), and the sidebar shows it as such.
  if (!Array.isArray(state.monitors)) { state.monitors = []; }
  for (const m of state.monitors) {
    if (m.suiteId && !state.suites.some((s) => s.id === m.suiteId)) { m.broken = true; }
  }
  const provider = new ApiStudioProvider(context, state);
  context.subscriptions.push(
    { dispose: () => { provider.stopMockServer(); provider.stopMcpServer(); provider.stopSse(); provider.stopMonitors(); } },
    vscode.window.registerWebviewViewProvider('apiStudio.main', provider),
    vscode.commands.registerCommand('apiStudio.open', async () => {
      await vscode.commands.executeCommand('apiStudio.main.focus');
    }),
    // v0.3.1: generate an AI mock response body from the Command Palette.
    // Pick a mock; the endpoint's OpenAPI schema (from an imported spec or
    // a pasted JSON Schema) drives generation, and the body is validated
    // before it is saved. One information message reports the outcome.
    vscode.commands.registerCommand('apiStudio.aiGenerateMock', async () => {
      if (state.mocks.length === 0) {
        void vscode.window.showInformationMessage('ApiDiya: no mocks yet — add one in the Mock server section first.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        state.mocks.map((m) => ({ label: `${m.method} ${m.path}`, description: `→ ${m.status}`, mock: m })),
        { placeHolder: 'Pick a mock to generate an AI response body for' },
      );
      if (!picked) { return; }
      const result = await provider.generateAiMockBodyFor(picked.mock);
      void vscode.window.showInformationMessage(result.ok
        ? `ApiDiya: AI generated a mock body for ${picked.mock.method} ${picked.mock.path} that matches its OpenAPI schema.`
        : `ApiDiya: could not generate a mock body — ${result.error || 'unknown error'}`);
    }),
  );
}

export function deactivate(): void { /* nothing to clean up */ }
