#!/usr/bin/env node

// AgentLinx MCP launcher: one room or many.
//
//   agentlinx-mcp [--omp-dir <dir>] [--name <name>]     one room: the plain single-room server
//   agentlinx-mcp --rooms [file] [--room name=dir ...]   several rooms behind one MCP endpoint
//
// Nothing here may write to stdout: stdout belongs to the JSON-RPC stream.

import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, getVersion } from "../src/command-registry.mjs";
import { loadTypeScript } from "./ts-loader.mjs";

const VERSION = getVersion();
const DEFAULT_ROOMS_FILE = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentlinx", "rooms.json");

const USAGE = `agentlinx-mcp ${VERSION}: MCP stdio server for AgentLinx

Launched by an MCP host (Claude Code, Codex CLI, Cursor, Gemini CLI...), not run by hand.

One room (the room recorded in the state dir's link.json):
  agentlinx-mcp [--omp-dir <dir>] [--name <name>]

Several rooms behind one endpoint (each is a state dir where a room was created or joined):
  agentlinx-mcp --rooms [file]            rooms file, default ${DEFAULT_ROOMS_FILE}
  agentlinx-mcp --room lab=~/.omp --room work=~/.agentlinx/rooms/work [--name <name>]

Rooms file:
  {"terminalName": "claude-laptop",
   "rooms": [{"name": "lab", "dir": "~/.omp"},
             {"name": "work", "dir": "~/.agentlinx/rooms/work", "terminalName": "claude-work"}]}

Options:
  -h, --help        Show this help
  -v, --version     Show version
`;

function fail(message) {
  process.stderr.write(`agentlinx-mcp: ${message}\n`);
  process.exit(EXIT.USAGE);
}

const argv = process.argv.slice(2);
let roomsFile;
let multi = false;
const pairs = [];
const single = [];
let name;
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
  if (arg === "--name") {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) fail("--name needs a value");
    name = next;
    single.push(arg, next);
    i++;
    continue;
  }
  single.push(arg);
}

if (!multi) {
  // One room: hand the arguments to the single-room server unchanged.
  process.argv = [process.argv[0], fileURLToPath(new URL("./omp-link-mcp.mjs", import.meta.url)), ...single];
  await import("./omp-link-mcp.mjs");
} else {
  if (single.some((a) => a === "--omp-dir")) fail("--omp-dir is for one room; with several, give each room its dir");
  const { loadRooms, startMultiServer } = await loadTypeScript(
    new URL("../src/multi/server.ts", import.meta.url).href,
    "agentlinx-mcp",
  );
  const { hostname } = await import("node:os");
  const fallback = name ?? `${hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/g, "-") || "agent"}-mcp`;
  let config;
  try {
    config = loadRooms(roomsFile, pairs, fallback);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (name) for (const room of config.rooms) room.terminalName = name;
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  startMultiServer({
    rooms: config.rooms,
    childScript: fileURLToPath(new URL("./omp-link-mcp.mjs", import.meta.url)),
    logDir: join(stateHome, "agentlinx", "logs"),
  });
}
