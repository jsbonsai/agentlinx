import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import {
  FULL_PERMISSIONS,
  DEFAULT_PERMISSIONS,
  loadPairedDevices,
  savePairedDevice,
} from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F10: every inbound hub connection from a known peer used to write the paired record back
// (`lastSeen`/`lastAddress`). That write goes through `withPairedStoreLock`, whose wait is
// `Atomics.wait` — it parks the whole JS thread for up to PAIRED_STORE_LOCK_WAIT_MS (2s). The
// path is remote-triggered at up to 60 connections/min/IP, so a reconnect loop plus local
// store churn (a sibling terminal pairing or revoking) stops the hub serving /status, pongs and
// frames for seconds at a time. Peers read that as a dead hub and start succession.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 5_000, stepMs = 25) {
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

function snapshot(dir) {
  const file = path.join(dir, "paired-devices.json");
  return {
    exists: fs.existsSync(file),
    bytes: fs.existsSync(file) ? fs.readFileSync(file) : null,
    lockPresent: fs.existsSync(path.join(dir, "paired-devices.lock")),
  };
}

function deviceRecord(node, deviceName, permissions) {
  return {
    principalId: node.identity.principalId,
    fingerprint: node.identity.fingerprint,
    certPem: node.identity.certPem,
    deviceName,
    permissions,
    pairedAt: Date.now(),
    lastSeen: 1_600_000_000_000,
    lastAddress: "198.51.100.7",
  };
}

describe("REGRESSION R59: the inbound connection path never writes the paired store (F10)", () => {
  let hubDir, peerDir, hub, peer;

  before(async () => {
    hubDir = mkTmp("f10-hub-");
    peerDir = mkTmp("f10-peer-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f10-hub" });
    await hub.startHub();
    peer = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "f10-peer" });
    // Pre-seed so the peer is admitted without pairing: this is exactly the path that used to
    // write, because it is the path a known device takes on every single reconnect.
    savePairedDevice(deviceRecord(peer, "f10-peer", FULL_PERMISSIONS), hubDir);
  });

  after(async () => {
    for (const n of [peer, hub]) { try { await n.stop(); } catch {} }
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a known peer connecting leaves the paired store byte-for-byte unchanged", async () => {
    const before = snapshot(hubDir);
    assert.ok(before.exists, "test setup: the hub must hold a paired record");

    const out = await peer.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(out.state, "authenticated");
    assert.ok(await pollUntil(() => peer.isAuthenticated));
    await sleep(150);

    const after = snapshot(hubDir);
    assert.ok(!after.lockPresent, "no paired-store lock may be left behind");
    assert.ok(
      before.bytes.equals(after.bytes),
      "an inbound connection must not rewrite paired-devices.json: the write takes a lock waited "
      + "on with Atomics.wait, which parks the event loop on a remote-triggered path",
    );
    // The connection still works: the record was read, and its capabilities applied.
    const still = loadPairedDevices(hubDir).get(peer.identity.fingerprint.replace(/-/g, ":"))
      || loadPairedDevices(hubDir).get(peer.identity.fingerprint);
    assert.ok(still, "the record must still be readable after the connect");
  });

  test("repeated reconnects still never write the store", async () => {
    const before = snapshot(hubDir);
    for (let i = 0; i < 3; i++) {
      const p = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "f10-peer" });
      const out = await p.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
      assert.strictEqual(out.state, "authenticated", `reconnect ${i} must be admitted from the store`);
      await p.stop();
    }
    const after = snapshot(hubDir);
    assert.ok(before.bytes.equals(after.bytes), "a reconnect loop must produce zero store writes");
  });

  test("live liveness comes from the connection, so /link devices show is not stale", async () => {
    // A distinct device with its own pre-seeded record: reusing `peer`'s directory would leave
    // its connection live under the same principalId and make the departure check meaningless.
    const goneDir = mkTmp("f10-gone-");
    const gone = new LinkNode({ port: 0, customOmpDir: goneDir, terminalName: "f10-gone" });
    savePairedDevice(deviceRecord(gone, "f10-gone", FULL_PERMISSIONS), hubDir);

    await gone.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.ok(await pollUntil(() => gone.isAuthenticated));

    const live = hub.getLivePeerLastSeenMs(gone.identity.principalId);
    assert.ok(typeof live === "number" && live > 1_600_000_000_001, `expected a live timestamp, got ${live}`);
    assert.notStrictEqual(
      hub.getLivePeerLastSeenMs(peer.identity.principalId),
      undefined,
      "the other connected peer must be reported independently, not conflated",
    );
    assert.strictEqual(hub.getLivePeerLastSeenMs("ed25519-sha256:00:00"), null);

    await gone.stop();
    assert.ok(
      await pollUntil(() => hub.getLivePeerLastSeenMs(gone.identity.principalId) === null),
      "a departed peer must stop reporting live",
    );
  });

  test("pairing approval still persists lastSeen (control)", async () => {
    const freshDir = mkTmp("f10-fresh-");
    const fresh = new LinkNode({ port: 0, customOmpDir: freshDir, terminalName: "f10-fresh" });
    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const out = await fresh.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(out.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req));
    hub.approvePairing(req.id, DEFAULT_PERMISSIONS, out.sasCode);
    assert.ok(await pollUntil(() => fresh.isAuthenticated));

    const rec = loadPairedDevices(hubDir).get(fresh.identity.fingerprint);
    assert.ok(rec, "approval must persist the device");
    assert.ok(rec.lastSeen && rec.lastSeen > 1_600_000_000_001, "approval must record lastSeen");
    assert.ok(rec.lastAddress, "approval must record the address it paired from");
    await fresh.stop();
  });
});
