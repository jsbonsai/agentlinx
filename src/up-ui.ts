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
 *   - the page loads nothing from the network: scripts, styles and fonts come from this server
 *     only (`script-src 'self'`), and the only thing it may connect to is this server.
 *
 * The page itself is the built web app in `ui-dist/` (source in `web/`). This file serves those
 * static files and the API they call; it renders no HTML of its own. The same build, opened
 * without a session (a static host, `npm run demo`), runs on simulated data.
 *
 * Data flow. Nothing here polls. The hub publishes events to an `EventBus` the moment they
 * happen; `/api/events` is a Server-Sent Events stream that sends one snapshot on connect and a
 * fresh one after each event. A browser tab that is closed costs nothing; one that is open is
 * current to the event, not to the last tick.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getVersion } from "./command-registry.mjs";
import { type EventBus } from "./events.js";
import { createInvite, type DevicePermissions, loadPairedDevices } from "./identity.js";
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
  /** The room's state directory: where its paired-device store and guest identities live. */
  stateDir: string;
  /** The chat-only guest command, present only when the MCP endpoint has a publicly trusted cert. */
  guestSnippet?: string | null;
  /** How printed commands invoke the CLI (`npx -y agentlinx`, or `agentlinx` from a checkout). */
  cli?: string;
  /** Capabilities every invite minted here carries, and the matching join-line suffix. */
  inviteGrant?: Record<string, boolean>;
  joinSuffix?: string;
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
const BACKLOG_EVENTS = 40;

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

/** Where the built web app lives, relative to this file: `<package>/ui-dist`. */
const UI_DIST = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "ui-dist");

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; "
  + "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** What the dashboard may switch for a device. Mirrors the invite ceiling: never exec. */
const UI_GRANTS: Record<string, (keyof DevicePermissions)[]> = {
  read: ["inspectMetadata", "readContent", "readDiff"],
  files: ["fileInbox"],
};

export async function startUpUi(opts: UpUiOptions): Promise<UpUiHandle> {
  const accessKey = crypto.randomBytes(24).toString("base64url");
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const requestedPort = opts.port ?? DEFAULT_UP_UI_PORT;
  const streams = new Set<http.ServerResponse>();
  const startedAt = Date.now();
  const cli = opts.cli ?? "npx -y agentlinx";
  const hubPrincipal = opts.node.identity.principalId;

  function snapshot(): Record<string, unknown> {
    const store = [...loadPairedDevices(opts.stateDir).values()];
    const byPrincipal = new Map(store.map((d) => [d.principalId, d]));
    const isGuest = (name: string): boolean => {
      try {
        return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name) && fs.existsSync(path.join(opts.stateDir, "http-guests", name));
      } catch {
        return false;
      }
    };
    const terminals = opts.node.getConnectedTerminalsList()
      // The CLI connects as a short-lived sibling for each command; it is not an agent. The hub
      // marks only that (its own device AND the CLI's name), so a paired device cannot hide from
      // the dashboard by choosing the name.
      .filter((t) => !t.ephemeral);
    const online = new Set(terminals.map((t) => t.principalId));
    return {
      ok: true,
      version: getVersion(),
      room: opts.room,
      cli,
      startedAt,
      hub: {
        name: opts.node.terminalName,
        endpoint: opts.endpoint,
        reach: opts.node.networkMode,
        loopbackOnly: opts.node.bindPlan.loopbackOnly === true,
        fingerprint: opts.node.identity.fingerprint,
        holdEvery: opts.node.holdEvery,
        postQuantum: isPostQuantumKeyExchange(getPreferredEcdhCurve()),
      },
      agents: terminals.map((t) => {
        const device = byPrincipal.get(t.principalId);
        const local = t.principalId === hubPrincipal;
        return {
          name: t.name,
          workspace: t.workspaceLabel ?? null,
          kind: t.isSelf === true ? "hub" : local ? "local" : device && isGuest(device.deviceName) ? "guest" : "remote",
          // `local` is decided by the key the connection proved, never by a name: a remote
          // device may call itself anything, including "this machine".
          local,
          machine: local ? "this machine" : device?.deviceName ?? "unknown device",
          principalId: t.principalId,
        };
      }),
      devices: store.map((d) => ({
        principalId: d.principalId,
        name: d.deviceName,
        online: online.has(d.principalId),
        guest: isGuest(d.deviceName),
        pairedAt: d.pairedAt,
        can: {
          message: d.permissions.message === true,
          read: UI_GRANTS.read.every((k) => d.permissions[k] === true),
          files: d.permissions.fileInbox === true,
          exec: d.permissions.execRequest === true,
        },
      })),
      held: opts.node.getHeldMessages().map((h) => ({
        id: h.id,
        from: h.from,
        to: h.to,
        chars: h.chars,
        heldAt: h.heldAt,
        expiresAt: h.expiresAt,
      })),
      inviteGrant: Object.keys(opts.inviteGrant ?? {}),
      guestCommand: opts.guestSnippet ?? null,
      lastEventId: opts.events.lastId,
    };
  }

  function sendStatic(res: http.ServerResponse, file: string, extraHeaders: Record<string, string>): void {
    let body: Buffer;
    try {
      body = fs.readFileSync(file);
    } catch {
      writeJson(res, 404, { error: "Not found" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": body.length,
      ...extraHeaders,
    });
    res.end(body);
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
      let html: string;
      try {
        html = fs.readFileSync(path.join(UI_DIST, "index.html"), "utf8");
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("AgentLinx dashboard: the web UI is not built in this checkout. Run `npm run build:web` once.\n");
        return;
      }
      // The session token rides in the page that only the key holder can fetch. It is hex, so
      // it needs no escaping, and the app reads it from this tag.
      html = html.replace("<!--agentlinx-session-->", `<meta name="agentlinx-session" content="${sessionToken}">`);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": PAGE_CSP,
      });
      res.end(html);
      return;
    }

    // The app's own code, styles and fonts: public, static, and never a path the request chose.
    if (req.method === "GET" && url.pathname.startsWith("/assets/")) {
      const name = url.pathname.slice("/assets/".length);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(name) || name.includes("..")) {
        writeJson(res, 404, { error: "Not found" });
        return;
      }
      sendStatic(res, path.join(UI_DIST, "assets", name), { "Cache-Control": "public, max-age=3600" });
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
      // What happened just before this tab opened, so the activity list is not blank on arrival.
      // Sent as one frame of its own kind: the app lists it and animates none of it.
      push("backlog", opts.events.recent(BACKLOG_EVENTS).map((e) => ({ id: e.id, at: e.at, event: e.data })));
      const sub = opts.events.subscribe((event) => {
        push("hub", { id: event.id, at: event.at, event: event.data }, event.id);
        // A routed message changes nothing a snapshot shows; everything else may.
        if (event.data.event !== "routed") push("state", snapshot(), event.id);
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
        const inv = createInvite(opts.node.identity, { expiresInMs: 5 * 60_000, endpoint: opts.endpoint, grant: opts.inviteGrant });
        const ticket = encodeJoinTicket({
          endpoint: opts.endpoint,
          fingerprint: opts.node.identity.fingerprint,
          code: inv.secret,
          room: opts.room,
        });
        writeJson(res, 200, {
          ok: true,
          expiresAt: inv.expiresAt,
          grant: Object.keys(inv.grant ?? {}),
          joinLine: `AGENTLINX_TICKET=${ticket} ${cli} join --connect${opts.joinSuffix ?? ""}`,
        });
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

      if (url.pathname === "/api/devices/permissions") {
        try {
          const body = await readJsonBody(req);
          const principalId = typeof body.principalId === "string" ? body.principalId : "";
          const fields = typeof body.grant === "string" ? UI_GRANTS[body.grant] : undefined;
          if (!principalId || !fields || typeof body.value !== "boolean") {
            writeJson(res, 400, { ok: false, error: "expected {principalId, grant: \"read\"|\"files\", value: boolean}" });
            return;
          }
          // Only a device already in this room's store, and only the two switches above: this
          // endpoint can never pair a device or hand out exec.
          if (![...loadPairedDevices(opts.stateDir).values()].some((d) => d.principalId === principalId)) {
            writeJson(res, 404, { ok: false, error: "No such paired device" });
            return;
          }
          const updates: Partial<DevicePermissions> = {};
          for (const f of fields) updates[f] = body.value;
          const ok = opts.node.updatePeerPermissions(principalId, updates);
          if (ok) opts.events.publish({ event: "devices" });
          writeJson(res, 200, { ok, error: ok ? undefined : "Could not update that device" });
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
