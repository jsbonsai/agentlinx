#!/usr/bin/env node

// The `agentlinx` command. One bin, so `npx -y agentlinx <verb>` is the only package name a user
// (or a pasted snippet) ever resolves:
//
//   agentlinx mcp ...     the MCP server a harness launches (handed to the MCP launcher untouched,
//                         before anything else loads: stdout belongs to JSON-RPC from byte one)
//   agentlinx <verb> ...  everything else (up, join, connect, status, ...)

import { fileURLToPath } from "node:url";

if (process.argv[2] === "mcp") {
  process.argv = [process.argv[0], fileURLToPath(new URL("./agentlinx-mcp.mjs", import.meta.url)), ...process.argv.slice(3)];
  await import("./agentlinx-mcp.mjs");
} else {
  globalThis.__agentlinx_program = "agentlinx";
  await import("./omp-link.mjs");
}
