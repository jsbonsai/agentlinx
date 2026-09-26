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
import { getServerTlsOptions, willVerifyServerIdentity, verifyPinnedSpkiAfterHandshake, extractPeerCertificate } from "../../src/tls.js";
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
    try {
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
    } finally {
      // Stopped even when an assertion fails: a live listener keeps the file from ever exiting.
      for (const n of [client, hub]) { try { await n.stop(); } catch {} }
    }
  });
});

describe("REGRESSION R52: a supplied SPKI pin is enforced even when node will not run checkServerIdentity (F3)", () => {
  let clientDir, hubDir, auditFile;

  before(() => {
    clientDir = mkTmp("f3-client-");
    hubDir = mkTmp("f3-hub-");
    auditFile = path.join(clientDir, "audit.log");
    setCustomAuditLogPath(auditFile);
  });

  after(async () => {
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("willVerifyServerIdentity reports when the TLS-layer pin is inert", () => {
    const fp = "AA:BB";
    // First join with a typed fingerprint: a pin but no trust anchor. node skips the callback.
    assert.strictEqual(willVerifyServerIdentity({ pinnedFingerprint: fp }), false);
    assert.strictEqual(willVerifyServerIdentity({ pinnedFingerprint: fp, allowUnpaired: true }), false);
    assert.strictEqual(willVerifyServerIdentity({ caCertPem: "PEM" }), false);
    assert.strictEqual(willVerifyServerIdentity({}), false);
    // Only a pin anchored on a certificate actually verifies.
    assert.strictEqual(willVerifyServerIdentity({ pinnedFingerprint: fp, caCertPem: "PEM" }), true);
  });

  test("verifyPinnedSpkiAfterHandshake fails closed and never throws", () => {
    const id = getOrCreateDeviceIdentity(mkTmp("f3-id-"));
    const good = {
      certDer: id.certDer,
      certPem: id.certPem,
      fingerprint: id.fingerprint,
      spkiDer: id.spkiDer,
      principalId: id.principalId,
      keyType: id.keyType,
    };
    const otherId = getOrCreateDeviceIdentity(mkTmp("f3-id2-"));
    const bad = { ...good, fingerprint: otherId.fingerprint, principalId: otherId.principalId };

    assert.strictEqual(verifyPinnedSpkiAfterHandshake(good, null, id.fingerprint).verified, true);
    assert.strictEqual(verifyPinnedSpkiAfterHandshake(bad, null, id.fingerprint).verified, false);

    // The fail-closed case: a pin and nothing to check it against must never read as verified.
    const closed = verifyPinnedSpkiAfterHandshake(null, null, id.fingerprint);
    assert.strictEqual(closed.verified, false);
    assert.ok(closed.error, "the fail-closed path must say why");

    // An unparsable pin is a refusal, not an exception.
    assert.strictEqual(verifyPinnedSpkiAfterHandshake(good, null, "not-a-fingerprint").verified, false);
  });

  test("the post-handshake check verifies a live TLS socket", async () => {
    const rogue = await startRogueHub(() => null);
    const id = getOrCreateDeviceIdentity(mkTmp("f3-sock-"));
    const tls = await import("node:tls");
    const sock = tls.connect({
      host: "127.0.0.1",
      port: new URL(rogue.url).port,
      key: id.keyPem,
      cert: id.certPem,
      minVersion: "TLSv1.3",
      rejectUnauthorized: false,
    });
    await new Promise((resolve, reject) => {
      sock.once("secureConnect", resolve);
      sock.once("error", reject);
    });
    try {
      assert.strictEqual(
        verifyPinnedSpkiAfterHandshake(null, sock, rogue.identity.fingerprint).verified,
        true,
        "the socket's peer SPKI must satisfy a pin for the key actually on the other end",
      );
      assert.strictEqual(
        verifyPinnedSpkiAfterHandshake(null, sock, id.fingerprint).verified,
        false,
        "a pin for some other key must not be satisfied",
      );
    } finally {
      sock.destroy();
      await rogue.close();
    }
  });

  test("a wrong pin is refused on a session node did not verify, and the inert pin is disclosed", async () => {
    const hub = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f3-hub",
    });
    const client = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "f3-client" });
    const client2 = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "f3-client2" });
    try {
      await hub.startHub();
      const url = `wss://127.0.0.1:${hub.port}`;

      const bogus = normalizeFingerprint("11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:01");
      await assert.rejects(
        client.connectToHub(url, bogus),
        /fingerprint mismatch/i,
        "a pinned join must fail when the peer's SPKI differs",
      );
      assert.strictEqual(client.role, "disconnected");
      const mismatches = readAuditLogs(200).filter((r) => r.type === "hub_pin_mismatch");
      assert.ok(mismatches.length >= 1, "the pin mismatch must be audited");
      assert.strictEqual(mismatches[0].expectedFingerprint, bogus);

      // A pin with no stored certificate is not enforced by node; that must be visible, not silent.
      const before = readAuditLogs(500).filter((r) => r.type === "hub_pin_not_tls_enforced").length;
      const outcome = await client2.connectToHub(url, normalizeFingerprint(hub.identity.fingerprint));
      assert.strictEqual(outcome.state, "pairing-required");
      const after = readAuditLogs(500).filter((r) => r.type === "hub_pin_not_tls_enforced");
      assert.ok(after.length > before, "a pin the TLS layer did not enforce must be recorded");
    } finally {
      // Stopped even when an assertion fails: a live listener keeps the file from ever exiting.
      for (const n of [client, client2, hub]) { try { await n.stop(); } catch {} }
    }
  });

  test("a pinned join with no readable peer certificate is refused, never admitted (fail-closed)", async () => {
    // The call-site half of F3. `verifyPinnedSpkiAfterHandshake` is unit-tested above; this
    // pins that `connectToHub` still reaches it when neither certificate accessor answers. The
    // old guard was `if (effectiveFingerprint && (peerCert || tlsSocket))`, so a `ws`
    // internal-field change or a proxy layer made a pinned join skip the check and carry on as
    // authenticated. `capturedServerCert` is already null here — with no stored certificate
    // for the pin, node never runs checkServerIdentity — and the socket accessor reads the `ws`
    // internal `_socket`, so that is hidden for exactly the duration of the "open" event.
    const hub = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f3-hub-blind",
    });
    const client = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "f3-blind" });
    try {
      // The hub already knows this client, so a skipped check lands a full authenticated
      // session — F3's original finding — rather than merely a pairing prompt.
      savePairedDevice({
        principalId: client.identity.principalId,
        fingerprint: normalizeFingerprint(client.identity.fingerprint),
        certPem: client.identity.certPem,
        deviceName: "f3-blind",
        permissions: DEFAULT_PERMISSIONS,
        pairedAt: Date.now(),
        lastSeen: Date.now(),
      }, hubDir);
      await hub.startHub();
      const url = `wss://127.0.0.1:${hub.port}`;

      const bogus = normalizeFingerprint("11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:02");
      const connecting = client.connectToHub(url, bogus);
      // `connectToHub` builds its socket before its first await, and "open" needs a TLS
      // handshake's worth of I/O, so the hooks below are in place before it can fire.
      const ws = client.clientWs;
      assert.ok(ws, "connectToHub must have created its socket");
      let hidden = false;
      let socket = ws._socket;
      Object.defineProperty(ws, "_socket", {
        configurable: true,
        get: () => (hidden ? null : socket),
        set: (value) => { socket = value; },
      });
      ws.prependListener("open", () => { hidden = true; });
      ws.on("open", () => { hidden = false; });

      await assert.rejects(
        withDeadline(connecting, 12_000, "pinned join with no readable certificate"),
        /fingerprint mismatch/i,
        "a pin that cannot be checked is a mismatch, never a skip",
      );
      assert.strictEqual(client.role, "disconnected");
      assert.strictEqual(client.isAuthenticated, false);
      const refusals = readAuditLogs(200).filter(
        (r) => r.type === "hub_pin_mismatch" && r.expectedFingerprint === bogus,
      );
      assert.ok(refusals.length >= 1, "the fail-closed refusal must be audited as a pin mismatch");
      assert.match(
        String(refusals[refusals.length - 1].error),
        /No peer certificate available/,
        "the receipt must say the pin had nothing to be checked against",
      );
    } finally {
      for (const n of [client, hub]) { try { await n.stop(); } catch {} }
    }
  });
});
