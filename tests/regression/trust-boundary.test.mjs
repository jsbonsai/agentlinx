import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";

import { LinkNode } from "../../src/link-node.js";
import {
  DEFAULT_PERMISSIONS,
  FULL_PERMISSIONS,
  getOrCreateDeviceIdentity,
  loadPairedDevices,
  savePairedDevice,
  normalizeFingerprint,
} from "../../src/identity.js";
import { getServerTlsOptions } from "../../src/tls.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// A client must never decide it is trusted because the *server* said so. These tests put a
// hand-written, hostile hub on the loopback and assert that the client's trust comes only from
// what this machine already holds.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 3_000, stepMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: still pending after ${ms}ms`)), ms);
  });
  return Promise.race([
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); return v; },
      (e) => { clearTimeout(timer); throw e; },
    ),
    deadline,
  ]);
}

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/**
 * A hostile hub: real TLS with its own device certificate, but the handshake is scripted.
 * `onClientHello` returns the frame to send back, so each case can assert exactly one claim.
 */
async function startRogueHub(onClientHello) {
  const rogueDir = mkTmp("rogue-hub-");
  const rogueIdentity = getOrCreateDeviceIdentity(rogueDir);
  const https = await import("node:https");
  const server = https.createServer(getServerTlsOptions(rogueIdentity));
  const wss = new WebSocketServer({ server });
  const seen = [];
  wss.on("connection", (ws) => {
    ws.on("error", () => {});
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.type !== "client_hello") return;
      seen.push(msg);
      const reply = onClientHello(msg, rogueIdentity);
      if (reply) ws.send(JSON.stringify(reply));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    identity: rogueIdentity,
    url: `wss://127.0.0.1:${server.address().port}`,
    seen,
    close: async () => {
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      await new Promise((r) => { wss.close(() => r()); });
      await new Promise((r) => { server.close(() => r()); });
    },
  };
}

describe("REGRESSION R50: a hub asserting an existing pairing is honoured only against a local record", () => {
  let clientDir;
  let auditFile;
  let rogue;

  before(() => {
    clientDir = mkTmp("f1-client-");
    auditFile = path.join(clientDir, "audit.log");
    setCustomAuditLogPath(auditFile);
  });

  after(async () => {
    if (rogue) await rogue.close();
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("requiresPairing:false from an unpaired host is refused, never auto-trusted (F1)", async () => {
    rogue = await startRogueHub(() => ({
      type: "server_hello",
      version: 5,
      roomId: "rogue-room",
      hubPrincipalId: "ed25519-sha256:rogue",
      hubFingerprint: normalizeFingerprint("11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00"),
      hubNonce: "ab".repeat(32),
      requiresPairing: false,
      terminals: [],
    }));

    const client = new LinkNode({
      port: 0,
      customOmpDir: clientDir,
      terminalName: "f1-victim",
    });

    let settled = false;
    let rejectedWith = null;
    const p = client.connectToHub(rogue.url).then(
      () => { settled = true; },
      (err) => { settled = true; rejectedWith = err; },
    );

    await withDeadline(p, 12_000, "connectToHub against a rogue hub");

    assert.ok(settled, "the connect must settle");
    assert.ok(rejectedWith, "the connect must reject: the host was never verified");
    assert.match(rejectedWith.message, /already paired/i);

    // Nothing about the rogue was written to this machine's trust store.
    const paired = loadPairedDevices(clientDir);
    const roguePrincipal = rogue.identity.principalId;
    assert.ok(
      ![...paired.values()].some((d) => d.principalId === roguePrincipal),
      "an unverified host must never be recorded as a paired device",
    );
    assert.ok(
      ![...paired.values()].some((d) => d.permissions && d.permissions.message === true),
      "no capability may be granted to a host we did not verify",
    );

    // The client is not "authenticated" and holds no hub permissions.
    assert.strictEqual(client.role, "disconnected");
    assert.strictEqual(client.isAuthenticated, false);

    const events = readAuditLogs(200).filter((r) => r.type === "hub_claimed_known_identity_unverified");
    assert.strictEqual(events.length, 1, "the refusal must be audited exactly once");
    assert.strictEqual(events[0].hadLocalRecord, false);
  });

  test("a pinned session with a pre-existing local record still reconnects without pairing (control)", async () => {
    // Same shape as the attack, but this machine already holds the hub's record and pinned it.
    const hubDir = mkTmp("f1-honest-hub-");
    const client = new LinkNode({
      port: 0,
      customOmpDir: clientDir,
      terminalName: "f1-rejoiner",
    });

    // Pre-seed both stores: the hub must know the client to answer requiresPairing:false, and
    // the client must hold the hub's record with lastAddress pointing at the URL, exactly as a
    // remembered room leaves them.
    savePairedDevice({
      principalId: client.identity.principalId,
      fingerprint: normalizeFingerprint(client.identity.fingerprint),
      certPem: client.identity.certPem,
      deviceName: "f1-rejoiner",
      permissions: DEFAULT_PERMISSIONS,
      pairedAt: Date.now(),
      lastSeen: Date.now(),
    }, hubDir);

    const hub = new LinkNode({
      port: 0,
      bindHost: "127.0.0.1",
      customOmpDir: hubDir,
      terminalName: "f1-hub",
    });
    await hub.startHub();
    const url = `wss://127.0.0.1:${hub.port}`;

    savePairedDevice({
      principalId: hub.identity.principalId,
      fingerprint: normalizeFingerprint(hub.identity.fingerprint),
      certPem: hub.identity.certPem,
      deviceName: "f1-hub",
      permissions: DEFAULT_PERMISSIONS,
      pairedAt: Date.now(),
      lastSeen: Date.now(),
      lastAddress: url,
    }, clientDir);

    const outcome = await withDeadline(client.connectToHub(url), 12_000, "pinned rejoin");
    assert.deepStrictEqual(outcome, { state: "authenticated" });
    assert.strictEqual(client.role, "client");

    await client.stop();
    await hub.stop();
  });
});
