/**
 * `agentlinx up` — one-command room launch for the 30-second onboarding experience.
 *
 * Starts:
 *   1. The mutual-TLS room hub (`startServe` with loopback default, or `--network lan|tailscale`)
 *   2. The Streamable HTTPS MCP server (`startHttpMcpServer`, TLS 1.3 + 256-bit Bearer token + multi-client `?as=<name>`)
 *   3. Registers the room in `~/.config/agentlinx/rooms.json`
 *   4. Mints a one-time invite and prints 3 copy-paste snippets:
 *        - Local agent (Claude Code / Codex / Pi)
 *        - Quick remote agent over HTTPS MCP (zero install, chat + coordination)
 *        - Full remote peer over mTLS (adds zero-token `link_exec` + `link_send_file`)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getVersion } from "./command-registry.mjs";
import { type NetworkMode } from "./config.js";
import { DEFAULT_PORT, hubAdvertisedHost } from "./discovery.js";
import { createInvite } from "./identity.js";
import { DEFAULT_HTTP_MCP_PORT, startHttpMcpServer, type HttpMcpHandle } from "./multi/http.js";
import { startServe, type ServeHandle } from "./serve.js";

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
  json?: boolean;
  childScript: string;
}

export interface UpHandle {
  serve: ServeHandle;
  httpMcp: HttpMcpHandle;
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
    fs.mkdirSync(path.dirname(roomsFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(roomsFile, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Non-fatal: rooms.json registration is convenience for `--rooms`.
  }
}

export async function startUp(options: UpOptions): Promise<UpHandle> {
  const room = options.room && options.room.trim() !== "" ? options.room.trim() : "lab";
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

  let httpMcp: HttpMcpHandle;
  try {
    httpMcp = await startHttpMcpServer({
      rooms: [{ name: room, dir: stateDir, terminalName: "orchestrator" }],
      childScript: options.childScript,
      logDir,
      host: mcpHost,
      port: options.mcpPort ?? DEFAULT_HTTP_MCP_PORT,
      tls: true,
      token: options.token,
      tlsIdentityDir: stateDir,
    });
  } catch (err) {
    await serve.stop("mcp_start_failed");
    throw err;
  }

  const roomsFile = options.roomsFile
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "agentlinx", "rooms.json");
  registerRoomInFile(roomsFile, room, stateDir);

  const invite = createInvite(serve.node.identity, { expiresInMs: 5 * 60_000, endpoint });
  const joinCommand =
    `AGENTLINX_INVITE_CODE=${invite.secret} npx -y agentlinx join ${endpoint} - ${serve.node.identity.fingerprint} --omp-dir ~/.agentlinx/rooms/${room} --room ${room}`;
  const localStdioSnippet = `claude mcp add agentlinx -- npx -y agentlinx-mcp --rooms`;
  const remoteHttpsSnippet =
    `claude mcp add --transport http agentlinx "${httpMcp.url}?as=agent-2" --header "Authorization: Bearer ${httpMcp.token}"`;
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
          url: httpMcp.url,
          port: httpMcp.port,
          protocol: httpMcp.protocol,
          token: httpMcp.token,
          fingerprint: httpMcp.fingerprint,
        },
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
        `  Hub (mTLS) : wss://${endpoint}  [${reachNote}]`,
        `  MCP (HTTPS): ${httpMcp.url}  [TLS 1.3 + Bearer auth]`,
        `  State dir  : ${stateDir}`,
        "",
        "1) Connect an agent on THIS machine (Claude Code / Codex):",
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
    await httpMcp.stop().catch(() => {});
    await serve.stop(reason);
  }

  // Ensure httpMcp shuts down when serve stops via signal or watchdog.
  const done = serve.done.then(async (code) => {
    if (!stopped) {
      stopped = true;
      await httpMcp.stop().catch(() => {});
    }
    return code;
  });

  return { serve, httpMcp, room, stateDir, endpoint, stop, done };
}
