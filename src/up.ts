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
import { startServe, type ServeHandle } from "./serve.js";
import { tryTailscaleCert } from "./tls.js";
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
  childScript: string;
}

export interface UpHandle {
  serve: ServeHandle;
  httpMcp: HttpMcpHandle;
  ui: UpUiHandle | null;
  room: string;
  stateDir: string;
  endpoint: string;
  stop(reason?: string): Promise<void>;
  done: Promise<number>;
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

  const serve = await startServe({
    room,
    networkMode: options.networkMode,
    port: options.port ?? DEFAULT_PORT,
    terminalName: options.name,
    holdEvery: options.holdEvery,
    allowAnyInterface: options.allowAnyInterface,
    customOmpDir: stateDir,
    silent: true,
  });

  const hostIp = hubAdvertisedHost(serve.node);
  const endpoint = `${hostIp}:${serve.node.port}`;
  const mcpHost = serve.node.bindHost === "0.0.0.0" || serve.node.bindHost === "::" ? hostIp : serve.node.bindHost;
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const logDir = path.join(stateHome, "agentlinx", "logs");
  const defaultGuestDir = provisionHttpGuestState(stateDir, room, serve.node, "orchestrator");
  const tsCert = serve.node.networkMode === "tailscale" ? tryTailscaleCert(stateDir) : null;

  let httpMcp: HttpMcpHandle;
  try {
    httpMcp = await startHttpMcpServer({
      rooms: [{ name: room, dir: defaultGuestDir, terminalName: "orchestrator" }],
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
    });
  } catch (err) {
    await serve.stop("mcp_start_failed");
    throw err;
  }

  const publicMcpUrl = tsCert ? `https://${tsCert.dnsName}:${httpMcp.port}/mcp` : httpMcp.url;
  let ui: UpUiHandle | null = null;
  if (options.ui === true) {
    try {
      ui = await startUpUi({
        node: serve.node,
        room,
        endpoint,
        mcpUrl: publicMcpUrl,
        mcpToken: httpMcp.token,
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
  const invite = createInvite(serve.node.identity, { expiresInMs: 5 * 60_000, endpoint });
  const joinCommand =
    `AGENTLINX_INVITE_CODE=${invite.secret} npx -y agentlinx join ${endpoint} - ${serve.node.identity.fingerprint} --omp-dir ~/.agentlinx/rooms/${room} --room ${room}`;
  const localStdioSnippet = `claude mcp add agentlinx -- npx -y agentlinx-mcp --rooms`;
  const remoteHttpsSnippet =
    `claude mcp add --transport http agentlinx "${publicMcpUrl}?as=agent-2" --header "Authorization: Bearer ${httpMcp.token}"`;
  if (options.json === true) {
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        event: "up",
        version: getVersion(),
        room,
        roomId: serve.node.roomId,
        stateDir,
        roomsFile,
        hub: {
          endpoint,
          port: serve.node.port,
          bindHost: serve.node.bindHost,
          networkMode: serve.node.networkMode,
          listen: serve.node.listenAddresses(),
          fingerprint: serve.node.identity.fingerprint,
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
        invite: {
          code: invite.secret,
          expiresAt: invite.expiresAt,
          joinCommand,
        },
        snippets: {
          localStdio: localStdioSnippet,
          remoteHttps: remoteHttpsSnippet,
          remotePeer: joinCommand,
        },
      })}\n`,
    );
  } else {
    const reachNote = serve.node.bindPlan.loopbackOnly
      ? "loopback only (add --network lan or --network tailscale for other machines)"
      : `${serve.node.networkMode} (${serve.node.listenAddresses().join(", ")})`;
    process.stdout.write(
      [
        `AgentLinx v${getVersion()} — room "${room}" is UP`,
        `  Hub (mTLS) : wss://${endpoint}  [${reachNote}, TLS 1.3 + hybrid PQ]`,
        `  MCP (HTTPS): ${publicMcpUrl}  [${tsCert ? "Tailscale Let's Encrypt cert" : "TLS 1.3 + Bearer auth"}, chat-only guest]`,
        ...(ui ? [`  Mission UI : ${ui.url}  [localhost dashboard]`] : []),
        `  State dir  : ${stateDir}`,
        "",
        "1) Connect an agent on THIS machine (Claude Code / Codex / `agentlinx connect --apply`):",
        `   ${localStdioSnippet}`,
        `   codex mcp add agentlinx -- npx -y agentlinx-mcp --rooms`,
        "",
        "2) Quick remote agent (zero install — chat & coordination via HTTPS MCP):",
        `   ${remoteHttpsSnippet}`,
        "   (change ?as=agent-2 to any unique name per remote agent)",
        "",
        "3) Full remote peer (adds zero-token link_exec repo inspection & file transfer; 5 min invite):",
        `   ${joinCommand}`,
        "",
        "Press Ctrl-C to stop.",
        "",
      ].join("\n"),
    );
  }

  let stopped = false;
  async function stop(reason = "stop"): Promise<void> {
    if (stopped) return;
    stopped = true;
    await ui?.stop().catch(() => {});
    await httpMcp.stop().catch(() => {});
    await serve.stop(reason);
  }

  const done = serve.done.then(async (code) => {
    if (!stopped) {
      stopped = true;
      await ui?.stop().catch(() => {});
      await httpMcp.stop().catch(() => {});
    }
    return code;
  });

  return { serve, httpMcp, ui, room, stateDir, endpoint, stop, done };
}
