#!/usr/bin/env node

// `agentlinx-mcp` on npm is a thin alias: it runs the MCP launcher that ships inside the
// `agentlinx` package, with the arguments it was given. Nothing here may write to stdout, which
// belongs to the JSON-RPC stream from the first byte.

await import("agentlinx/bin/agentlinx-mcp.mjs");
