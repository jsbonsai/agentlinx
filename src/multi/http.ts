// Streamable HTTP / HTTPS MCP transport for AgentLinx (MCP spec 2025-06-18).
//
// Lets any MCP host that supports remote/HTTP MCP servers (Claude Code `claude mcp add --transport http`,
// Codex CLI, Cursor, etc.) talk to one or many AgentLinx rooms over HTTPS (or localhost HTTP).
//
// Security invariants:
// - Binds 127.0.0.1 by default (loopback). Non-loopback binds require explicit `--host` + TLS (`https`).
// - Requires a high-entropy Bearer token on every `/mcp` request, compared with `crypto.timingSafeEqual`.
// - Validates `Origin` header (rejects cross-origin browser requests to prevent DNS rebinding / CSRF).
// - Uses the existing device X.509 certificate + key for HTTPS by default, or operator-supplied `--tls-cert`/`--tls-key`.
// - Never creates or joins rooms; delegates tool execution to `createMultiRuntime`.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { isLoopbackBind } from "../config.js";
import { getOrCreateDeviceIdentity } from "../identity.js";
import { createMultiRuntime, MAX_FRAME_BYTES, type MultiServerOptions } from "./server.js";

export interface HttpMcpOptions extends MultiServerOptions {
  /** Bind address. Defaults to 127.0.0.1. */
  host?: string;
  /** Port to listen on (0 for ephemeral). Defaults to 47910. */
  port?: number;
  /** Use HTTPS (default true). Plain HTTP is only permitted on loopback. */
  tls?: boolean;
  /** Optional custom TLS certificate PEM path (defaults to the first room's device cert, or a fresh self-signed cert). */
  tlsCertPath?: string;
  /** Optional custom TLS private key PEM path. */
  tlsKeyPath?: string;
  /** Bearer token required on Authorization header. If omitted, a random 32-byte hex token is generated. */
  token?: string;
  /** State dir to load TLS identity from when tlsCertPath/tlsKeyPath are not provided. */
  tlsIdentityDir?: string;
  /** Diagnostic logger (stderr). */
  log?: (message: string) => void;
}

export interface HttpMcpHandle {
  url: string;
  host: string;
  port: number;
  protocol: "https" | "http";
  token: string;
  fingerprint: string | null;
  stop(): Promise<void>;
}

export const DEFAULT_HTTP_MCP_PORT = 47910;

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // Non-browser MCP clients omit Origin.
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
  } catch {
    return false;
  }
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    ...extraHeaders,
  });
  res.end(payload);
}

export async function startHttpMcpServer(options: HttpMcpOptions): Promise<HttpMcpHandle> {
  const host = (options.host || "127.0.0.1").trim();
  const port = options.port ?? DEFAULT_HTTP_MCP_PORT;
  const useTls = options.tls !== false;
  const log = options.log ?? ((msg: string) => {
    try {
      process.stderr.write(`[agentlinx-mcp-http] ${msg}\n`);
    } catch {}
  });

  if (!useTls && !isLoopbackBind(host)) {
    throw new Error(`Refusing plain HTTP on non-loopback host "${host}". Use HTTPS (default) for non-loopback binds.`);
  }

  const token = options.token?.trim() || crypto.randomBytes(32).toString("hex");
  const core = createMultiRuntime(options, log);
  const sessions = new Set<string>();

  const requestListener = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    // Minimal unauthenticated health check (no room names, no secrets).
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      writeJson(res, 200, { ok: true, service: "agentlinx-mcp", version: core.version });
      return;
    }

    if (reqUrl.pathname !== "/mcp") {
      writeJson(res, 404, { error: "Not found. MCP endpoint is /mcp." });
      return;
    }

    if (!isAllowedOrigin(req.headers.origin)) {
      writeJson(res, 403, { error: "Origin not permitted" });
      return;
    }

    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer || !timingSafeTokenEqual(bearer, token)) {
      writeJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": 'Bearer realm="agentlinx-mcp"' });
      return;
    }

    if (req.method === "DELETE") {
      const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : "";
      if (sid) sessions.delete(sid);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "GET") {
      // Stateless/request-response Streamable HTTP: no server-initiated SSE push stream yet.
      writeJson(res, 405, { error: "SSE stream not offered; send JSON-RPC requests via POST /mcp" }, { Allow: "POST, DELETE" });
      return;
    }

    if (req.method !== "POST") {
      writeJson(res, 405, { error: "Method not allowed" }, { Allow: "POST, DELETE" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req, MAX_FRAME_BYTES);
    } catch (err: unknown) {
      writeJson(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: err instanceof Error ? err.message : "Payload too large" } });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    const isInit = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && (parsed as Record<string, unknown>).method === "initialize";
    const incomingSid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
    if (!isInit && incomingSid && !sessions.has(incomingSid)) {
      writeJson(res, 404, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unknown or expired MCP session" } });
      return;
    }

    const reply = await core.handleJsonRpc(parsed);
    if (reply === null) {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const headers: Record<string, string> = {};
    if (isInit && !("error" in reply)) {
      const sid = crypto.randomUUID();
      sessions.add(sid);
      headers["Mcp-Session-Id"] = sid;
    } else if (incomingSid) {
      headers["Mcp-Session-Id"] = incomingSid;
    }
    writeJson(res, 200, reply, headers);
  };

  let server: http.Server | https.Server;
  let fingerprint: string | null = null;
  if (useTls) {
    let certPem: string;
    let keyPem: string;
    if (options.tlsCertPath && options.tlsKeyPath) {
      certPem = fs.readFileSync(options.tlsCertPath, "utf8");
      keyPem = fs.readFileSync(options.tlsKeyPath, "utf8");
    } else {
      const idDir = options.tlsIdentityDir || options.rooms[0]?.dir;
      const identity = getOrCreateDeviceIdentity(idDir);
      certPem = identity.certPem;
      keyPem = identity.keyPem;
      fingerprint = identity.fingerprint;
    }
    server = https.createServer({ cert: certPem, key: keyPem, minVersion: "TLSv1.3" }, (req, res) => {
      void requestListener(req, res).catch((err: unknown) => {
        log(`request error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) writeJson(res, 500, { error: "Internal server error" });
      });
    });
  } else {
    server = http.createServer((req, res) => {
      void requestListener(req, res).catch((err: unknown) => {
        log(`request error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) writeJson(res, 500, { error: "Internal server error" });
      });
    });
  }

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => {
      server.off("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const protocol: "https" | "http" = useTls ? "https" : "http";
  const displayHost = host.includes(":") ? `[${host}]` : host;
  const url = `${protocol}://${displayHost}:${actualPort}/mcp`;
  log(`listening on ${url} (${options.rooms.length} room(s): ${core.roomNames()})`);

  let stopped = false;
  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    sessions.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await core.stop();
  }

  return { url, host, port: actualPort, protocol, token, fingerprint, stop };
}
