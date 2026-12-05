#!/usr/bin/env node
// Local loopback HTTP server for the AgentLinx interactive demo UI (`npm run demo`).
// Serves demo/index.html on http://127.0.0.1:47980/ and exposes GET /api/run-live (SSE)
// protected by strict loopback Host check, Sec-Fetch-Site/Origin CSRF protection,
// and an activeChild single-flight lock with SIGKILL fallback.

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEMO_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(DEMO_DIR, "..");
const HTML_PATH = path.join(DEMO_DIR, "index.html");
const SIM_SCRIPT = path.join(REPO, "scripts", "simulate-teams.mjs");
const PORT = Number(process.env.AGENTLINX_DEMO_PORT || 47980);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

let activeChild = null;

function isTrustedDemoRequest(req) {
  const host = String(req.headers.host || "").trim().toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return false;
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin") return false;
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return false;
  const referer = req.headers.referer;
  if (referer) {
    try {
      if (!ALLOWED_ORIGINS.has(new URL(referer).origin)) return false;
    } catch {
      return false;
    }
  }
  // Require at least one same-origin browser signal (Sec-Fetch-Site or Referer) for EventSource GET.
  if (!fetchSite && !referer && !origin) return false;
  return true;
}

const server = http.createServer((req, res) => {
  const host = String(req.headers.host || "").trim().toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Invalid Host header");
    return;
  }

  let url;
  try {
    url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Bad request");
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const html = fs.readFileSync(HTML_PATH, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(html);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/run-live") {
    if (!isTrustedDemoRequest(req)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Cross-origin or untrusted request rejected" }));
      return;
    }
    if (activeChild !== null) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "A live simulation is already running" }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    const send = (obj) => {
      try {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      } catch {}
    };
    const child = spawn(process.execPath, [SIM_SCRIPT], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;
    let killTimer = null;
    const maxRunTimer = setTimeout(() => {
      if (activeChild === child) {
        send({ type: "line", text: "Simulation exceeded 120s timeout; stopping." });
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          if (activeChild === child) {
            try { child.kill("SIGKILL"); } catch {}
          }
        }, 3_000);
        killTimer.unref?.();
      }
    }, 120_000);
    maxRunTimer.unref?.();

    const pipeLines = (stream) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) send({ type: "line", text: line });
        }
      });
    };
    pipeLines(child.stdout);
    pipeLines(child.stderr);
    child.on("close", (code) => {
      clearTimeout(maxRunTimer);
      clearTimeout(killTimer);
      if (activeChild === child) activeChild = null;
      send({ type: "done", code: code ?? 1 });
      res.end();
    });
    req.on("close", () => {
      if (activeChild === child) {
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          if (activeChild === child) {
            try { child.kill("SIGKILL"); } catch {}
          }
        }, 3_000);
        killTimer.unref?.();
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});
server.headersTimeout = 15_000;
server.keepAliveTimeout = 10_000;
server.on("error", (err) => {
  console.error(`Demo server error: ${err.message}`);
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`AgentLinx Interactive Demo listening at http://127.0.0.1:${PORT}/`);
});
