import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { issuePayload, refreshPayload, statePayload, type ObservableOrchestrator } from "./presenter.js";

export interface HttpServerOptions {
  orchestrator: ObservableOrchestrator;
  host?: string;
  port: number;
}

export class ObservabilityHttpServer {
  private readonly orchestrator: ObservableOrchestrator;
  private readonly host: string;
  private readonly port: number;
  private server: http.Server | null = null;

  constructor(opts: HttpServerOptions) {
    this.orchestrator = opts.orchestrator;
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port;
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });

    await new Promise<void>((resolve) => {
      this.server?.listen(this.port, this.host, resolve);
    });

    const address = this.server.address();
    return typeof address === "object" && address !== null ? address.port : this.port;
  }

  async stop(): Promise<void> {
    if (this.server === null) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server?.close((error) => (error ? reject(error) : resolve()));
    });
    this.server = null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);

    if (method === "GET" && url.pathname === "/") {
      writeHtml(res, dashboardHtml());
      return;
    }

    if (method === "GET" && url.pathname === "/api/v1/state") {
      writeJson(res, 200, await statePayload(this.orchestrator));
      return;
    }

    if (method === "POST" && url.pathname === "/api/v1/refresh") {
      writeJson(res, 202, await refreshPayload(this.orchestrator));
      return;
    }

    if (url.pathname === "/" || url.pathname === "/api/v1/state" || url.pathname === "/api/v1/refresh") {
      writeJson(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
      return;
    }

    const issueMatch = /^\/api\/v1\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && issueMatch) {
      const identifier = decodeURIComponent(issueMatch[1] ?? "");
      const payload = await issuePayload(identifier, this.orchestrator);
      if (payload.ok) {
        writeJson(res, 200, payload.payload);
      } else {
        writeJson(res, 404, { error: { code: "issue_not_found", message: "Issue not found" } });
      }
      return;
    }

    if (issueMatch) {
      writeJson(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
      return;
    }

    writeJson(res, 404, { error: { code: "not_found", message: "Route not found" } });
  }
}

function dashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Symphony Operations Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f1216;
      --panel: #151a20;
      --panel-2: #11161b;
      --line: #29313a;
      --text: #eef2f6;
      --muted: #9aa7b4;
      --green: #4fd18b;
      --yellow: #e7c75f;
      --red: #ff766f;
      --blue: #74b8ff;
      --ink: #07090b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main[data-dashboard] {
      width: min(1380px, calc(100vw - 32px));
      margin: 0 auto;
      padding: 20px 0 36px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 0 0 14px;
      border-bottom: 1px solid var(--line);
    }
    h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 650;
      letter-spacing: 0;
    }
    h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 650;
      letter-spacing: 0;
    }
    button {
      border: 1px solid var(--line);
      border-radius: 6px;
      background: #1c232b;
      color: var(--text);
      min-height: 34px;
      padding: 0 12px;
      font: inherit;
      cursor: pointer;
    }
    button:hover { border-color: var(--blue); }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 30px;
      color: var(--muted);
      white-space: nowrap;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--muted);
    }
    .dot.ok { background: var(--green); }
    .dot.error { background: var(--red); }
    .metrics {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 1px;
      margin: 18px 0;
      border: 1px solid var(--line);
      background: var(--line);
      border-radius: 8px;
      overflow: hidden;
    }
    .metric {
      background: var(--panel);
      min-width: 0;
      padding: 14px 16px;
    }
    .label {
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: .06em;
    }
    .value {
      margin-top: 6px;
      font-size: 26px;
      font-weight: 700;
      letter-spacing: 0;
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
    }
    .subvalue {
      color: var(--muted);
      margin-top: 2px;
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
    }
    section {
      margin-top: 20px;
      border-top: 1px solid var(--line);
      padding-top: 14px;
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
    }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-2);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 820px;
    }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--line);
      text-align: left;
      vertical-align: top;
    }
    th {
      color: var(--muted);
      font-size: 12px;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: .05em;
      background: #111820;
    }
    tr:last-child td { border-bottom: 0; }
    a { color: var(--blue); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code, pre, .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
      font-variant-numeric: tabular-nums;
    }
    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-2);
      padding: 12px;
      color: #d7e0ea;
      max-height: 260px;
      overflow: auto;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      padding: 0 8px;
      border-radius: 999px;
      border: 1px solid var(--line);
      background: #1a2027;
      color: var(--text);
      white-space: nowrap;
    }
    .badge.warn { color: var(--yellow); }
    .badge.ok { color: var(--green); }
    .badge.error { color: var(--red); }
    .muted { color: var(--muted); }
    .empty {
      margin: 0;
      color: var(--muted);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 14px;
      background: var(--panel-2);
    }
    .stack { display: grid; gap: 4px; min-width: 0; }
    .truncate {
      max-width: 42rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .error-panel {
      margin-top: 18px;
      border: 1px solid rgba(255, 118, 111, .45);
      background: rgba(255, 118, 111, .08);
      border-radius: 8px;
      padding: 14px;
      color: #ffd6d3;
    }
    @media (max-width: 760px) {
      main[data-dashboard] { width: min(100vw - 20px, 1380px); padding-top: 12px; }
      header { align-items: flex-start; flex-direction: column; }
      .toolbar { justify-content: flex-start; }
      .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .value { font-size: 22px; }
    }
    @media (max-width: 460px) {
      .metrics { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <main data-dashboard>
    <header>
      <h1>Symphony Operations</h1>
      <div class="toolbar">
        <span class="status"><span id="status-dot" class="dot"></span><span id="status-text">Connecting</span></span>
        <a href="/api/v1/state">JSON</a>
        <button id="refresh-button" type="button">Refresh</button>
      </div>
    </header>

    <div id="error-panel" class="error-panel" hidden></div>

    <div class="metrics" aria-label="Runtime metrics">
      <article class="metric">
        <div class="label">Running</div>
        <div id="metric-running" class="value">0</div>
      </article>
      <article class="metric">
        <div class="label">Retrying</div>
        <div id="metric-retrying" class="value">0</div>
      </article>
      <article class="metric">
        <div class="label">Tokens</div>
        <div id="metric-tokens" class="value">0</div>
        <div id="metric-token-detail" class="subvalue">in 0 / out 0</div>
      </article>
      <article class="metric">
        <div class="label">Runtime</div>
        <div id="metric-runtime" class="value">0m 0s</div>
      </article>
    </div>

    <section>
      <div class="section-head">
        <h2>Running sessions</h2>
      </div>
      <div id="running-empty" class="empty">No active sessions.</div>
      <div id="running-table-wrap" class="table-wrap" hidden>
        <table>
          <thead>
            <tr>
              <th>Issue</th>
              <th>State</th>
              <th>Session</th>
              <th>Runtime / turns</th>
              <th>Codex update</th>
              <th>Tokens</th>
            </tr>
          </thead>
          <tbody id="running-body"></tbody>
        </table>
      </div>
    </section>

    <section>
      <div class="section-head">
        <h2>Retry queue</h2>
      </div>
      <div id="retry-empty" class="empty">No issues are currently backing off.</div>
      <div id="retry-table-wrap" class="table-wrap" hidden>
        <table>
          <thead>
            <tr>
              <th>Issue</th>
              <th>Attempt</th>
              <th>Due at</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody id="retry-body"></tbody>
        </table>
      </div>
    </section>

    <section>
      <div class="section-head">
        <h2>Rate limits</h2>
      </div>
      <pre id="rate-limits">null</pre>
    </section>
  </main>
  <script>
    const state = { timer: null };
    const els = {
      statusDot: document.getElementById('status-dot'),
      statusText: document.getElementById('status-text'),
      errorPanel: document.getElementById('error-panel'),
      running: document.getElementById('metric-running'),
      retrying: document.getElementById('metric-retrying'),
      tokens: document.getElementById('metric-tokens'),
      tokenDetail: document.getElementById('metric-token-detail'),
      runtime: document.getElementById('metric-runtime'),
      runningEmpty: document.getElementById('running-empty'),
      runningWrap: document.getElementById('running-table-wrap'),
      runningBody: document.getElementById('running-body'),
      retryEmpty: document.getElementById('retry-empty'),
      retryWrap: document.getElementById('retry-table-wrap'),
      retryBody: document.getElementById('retry-body'),
      rateLimits: document.getElementById('rate-limits'),
      refreshButton: document.getElementById('refresh-button')
    };

    els.refreshButton.addEventListener('click', async () => {
      els.refreshButton.disabled = true;
      try {
        await fetch('/api/v1/refresh', { method: 'POST', body: '{}' });
        await refresh();
      } finally {
        els.refreshButton.disabled = false;
      }
    });

    async function refresh() {
      try {
        const res = await fetch('/api/v1/state', { headers: { accept: 'application/json' } });
        const payload = await res.json();
        if (!res.ok || payload.error) {
          renderError(payload.error || { code: res.status, message: res.statusText });
          return;
        }
        renderPayload(payload);
      } catch (error) {
        renderError({ code: 'network_error', message: String(error && error.message ? error.message : error) });
      }
    }

    function renderPayload(payload) {
      setStatus(true, payload.generated_at || 'live');
      els.errorPanel.hidden = true;
      const totals = payload.codex_totals || {};
      els.running.textContent = formatInt(payload.counts && payload.counts.running);
      els.retrying.textContent = formatInt(payload.counts && payload.counts.retrying);
      els.tokens.textContent = formatInt(totals.total_tokens);
      els.tokenDetail.textContent = 'in ' + formatInt(totals.input_tokens) + ' / out ' + formatInt(totals.output_tokens);
      els.runtime.textContent = formatRuntime(totals.seconds_running);
      renderRunning(payload.running || []);
      renderRetrying(payload.retrying || []);
      els.rateLimits.textContent = JSON.stringify(payload.rate_limits ?? null, null, 2);
    }

    function renderRunning(rows) {
      els.runningEmpty.hidden = rows.length !== 0;
      els.runningWrap.hidden = rows.length === 0;
      els.runningBody.replaceChildren(...rows.map((entry) => {
        const tr = document.createElement('tr');
        tr.append(
          cell(issueLink(entry.issue_identifier)),
          cell(badge(entry.state || 'unknown', 'ok')),
          cell(textStack(entry.session_id || 'n/a', entry.worker_host || entry.workspace_path || 'local')),
          cell(textStack(formatRuntimeFromStart(entry.started_at), String(entry.turn_count || 0) + ' turns')),
          cell(textStack(entry.last_message || entry.last_event || 'n/a', entry.last_event_at || 'n/a', true)),
          cell(textStack('total ' + formatInt(entry.tokens && entry.tokens.total_tokens), 'in ' + formatInt(entry.tokens && entry.tokens.input_tokens) + ' / out ' + formatInt(entry.tokens && entry.tokens.output_tokens)))
        );
        return tr;
      }));
    }

    function renderRetrying(rows) {
      els.retryEmpty.hidden = rows.length !== 0;
      els.retryWrap.hidden = rows.length === 0;
      els.retryBody.replaceChildren(...rows.map((entry) => {
        const tr = document.createElement('tr');
        tr.append(
          cell(issueLink(entry.issue_identifier)),
          cell(badge(String(entry.attempt || 0), 'warn')),
          cell(mono(entry.due_at || 'n/a')),
          cell(text(entry.error || 'n/a'))
        );
        return tr;
      }));
    }

    function renderError(error) {
      setStatus(false, error.message || 'Snapshot unavailable');
      els.errorPanel.hidden = false;
      els.errorPanel.textContent = String(error.code || 'error') + ': ' + String(error.message || 'Snapshot unavailable');
    }

    function setStatus(ok, label) {
      els.statusDot.className = 'dot ' + (ok ? 'ok' : 'error');
      els.statusText.textContent = ok ? 'Live ' + label : label;
    }

    function issueLink(identifier) {
      const wrap = document.createElement('div');
      wrap.className = 'stack';
      const strong = document.createElement('strong');
      strong.textContent = identifier || 'unknown';
      const link = document.createElement('a');
      link.href = '/api/v1/' + encodeURIComponent(identifier || '');
      link.textContent = 'JSON details';
      wrap.append(strong, link);
      return wrap;
    }

    function textStack(primary, secondary, truncate) {
      const wrap = document.createElement('div');
      wrap.className = 'stack';
      const top = document.createElement('span');
      top.textContent = primary;
      if (truncate) top.className = 'truncate';
      const bottom = document.createElement('span');
      bottom.className = 'muted mono';
      bottom.textContent = secondary;
      wrap.append(top, bottom);
      return wrap;
    }

    function badge(value, tone) {
      const span = document.createElement('span');
      span.className = 'badge ' + (tone || '');
      span.textContent = value;
      return span;
    }

    function mono(value) {
      const span = document.createElement('span');
      span.className = 'mono';
      span.textContent = value;
      return span;
    }

    function text(value) {
      const span = document.createElement('span');
      span.textContent = value;
      return span;
    }

    function cell(child) {
      const td = document.createElement('td');
      td.append(child);
      return td;
    }

    function formatInt(value) {
      const number = Number(value || 0);
      return Number.isFinite(number) ? new Intl.NumberFormat().format(number) : '0';
    }

    function formatRuntime(seconds) {
      const total = Math.max(0, Math.floor(Number(seconds || 0)));
      return Math.floor(total / 60) + 'm ' + (total % 60) + 's';
    }

    function formatRuntimeFromStart(startedAt) {
      const start = Date.parse(startedAt || '');
      if (!Number.isFinite(start)) return '0m 0s';
      return formatRuntime((Date.now() - start) / 1000);
    }

    refresh();
    state.timer = setInterval(refresh, 1000);
  </script>
</body>
</html>`;
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function writeHtml(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}
