// AGENTLINX_DEBUG_LOG: both MCP servers record the exact JSON-RPC wire, and only when asked.
//
// The trace exists so "what did the app actually receive?" is answered from the wire, not from an
// app's transcript (Claude Code shows `structuredContent` instead of text when both are present,
// which hid link_exec output until the real-app traces were read line by line). The contract:
// every frame written to stdout appears in the log, in order and byte-for-byte as JSON; every
// request read appears too; the file is owner-only; stdout carries JSON-RPC frames and nothing
// else; with the variable unset no file is created.

import { after, describe, test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AGENTLINX_MCP_BIN, McpChild } from "../helpers/mcp-child.mjs";

const roots = [];

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wire-trace-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  return { root, repo, home: path.join(root, "home"), log: path.join(root, "trace", "wire.jsonl") };
}

/** The multi-room server (`agentlinx mcp --rooms`), what `up` wires into every agent app. */
function multiServer(s, traceTo) {
  // Exactly the entry `up` writes: `agentlinx-mcp.mjs --rooms`, rooms file from the (empty) home.
  return new McpChild(null, ["--rooms"], {
    bin: AGENTLINX_MCP_BIN,
    cwd: s.repo,
    env: {
      HOME: s.home,
      XDG_CONFIG_HOME: path.join(s.home, ".config"),
      XDG_STATE_HOME: path.join(s.home, ".local", "state"),
      AGENTLINX_DIR: "",
      AGENTLINX_TICKET: "",
      AGENTLINX_DEBUG_LOG: traceTo ?? "",
    },
  });
}

/** The single-room server (`omp-link-mcp --omp-dir`); its env is process.env plus OMP_DIR. */
function singleServer(s, traceTo) {
  const saved = process.env.AGENTLINX_DEBUG_LOG;
  if (traceTo) process.env.AGENTLINX_DEBUG_LOG = traceTo;
  else delete process.env.AGENTLINX_DEBUG_LOG;
  try {
    return new McpChild(path.join(s.root, "omp"), [], { cwd: s.repo });
  } finally {
    if (saved === undefined) delete process.env.AGENTLINX_DEBUG_LOG;
    else process.env.AGENTLINX_DEBUG_LOG = saved;
  }
}

async function session(child, tool) {
  await child.handshake();
  const list = await child.request("tools/list", {});
  assert.ok(Array.isArray(list.result?.tools) && list.result.tools.length > 0, JSON.stringify(list).slice(0, 300));
  const call = await child.callTool(tool, {});
  assert.ok(call.result, JSON.stringify(call).slice(0, 300));
  await child.close();
}

function readTrace(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

for (const [label, make, tool, server] of [
  ["agentlinx mcp --rooms", multiServer, "link_rooms", "agentlinx-mcp --rooms"],
  ["omp-link-mcp (single room)", singleServer, "link_status", "agentlinx-mcp"],
]) {
  describe(`wire trace: ${label}`, () => {
    test("records every frame in and out, identical to the wire, in an owner-only file", async () => {
      const s = scratch();
      const child = make(s, s.log);
      await session(child, tool);

      const stdoutFrames = child.frames();
      for (const f of stdoutFrames) assert.strictEqual(f.jsonrpc, "2.0", "stdout must carry JSON-RPC frames only");

      const entries = readTrace(s.log);
      assert.ok(entries.every((e) => e.server === server && typeof e.t === "string" && e.pid > 0), JSON.stringify(entries[0]));
      const out = entries.filter((e) => e.dir === "out").map((e) => e.frame);
      assert.deepStrictEqual(out, stdoutFrames, "the trace's outbound frames must be exactly what stdout carried");
      const inMethods = entries.filter((e) => e.dir === "in").map((e) => e.frame?.method);
      assert.deepStrictEqual(inMethods, ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
      const callReply = out.find((f) => f.id === entries.find((e) => e.dir === "in" && e.frame?.method === "tools/call").frame.id);
      assert.ok(Array.isArray(callReply?.result?.content), "the tools/call result, content included, is in the trace");

      assert.strictEqual(fs.statSync(s.log).mode & 0o777, 0o600, "the trace holds message text: owner-only");
      assert.match(child.stderrRaw, /AGENTLINX_DEBUG_LOG: tracing every JSON-RPC frame/);
    });

    test("control: without AGENTLINX_DEBUG_LOG there is no trace file and no trace notice", async () => {
      const s = scratch();
      const child = make(s, null);
      await session(child, tool);
      assert.strictEqual(fs.existsSync(path.dirname(s.log)), false, "nothing may be written when tracing is off");
      assert.doesNotMatch(child.stderrRaw, /AGENTLINX_DEBUG_LOG/);
      for (const f of child.frames()) assert.strictEqual(f.jsonrpc, "2.0");
    });
  });
}
