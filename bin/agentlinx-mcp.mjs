#!/usr/bin/env node

// AgentLinx MCP launcher: one room or many.
//
//   agentlinx-mcp [--omp-dir <dir>] [--name <name>]     one room: the plain single-room server
//   agentlinx-mcp --rooms [file] [--room name=dir ...]   several rooms behind one MCP endpoint
//
// Nothing here may write to stdout: stdout belongs to the JSON-RPC stream.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, getVersion } from "../src/command-registry.mjs";
import { loadTypeScript } from "./ts-loader.mjs";

const VERSION = getVersion();
/** The room `agentlinx up` starts when no --room is given. */
const DEFAULT_ROOM = "lab";
const DEFAULT_ROOMS_FILE = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentlinx", "rooms.json");

const USAGE = `agentlinx-mcp ${VERSION}: MCP server for AgentLinx (stdio or Streamable HTTPS/HTTP)

Launched by an MCP host (Claude Code, Codex CLI, Cursor, Gemini CLI...), or run as a local
HTTPS MCP endpoint with --https.

One room (stdio, uses the room recorded in the state dir's link.json):
  agentlinx-mcp [--dir <dir>] [--name <name>]

Several rooms behind one stdio endpoint:
  agentlinx-mcp --rooms [file]            rooms file, default ${DEFAULT_ROOMS_FILE}
  agentlinx-mcp --room lab=~/.agentlinx/rooms/lab --room work=~/.agentlinx/rooms/work [--name <name>]

Streamable HTTPS / HTTP MCP endpoint (for remote/HTTP MCP hosts):
  agentlinx-mcp --https [--port 47910] [--host 127.0.0.1] --room lab=~/.agentlinx/rooms/lab [--token <secret>]
  agentlinx-mcp --http  [--port 47910] --room lab=~/.agentlinx/rooms/lab   (loopback only)

A stdio agent shares the directory it was launched in with peers that hold a read capability,
when that directory is a project (.git or .agentlinx.json) and not your home directory. Its
default name is <harness>-<repo>.

Rooms file:
  {"terminalName": "claude-laptop",
   "rooms": [{"name": "lab", "dir": "~/.agentlinx/rooms/lab"},
             {"name": "work", "dir": "~/.agentlinx/rooms/work", "terminalName": "claude-work"}]}

Options:
  --name <name>       Name peers reach this agent by (default: <harness>-<repo>)
  --harness <id>      Which host runs this agent (claude, codex, cursor...); used in the default name
  --workspace <dir>   Share this directory with peers instead of the launch directory
  --no-workspace      Share nothing: peers cannot inspect this agent's files
  --https             Serve Streamable HTTP MCP over TLS 1.3 (default port 47910, 127.0.0.1)
  --http              Serve Streamable HTTP MCP without TLS (loopback only)
  --host <addr>       Bind address for --https/--http (default 127.0.0.1)
  --port <n>          Port for --https/--http (default 47910; 0 for ephemeral)
  --token <secret>    Bearer token for --https/--http (prefer AGENTLINX_MCP_TOKEN or --token-file)
  --token-file <file> Read Bearer token from a file (keeps secrets off argv / ps)
  --allow-any-interface Permit wildcard 0.0.0.0/:: bind for --https
  --tls-cert <file>   Custom TLS certificate PEM for --https (default: device cert)
  --tls-key <file>    Custom TLS private key PEM for --https (default: device key)
  --json              Emit startup connection info as JSON (for --https/--http)
  -h, --help          Show this help
  -v, --version       Show version
`;
function fail(message) {
  process.stderr.write(`agentlinx-mcp: ${message}\n`);
  process.exit(EXIT.USAGE);
}

const argv = process.argv.slice(2);
let roomsFile;
let multi = false;
let httpMode = null; // "https" | "http" | null
let httpHost = "127.0.0.1";
let httpPort;
let httpToken = process.env.AGENTLINX_MCP_TOKEN;
let allowAnyInterface = false;
let tlsCertPath;
let tlsKeyPath;
let jsonOutput = false;
const pairs = [];
const single = [];
const unknownFlags = [];
let name;
let singleDir;
let workspaceArg;
let noWorkspace = false;
let harness;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    process.exit(EXIT.OK);
  }
  if (arg === "-v" || arg === "--version") {
    process.stdout.write(`${VERSION}\n`);
    process.exit(EXIT.OK);
  }
  if (arg === "--https") {
    httpMode = "https";
    continue;
  }
  if (arg === "--http") {
    httpMode = "http";
    continue;
  }
  if (arg === "--json") {
    jsonOutput = true;
    continue;
  }
  if (arg === "--allow-any-interface") {
    allowAnyInterface = true;
    continue;
  }
  if (arg === "--host" || arg === "--port" || arg === "--token" || arg === "--token-file" || arg === "--tls-cert" || arg === "--tls-key") {
    const next = argv[i + 1];
    if (next === undefined || (arg !== "--token" && next.startsWith("-"))) fail(`${arg} needs a value`);
    if (arg === "--host") httpHost = next;
    else if (arg === "--port") {
      const p = Number(next);
      if (!Number.isInteger(p) || p < 0 || p > 65535) fail(`--port must be 0..65535, got "${next}"`);
      httpPort = p;
    } else if (arg === "--token") httpToken = next;
    else if (arg === "--token-file") {
      const { readFileSync } = await import("node:fs");
      try {
        httpToken = readFileSync(next, "utf8").trim();
      } catch (err) {
        fail(`cannot read --token-file "${next}": ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!httpToken) fail(`--token-file "${next}" is empty`);
    } else if (arg === "--tls-cert") tlsCertPath = next;
    else if (arg === "--tls-key") tlsKeyPath = next;
    i++;
    continue;
  }
  if (arg === "--rooms") {
    multi = true;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      roomsFile = next;
      i++;
    } else {
      roomsFile = DEFAULT_ROOMS_FILE;
    }
    continue;
  }
  if (arg === "--room") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) fail("--room needs name=dir");
    multi = true;
    pairs.push(next);
    i++;
    continue;
  }
  if (arg === "--no-workspace") {
    noWorkspace = true;
    continue;
  }
  if (arg === "--workspace" || arg === "--harness") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) fail(`${arg} needs a value`);
    if (arg === "--workspace") workspaceArg = next;
    else harness = next.trim().toLowerCase();
    i++;
    continue;
  }
  if (arg === "--name") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) fail("--name needs a value");
    name = next;
    single.push(arg, next);
    i++;
    continue;
  }
  if (arg === "--omp-dir" || arg === "--dir") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) fail(`${arg} needs a value`);
    singleDir = next;
    single.push("--omp-dir", next);
    i++;
    continue;
  }
  unknownFlags.push(arg);
  single.push(arg);
}

if (!multi && !httpMode) {
  // One room over stdio: hand the arguments to the single-room server unchanged.
  process.argv = [process.argv[0], fileURLToPath(new URL("./omp-link-mcp.mjs", import.meta.url)), ...single];
  await import("./omp-link-mcp.mjs");
} else {
  if (unknownFlags.length > 0) fail(`unknown option "${unknownFlags[0]}". Run agentlinx-mcp --help.`);
  if (multi && singleDir) fail("--omp-dir/--dir is for one room; with several, give each room its dir");
  if (httpMode && (workspaceArg || noWorkspace || harness)) {
    fail("--workspace, --no-workspace and --harness apply to a stdio agent, not to --https/--http");
  }
  const {
    loadRooms, loadRepoPreconfig, applyRepoPreconfig, startMultiServer, resolveLaunchWorkspace, deriveTerminalName,
    discoverPairedRooms,
  } = await loadTypeScript(
    new URL("../src/multi/server.ts", import.meta.url).href,
    "agentlinx-mcp",
  );
  const { hostname } = await import("node:os");
  // A stdio agent sits in a repo: that repo is what peers inspect, and what the agent is named
  // after. An HTTP endpoint serves remote guests and has neither.
  const launch = httpMode
    ? { reason: "remote guests share no workspace" }
    : resolveLaunchWorkspace(process.cwd(), workspaceArg, noWorkspace);
  if (workspaceArg && !launch.dir) fail(launch.reason);
  const fallback = name ?? deriveTerminalName(httpMode ? undefined : harness, launch.dir, hostname());
  const effectivePairs = (!multi && httpMode)
    ? [`default=${singleDir || process.env.AGENTLINX_DIR || process.env.OMP_DIR || join(homedir(), ".agentlinx")}`]
    : pairs;
  let config;
  try {
    config = loadRooms(roomsFile, effectivePairs, fallback);
  } catch (err) {
    // An agent session can start before the first `agentlinx up` on this computer, when no rooms
    // file exists yet. Exiting here would leave the session without AgentLinx until it restarts,
    // so serve the room `up` creates by default instead: its tools report "no room" and attach on
    // the next call once `up` has run. This only reads; the room is still started by a human.
    if (roomsFile === DEFAULT_ROOMS_FILE && effectivePairs.length === 0 && !existsSync(roomsFile)) {
      // Prefer the rooms this device is already paired in; only with none is it the empty "lab".
      const optionsMod = await loadTypeScript(new URL("../src/options.ts", import.meta.url).href, "agentlinx-mcp");
      let useDiscovery = true;
      try {
        optionsMod.loadConfigOptions(process.env.AGENTLINX_DIR || process.env.OMP_DIR || join(homedir(), ".agentlinx"));
        useDiscovery = optionsMod.getOption("pairedRoomsFallback") !== false;
      } catch {}
      const discovered = useDiscovery ? discoverPairedRooms(homedir()) : [];
      if (discovered.length > 0) {
        config = loadRooms(undefined, discovered.map((d) => `${d.name}=${d.dir}`), fallback);
        process.stderr.write(`agentlinx-mcp: ${roomsFile} does not exist; serving the rooms this device is paired in: ${discovered.map((d) => d.name).join(", ")}\n`);
      } else {
        config = loadRooms(undefined, [`${DEFAULT_ROOM}=${join(homedir(), ".agentlinx", "rooms", DEFAULT_ROOM)}`], fallback);
        process.stderr.write(`agentlinx-mcp: ${roomsFile} does not exist yet and this device is paired in no room; serving room "${DEFAULT_ROOM}", which \`agentlinx up\` starts\n`);
      }
    } else {
      fail(err instanceof Error ? err.message : String(err));
    }
  }
  const team = httpMode ? null : loadRepoPreconfig(launch.dir ?? process.cwd());
  if (roomsFile && pairs.length === 0) {
    config = applyRepoPreconfig(config, team, Boolean(name));
  }
  if (name) for (const room of config.rooms) room.terminalName = name;
  if (launch.dir) for (const room of config.rooms) room.workspace = launch.dir;
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const logDir = join(stateHome, "agentlinx", "logs");
  const childScript = fileURLToPath(new URL("./omp-link-mcp.mjs", import.meta.url));

  if (httpMode) {
    const { startHttpMcpServer } = await loadTypeScript(
      new URL("../src/multi/http.ts", import.meta.url).href,
      "agentlinx-mcp",
    );
    try {
      const handle = await startHttpMcpServer({
        rooms: config.rooms,
        childScript,
        logDir,
        host: httpHost,
        port: httpPort,
        tls: httpMode === "https",
        allowAnyInterface,
        tlsCertPath,
        tlsKeyPath,
        token: httpToken,
      });
      if (jsonOutput) {
        process.stdout.write(`${JSON.stringify({
          ok: true,
          url: handle.url,
          host: handle.host,
          port: handle.port,
          protocol: handle.protocol,
          token: handle.token,
          fingerprint: handle.fingerprint,
          rooms: config.rooms.map((r) => r.name),
        })}\n`);
      } else {
        process.stdout.write(`AgentLinx MCP (${handle.protocol.toUpperCase()}) listening at ${handle.url}\n`);
        process.stdout.write(`  Bearer token : ${handle.token}\n`);
        if (handle.fingerprint) process.stdout.write(`  TLS SPKI pin : ${handle.fingerprint}\n`);
        process.stdout.write(`  Claude Code  : claude mcp add --transport http agentlinx ${handle.url} --header "Authorization: Bearer ${handle.token}"\n`);
      }
      const shutdown = () => {
        void handle.stop().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  } else {
    startMultiServer({ rooms: config.rooms, childScript, logDir, team, workspaceNote: launch.reason });
  }
}
