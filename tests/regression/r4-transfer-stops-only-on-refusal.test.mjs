import { test, describe, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { CHUNK_SIZE } from "../../src/transfer-receiver.js";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 4, correctness/stream-stops-on-unrelated-pending-loss (from 569b930). The sender
// stopped streaming as soon as the transfer's pending ack entry was gone, taking that to mean
// "the receiver refused". The entry also went away for two unrelated reasons: the ack timer,
// armed before the first chunk, so `fileAckTimeoutMs` capped the whole stream and a large file on
// a slow link now never arrived; and a hub dropping every pending entry of a principal when ANY
// terminal of that device disconnected, so a transfer to one terminal was aborted, with the other
// terminal's name as the reason, whenever a sibling or MCP server on that machine restarted.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const nodes = [];
after(async () => {
  for (const node of nodes) { try { await node.stop(); } catch {} }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function record(identity, deviceName) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions: FULL_PERMISSIONS,
    pairedAt: Date.now(),
  };
}

/**
 * Make `socket` look like a slow link: after every chunk `node` sends, its buffer reads as full
 * for `drainMs`, so the sender's backpressure loop paces the stream. Returns the chunk counter.
 */
function slowLink(node, socket, drainMs) {
  let until = 0;
  Object.defineProperty(socket, "bufferedAmount", { configurable: true, get: () => (Date.now() < until ? 1e6 : 0) });
  const original = node.sendApplicationFrame.bind(node);
  const counter = { chunks: 0 };
  node.sendApplicationFrame = (s, c, m) => {
    if (m.type === "file_chunk" && s === socket) {
      counter.chunks++;
      until = Date.now() + drainMs;
    }
    return original(s, c, m);
  };
  return counter;
}

const received = () => readAuditLogs(5000).filter((r) => r.type === "file_transfer_received");

describe("REGRESSION r4 T2: a transfer stops only when the receiver refused or its own link dropped", () => {
  test("a stream that outlasts fileAckTimeoutMs on a slow link is delivered and acknowledged", async () => {
    const hubDir = mkTmp("r4-slow-hub-");
    const senderDir = mkTmp("r4-slow-sender-");
    const workspace = mkTmp("r4-slow-ws-");
    setCustomAuditLogPath(path.join(mkTmp("r4-slow-log-"), "audit.log"));
    savePairedDevice(record(getOrCreateDeviceIdentity(senderDir), "r4-slow-sender"), hubDir);
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r4-slow-hub", workspaceRoot: hubDir });
    nodes.push(hub);
    await hub.startHub();
    savePairedDevice(record(hub.identity, "r4-slow-hub"), senderDir);
    const sender = new LinkNode({ port: 0, customOmpDir: senderDir, terminalName: "r4-slow-sender", workspaceRoot: workspace });
    nodes.push(sender);
    assert.strictEqual((await sender.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");

    // 40 chunks at ~40 ms each is ~1.6 s of streaming against a 1 s ack wait.
    sender.timings = { ...sender.timings, fileAckTimeoutMs: 1000 };
    const counter = slowLink(sender, sender.clientWs, 40);
    const file = path.join(workspace, "big.bin");
    fs.writeFileSync(file, crypto.randomBytes(CHUNK_SIZE * 40));

    const before = received().length;
    const started = Date.now();
    const res = await sender.sendFile("r4-slow-hub", file);
    assert.ok(Date.now() - started > 1000, "test setup: the stream must outlast fileAckTimeoutMs");
    assert.deepStrictEqual({ ok: res.ok, error: res.error }, { ok: true, error: undefined }, "the receiver accepted it, so the sender says so");
    assert.strictEqual(counter.chunks, 40, "every chunk is sent");
    assert.strictEqual(received().length - before, 1, "and the receiver has the file");
  });

  test("a sibling of the target disconnecting does not stop a hub's transfer to the target", async () => {
    const hubDir = mkTmp("r4-sib-hub-");
    const deviceDir = mkTmp("r4-sib-x-");
    const workspace = mkTmp("r4-sib-ws-");
    setCustomAuditLogPath(path.join(mkTmp("r4-sib-log-"), "audit.log"));
    savePairedDevice(record(getOrCreateDeviceIdentity(deviceDir), "x"), hubDir);
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r4-sib-hub", workspaceRoot: workspace });
    nodes.push(hub);
    await hub.startHub();
    savePairedDevice(record(hub.identity, "r4-sib-hub"), deviceDir);
    const url = `wss://127.0.0.1:${hub.port}`;
    // Two terminals of one device, one principal: the transfer goes to x1; x2 will restart.
    const x1 = new LinkNode({ port: 0, customOmpDir: deviceDir, terminalName: "x1", workspaceRoot: deviceDir });
    const x2 = new LinkNode({ port: 0, customOmpDir: deviceDir, terminalName: "x2", workspaceRoot: deviceDir });
    nodes.push(x1, x2);
    assert.strictEqual((await x1.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
    assert.strictEqual((await x2.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
    const find = (agentInstanceId) => [...hub.hubConnections].find(([, c]) => c.agentInstanceId === agentInstanceId);
    const [x1Socket, x1Ctx] = find(x1.agentInstanceId);
    const [, x2Ctx] = find(x2.agentInstanceId);
    assert.notStrictEqual(x1Ctx.displayName, x2Ctx.displayName, "test setup: the two terminals have distinct names");

    const counter = slowLink(hub, x1Socket, 20);
    const file = path.join(workspace, "f.bin");
    fs.writeFileSync(file, crypto.randomBytes(CHUNK_SIZE * 40));
    const before = received().length;
    const pending = hub.sendFile(x1Ctx.displayName, file);
    await sleep(250);
    assert.ok(counter.chunks < 40, "test setup: x2 must leave while the stream is running");
    await x2.stop();

    const res = await pending;
    assert.deepStrictEqual({ ok: res.ok, error: res.error }, { ok: true, error: undefined },
      `a transfer to ${x1Ctx.displayName} must not fail because ${x2Ctx.displayName} left: ${JSON.stringify(res)}`);
    assert.strictEqual(counter.chunks, 40);
    await sleep(300);
    assert.strictEqual(received().length - before, 1, "x1 has the file");
  });

  test("the target itself disconnecting still stops the stream, and the error names the target", async () => {
    const hubDir = mkTmp("r4-drop-hub-");
    const deviceDir = mkTmp("r4-drop-x-");
    const workspace = mkTmp("r4-drop-ws-");
    setCustomAuditLogPath(path.join(mkTmp("r4-drop-log-"), "audit.log"));
    savePairedDevice(record(getOrCreateDeviceIdentity(deviceDir), "x"), hubDir);
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r4-drop-hub", workspaceRoot: workspace });
    nodes.push(hub);
    await hub.startHub();
    savePairedDevice(record(hub.identity, "r4-drop-hub"), deviceDir);
    const url = `wss://127.0.0.1:${hub.port}`;
    const x1 = new LinkNode({ port: 0, customOmpDir: deviceDir, terminalName: "x1", workspaceRoot: deviceDir });
    const x2 = new LinkNode({ port: 0, customOmpDir: deviceDir, terminalName: "x2", workspaceRoot: deviceDir });
    nodes.push(x1, x2);
    assert.strictEqual((await x1.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
    assert.strictEqual((await x2.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
    const find = (agentInstanceId) => [...hub.hubConnections].find(([, c]) => c.agentInstanceId === agentInstanceId);
    const [x1Socket, x1Ctx] = find(x1.agentInstanceId);
    const [, x2Ctx] = find(x2.agentInstanceId);

    const counter = slowLink(hub, x1Socket, 20);
    const file = path.join(workspace, "f.bin");
    fs.writeFileSync(file, crypto.randomBytes(CHUNK_SIZE * 40));
    const pending = hub.sendFile(x1Ctx.displayName, file);
    await sleep(250);
    await x1.stop();

    const res = await pending;
    assert.strictEqual(res.ok, false);
    assert.ok(counter.chunks < 40, `the stream stops at the loss, sent ${counter.chunks}/40`);
    assert.ok(
      String(res.error).includes(`"${x1Ctx.displayName}" disconnected`) || /no longer reachable/.test(String(res.error)),
      `the error names the target's loss: ${res.error}`,
    );
    assert.ok(!String(res.error).includes(`"${x2Ctx.displayName}"`), `the error must not blame the sibling: ${res.error}`);
  });
});
