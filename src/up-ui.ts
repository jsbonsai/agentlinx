/**
 * `agentlinx up --ui` — Built-in Localhost Mission Control dashboard.
 *
 * Runs strictly on `127.0.0.1` (loopback only) with strict `Host` validation + per-launch
 * CSRF token (`X-AgentLinx-Ui-Token`) on every mutating POST endpoint.
 *
 * Shows:
 *   - Live room & PQ TLS 1.3 status (`X25519MLKEM768` vs classical)
 *   - Live connected peers (names + workspaces)
 *   - Pending pairing requests & held messages with 1-click Approve / Deny
 *   - 1-click "Mint Fresh 5-Min Invite" button
 *   - Copy-paste connect snippets (Claude Code, Cursor 1-click, Codex, Pi/omp, Other MCP)
 *   - 1-click "Standby Worker" prompt preset
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import { getVersion } from "./command-registry.mjs";
import { createInvite } from "./identity.js";
import { type LinkNode } from "./link-node.js";
import { getPreferredEcdhCurve, isPostQuantumKeyExchange } from "./tls.js";

export interface UpUiOptions {
  node: LinkNode;
  room: string;
  endpoint: string;
  mcpUrl: string;
  mcpToken: string;
  port?: number;
}

export interface UpUiHandle {
  url: string;
  port: number;
  stop(): Promise<void>;
}

export const DEFAULT_UP_UI_PORT = 47980;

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

function renderDashboardHtml(opts: UpUiOptions, csrfToken: string): string {
  const pqCapable = isPostQuantumKeyExchange(getPreferredEcdhCurve());
  const standbyPrompt =
    `You are a worker in AgentLinx room "${opts.room}". Call link_wait in a loop. `
    + `When you receive a TASK from the orchestrator, do it in this repo, verify it, `
    + `reply with "DONE <summary> [FINAL ANSWER - No reply needed]" via link_send, then call link_wait again.`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AgentLinx Mission Control — ${opts.room}</title>
  <style>
    :root { --bg:#090c12; --card:#111622; --card2:#161d2d; --border:#243047; --fg:#eef3fb; --muted:#8ea0bc; --blue:#38bdf8; --green:#34d399; --amber:#fbbf24; --red:#f87171; --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; --sans:Inter,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--fg); font-family:var(--sans); padding:22px; }
    .wrap { max-width:980px; margin:0 auto; display:grid; gap:16px; }
    header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; padding:14px 18px; background:var(--card); border:1px solid var(--border); border-radius:12px; }
    h1 { margin:0; font-size:18px; }
    .pill { font-family:var(--mono); font-size:11.5px; padding:4px 10px; border-radius:999px; background:rgba(52,211,153,.12); color:var(--green); border:1px solid rgba(52,211,153,.3); }
    .grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:15px; display:flex; flex-direction:column; gap:10px; }
    .card h2 { margin:0; font-size:14px; display:flex; justify-content:space-between; align-items:center; }
    .muted { color:var(--muted); font-size:12.5px; }
    .row { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 10px; background:var(--card2); border:1px solid var(--border); border-radius:8px; font-size:13px; }
    code, pre { margin:0; font-family:var(--mono); font-size:11.5px; color:var(--blue); background:#070a0f; border:1px solid #1e293d; border-radius:7px; padding:8px 10px; overflow-x:auto; white-space:pre-wrap; word-break:break-all; }
    button { font-family:var(--sans); font-size:12px; font-weight:600; padding:6px 11px; border-radius:7px; border:1px solid var(--border); background:var(--card2); color:var(--fg); cursor:pointer; }
    button:hover { border-color:var(--blue); }
    button.ok { background:rgba(52,211,153,.14); border-color:rgba(52,211,153,.4); color:var(--green); }
    button.deny { background:rgba(248,113,113,.12); border-color:rgba(248,113,113,.4); color:var(--red); }
    @media (max-width:780px) { .grid { grid-template-columns:1fr; } }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>AgentLinx Mission Control · room <span style="color:var(--blue)">${opts.room}</span></h1>
        <div class="muted">v${getVersion()} · Hub <code>wss://${opts.endpoint}</code> · MCP <code>${opts.mcpUrl}</code></div>
      </div>
      <span class="pill">${pqCapable ? "🔒 PQ TLS 1.3 (X25519MLKEM768)" : "🔒 TLS 1.3 (X25519)"}</span>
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
      <h2>Quick Connect &amp; Fresh Invite <button id="btn-invite" class="ok">+ Mint Fresh 5-Min Invite</button></h2>
      <div class="muted">1. Local agent (Claude Code / Codex):</div>
      <code>claude mcp add agentlinx -- npx -y agentlinx-mcp --rooms</code>
      <div class="muted">2. Quick remote agent (Streamable HTTPS MCP, zero install):</div>
      <code id="https-snippet">claude mcp add --transport http agentlinx "${opts.mcpUrl}?as=agent-2" --header "Authorization: Bearer ${opts.mcpToken}"</code>
      <div class="muted">3. Full remote peer (mTLS join — click "Mint Fresh 5-Min Invite" above):</div>
      <code id="invite-box">Click "Mint Fresh 5-Min Invite" to generate a one-time 5-minute join command.</code>
    </section>

    <section class="card">
      <h2>Standby Worker Prompt (1-Click Copy) <button id="btn-copy-standby">Copy Prompt</button></h2>
      <div class="muted">Paste this into any Codex, Cursor, or Claude Code window to turn it into a responsive worker:</div>
      <pre id="standby-prompt">${standbyPrompt}</pre>
    </section>
  </div>

  <script>
    const CSRF = ${JSON.stringify(csrfToken)};
    async function post(url, body = {}) {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentLinx-Ui-Token": CSRF },
        body: JSON.stringify(body),
      });
      return r.json();
    }

    async function refresh() {
      try {
        const res = await fetch("/api/state");
        const d = await res.json();
        const peers = d.peers || [];
        document.getElementById("peer-count").textContent = peers.length + " online";
        const pBox = document.getElementById("peers-list");
        pBox.innerHTML = "";
        if (peers.length === 0) {
          pBox.innerHTML = '<div class="muted">Waiting for agents to join...</div>';
        } else {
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
        }

        const held = d.held || [];
        document.getElementById("held-count").textContent = held.length + " held";
        const hBox = document.getElementById("held-list");
        hBox.innerHTML = "";
        if (held.length === 0) {
          hBox.innerHTML = '<div class="muted">No messages waiting for approval.</div>';
        } else {
          for (const h of held) {
            const row = document.createElement("div");
            row.className = "row";
            const lbl = document.createElement("span");
            lbl.textContent = h.from + " → " + h.to + " (" + h.chars + " chars)";
            const btns = document.createElement("span");
            const okBtn = document.createElement("button");
            okBtn.className = "ok";
            okBtn.textContent = "Release";
            okBtn.onclick = async () => { await post("/api/held/release", { id: h.id }); refresh(); };
            const denyBtn = document.createElement("button");
            denyBtn.className = "deny";
            denyBtn.style.marginLeft = "6px";
            denyBtn.textContent = "Deny";
            denyBtn.onclick = async () => { await post("/api/held/deny", { id: h.id }); refresh(); };
            btns.append(okBtn, denyBtn);
            row.append(lbl, btns);
            hBox.appendChild(row);
          }
        }
      } catch {}
    }

    document.getElementById("btn-invite").addEventListener("click", async () => {
      const res = await post("/api/invite");
      if (res.ok && res.joinCommand) {
        document.getElementById("invite-box").textContent = res.joinCommand;
      }
    });

    document.getElementById("btn-copy-standby").addEventListener("click", async (e) => {
      try {
        await navigator.clipboard.writeText(document.getElementById("standby-prompt").textContent);
        e.target.textContent = "Copied ✓";
        setTimeout(() => { e.target.textContent = "Copy Prompt"; }, 1200);
      } catch {}
    });

    refresh();
    setInterval(refresh, 2000);
  </script>
</body>
</html>`;
}

export async function startUpUi(opts: UpUiOptions): Promise<UpUiHandle> {
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const requestedPort = opts.port ?? DEFAULT_UP_UI_PORT;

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
      const html = renderDashboardHtml(opts, csrfToken);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      const peers = opts.node.getConnectedTerminalsList().map((p) => ({
        name: p.name,
        workspaceLabel: p.workspaceLabel,
        isSelf: p.isSelf === true,
      }));
      const held = opts.node.getHeldMessages().map((h) => ({
        id: h.id,
        from: h.from,
        to: h.to,
        chars: h.chars,
        heldAt: h.heldAt,
      }));
      writeJson(res, 200, {
        ok: true,
        room: opts.room,
        roomId: opts.node.roomId,
        pqCapable: isPostQuantumKeyExchange(getPreferredEcdhCurve()),
        peers,
        held,
      });
      return;
    }

    if (req.method === "POST") {
      const headerToken = typeof req.headers["x-agentlinx-ui-token"] === "string" ? req.headers["x-agentlinx-ui-token"] : "";
      const a = Buffer.from(headerToken, "utf8");
      const b = Buffer.from(csrfToken, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        writeJson(res, 403, { error: "Missing or invalid CSRF token" });
        return;
      }

      if (url.pathname === "/api/invite") {
        const inv = createInvite(opts.node.identity, { expiresInMs: 5 * 60_000, endpoint: opts.endpoint });
        const joinCommand =
          `AGENTLINX_INVITE_CODE=${inv.secret} npx -y agentlinx join ${opts.endpoint} - ${opts.node.identity.fingerprint} --omp-dir ~/.agentlinx/rooms/${opts.room} --room ${opts.room}`;
        writeJson(res, 200, { ok: true, expiresAt: inv.expiresAt, joinCommand });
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
  const url = `http://127.0.0.1:${actualPort}/`;

  let stopped = false;
  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    server.closeAllConnections?.();
    await Promise.race([
      new Promise<void>((resolve) => { server.close(() => resolve()); }),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }

  return { url, port: actualPort, stop };
}
