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
  getOrCreateDeviceIdentity,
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

// ── R74: one client_hello, not four store reads (LHF 10) ───────────────────────────────────
//
// A single inbound `client_hello` used to read and JSON-parse the whole paired-devices file four
// times: once for the display-name collision scan, once for the known-device lookup, once again
// for the already-paired branch, and once in `handleHubInboundConnection`. The file embeds a full
// PEM certificate per paired device, so ten paired devices meant tens of kilobytes parsed four
// times per connection — the dominant cost of admission under reconnect churn.

describe("REGRESSION R74: the hello path reads the paired store once (LHF 10)", () => {
  let hubDir, peerDir, hub, peer;

  before(async () => {
    hubDir = mkTmp("lhf10-hub-");
    peerDir = mkTmp("lhf10-peer-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "lhf10-hub" });
    await hub.startHub();

    const peerId = getOrCreateDeviceIdentity(peerDir);
    peer = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "lhf10-peer" });
    savePairedDevice({
      principalId: peerId.principalId,
      fingerprint: peerId.fingerprint,
      certPem: peerId.certPem,
      deviceName: "lhf10-peer",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);
    // A few more paired devices so each parse carries real weight.
    for (let i = 0; i < 4; i++) {
      const d = mkTmp("lhf10-extra-");
      const id = getOrCreateDeviceIdentity(d);
      savePairedDevice({
        principalId: id.principalId,
        fingerprint: id.fingerprint,
        certPem: id.certPem,
        deviceName: `idle-device-${i}`,
        permissions: DEFAULT_PERMISSIONS,
        pairedAt: Date.now(),
      }, hubDir);
    }
  });

  after(async () => {
    try { await peer.stop(); } catch {}
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    // Every directory above holds a freshly generated private key: none may outlive the run.
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the hello path loads the store once and threads it", () => {
    // A runtime read-count would need to patch the `fs` namespace, which an ES module import
    // binding does not allow from here, so the invariant is pinned structurally: the two
    // functions that used to each reach for the file now take it as an argument and load at most
    // once between them.
    const src = fs.readFileSync(
      path.join(new URL(".", import.meta.url).pathname, "../../src/link-node.ts"),
      "utf8",
    );
    const body = (name) => {
      const at = src.indexOf(`private ${name}(`);
      assert.ok(at >= 0, `${name} not found`);
      let depth = 0;
      let i = src.indexOf("{", at);
      const start = at; // include the parameter list: the threaded argument lives there
      for (; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
          depth--;
          if (depth === 0) return src.slice(start, i + 1);
        }
      }
      throw new Error(`unbalanced body for ${name}`);
    };
    const count = (hay, needle) => hay.split(needle).length - 1;

    const hello = body("handleHubClientHello");
    const unique = body("uniqueDisplayName");
    assert.ok(
      count(hello, "loadPairedDevices(") <= 1,
      `handleHubClientHello loads the store ${count(hello, "loadPairedDevices(")} times; it must load once and pass it down`,
    );
    assert.ok(
      count(unique, "loadPairedDevices(") <= 1,
      `uniqueDisplayName loads the store ${count(unique, "loadPairedDevices(")} times; the caller passes it in`,
    );
    assert.match(hello, /pairedDevices\?\: Map<string, PairedDevice>/, "the hello must accept a threaded store");
    assert.match(unique, /pairedDevices\?\: Map<string, PairedDevice>/, "the name scan must accept a threaded store");
    // And the hello actually hands its loaded store to the name scan.
    assert.match(hello, /uniqueDisplayName\([\s\S]*?store,?\s*\)/, "the loaded store must be passed to uniqueDisplayName");
  });

  test("the name-collision scan still sees the store it was handed", async () => {
    // Two paired devices stored under one name: the newcomer must still be suffixed, proving the
    // threaded map is the real store and not an empty stand-in.
    const firstDir = mkTmp("lhf10-first-");
    const firstId = getOrCreateDeviceIdentity(firstDir);
    savePairedDevice({
      principalId: firstId.principalId,
      fingerprint: firstId.fingerprint,
      certPem: firstId.certPem,
      deviceName: "shared-routing-key",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);

    const clashDir = mkTmp("lhf10-clash-");
    const clash = new LinkNode({ port: 0, customOmpDir: clashDir, terminalName: "shared-routing-key" });
    const clashId = getOrCreateDeviceIdentity(clashDir);
    savePairedDevice({
      principalId: clashId.principalId,
      fingerprint: clashId.fingerprint,
      certPem: clashId.certPem,
      deviceName: "shared-routing-key",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);

    const out = await clash.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(out.state, "authenticated");
    assert.ok(await pollUntil(() => clash.isAuthenticated, 5_000));
    const names = hub.getConnectedTerminalsList().map((t) => t.name);
    assert.ok(
      names.filter((n) => n === "shared-routing-key").length <= 1,
      `two live connections share a routing key: ${names.join(", ")}`,
    );
    assert.ok(
      names.some((n) => n.startsWith("shared-routing-key@")),
      `the collision was not resolved with a suffix: ${names.join(", ")}`,
    );
    await clash.stop();
  });
});
