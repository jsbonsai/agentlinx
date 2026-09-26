import { test, describe, before, after, mock } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { WebSocket } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// LHF #1: `broadcastTerminalList()` stamped every membership attestation with
// `id: `terms-${Date.now()}``, and the inbound gate deduplicates on `msg.id`. Two broadcasts
// inside the same millisecond are therefore the same message to every receiving peer, and the
// second is dropped — leaving that peer with a stale roster that omits a terminal the hub
// already considers live. Churn produces exactly that: evict-superseded -> socket close ->
// broadcast, then the newcomer's client_hello -> broadcast.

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

describe("REGRESSION R65: roster broadcasts cannot collide on the dedupe key (LHF 1)", () => {
  let hubDir, peerDir, hub, frames;

  before(async () => {
    hubDir = mkTmp("lhf1-hub-");
    peerDir = mkTmp("lhf1-peer-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "lhf1-hub" });
    await hub.startHub();

    // A pre-paired raw peer that records every frame the hub sends it, so the wire is observed
    // rather than the client's interpretation of it.
    const identity = getOrCreateDeviceIdentity(peerDir);
    savePairedDevice({
      principalId: identity.principalId,
      fingerprint: identity.fingerprint,
      certPem: identity.certPem,
      deviceName: "lhf1-peer",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);

    frames = [];
    const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
      cert: identity.certPem,
      key: identity.keyPem,
      rejectUnauthorized: false,
      handshakeTimeout: 5_000,
    });
    ws.on("error", () => {});
    ws.on("open", () => {
      ws.send(JSON.stringify({
        type: "client_hello",
        version: PROTOCOL_VERSION,
        clientNonce: crypto.randomBytes(16).toString("hex"),
        displayName: "lhf1-peer",
        agentInstanceId: crypto.randomUUID(),
      }));
    });
    ws.on("message", (raw) => {
      try { frames.push(JSON.parse(String(raw))); } catch {}
    });
    assert.ok(
      await pollUntil(() => frames.some((f) => f.type === "server_hello")),
      "the raw peer never completed its handshake",
    );
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  const rosterFrames = () => frames.filter((f) => f.type === "status_update" && f.status?.terminals);

  test("two broadcasts in the same millisecond both reach the peer, with distinct ids", async () => {
    const before = rosterFrames().length;
    // Freeze the clock so the old `Date.now()` stamp is guaranteed to collide. Without the mock
    // this test would pass whenever the two calls happened to straddle a millisecond boundary.
    mock.timers.enable({ datetimes: ["2026-09-25T00:00:00.000Z"] });
    try {
      hub.broadcastTerminalList();
      hub.broadcastTerminalList();
    } finally {
      mock.timers.reset();
    }
    assert.ok(
      await pollUntil(() => rosterFrames().length >= before + 2, 2_000),
      `only ${rosterFrames().length - before} of the two broadcasts reached the peer`,
    );
    const seen = rosterFrames().slice(before, before + 2);
    assert.notStrictEqual(seen[0].id, seen[1].id, "two broadcasts must not share a dedupe id");
    assert.ok(seen.every((f) => typeof f.id === "string" && f.id.startsWith("terms-")));
  });

  test("a real second peer joining is reflected on the first peer's roster", async () => {
    const bDir = mkTmp("lhf1-b-");
    const b = new LinkNode({ port: 0, customOmpDir: bDir, terminalName: "lhf1-beta" });
    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const out = await b.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(out.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req));
    hub.approvePairing(req.id, FULL_PERMISSIONS, out.sasCode);
    assert.ok(await pollUntil(() => b.isAuthenticated));
    assert.ok(
      await pollUntil(() => hub.getConnectedTerminalsList().some((t) => t.name === "lhf1-beta")),
      "the hub never admitted the second peer",
    );
    // The raw peer must have received an attestation naming both terminals.
    assert.ok(
      await pollUntil(() => rosterFrames().some((f) => f.status.terminals.some((t) => t.name === "lhf1-beta"))),
      "the peer's roster never learned about the second terminal",
    );
    await b.stop();
  });
});
