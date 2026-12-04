#!/usr/bin/env node
// Local loopback server for the AgentLinx interactive demo UI (`npm run demo`).
// Serves demo/index.html and exposes GET /api/run-live (SSE) to stream a real
// `scripts/simulate-teams.mjs` run (real TLS 1.3 hubs, bwrap, unshare, HTTPS MCP) into the UI.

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

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const html = fs.readFileSync(HTML_PATH, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/run-live") {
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
      send({ type: "done", code: code ?? 1 });
      res.end();
    });
    req.on("close", () => {
      try {
        child.kill("SIGTERM");
      } catch {}
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`AgentLinx Interactive Demo running at http://127.0.0.1:${PORT}/`);
  console.log("Click 'Run Real Live Mesh' in the UI to stream a real TLS 1.3 + bwrap + HTTPS MCP run.");
});
