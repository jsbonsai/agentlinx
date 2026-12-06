#!/usr/bin/env node

// `npm run demo`: the AgentLinx web UI on simulated data.
//
// It serves the built app in ../ui-dist exactly as it is. With no session in the page, the app
// runs its own simulator, so this is the same interface `agentlinx up --ui` shows, with a room
// that does not exist. The homepage comes from the website build in ../site (`npm run
// build:site`). Loopback only, static files only, nothing to authenticate.
//
//   npm run demo                  http://127.0.0.1:47981/
//   npm run demo -- --port 5000
//   ...?state=held                open with a message waiting on the owner
//   ...?show=add                  open with the Add-agent drawer
//   ...?layout=bento              the tile layout
//   .../home.html                 the public homepage, as GitHub Pages serves it from site/

import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "ui-dist");
const SITE = join(ROOT, "site");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const portFlag = process.argv.indexOf("--port");
const port = portFlag === -1 ? 47981 : Number(process.argv[portFlag + 1]);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("--port must be an integer 0-65535");
  process.exit(2);
}

const server = createServer((req, res) => {
  const bound = server.address();
  const host = String(req.headers.host || "").toLowerCase();
  if (host !== `127.0.0.1:${bound.port}` && host !== `localhost:${bound.port}`) {
    res.writeHead(403).end();
    return;
  }
  const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
  // Two shapes only: the page, and a flat file name under assets/. Never a path from the request.
  const asset = /^\/assets\/([A-Za-z0-9][A-Za-z0-9._-]{0,120})$/.exec(pathname);
  // Asset names are content-hashed, so the app's and the website's never collide: look in both.
  const file =
    pathname === "/" || pathname === "/index.html" ? join(DIST, "index.html")
    : pathname === "/home" || pathname === "/home.html" ? join(SITE, "index.html")
    : pathname === "/favicon.svg" ? join(SITE, "favicon.svg")
    : asset ? [join(DIST, "assets", asset[1]), join(SITE, "assets", asset[1])].find((f) => existsSync(f)) ?? join(DIST, "assets", asset[1])
    : null;
  if (req.method !== "GET" || !file) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = readFileSync(file);
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(body);
  } catch {
    res.writeHead(asset ? 404 : 500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(asset ? "" : "Not built in this checkout. Run `npm run build:web` (the app) or `npm run build:site` (the homepage) once.\n");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`AgentLinx demo (simulated room): http://127.0.0.1:${server.address().port}/`);
  console.log(`Homepage:                        http://127.0.0.1:${server.address().port}/home.html`);
  console.log("Ctrl-C stops it.");
});
