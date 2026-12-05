#!/usr/bin/env node

// omp-link MCP (Model Context Protocol) stdio server launcher.
//
// Runs the server in `src/mcp-server.ts` so omp-link can be used from Claude Code, Codex CLI,
// Cursor, or anything else that speaks MCP over stdio.
//
// Loading `src/*.ts` under bare `node` (the resolve hook, the tsx fallback, the re-exec) lives
// in `bin/ts-loader.mjs` and is shared with `omp-link serve`; this file only decides the
// arguments and hands over. Nothing here may write to stdout: stdout belongs to the JSON-RPC
// stream. Diagnostics go to stderr; `--help`/`--version` print and exit before any protocol
// starts.

import { EXIT, getVersion } from "../src/command-registry.mjs";
import { loadTypeScript } from "./ts-loader.mjs";

const VERSION = getVersion();

const USAGE = `omp-link-mcp ${VERSION} — MCP stdio server for omp-link

Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout. Intended to be launched by an
MCP host (Claude Code, Codex CLI, Cursor), not run by hand.

Usage:
  omp-link-mcp [options]

Options:
  --name <name>     Terminal name to present on the mesh (default: <link.json name or hostname>-mcp)
  --label <label>   This agent's label under its device name on a hub that knows the device
  --omp-dir <dir>   State root override, equivalent to OMP_DIR
  -h, --help        Show this help
  -v, --version     Show version

The server attaches to the room already recorded in link.json. Creating and joining rooms
stay human decisions, made in an omp or pi terminal: \`/link create <name>\` or
\`/link join <ip:port>\`.
`;

function fail(message) {
  process.stderr.write(`omp-link-mcp: ${message}\n`);
  process.exit(EXIT.USAGE);
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg === "-v" || arg === "--version") return { version: true };
    if (arg === "--name" || arg === "--omp-dir" || arg === "--dir" || arg === "--label") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        fail(`${arg} needs a value. Run agentlinx-mcp --help.`);
      }
      if (arg === "--name") options.terminalName = value;
      else if (arg === "--label") options.agentLabel = value;
      else options.ompDir = value;
      i++;
      continue;
    }
    fail(`unknown option "${arg}". Run omp-link-mcp --help.`);
  }
  return options;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(USAGE);
  process.exit(EXIT.OK);
}
if (args.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(EXIT.OK);
}

// Before the import: modules under src/ read the state root through getOmpDir(), and an
// --omp-dir that lands after them would be silently ignored by anything eager.
if (args.ompDir) {
  process.env.AGENTLINX_DIR = args.ompDir;
  process.env.OMP_DIR = args.ompDir;
}

const { startMcpServer } = await loadTypeScript(
  new URL("../src/mcp-server.ts", import.meta.url).href,
  "omp-link-mcp",
);

startMcpServer({
  terminalName: args.terminalName,
  agentLabel: args.agentLabel,
  customOmpDir: args.ompDir,
});