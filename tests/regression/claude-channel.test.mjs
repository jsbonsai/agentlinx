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
import { McpChild, pollUntil } from "../helpers/mcp-child.mjs";

// WO-002 item 8: `claude/channel` on the MCP server.
//
// A seat that opted into push (`push: true`) declares the capability and receives ONE content-free
// notice for a peer message that passes its `pushFrom` allowlist and its hourly `wakeBudget`. The
// notice names the sender and the room and points at `link_wait`; it never contains the peer's
// text, and the message stays in the inbox so `link_wait` is still where the text is read.
//
// Negative controls: a sender off the allowlist produces no notice, a seat with push off
// declares no capability and produces none, and an exhausted budget produces none.

const NOTICE = "notifications/claude/channel";
const CAP = "claude/channel";

describe("REGRESSION WO-002 K: claude/channel is a content-free push notice", () => {
  let root, hub, hubDir, peer, peerIdentity;
  // The child inherits this process's environment, and an ambient AGENTLINX_WAKE_BUDGET would
  // outrank each seat's config (env is above config in the one precedence ladder).
  const savedEnv = {};
  const seats = {};
  const children = {};

  function record(name, identity, dir) {
    savePairedDevice({ principalId: identity.principalId, fingerprint: identity.fingerprint, certPem: identity.certPem, deviceName: name, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, hubDir);
    savePairedDevice({ principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem, deviceName: "hub", permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, dir);
  }

  function roomFor(label) {
    return {
      roomId: hub.roomId, label, hubPrincipalId: hub.identity.principalId,
      hubFingerprint: hub.identity.fingerprint, endpoint: `127.0.0.1:${hub.port}`, lastJoinedAt: Date.now(),
    };
  }

  async function seat(name, options) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const identity = getOrCreateDeviceIdentity(dir);
    record(name, identity, dir);
    fs.writeFileSync(path.join(dir, "link.json"), `${JSON.stringify({
      configVersion: CONFIG_SCHEMA_VERSION,
      currentRoomId: hub.roomId,
      rooms: [roomFor(name)],
      options,
    })}\n`);
    const child = new McpChild(dir, ["--name", name]);
    seats[name] = { identity, dir };
    children[name] = child;
    const init = await child.handshake();
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init.error)}`);
    assert.ok(await pollUntil(async () => {
      const res = await child.callTool("link_status", {});
      return res.result?.structuredContent?.state === "connected";
    }, 20_000), `${name} never attached: ${child.stderrRaw}`);
    return { child, identity, init };
  }

  const notices = (child) => child.frames().filter((f) => f.method === NOTICE);

  before(async () => {
    for (const key of ["AGENTLINX_WAKE", "AGENTLINX_WAKE_BUDGET", "AGENTLINX_PUSH", "AGENTLINX_PUSH_FROM"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-channel-"));
    hubDir = path.join(root, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    setCustomAuditLogPath(path.join(root, "audit.log"));
    revokeAllGrants("channel suite setup");

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "hub", workspaceRoot: hubDir });
    await hub.startHub();

    // The sender: a different device, never exempt (exemptions are the seat's own device and the
    // hub), so the allowlist is what decides.
    const peerDir = path.join(root, "peer");
    fs.mkdirSync(peerDir, { recursive: true });
    peerIdentity = getOrCreateDeviceIdentity(peerDir);
    record("peer", peerIdentity, peerDir);
    fs.writeFileSync(path.join(peerDir, "link.json"), `${JSON.stringify({
      configVersion: CONFIG_SCHEMA_VERSION, currentRoomId: hub.roomId, rooms: [roomFor("peer")],
    })}\n`);
    peer = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "peer" });
    assert.strictEqual((await peer.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");
  });

  after(async () => {
    for (const child of Object.values(children)) { try { await child.close(); } catch {} }
    for (const node of [peer, hub]) { try { await node?.stop(); } catch {} }
    revokeAllGrants("channel suite teardown");
    setCustomAuditLogPath(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("push on + allowed sender: capability declared, exactly one notice, no text, message waits in the inbox", async () => {
    const { child, identity } = await seat("allowed", { push: true, pushFrom: [peerIdentity.principalId], wakeBudget: 5 });
    assert.deepStrictEqual(child.frames()[0].result.capabilities?.experimental?.[CAP], {}, "a push seat declares claude/channel");
    const text = "SECRET-PEER-TEXT-4f19";
    assert.strictEqual((await peer.sendMessageDetailed("allowed", text)).delivered, true);
    assert.ok(await pollUntil(() => notices(child).length === 1, 10_000), `expected one notice, got ${JSON.stringify(child.frames().filter((f) => f.method))}`);
    const notice = notices(child)[0].params;
    // Shape Claude Code 2.1.346 accepts: a non-empty `content` string plus a `meta` object.
    assert.ok(typeof notice.content === "string" && notice.content.length > 0, "content must be a non-empty string");
    assert.match(notice.content, /link_wait/, "and it points at link_wait");
    assert.strictEqual(notice.meta.from, "peer", "meta names the sender");
    assert.strictEqual(notice.meta.room, hub.roomId, "and the room");
    assert.strictEqual(notice.from, undefined, "no flat from/room left over");
    assert.ok(!JSON.stringify(notices(child)).includes(text), "the notice never carries peer text");
    assert.ok(!notice.content.includes(text), "and its content is fixed text");
    // The message is still pending, and link_wait is where the text is read.
    const waited = await child.callTool("link_wait", { timeoutSec: 5 });
    assert.strictEqual(waited.result.structuredContent.timedOut, false);
    assert.strictEqual(waited.result.structuredContent.messages.length, 1);
    assert.match(waited.result.structuredContent.messages[0].text, /SECRET-PEER-TEXT-4f19/);
    assert.strictEqual(notices(child).length, 1, "reading with link_wait does not re-send the notice");
    assert.strictEqual(identity.principalId, seats.allowed.identity.principalId);
  });

  test("control: a sender off the allowlist produces no notice", async () => {
    const { child } = await seat("blocked", { push: true, pushFrom: [hub.identity.principalId], wakeBudget: 5 });
    assert.deepStrictEqual(child.frames()[0].result.capabilities?.experimental?.[CAP], {}, "push on, so the capability is there");
    assert.strictEqual((await peer.sendMessageDetailed("blocked", "nope")).delivered, true);
    const waited = await child.callTool("link_wait", { timeoutSec: 3 });
    assert.strictEqual(waited.result.structuredContent.timedOut, false, "the message is still delivered, just silently");
    assert.deepStrictEqual(notices(child), [], "no notice for a sender that is not on the list");
  });

  test("control: push off declares no capability and produces no notice", async () => {
    const { child } = await seat("plain", { push: false, pushFrom: [peerIdentity.principalId], wakeBudget: 5 });
    assert.strictEqual(child.frames()[0].result.capabilities?.experimental?.[CAP], undefined, "no capability without the opt-in");
    assert.strictEqual((await peer.sendMessageDetailed("plain", "quiet")).delivered, true);
    await child.callTool("link_wait", { timeoutSec: 3 });
    assert.deepStrictEqual(notices(child), []);
  });

  test("control: the hourly budget bounds notices; a zero budget is silent", async () => {
    const { child } = await seat("budgeted", { push: true, pushFrom: [peerIdentity.principalId], wakeBudget: 1 });
    assert.strictEqual((await peer.sendMessageDetailed("budgeted", "one")).delivered, true);
    assert.strictEqual((await peer.sendMessageDetailed("budgeted", "two")).delivered, true);
    assert.ok(await pollUntil(() => notices(child).length >= 1, 10_000), "the first message must notify");
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(notices(child).length, 1, "the budget allows exactly one notice, not one per message");
    await child.callTool("link_wait", { timeoutSec: 3 });

    const { child: zero } = await seat("zerobudget", { push: true, pushFrom: [peerIdentity.principalId], wakeBudget: 0 });
    assert.strictEqual((await peer.sendMessageDetailed("zerobudget", "nothing")).delivered, true);
    await zero.callTool("link_wait", { timeoutSec: 3 });
    assert.deepStrictEqual(notices(zero), [], "budget 0 never notifies");
  });
});
