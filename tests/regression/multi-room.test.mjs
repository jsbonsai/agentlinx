import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { setCustomAuditLogPath } from "../../src/audit.js";
import { AGENTLINX_MCP_BIN, McpChild, pollUntil } from "../helpers/mcp-child.mjs";

// The multi-room launcher: one MCP endpoint, two rooms on two separate hubs, each room's own
// single-room server as a child. Driven as a real child process under bare `node`, the way an
// MCP host starts it.

const MCP_NAME = "multi-agent";

function deviceRecord(identity, deviceName) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions: FULL_PERMISSIONS,
    pairedAt: Date.now(),
  };
}

async function makeRoom(root, label) {
  const hubDir = path.join(root, `${label}-hub`);
  const dir = path.join(root, `${label}-agent`);
  for (const d of [hubDir, dir]) fs.mkdirSync(d, { recursive: true });
  const inbox = [];
  const hubName = `hub-${label}`;
  const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: hubName, workspaceRoot: hubDir });
  hub.onMessage = (msg) => { inbox.push(msg); };
  await hub.startHub();
  const identity = getOrCreateDeviceIdentity(dir);
  savePairedDevice(deviceRecord(identity, MCP_NAME), hubDir);
  savePairedDevice(deviceRecord(hub.identity, hubName), dir);
  const room = {
    roomId: hub.roomId,
    label,
    hubPrincipalId: hub.identity.principalId,
    hubFingerprint: hub.identity.fingerprint,
    endpoint: `127.0.0.1:${hub.port}`,
    lastJoinedAt: Date.now(),
  };
  fs.writeFileSync(
    path.join(dir, "link.json"),
    `${JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, currentRoomId: room.roomId, rooms: [room] }, null, 2)}\n`,
  );
  return { label, hub, hubName, dir, inbox };
}

describe("AgentLinx multi-room MCP: two rooms behind one endpoint", () => {
  let root;
  let alpha;
  let beta;
  let mcp;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-multi-"));
    setCustomAuditLogPath(path.join(root, "audit.log"));
    revokeAllGrants("multi suite setup");
    alpha = await makeRoom(root, "alpha");
    beta = await makeRoom(root, "beta");
    mcp = new McpChild(
      null,
      ["--room", `alpha=${alpha.dir}`, "--room", `beta=${beta.dir}`, "--name", MCP_NAME],
      { bin: AGENTLINX_MCP_BIN, cwd: root, env: { XDG_STATE_HOME: path.join(root, "state") } },
    );
    const init = await mcp.handshake();
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init.error)}\n${mcp.stderrRaw}`);
    assert.match(init.result.instructions, /2 room\(s\): alpha, beta/);
  });

  after(async () => {
    await mcp?.close();
    for (const r of [alpha, beta]) if (r) await r.hub.stop();
    revokeAllGrants("multi suite teardown");
    setCustomAuditLogPath(null);
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("both rooms attach and link_rooms reports them", async () => {
    let rooms;
    const ok = await pollUntil(async () => {
      const res = await mcp.callTool("link_rooms", {});
      rooms = res.result.structuredContent.rooms;
      return rooms.every((r) => r.phase === "attached" && r.peers.includes(`hub-${r.room}`));
    }, 20_000, 250);
    assert.ok(ok, `rooms never attached: ${JSON.stringify(rooms)}\n${mcp.stderrRaw}`);
    assert.deepStrictEqual(rooms.map((r) => r.room), ["alpha", "beta"]);
    assert.ok(rooms.every((r) => r.terminalName === MCP_NAME));
  });

  test("tools/list carries room on every link tool and requires it where a room is needed", async () => {
    const res = await mcp.request("tools/list");
    const tools = Object.fromEntries(res.result.tools.map((t) => [t.name, t]));
    for (const name of ["link_rooms", "link_status", "link_wait", "link_send", "link_list", "link_discover", "link_exec", "link_send_file"]) {
      assert.ok(tools[name], `${name} missing`);
    }
    assert.ok(tools.link_send.inputSchema.required.includes("room"));
    assert.ok(tools.link_send.inputSchema.required.includes("to"), "the child's own schema must be kept");
    assert.ok(!(tools.link_wait.inputSchema.required ?? []).includes("room"), "link_wait may wait on every room");
  });

  test("link_send goes to the named room's hub and nowhere else", async () => {
    const body = `to-beta-${Date.now()}`;
    const res = await mcp.callTool("link_send", { room: "beta", to: beta.hubName, message: body });
    assert.notStrictEqual(res.result.isError, true, res.result.content[0].text);
    assert.match(res.result.content[0].text, /^\[room beta\] Message sent/);
    assert.ok(await pollUntil(() => beta.inbox.some((m) => m.text === body)), "beta's hub never got it");
    assert.ok(!alpha.inbox.some((m) => m.text === body), "alpha's hub got a message meant for beta");
  });

  test("a send without a room is refused with the room names", async () => {
    const res = await mcp.callTool("link_send", { to: alpha.hubName, message: "x" });
    assert.ok(res.error, "expected an invalid-params error");
    assert.match(res.error.message, /"room" is required: one of alpha, beta/);
    const unknown = await mcp.callTool("link_send", { room: "gamma", to: "x", message: "x" });
    assert.match(unknown.error.message, /unknown room "gamma"/);
  });

  test("link_wait with no room returns a message from whichever room it arrived in", async () => {
    const body = `from-alpha-${Date.now()}`;
    const waiting = mcp.callTool("link_wait", { timeoutSec: 15 });
    setTimeout(() => alpha.hub.sendMessage(MCP_NAME, body), 300);
    const res = await waiting;
    const d = res.result.structuredContent;
    assert.strictEqual(d.timedOut, false, res.result.content[0].text);
    assert.ok(d.messages.some((m) => m.room === "alpha" && m.text === body), JSON.stringify(d.messages));
    assert.match(res.result.content[0].text, /\[room alpha\] \[link\] from hub-alpha/);
  });

  test("link_wait on one room leaves the other room's messages queued", async () => {
    const a = `alpha-${Date.now()}`;
    const b = `beta-${Date.now()}`;
    alpha.hub.sendMessage(MCP_NAME, a);
    beta.hub.sendMessage(MCP_NAME, b);
    const got = await mcp.callTool("link_wait", { room: "beta", timeoutSec: 10 });
    assert.ok(got.result.structuredContent.messages.every((m) => m.room === "beta"));
    assert.ok(got.result.structuredContent.messages.some((m) => m.text === b));
    let alphaMsgs = [];
    assert.ok(await pollUntil(async () => {
      const s = await mcp.callTool("link_status", { room: "alpha" });
      alphaMsgs.push(...s.result.structuredContent.messages);
      return alphaMsgs.some((m) => m.text === a);
    }, 10_000, 250), `alpha's message was lost: ${JSON.stringify(alphaMsgs)}`);
  });

  test("a timeout is not an error", async () => {
    const res = await mcp.callTool("link_wait", { room: "alpha", timeoutSec: 1 });
    assert.notStrictEqual(res.result.isError, true);
    assert.strictEqual(res.result.structuredContent.timedOut, true);
  });
});

describe("AgentLinx multi-room MCP: configuration errors", () => {
  test("a rooms file with a duplicate room is refused at start with exit 2", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-multi-bad-"));
    try {
      const file = path.join(root, "rooms.json");
      fs.writeFileSync(file, JSON.stringify({ rooms: [{ name: "a", dir: root }, { name: "a", dir: root }] }));
      const child = new McpChild(null, ["--rooms", file], { bin: AGENTLINX_MCP_BIN, cwd: root });
      assert.ok(await pollUntil(() => child.exited, 10_000), "the launcher kept running on a bad config");
      assert.strictEqual(child.exitCode, 2);
      assert.match(child.stderrRaw, /room "a" is listed twice/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("with no --rooms/--room the launcher is the single-room server", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-single-"));
    try {
      const child = new McpChild(root, [], { bin: AGENTLINX_MCP_BIN });
      const init = await child.handshake();
      assert.strictEqual(init.result.serverInfo.name, "agentlinx");
      await child.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
