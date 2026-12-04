#!/usr/bin/env node
// Local loopback HTTP server for the AgentLinx interactive demo UI (`npm run demo`).
// Serves demo/index.html on http://127.0.0.1:47980/ and exposes GET /api/run-live (SSE)
// protected by same-origin validation + single-flight concurrency lock.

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

let activeRun = false;

function isSameLoopbackOrigin(req) {
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  const allowed = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
  if (origin && !allowed.has(origin)) return false;
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!allowed.has(refOrigin)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const server = http.createServer((req, res) => {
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
    if (!isSameLoopbackOrigin(req)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Cross-origin request rejected" }));
      return;
    }
    if (activeRun) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "A live simulation is already running" }));
      return;
    }
    activeRun = true;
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
      activeRun = false;
      send({ type: "done", code: code ?? 1 });
      res.end();
    });
    req.on("close", () => {
      activeRun = false;
      try {
        child.kill("SIGTERM");
      } catch {}
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.on("error", (err) => {
  console.error(`Demo server error: ${err.message}`);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`AgentLinx Interactive Demo listening at http://127.0.0.1:${PORT}/`);
});
