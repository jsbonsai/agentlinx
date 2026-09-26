import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { CHUNK_SIZE } from "../../src/transfer-receiver.js";
import { DEFAULT_PERMISSIONS, FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 2 (pre-existing): a receiver answers a file transfer before its last chunk only to
// refuse it: an offer it will not take, or a chunk it could not use. The sender resolved its ack
// on that refusal and kept streaming anyway, so every remaining chunk was read, base64-encoded,
// sent, refused again and audited again on the receiver: about 800 authorization_denied lines
// for one refused 50 MB transfer, and the refusal only reached the caller after all of it.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function record(identity, deviceName, permissions) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions,
    pairedAt: Date.now(),
  };
}

describe("REGRESSION r3 T1: a refused transfer stops streaming at the refusal", () => {
  let hub;
  let workspace;
  const clients = {};

  before(async () => {
    const hubDir = mkTmp("r3-xfer-hub-");
    workspace = mkTmp("r3-xfer-ws-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r3-xfer-hub", workspaceRoot: hubDir });
    await hub.startHub();

    // The hub lets one device drop files in its inbox and not the other.
    for (const [name, permissions] of [["r3-denied", DEFAULT_PERMISSIONS], ["r3-allowed", FULL_PERMISSIONS]]) {
      const dir = mkTmp(`${name}-`);
      const identity = getOrCreateDeviceIdentity(dir);
      savePairedDevice(record(identity, name, permissions), hubDir);
      savePairedDevice(record(hub.identity, "r3-xfer-hub", FULL_PERMISSIONS), dir);
      const client = new LinkNode({ port: 0, customOmpDir: dir, terminalName: name, workspaceRoot: workspace });
      const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
      assert.strictEqual(out.state, "authenticated", `test setup: ${name} was not admitted`);
      clients[name] = client;
    }
  });

  after(async () => {
    for (const node of [...Object.values(clients), hub]) { try { await node?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the sender stops after the refusal and reports it, instead of pushing every chunk", async () => {
    const totalChunks = 256;
    const file = path.join(workspace, "refused.bin");
    fs.writeFileSync(file, crypto.randomBytes(CHUNK_SIZE * totalChunks));
    const denier = clients["r3-denied"];

    const res = await denier.sendFile("r3-xfer-hub", file);
    assert.strictEqual(res.ok, false, "the hub never granted fileInbox");
    assert.match(String(res.error), /fileInbox|not permitted|denied/i, `the caller must get the refusal itself: ${res.error}`);
    assert.doesNotMatch(String(res.error), /no longer reachable|ack timeout/i, "the peer is reachable; it said no");

    // Let anything still in flight land before counting.
    await sleep(500);
    const refusedChunks = readAuditLogs(5000).filter(
      (r) => r.type === "authorization_denied" && r.action === "file_chunk" && r.principalId === denier.identity.principalId,
    ).length;
    assert.ok(
      refusedChunks < totalChunks / 4,
      `${refusedChunks} of ${totalChunks} chunks were still sent into a refused transfer`,
    );
  });

  test("a transfer the receiver accepts still sends every chunk (control)", async () => {
    const file = path.join(workspace, "accepted.bin");
    fs.writeFileSync(file, crypto.randomBytes(CHUNK_SIZE * 6 + 11));
    const res = await clients["r3-allowed"].sendFile("r3-xfer-hub", file);
    assert.ok(res.ok, `the permitted transfer failed: ${res.error}`);
    assert.ok(
      await pollUntil(() => readAuditLogs(5000).some((r) => r.type === "file_transfer_received" && r.from === "r3-allowed")),
      "the hub must have received and recorded the whole file",
    );
  });
});
