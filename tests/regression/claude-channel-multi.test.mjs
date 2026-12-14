import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { getOrCreateDeviceIdentity, savePairedDevice, FULL_PERMISSIONS } from "../../src/identity.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { setCustomAuditLogPath } from "../../src/audit.js";
import { McpChild, AGENTLINX_MCP_BIN, pollUntil } from "../helpers/mcp-child.mjs";

// WO-002 item 9 (multi-room): `agentlinx-mcp --rooms` must declare `claude/channel` when a room
// opted into push, and pass its child rooms' notices up to its own client with the same shape:
// params.content (fixed, never peer text) and params.meta {from, room-name}.
//
// The allowlist and budget are enforced in the room's child, from that room's own
// `push`/`pushFrom`/`wakeBudget`; the parent only re-labels the room and must not invent a
// notice of its own. Controls: a disallowed sender, a room with push off, and a whole server
// whose rooms all have push off.

const NOTICE = "notifications/claude/channel";
const CAP = "claude/channel";

describe("REGRESSION WO-002 L: --rooms declares claude/channel and forwards child notices", () => {
  let root;
  const savedEnv = {};
  const running = [];

  function room(prefix, push, allowed) {
    const dir = path.join(root, prefix);
    fs.mkdirSync(dir, { recursive: true });
    const identity = getOrCreateDeviceIdentity(dir);
    const hubDir = path.join(dir, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    return { dir, identity, hubDir, push, allowed };
  }

  async function startRoom(spec, name) {
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: spec.hubDir, terminalName: `${name}-hub`, workspaceRoot: spec.hubDir });
    await hub.startHub();
    savePairedDevice({ principalId: spec.identity.principalId, fingerprint: spec.identity.fingerprint, certPem: spec.identity.certPem, deviceName: name, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, spec.hubDir);
    savePairedDevice({ principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem, deviceName: `${name}-hub`, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, spec.dir);
    fs.writeFileSync(path.join(spec.dir, "link.json"), `${JSON.stringify({
      configVersion: CONFIG_SCHEMA_VERSION,
      currentRoomId: hub.roomId,
      rooms: [{ roomId: hub.roomId, label: name, hubPrincipalId: hub.identity.principalId, hubFingerprint: hub.identity.fingerprint, endpoint: `127.0.0.1:${hub.port}`, lastJoinedAt: Date.now() }],
      options: { push: spec.push, pushFrom: spec.allowed ? [spec.allowed] : [], wakeBudget: 5 },
    })}\n`);
    spec.hub = hub;
    running.push(hub);
  }

  async function startPeer(name, hub) {
    const dir = path.join(root, `peer-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const identity = getOrCreateDeviceIdentity(dir);
    savePairedDevice({ principalId: identity.principalId, fingerprint: identity.fingerprint, certPem: identity.certPem, deviceName: name, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, hub.customOmpDir);
    savePairedDevice({ principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem, deviceName: hub.terminalName, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, dir);
    const node = new LinkNode({ port: 0, customOmpDir: dir, terminalName: name });
    assert.strictEqual((await node.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");
    running.push(node);
    return { node, identity };
  }

  function spawnRooms(rooms, roomsFile) {
    fs.writeFileSync(roomsFile, `${JSON.stringify({ terminalName: "multi-seat", rooms })}\n`, { mode: 0o600 });
    const child = new McpChild(null, ["--rooms", roomsFile], { bin: AGENTLINX_MCP_BIN, cwd: root });
    running.push(child);
    return child;
  }

  const notices = (child) => child.frames().filter((f) => f.method === NOTICE);

  /** The room child's routed name: `<device>.<label>` when the rooms file gives it a terminalName. */
  const seatName = async (node, hubName) => {
    let name;
    await pollUntil(() => {
      const t = node.getConnectedTerminalsList().find((x) => !x.isSelf && x.name !== hubName);
      if (t) name = t.name;
      return !!name;
    }, 30_000);
    return name;
  };

  before(async () => {
    for (const key of ["AGENTLINX_WAKE", "AGENTLINX_WAKE_BUDGET", "AGENTLINX_PUSH", "AGENTLINX_PUSH_FROM"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-multi-"));
    setCustomAuditLogPath(path.join(root, "audit.log"));
    revokeAllGrants("channel-multi setup");
  });

  after(async () => {
    for (const r of running.reverse()) { try { if (r.close) await r.close(); else if (r.stop) await r.stop(); } catch {} }
    revokeAllGrants("channel-multi teardown");
    setCustomAuditLogPath(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("one notice per message from a push room, with content and the room's name; the message still waits", async () => {
    const lab = room("lab", true, null);
    await startRoom(lab, "lab");
    const allowedPeer = await startPeer("allowed-peer", lab.hub);
    lab.allowed = allowedPeer.identity.principalId;
    // Re-write the room config with the real allowed principal, then restart nothing: the child
    // reads it at startup, so the multi server must start after this.
    fs.writeFileSync(path.join(lab.dir, "link.json"), fs.readFileSync(path.join(lab.dir, "link.json"), "utf8").replace('"pushFrom":[]', `"pushFrom":["${lab.allowed}"]`));

    const work = room("work", false, null);
    await startRoom(work, "work");

    const multi = spawnRooms([
      { name: "lab", dir: lab.dir },
      { name: "work", dir: work.dir },
    ], path.join(root, "rooms.json"));
    assert.ok((await multi.handshake()).result, multi.stderrRaw);
    assert.deepStrictEqual(multi.frames()[0].result.capabilities?.experimental?.[CAP], {}, "one push room is enough to declare the capability");
    assert.ok(await pollUntil(async () => {
      const res = await multi.callTool("link_rooms", {});
      const txt = JSON.stringify(res.result);
      return txt.includes("lab") && txt.includes("work");
    }, 20_000), multi.stderrRaw);

    const text = "MULTI-SECRET-TEXT-91ac";
    const seat = await seatName(allowedPeer.node, "lab-hub");
    assert.ok(seat, `the room child never joined: ${JSON.stringify(allowedPeer.node.getConnectedTerminalsList())}`);
    assert.strictEqual((await allowedPeer.node.sendMessageDetailed(seat, text)).delivered, true);
    assert.ok(await pollUntil(() => notices(multi).some((f) => f.params?.meta?.room === "lab"), 20_000), `no lab notice: ${JSON.stringify(multi.frames().filter((f) => f.method))}`);
    const notice = notices(multi).find((f) => f.params?.meta?.room === "lab").params;
    assert.ok(typeof notice.content === "string" && notice.content.length > 0, "content is a non-empty string");
    assert.match(notice.content, /link_wait/);
    assert.strictEqual(notice.meta.from, "allowed-peer");
    assert.strictEqual(notice.meta.room, "lab", "the parent names the room, not the child's opaque id");
    assert.ok(!JSON.stringify(notices(multi)).includes(text), "no peer text in any notice");
    // The message is still queued for link_wait, with its text intact.
    const waited = await multi.callTool("link_wait", { room: "lab", timeoutSec: 5 });
    assert.strictEqual(waited.result.structuredContent.messages.length, 1);
    assert.match(waited.result.structuredContent.messages[0].text, /MULTI-SECRET-TEXT-91ac/);
    assert.strictEqual(notices(multi).length, 1, "reading does not emit another notice");
  });

  test("control: a disallowed sender in that room produces no notice", async () => {
    const multi = running.filter((r) => r.callTool).pop();
    const lab = running.find((r) => r.terminalName === "lab-hub");
    const stranger = await startPeer("stranger", lab);
    const seat = await seatName(stranger.node, "lab-hub");
    assert.ok(seat);
    assert.strictEqual((await stranger.node.sendMessageDetailed(seat, "not allowed")).delivered, true);
    await multi.callTool("link_wait", { room: "lab", timeoutSec: 3 });
    assert.deepStrictEqual(notices(multi).filter((f) => JSON.stringify(f).includes("stranger")), [], "no notice for an off-list sender");
  });

  test("control: with push off in every room the parent declares no capability and forwards nothing", async () => {
    const quiet = room("quiet", false, null);
    await startRoom(quiet, "quiet");
    const multi = spawnRooms([{ name: "quiet", dir: quiet.dir }], path.join(root, "rooms-quiet.json"));
    assert.ok((await multi.handshake()).result, multi.stderrRaw);
    assert.strictEqual(multi.frames()[0].result.capabilities?.experimental?.[CAP], undefined, "no capability without a push room");
    const peer = await startPeer("quiet-peer", quiet.hub);
    const seat = await seatName(peer.node, "quiet-hub");
    assert.ok(seat);
    assert.strictEqual((await peer.node.sendMessageDetailed(seat, "silent")).delivered, true);
    await multi.callTool("link_wait", { room: "quiet", timeoutSec: 3 });
    assert.deepStrictEqual(notices(multi), []);
  });
});
