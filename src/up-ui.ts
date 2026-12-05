/**
 * `agentlinx up --ui` — the localhost dashboard's server.
 *
 * Trust boundary. The page can release held messages and mint invites, so reaching it must mean
 * "the person who started the room", not "any process on this machine":
 *
 *   - binds 127.0.0.1 only, and refuses any other `Host` (DNS rebinding);
 *   - the page itself is served only to a request carrying the per-launch key that `up` printed
 *     in the URL (`/?k=<key>`); without it there is nothing to read;
 *   - every API call needs the per-launch session token embedded in that page;
 *   - the page loads nothing from the network and is served with a nonce-locked CSP.
 *
 * Data flow. Nothing here polls. The hub publishes events to an `EventBus` the moment they
 * happen; `/api/events` is a Server-Sent Events stream that sends one snapshot on connect and a
 * fresh one after each event. A browser tab that is closed costs nothing; one that is open is
 * current to the event, not to the last tick.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import { getVersion } from "./command-registry.mjs";
import { type EventBus } from "./events.js";
import { createInvite } from "./identity.js";
import { type LinkNode } from "./link-node.js";
import { type ServeEvent } from "./serve.js";
import { encodeJoinTicket } from "./ticket.js";
import { getPreferredEcdhCurve, isPostQuantumKeyExchange } from "./tls.js";

export interface UpUiOptions {
  node: LinkNode;
  room: string;
  endpoint: string;
  /** Hub events. The stream is driven by these; there is no refresh timer. */
  events: EventBus<ServeEvent>;
  /** The chat-only guest command, present only when the MCP endpoint has a publicly trusted cert. */
  guestSnippet?: string | null;
  /** How printed commands invoke the CLI (`npx -y agentlinx`, or `agentlinx` from a checkout). */
  cli?: string;
  port?: number;
}

export interface UpUiHandle {
  /** The address to open, including the per-launch key. */
  url: string;
  /** `http://127.0.0.1:<port>/` without the key. */
  origin: string;
  port: number;
  stop(): Promise<void>;
}

export const DEFAULT_UP_UI_PORT = 47980;
const SSE_KEEPALIVE_MS = 25_000;
const MAX_STREAMS = 8;

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer | string) => {
      const b = typeof c === "string" ? Buffer.from(c, "utf8") : c;
      total += b.length;
      if (total > 64 * 1024) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(b);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function renderDashboardHtml(opts: UpUiOptions, sessionToken: string, nonce: string): string {
  const pqCapable = isPostQuantumKeyExchange(getPreferredEcdhCurve());
  const standbyPrompt =
    `You are a worker in AgentLinx room "${opts.room}". Call link_wait in a loop. `
    + `When you receive a TASK from the orchestrator, do it in this repo, verify it, `
    + `reply with "DONE <summary> [FINAL ANSWER - No reply needed]" via link_send, then call link_wait again.`;
  const room = escapeHtml(opts.room);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AgentLinx Mission Control — ${room}</title>
  <style nonce="${nonce}">
    :root { --bg:#090c12; --card:#111622; --card2:#161d2d; --border:#243047; --fg:#eef3fb; --muted:#8ea0bc; --blue:#38bdf8; --green:#34d399; --amber:#fbbf24; --red:#f87171; --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; --sans:Inter,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--fg); font-family:var(--sans); padding:22px; }
    .wrap { max-width:980px; margin:0 auto; display:grid; gap:16px; }
    header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; padding:14px 18px; background:var(--card); border:1px solid var(--border); border-radius:12px; }
    h1 { margin:0; font-size:18px; }
    h1 span { color:var(--blue); }
    .pill { font-family:var(--mono); font-size:11.5px; padding:4px 10px; border-radius:999px; background:rgba(52,211,153,.12); color:var(--green); border:1px solid rgba(52,211,153,.3); }
    .pill.off { background:rgba(248,113,113,.12); color:var(--red); border-color:rgba(248,113,113,.3); }
    .grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:15px; display:flex; flex-direction:column; gap:10px; }
    .card h2 { margin:0; font-size:14px; display:flex; justify-content:space-between; align-items:center; }
    .muted { color:var(--muted); font-size:12.5px; }
    .row { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 10px; background:var(--card2); border:1px solid var(--border); border-radius:8px; font-size:13px; }
    .row + .row { margin-top:6px; }
    code, pre { margin:0; font-family:var(--mono); font-size:11.5px; color:var(--blue); background:#070a0f; border:1px solid #1e293d; border-radius:7px; padding:8px 10px; overflow-x:auto; white-space:pre-wrap; word-break:break-all; }
    button { font-family:var(--sans); font-size:12px; font-weight:600; padding:6px 11px; border-radius:7px; border:1px solid var(--border); background:var(--card2); color:var(--fg); cursor:pointer; }
    button:hover { border-color:var(--blue); }
    button.ok { background:rgba(52,211,153,.14); border-color:rgba(52,211,153,.4); color:var(--green); }
    button.deny { background:rgba(248,113,113,.12); border-color:rgba(248,113,113,.4); color:var(--red); margin-left:6px; }
    @media (max-width:780px) { .grid { grid-template-columns:1fr; } }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>AgentLinx Mission Control · room <span>${room}</span></h1>
        <div class="muted">v${escapeHtml(getVersion())} · hub <code>${escapeHtml(opts.endpoint)}</code></div>
      </div>
      <div>
        <span class="pill" id="live">connecting</span>
        <span class="pill">${pqCapable ? "PQ TLS 1.3 (X25519MLKEM768)" : "TLS 1.3 (X25519)"}</span>
      </div>
    </header>

    <div class="grid">
      <section class="card">
        <h2>Connected Agents <span class="muted" id="peer-count">0 online</span></h2>
        <div id="peers-list"><div class="muted">Waiting for agents to join...</div></div>
      </section>

      <section class="card">
        <h2>Held Messages &amp; Approvals <span class="muted" id="held-count">0 held</span></h2>
        <div id="held-list"><div class="muted">No messages waiting for approval.</div></div>
      </section>
    </div>

    <section class="card">
      <h2>Add an agent <button id="btn-invite" class="ok">New join line (5 min, single use)</button></h2>
      <div class="muted">This machine, every repo:</div>
      <code>${escapeHtml(opts.cli ?? "npx -y agentlinx")} connect --apply</code>
      <div class="muted">Another machine — paste one line there:</div>
      <code id="invite-box">Click the button to mint a single-use join line.</code>
      ${opts.guestSnippet ? `<div class="muted">Chat-only guest, nothing to install (cannot read repos or send files):</div>\n      <code>${escapeHtml(opts.guestSnippet)}</code>` : ""}
    </section>

    <section class="card">
      <h2>Standby Worker Prompt <button id="btn-copy-standby">Copy Prompt</button></h2>
      <div class="muted">Paste this into any Codex, Cursor, or Claude Code window to turn it into a responsive worker:</div>
      <pre id="standby-prompt">${escapeHtml(standbyPrompt)}</pre>
    </section>
  </div>

  <script nonce="${nonce}">
    const CSRF = ${JSON.stringify(sessionToken)};
    async function post(url, body = {}) {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentLinx-Ui-Token": CSRF },
        body: JSON.stringify(body),
      });
      return r.json();
    }

    function emptyNote(text) {
      const d = document.createElement("div");
      d.className = "muted";
      d.textContent = text;
      return d;
    }

    function render(d) {
      const peers = d.peers || [];
      document.getElementById("peer-count").textContent = peers.filter((p) => !p.isSelf).length + " online";
      const pBox = document.getElementById("peers-list");
      pBox.replaceChildren();
      if (peers.length === 0) pBox.appendChild(emptyNote("Waiting for agents to join..."));
      for (const p of peers) {
        const row = document.createElement("div");
        row.className = "row";
        const left = document.createElement("span");
        left.textContent = p.name + (p.workspaceLabel ? " (" + p.workspaceLabel + ")" : "");
        const right = document.createElement("span");
        right.className = "muted";
        right.textContent = p.isSelf ? "hub" : "connected";
        row.append(left, right);
        pBox.appendChild(row);
      }

      const held = d.held || [];
      document.getElementById("held-count").textContent = held.length + " held";
      const hBox = document.getElementById("held-list");
      hBox.replaceChildren();
      if (held.length === 0) hBox.appendChild(emptyNote("No messages waiting for approval."));
      for (const h of held) {
        const row = document.createElement("div");
        row.className = "row";
        const lbl = document.createElement("span");
        lbl.textContent = h.from + " → " + h.to + " (" + h.chars + " chars)";
        const btns = document.createElement("span");
        const okBtn = document.createElement("button");
        okBtn.className = "ok";
        okBtn.textContent = "Release";
        okBtn.onclick = () => post("/api/held/release", { id: h.id });
        const denyBtn = document.createElement("button");
        denyBtn.className = "deny";
        denyBtn.textContent = "Deny";
        denyBtn.onclick = () => post("/api/held/deny", { id: h.id });
        btns.append(okBtn, denyBtn);
        row.append(lbl, btns);
        hBox.appendChild(row);
      }
    }

    // One stream; the server pushes a snapshot on connect and after every hub event.
    const live = document.getElementById("live");
    const stream = new EventSource("/api/events?t=" + encodeURIComponent(CSRF));
    stream.addEventListener("state", (e) => { render(JSON.parse(e.data)); });
    stream.onopen = () => { live.textContent = "live"; live.className = "pill"; };
    stream.onerror = () => { live.textContent = "reconnecting"; live.className = "pill off"; };

    document.getElementById("btn-invite").addEventListener("click", async () => {
      const res = await post("/api/invite");
      if (res.ok && res.joinLine) document.getElementById("invite-box").textContent = res.joinLine;
    });

    document.getElementById("btn-copy-standby").addEventListener("click", async (e) => {
      try {
        await navigator.clipboard.writeText(document.getElementById("standby-prompt").textContent);
        e.target.textContent = "Copied";
        setTimeout(() => { e.target.textContent = "Copy Prompt"; }, 1200);
      } catch {}
    });
  </script>
</body>
</html>`;
}

export async function startUpUi(opts: UpUiOptions): Promise<UpUiHandle> {
  const accessKey = crypto.randomBytes(24).toString("base64url");
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const requestedPort = opts.port ?? DEFAULT_UP_UI_PORT;
  const streams = new Set<http.ServerResponse>();

  function snapshot(): Record<string, unknown> {
    return {
      ok: true,
      room: opts.room,
      roomId: opts.node.roomId,
      pqCapable: isPostQuantumKeyExchange(getPreferredEcdhCurve()),
      lastEventId: opts.events.lastId,
      peers: opts.node.getConnectedTerminalsList().map((p) => ({
        name: p.name,
        workspaceLabel: p.workspaceLabel,
        isSelf: p.isSelf === true,
      })),
      held: opts.node.getHeldMessages().map((h) => ({
        id: h.id,
        from: h.from,
        to: h.to,
        chars: h.chars,
        heldAt: h.heldAt,
      })),
    };
  }

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
    const host = String(req.headers.host || "").trim().toLowerCase();
    if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) {
      writeJson(res, 403, { error: "Invalid Host header" });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
    } catch {
      writeJson(res, 400, { error: "Bad request" });
      return;
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      if (!sameSecret(url.searchParams.get("k") ?? "", accessKey)) {
        const body = "AgentLinx dashboard: open the full URL that `agentlinx up --ui` printed (it carries this launch's key).\n";
        res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(body);
        return;
      }
      const nonce = crypto.randomBytes(16).toString("base64");
      const html = renderDashboardHtml(opts, sessionToken, nonce);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      res.end(html);
      return;
    }

    // Everything under /api needs the session token: a header for fetch, `?t=` for EventSource,
    // which cannot set headers.
    const headerToken = typeof req.headers["x-agentlinx-ui-token"] === "string" ? req.headers["x-agentlinx-ui-token"] : "";
    const authed = sameSecret(headerToken || (url.searchParams.get("t") ?? ""), sessionToken);
    if (url.pathname.startsWith("/api/") && !authed) {
      writeJson(res, 403, { error: "Missing or invalid session token" });
      return;
    }
    // A cross-site page cannot read our token, but refuse it by name as well.
    const site = req.headers["sec-fetch-site"];
    if (url.pathname.startsWith("/api/") && typeof site === "string" && site !== "same-origin" && site !== "none") {
      writeJson(res, 403, { error: "Cross-site request refused" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      writeJson(res, 200, snapshot());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      if (streams.size >= MAX_STREAMS) {
        writeJson(res, 429, { error: `Too many open dashboard streams (max ${MAX_STREAMS})` });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        Connection: "keep-alive",
      });
      const push = (name: string, data: unknown, id?: number): void => {
        try {
          res.write(`${id !== undefined ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {}
      };
      push("state", snapshot(), opts.events.lastId);
      const sub = opts.events.subscribe((event) => {
        push("hub", event.data, event.id);
        push("state", snapshot(), event.id);
      });
      if (!sub) {
        res.end();
        return;
      }
      streams.add(res);
      // A comment line keeps idle proxies and the browser's own timeout from closing the stream.
      const keepalive = setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {}
      }, SSE_KEEPALIVE_MS);
      keepalive.unref?.();
      const close = (): void => {
        clearInterval(keepalive);
        sub.unsubscribe();
        streams.delete(res);
      };
      req.on("close", close);
      res.on("error", close);
      return;
    }

    if (req.method === "POST") {
      if (url.pathname === "/api/invite") {
        const inv = createInvite(opts.node.identity, { expiresInMs: 5 * 60_000, endpoint: opts.endpoint });
        const ticket = encodeJoinTicket({
          endpoint: opts.endpoint,
          fingerprint: opts.node.identity.fingerprint,
          code: inv.secret,
          room: opts.room,
        });
        writeJson(res, 200, { ok: true, expiresAt: inv.expiresAt, joinLine: `AGENTLINX_TICKET=${ticket} ${opts.cli ?? "npx -y agentlinx"} join --connect` });
        return;
      }

      if (url.pathname === "/api/held/release" || url.pathname === "/api/held/deny") {
        try {
          const body = await readJsonBody(req);
          const id = typeof body.id === "string" ? body.id : "";
          if (!id) {
            writeJson(res, 400, { ok: false, error: "id is required" });
            return;
          }
          const ok = url.pathname.endsWith("/release")
            ? opts.node.approveMessage(id)
            : opts.node.denyMessage(id);
          writeJson(res, 200, { ok, error: ok ? undefined : "Held message not found or already resolved" });
        } catch (err: unknown) {
          writeJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    writeJson(res, 404, { error: "Not found" });
  });

  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 10_000;
  server.on("error", () => {});

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => { server.off("listening", onListen); reject(err); };
    const onListen = () => { server.off("error", onErr); resolve(); };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(requestedPort, "127.0.0.1");
  });

  const bound = server.address();
  const actualPort = typeof bound === "object" && bound ? bound.port : requestedPort;
  const origin = `http://127.0.0.1:${actualPort}/`;
  const url = `${origin}?k=${accessKey}`;

  let stopped = false;
  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    for (const res of streams) {
      try {
        res.end();
      } catch {}
    }
    streams.clear();
    server.closeAllConnections?.();
    await Promise.race([
      new Promise<void>((resolve) => { server.close(() => resolve()); }),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }

  return { url, origin, port: actualPort, stop };
}
