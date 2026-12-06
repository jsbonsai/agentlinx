/**
 * `agentlinx up` — one-command room launch for the 30-second onboarding experience.
 *
 * Security model:
 * - Room name is strictly validated against SAFE_ROOM_NAME (no path traversal or shell injection).
 * - Remote HTTPS MCP guests run under a SEPARATE least-privilege device identity (`<stateDir>/http-guest`)
 *   paired with the hub using `DEFAULT_PERMISSIONS` (`observe + message` ONLY) and restricted to
 *   `link_send` + `link_list` (plus parent `link_rooms`/`link_status`/`link_wait`). They NEVER inherit
 *   the hub's own device key or sibling `FULL_PERMISSIONS`.
 * - `rooms.json` is written atomically with 0600 permissions via `atomicWriteSecureFile`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getVersion } from "./command-registry.mjs";
import { saveConfig, type NetworkMode } from "./config.js";
import { DEFAULT_PORT, hubAdvertisedHost } from "./discovery.js";
import {
  atomicWriteSecureFile,
  createInvite,
  DEFAULT_PERMISSIONS,
  getOrCreateDeviceIdentity,
  savePairedDevice,
} from "./identity.js";
import { DEFAULT_HTTP_MCP_PORT, startHttpMcpServer, type HttpMcpHandle } from "./multi/http.js";
import { EventBus } from "./events.js";
import { startServe, type ServeEvent, type ServeHandle } from "./serve.js";
import { encodeJoinTicket } from "./ticket.js";
import { getPreferredEcdhCurve, HYBRID_PQ_ECDH_CURVES, tryTailscaleCert } from "./tls.js";
import { startUpUi, type UpUiHandle } from "./up-ui.js";

const SAFE_ROOM_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HTTP_GUEST_PASS_THROUGH = ["link_send", "link_list"] as const;
const MAX_PROVISIONED_GUESTS = 32;

export interface UpOptions {
  room?: string;
  networkMode?: NetworkMode;
  port?: number;
  mcpPort?: number;
  name?: string;
  holdEvery?: number;
  allowAnyInterface?: boolean;
  customOmpDir?: string;
  roomsFile?: string;
  token?: string;
  /** Start the built-in localhost Mission Control dashboard (`--ui`). */
  ui?: boolean;
  /** Port for the localhost Mission Control dashboard (default 47980; 0 for ephemeral). */
  uiPort?: number;
  json?: boolean;
  /**
   * What a machine that joins by this room's tickets may do beyond messaging (`up --grant`).
   * `fields` are permission names already limited to the invite-grantable set; `text` is what the
   * operator typed, echoed into the join line so the joining side offers the same in return.
   */
  inviteGrant?: { fields: string[]; text: string };
  /** Print nothing; the caller renders `handle.info` itself (a detached launch, a test). */
  quiet?: boolean;
  childScript: string;
}

/** Everything a caller needs to tell a human (or a script) how to use the room that just came up. */
export interface UpInfo {
  ok: true;
  event: "up";
  version: string;
  room: string;
  roomId: string;
  stateDir: string;
  roomsFile: string;
  pid: number;
  hub: { endpoint: string; port: number; bindHost: string; networkMode: string; listen: string[]; fingerprint: string; loopbackOnly: boolean };
  mcp: { url: string; port: number; protocol: string; token: string; fingerprint: string | null; tailscaleTrustedCert: boolean; leastPrivilegeTools: string[] };
  ui: { url: string; port: number } | null;
  invite: { code: string; expiresAt: number; joinCommand: string; ticket: string; joinLine: string; grant: string[] };
  snippets: { localConnect: string; localStdio: string; remoteHttps: string | null; remotePeer: string };
}

export interface UpHandle {
  serve: ServeHandle;
  httpMcp: HttpMcpHandle;
  ui: UpUiHandle | null;
  /** Hub events as they happen (names, kinds, counts; never message text). */
  events: EventBus<ServeEvent>;
  info: UpInfo;
  room: string;
  stateDir: string;
  endpoint: string;
  stop(reason?: string): Promise<void>;
  done: Promise<number>;
}

/**
 * How a printed command should invoke this CLI. From an installed package that is
 * `npx -y agentlinx`. From a source checkout the package may not be on npm at all, so a printed
 * `npx` line would fail on first paste; `./setup.sh` puts `agentlinx` on PATH, so name that.
 */
export function cliInvocation(): string {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return fs.existsSync(path.join(root, ".git")) ? "agentlinx" : "npx -y agentlinx";
}

/** The human-facing text for a room that just came up. One place, so detached and attached launches read the same. */
export function renderUpText(info: UpInfo): string {
  const reach = info.hub.loopbackOnly
    ? "this machine only"
    : `${info.hub.networkMode} (${info.hub.listen.join(", ")})`;
  const lines = [
    `AgentLinx v${info.version} — room "${info.room}" is up`,
    `  hub    ${info.hub.endpoint}   reach: ${reach}`,
    ...(info.ui ? [`  ui     ${info.ui.url}`] : []),
    getPreferredEcdhCurve() === HYBRID_PQ_ECDH_CURVES
      ? `  tls    1.3, mutual auth, post-quantum key exchange (X25519MLKEM768) with computers that support it`
      : `  tls    1.3, mutual auth, classic key exchange only: this Node's OpenSSL ${process.versions.openssl} has no ML-KEM (official Node 22.20+ or 24.5+ builds do)`,
    "",
    "Open your agent in any repo: it joins this room as <app>-<repo>.",
    `  Agent app not wired yet? ${info.snippets.localConnect}`,
    "",
  ];
  if (info.hub.loopbackOnly) {
    lines.push(
      "Other machines cannot reach this room yet. Restart with:",
      `  ${cliInvocation()} down && ${cliInvocation()} up --network tailscale     (or --network lan)`,
      "",
    );
  } else {
    lines.push(
      "Another machine — paste this one line there (single use, valid 5 minutes):",
      `  ${info.invite.joinLine}`,
      info.invite.grant.length > 0
        ? `  It joins with: message, ${info.invite.grant.join(", ")}.`
        : "  It joins message-only. To let joined machines read repos here: up --grant read",
      "",
      ...(info.invite.joinLine.includes(" npx ")
        ? []
        : ["  (source checkout: that machine needs AgentLinx installed too: clone, ./setup.sh)", ""]),
    );
    if (info.snippets.remoteHttps) {
      lines.push(
        "Or a chat-only guest with nothing to install (cannot read repos or send files):",
        `  ${info.snippets.remoteHttps}`,
        "",
      );
    }
  }
  return lines.join("\n");
}

function registerRoomInFile(roomsFile: string, roomName: string, stateDir: string): void {
  try {
    let doc: { terminalName?: string; rooms: Array<{ name: string; dir: string; terminalName?: string }> } = { rooms: [] };
    if (fs.existsSync(roomsFile)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(roomsFile, "utf8"));
      if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { rooms?: unknown }).rooms)) {
        doc = parsed as typeof doc;
      }
    }
    const resolvedDir = path.resolve(stateDir);
    doc.rooms = doc.rooms.filter((r) => r.name !== roomName);
    doc.rooms.push({ name: roomName, dir: resolvedDir });
    atomicWriteSecureFile(roomsFile, `${JSON.stringify(doc, null, 2)}\n`);
  } catch {
    // Non-fatal: rooms.json registration is convenience for `--rooms`.
  }
}

/**
 * Provision an isolated, least-privilege device identity for a remote HTTPS MCP guest (`?as=<name>`)
 * so it is NEVER admitted as a local sibling with FULL_PERMISSIONS, and gets its own authoritative
 * hub-stored display name (Invariant 22).
 */
function provisionHttpGuestState(hubDir: string, room: string, hub: ServeHandle["node"], guestName: string): string {
  const guestsRoot = path.join(hubDir, "http-guests");
  const guestDir = path.join(guestsRoot, guestName);
  if (!fs.existsSync(guestDir)) {
    fs.mkdirSync(guestsRoot, { recursive: true, mode: 0o700 });
    const existingGuests = fs.readdirSync(guestsRoot).filter((d) => !d.startsWith("."));
    if (existingGuests.length >= MAX_PROVISIONED_GUESTS) {
      throw new Error(`Maximum provisioned HTTP guest identities (${MAX_PROVISIONED_GUESTS}) reached for room "${room}"`);
    }
  }
  fs.mkdirSync(guestDir, { recursive: true, mode: 0o700 });
  const guestId = getOrCreateDeviceIdentity(guestDir);
  const now = Date.now();
  // Hub trusts the HTTP guest with DEFAULT_PERMISSIONS (observe + message only — no readContent/readDiff/fileTransfer/exec).
  savePairedDevice(
    {
      deviceName: guestName,
      principalId: guestId.principalId,
      fingerprint: guestId.fingerprint,
      certPem: guestId.certPem,
      pairedAt: now,
      permissions: DEFAULT_PERMISSIONS,
    },
    hubDir,
  );
  // Guest trusts the hub (pinned SPKI + cert) with DEFAULT_PERMISSIONS.
  savePairedDevice(
    {
      deviceName: hub.terminalName,
      principalId: hub.identity.principalId,
      fingerprint: hub.identity.fingerprint,
      certPem: hub.identity.certPem,
      pairedAt: now,
      permissions: DEFAULT_PERMISSIONS,
    },
    guestDir,
  );
  // Point guest at the hub's local loopback address so it always reaches the co-located hub.
  const localHost = hub.listenAddresses().includes("127.0.0.1") ? "127.0.0.1" : hub.bindHost;
  saveConfig(
    {
      currentRoomId: hub.roomId,
      rooms: [
        {
          roomId: hub.roomId,
          label: room,
          hubPrincipalId: hub.identity.principalId,
          hubFingerprint: hub.identity.fingerprint,
          endpoint: `${localHost}:${hub.port}`,
          lastJoinedAt: now,
        },
      ],
    },
    guestDir,
  );
  return guestDir;
}

export async function startUp(options: UpOptions): Promise<UpHandle> {
  const room = options.room && options.room.trim() !== "" ? options.room.trim() : "lab";
  if (!SAFE_ROOM_NAME.test(room)) {
    throw new Error(`Invalid room name "${room}"; must match ${SAFE_ROOM_NAME}`);
  }
  const stateDir = options.customOmpDir
    ? path.resolve(options.customOmpDir)
    : path.join(os.homedir(), ".agentlinx", "rooms", room);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const events = new EventBus<ServeEvent>();
  const narrate = options.json !== true && options.quiet !== true;
  const say = (line: string): void => {
    if (!narrate) return;
    try {
      process.stderr.write(`[agentlinx] ${line}\n`);
    } catch {}
  };

  // Declared before the hub starts: its first events can fire while `startServe` is still awaited.
  let ui: UpUiHandle | null = null;
  let hubName = "";

  const serve = await startServe({
    room,
    networkMode: options.networkMode,
    port: options.port ?? DEFAULT_PORT,
    terminalName: options.name,
    holdEvery: options.holdEvery,
    allowAnyInterface: options.allowAnyInterface,
    customOmpDir: stateDir,
    silent: true,
    onEvent: (event) => {
      events.publish(event);
      // The owner's view of the room, in plain words. Names and counts only (invariant 31).
      if (event.event === "peers" && Array.isArray(event.names)) {
        const others = (event.names as unknown[]).filter((n) => n !== hubName);
        say(others.length === 0 ? "no agents connected" : `online: ${others.join(", ")}`);
      } else if (event.event === "thread" && event.kind === "held") {
        say(
          `held for you: ${String(event.from)} → ${String(event.to)} (${String(event.chars)} chars). `
          + `Deliver it: AGENTLINX_DIR=${stateDir} agentlinx release ${String(event.id)}`
          + (ui ? `  (or click Release in ${ui.url})` : ""),
        );
      } else if (event.event === "thread" && event.kind === "stopped") {
        say(`thread stopped: ${(event.pair as string[]).join(" ↔ ")}. Resume: AGENTLINX_DIR=${stateDir} agentlinx resume ${(event.pair as string[]).join(" ")}`);
      }
    },
  });

  hubName = serve.node.terminalName;
  const hostIp = hubAdvertisedHost(serve.node);
  const endpoint = `${hostIp}:${serve.node.port}`;
  const mcpHost = serve.node.bindHost === "0.0.0.0" || serve.node.bindHost === "::" ? hostIp : serve.node.bindHost;
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const logDir = path.join(stateHome, "agentlinx", "logs");
  const tsCert = serve.node.networkMode === "tailscale" ? tryTailscaleCert(stateDir) : null;

  let httpMcp: HttpMcpHandle;
  try {
    httpMcp = await startHttpMcpServer({
      // No guest exists until a client names itself with ?as=<name>: the room never lists a peer
      // nobody is behind. This entry only labels the endpoint; it is never attached.
      rooms: [{ name: room, dir: path.join(stateDir, "http-guests", ".none"), terminalName: "guest" }],
      requireAgentName: true,
      provisionAgentRooms: (agentName) => [
        { name: room, dir: provisionHttpGuestState(stateDir, room, serve.node, agentName), terminalName: agentName },
      ],
      allowedPassThroughTools: HTTP_GUEST_PASS_THROUGH,
      redactHostPaths: true,
      childScript: options.childScript,
      logDir,
      host: mcpHost,
      port: options.mcpPort ?? DEFAULT_HTTP_MCP_PORT,
      tls: true,
      allowAnyInterface: options.allowAnyInterface,
      token: options.token || process.env.AGENTLINX_MCP_TOKEN,
      tlsCertPath: tsCert?.certPath,
      tlsKeyPath: tsCert?.keyPath,
      tlsIdentityDir: stateDir,
      log: (m) => {
        if (/error/i.test(m)) say(m);
      },
    });
  } catch (err) {
    await serve.stop("mcp_start_failed");
    throw err;
  }

  const publicMcpUrl = tsCert ? `https://${tsCert.dnsName}:${httpMcp.port}/mcp` : httpMcp.url;
  // A remote MCP host verifies the certificate like a browser does. The device certificate is
  // pinned by AgentLinx peers but trusted by no CA, so the guest URL is only offered when the
  // endpoint carries a certificate a stock client accepts.
  const remoteHttpsSnippet = tsCert
    ? `claude mcp add --transport http agentlinx "${publicMcpUrl}?as=guest-1" --header "Authorization: Bearer ${httpMcp.token}"`
    : null;
  const grant = options.inviteGrant
    ? Object.fromEntries(options.inviteGrant.fields.map((f) => [f, true]))
    : undefined;
  const grantSuffix = options.inviteGrant && /^[a-z,]{1,80}$/.test(options.inviteGrant.text) ? ` --grant ${options.inviteGrant.text}` : "";
  if (options.ui === true) {
    try {
      ui = await startUpUi({
        node: serve.node,
        room,
        endpoint,
        events,
        stateDir,
        guestSnippet: remoteHttpsSnippet,
        cli: cliInvocation(),
        inviteGrant: grant,
        joinSuffix: grantSuffix,
        port: options.uiPort,
      });
    } catch (err) {
      await httpMcp.stop().catch(() => {});
      await serve.stop("ui_start_failed");
      throw err;
    }
  }

  const roomsFile = options.roomsFile
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "agentlinx", "rooms.json");
  registerRoomInFile(roomsFile, room, stateDir);
  const invite = createInvite(serve.node.identity, { expiresInMs: 5 * 60_000, endpoint, grant });
  const fingerprint = serve.node.identity.fingerprint;
  const ticket = encodeJoinTicket({ endpoint, fingerprint, code: invite.secret, room });
  const cli = cliInvocation();
  const joinLine = `AGENTLINX_TICKET=${ticket} ${cli} join --connect${grantSuffix}`;
  const joinCommand =
    `AGENTLINX_INVITE_CODE=${invite.secret} npx -y agentlinx join ${endpoint} - ${fingerprint} --omp-dir ~/.agentlinx/rooms/${room} --room ${room}`;

  const info: UpInfo = {
    ok: true,
    event: "up",
    version: getVersion(),
    room,
    roomId: serve.node.roomId,
    stateDir,
    roomsFile,
    pid: process.pid,
    hub: {
      endpoint,
      port: serve.node.port,
      bindHost: serve.node.bindHost,
      networkMode: serve.node.networkMode,
      listen: serve.node.listenAddresses(),
      fingerprint,
      loopbackOnly: serve.node.bindPlan.loopbackOnly === true,
    },
    mcp: {
      url: publicMcpUrl,
      port: httpMcp.port,
      protocol: httpMcp.protocol,
      token: httpMcp.token,
      fingerprint: httpMcp.fingerprint,
      tailscaleTrustedCert: tsCert !== null,
      leastPrivilegeTools: [...HTTP_GUEST_PASS_THROUGH],
    },
    ui: ui ? { url: ui.url, port: ui.port } : null,
    invite: { code: invite.secret, expiresAt: invite.expiresAt, joinCommand, ticket, joinLine, grant: Object.keys(invite.grant ?? {}) },
    snippets: {
      localConnect: `${cli} connect --apply`,
      localStdio: "claude mcp add --scope user agentlinx -- npx -y agentlinx mcp --rooms --harness claude",
      remoteHttps: remoteHttpsSnippet,
      remotePeer: joinLine,
    },
  };

  if (options.quiet !== true) {
    process.stdout.write(options.json === true ? `${JSON.stringify(info)}\n` : `${renderUpText(info)}Ctrl-C stops the room.\n\n`);
  }

  // What a later `up` shows instead of failing on a port in use: the room's address and the
  // dashboard URL, never the single-use invite or the MCP bearer token. 0600 in the room's own
  // state dir, which already holds the device key, so it widens nothing.
  const upFile = path.join(stateDir, "up.json");
  try {
    atomicWriteSecureFile(upFile, `${JSON.stringify({
      room,
      version: info.version,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hub: { endpoint, networkMode: info.hub.networkMode, listen: info.hub.listen, loopbackOnly: info.hub.loopbackOnly, fingerprint },
      ui: info.ui,
    }, null, 2)}\n`);
  } catch {}
  const forgetUpFile = (): void => {
    try {
      const saved = JSON.parse(fs.readFileSync(upFile, "utf8")) as { pid?: unknown };
      if (saved.pid === process.pid) fs.unlinkSync(upFile);
    } catch {}
  };

  let stopped = false;
  async function stop(reason = "stop"): Promise<void> {
    if (stopped) return;
    stopped = true;
    await ui?.stop().catch(() => {});
    await httpMcp.stop().catch(() => {});
    await serve.stop(reason);
    events.close();
    forgetUpFile();
  }

  const done = serve.done.then(async (code) => {
    if (!stopped) {
      stopped = true;
      await ui?.stop().catch(() => {});
      await httpMcp.stop().catch(() => {});
      events.close();
    }
    forgetUpFile();
    return code;
  });

  return { serve, httpMcp, ui, events, info, room, stateDir, endpoint, stop, done };
}
