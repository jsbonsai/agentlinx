// Streamable HTTP / HTTPS MCP transport for AgentLinx (MCP spec 2025-06-18).
//
// Lets any MCP host that supports remote/HTTP MCP servers (Claude Code `claude mcp add --transport http`,
// Codex CLI, Cursor, etc.) talk to one or many AgentLinx rooms over HTTPS (or localhost HTTP).
//
// Multi-client support:
// - Clients connecting to `/mcp` with no identity query/header share the default terminal name.
// - Clients connecting to `/mcp?as=<agentName>` (or `X-AgentLinx-Name: <agentName>`) each get an
//   isolated MultiMcpRuntime, their own hub connection/name, and their own message/wait queue,
//   so multiple agents on a LAN or tailnet can hook up to one HTTPS MCP server without colliding.
//
// Security invariants:
// - Binds 127.0.0.1 by default (loopback). Non-loopback binds require HTTPS; wildcard binds (0.0.0.0/::)
//   require explicit `allowAnyInterface: true` (Invariant 30).
// - TLS 1.3 with hybrid post-quantum key exchange (`X25519MLKEM768:X25519:P-256` on OpenSSL 3.5+).
// - Requires a high-entropy Bearer token on every `/mcp` request, compared with `crypto.timingSafeEqual`.
// - Validates `Origin` header (rejects cross-origin browser requests to prevent DNS rebinding / CSRF).
// - Bounded sessions (MAX_SESSIONS = 256) and idle TTL sweep that evicts inactive runtimes.
// - Never creates or joins rooms; delegates tool execution to `createMultiRuntime`.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { isLoopbackBind, isWildcardBind } from "../config.js";
import { getOrCreateDeviceIdentity } from "../identity.js";
import { getPreferredEcdhCurve } from "../tls.js";
import { createMultiRuntime, MAX_FRAME_BYTES, type MultiMcpRuntime, type MultiServerOptions } from "./server.js";

const AGENT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const MAX_HTTP_IDENTITIES = 16;
const MAX_SESSIONS = 256;
const SESSION_IDLE_MS = 30 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export interface HttpMcpOptions extends MultiServerOptions {
  /** Bind address. Defaults to 127.0.0.1. */
  host?: string;
  /** Port to listen on (0 for ephemeral). Defaults to 47910. */
  port?: number;
  /** Use HTTPS (default true). Plain HTTP is only permitted on loopback. */
  tls?: boolean;
  /** Permit wildcard 0.0.0.0 / :: bind (Invariant 30). */
  allowAnyInterface?: boolean;
  /** Optional custom TLS certificate PEM path (defaults to the first room's device cert). */
  tlsCertPath?: string;
  /** Optional custom TLS private key PEM path. */
  tlsKeyPath?: string;
  /** Bearer token required on Authorization header. If omitted, a random 32-byte hex token is generated. */
  /** Optional hook to provision an isolated per-agent state dir & least-privilege identity for `?as=<name>`. */
  provisionAgentRooms?: (agentName: string) => MultiServerOptions["rooms"];
  /**
   * Every client must name itself (`?as=<name>`); there is no shared default identity. Used by
   * `agentlinx up`, so the room never holds a peer that nobody is behind.
   */
  requireAgentName?: boolean;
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

interface SessionEntry {
  runtimeKey: string;
  lastSeenAt: number;
}

interface RuntimeEntry {
  runtime: MultiMcpRuntime;
  lastSeenAt: number;
}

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
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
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
    "Content-Security-Policy": "default-src 'none'",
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
  if (isWildcardBind(host) && options.allowAnyInterface !== true) {
    throw new Error(`Refusing wildcard bind "${host}" without --allow-any-interface.`);
  }
  if (Boolean(options.tlsCertPath) !== Boolean(options.tlsKeyPath)) {
    throw new Error("Both --tls-cert and --tls-key must be provided together.");
  }

  const token = options.token?.trim() || crypto.randomBytes(32).toString("hex");
  const runtimes = new Map<string, RuntimeEntry>();
  const sessions = new Map<string, SessionEntry>();

  let defaultCore: MultiMcpRuntime | null = null;

  function ensureDefaultRuntime(): MultiMcpRuntime {
    if (!defaultCore) {
      defaultCore = createMultiRuntime(options, log);
      runtimes.set("__default__", { runtime: defaultCore, lastSeenAt: Date.now() });
    }
    return defaultCore;
  }

  function getRuntimeForAgent(agentName: string | null): { key: string; runtime: MultiMcpRuntime } | { error: string; status: number } {
    const now = Date.now();
    if (!agentName) {
      if (options.requireAgentName) {
        return { status: 400, error: "Name this agent: add ?as=<name> to the MCP URL (or send X-AgentLinx-Name)" };
      }
      const rt = ensureDefaultRuntime();
      runtimes.get("__default__")!.lastSeenAt = now;
      return { key: "__default__", runtime: rt };
    }
    if (!options.provisionAgentRooms) {
      return { status: 400, error: "Per-client ?as=<name> requires isolated guest provisioning (use `agentlinx up`)" };
    }
    if (!AGENT_NAME_RE.test(agentName)) {
      return { status: 400, error: `Invalid agent name "${agentName}"; must match ${AGENT_NAME_RE}` };
    }
    const existing = runtimes.get(agentName);
    if (existing) {
      existing.lastSeenAt = now;
      return { key: agentName, runtime: existing.runtime };
    }
    if (runtimes.size >= MAX_HTTP_IDENTITIES) {
      return { status: 429, error: `Maximum concurrent HTTP MCP identities (${MAX_HTTP_IDENTITIES}) reached` };
    }
    let agentRooms: MultiServerOptions["rooms"];
    try {
      agentRooms = options.provisionAgentRooms(agentName);
    } catch (err: unknown) {
      return { status: 429, error: err instanceof Error ? err.message : String(err) };
    }
    const rt = createMultiRuntime({ ...options, rooms: agentRooms }, (m) => log(`[as=${agentName}] ${m}`));
    runtimes.set(agentName, { runtime: rt, lastSeenAt: now });
    return { key: agentName, runtime: rt };
  }

  function maybeEvictRuntime(key: string): void {
    if (key === "__default__") return;
    for (const s of sessions.values()) {
      if (s.runtimeKey === key) return;
    }
    const entry = runtimes.get(key);
    if (entry) {
      runtimes.delete(key);
      void entry.runtime.stop().catch(() => {});
    }
  }

  const requestListener = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const rawUrl = req.url || "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      writeJson(res, 400, { error: "Malformed request target" });
      return;
    }
    let reqUrl: URL;
    try {
      reqUrl = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      writeJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    // Minimal unauthenticated health check (no room names, no secrets).
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      writeJson(res, 200, { ok: true, service: "agentlinx-mcp", version: ensureDefaultRuntime().version });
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
      const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
      if (sid) {
        const sess = sessions.get(sid);
        sessions.delete(sid);
        if (sess) maybeEvictRuntime(sess.runtimeKey);
      }
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "GET") {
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
    const queryAs = reqUrl.searchParams.get("as")?.trim() || null;
    const headerAs = typeof req.headers["x-agentlinx-name"] === "string" ? req.headers["x-agentlinx-name"].trim() || null : null;
    const requestedAs = queryAs ?? headerAs;

    let runtimeKey: string;
    let runtime: MultiMcpRuntime;

    if (!isInit && incomingSid) {
      const sess = sessions.get(incomingSid);
      if (!sess || !runtimes.has(sess.runtimeKey)) {
        writeJson(res, 404, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unknown or expired MCP session" } });
        return;
      }
      if (requestedAs && requestedAs !== sess.runtimeKey) {
        writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32602, message: "Session identity does not match requested agent name" } });
        return;
      }
      sess.lastSeenAt = Date.now();
      const rtEntry = runtimes.get(sess.runtimeKey)!;
      rtEntry.lastSeenAt = sess.lastSeenAt;
      runtimeKey = sess.runtimeKey;
      runtime = rtEntry.runtime;
    } else {
      const resolved = getRuntimeForAgent(requestedAs);
      if ("error" in resolved) {
        writeJson(res, resolved.status, { jsonrpc: "2.0", id: null, error: { code: -32602, message: resolved.error } });
        return;
      }
      runtimeKey = resolved.key;
      runtime = resolved.runtime;
    }

    const reply = await runtime.handleJsonRpc(parsed);
    if (reply === null) {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const headers: Record<string, string> = {};
    if (isInit && !("error" in reply)) {
      if (incomingSid) sessions.delete(incomingSid);
      // Evict oldest session if at cap.
      if (sessions.size >= MAX_SESSIONS) {
        let oldestSid: string | null = null;
        let oldestAt = Infinity;
        for (const [k, v] of sessions) {
          if (v.lastSeenAt < oldestAt) {
            oldestAt = v.lastSeenAt;
            oldestSid = k;
          }
        }
        if (oldestSid) {
          const evicted = sessions.get(oldestSid);
          sessions.delete(oldestSid);
          if (evicted) maybeEvictRuntime(evicted.runtimeKey);
        }
      }
      const sid = crypto.randomUUID();
      sessions.set(sid, { runtimeKey, lastSeenAt: Date.now() });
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
    server = https.createServer(
      { cert: certPem, key: keyPem, minVersion: "TLSv1.3", ecdhCurve: getPreferredEcdhCurve() },
      (req, res) => {
        void requestListener(req, res).catch((err: unknown) => {
          log(`request error: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) writeJson(res, 500, { error: "Internal server error" });
        });
      },
    );
  } else {
    server = http.createServer((req, res) => {
      void requestListener(req, res).catch((err: unknown) => {
        log(`request error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) writeJson(res, 500, { error: "Internal server error" });
      });
    });
  }

  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 10_000;

  // Bind the listener BEFORE spawning room child processes so a port conflict never leaks children.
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

  // Invariant 21: keep an ongoing error listener attached after startup.
  server.on("error", (err) => {
    log(`server error: ${err.message}`);
  });

  // Start default runtime now that the port is bound.
  const roomList = options.rooms.map((r) => r.name).join(", ");
  if (!options.requireAgentName) ensureDefaultRuntime();

  const sweeper = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    const touchedKeys = new Set<string>();
    for (const [sid, sess] of sessions) {
      if (sess.lastSeenAt < cutoff) {
        sessions.delete(sid);
        touchedKeys.add(sess.runtimeKey);
      }
    }
    for (const key of touchedKeys) maybeEvictRuntime(key);
    for (const [key, entry] of runtimes) {
      if (key !== "__default__" && entry.lastSeenAt < cutoff) {
        maybeEvictRuntime(key);
      }
    }
  }, SWEEP_INTERVAL_MS);
  sweeper.unref?.();

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const protocol: "https" | "http" = useTls ? "https" : "http";
  const displayHost = host.includes(":") ? `[${host}]` : host;
  const url = `${protocol}://${displayHost}:${actualPort}/mcp`;
  log(`listening on ${url} (${options.rooms.length} room(s): ${roomList})`);

  let stopped = false;
  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    clearInterval(sweeper);
    sessions.clear();
    // Stop runtimes first to unblock any in-flight `link_wait` POSTs before closing the HTTP server.
    await Promise.all([...runtimes.values()].map((e) => e.runtime.stop().catch(() => {})));
    runtimes.clear();
    server.closeAllConnections?.();
    await Promise.race([
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
  }

  return { url, host, port: actualPort, protocol, token, fingerprint, stop };
}
