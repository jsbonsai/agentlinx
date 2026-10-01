import { test, describe, before, after } from "node:test";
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

// LHF #5: `terminalStatuses` and `terminalContexts` were written, deleted and cleared but read
// by nothing in `src/`, `index.ts` or the tests. They read like the authoritative peer-status
// store, so the next change would reach for them and find nothing useful — peer status is
// delivered through `onPeerStatusUpdate` and membership through the roster. Keyed by
// `displayName`, they were also a latent name-collision bug waiting for the first reader.
//
// These tests pin the removal and, more importantly, the live path they must not be confused with.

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

describe("REGRESSION R69: no dead peer-status registries (LHF 5)", () => {
  let hubDir, peerDir, hub, peer;

  before(async () => {
    hubDir = mkTmp("lhf5-hub-");
    peerDir = mkTmp("lhf5-peer-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "lhf5-hub" });
    await hub.startHub();

    peer = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "lhf5-peer" });
    const id = getOrCreateDeviceIdentity(peerDir);
    savePairedDevice({
      principalId: id.principalId,
      fingerprint: id.fingerprint,
      certPem: id.certPem,
      deviceName: "lhf5-peer",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);
    const out = await peer.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(out.state, "authenticated");
  });

  after(async () => {
    try { await peer.stop(); } catch {}
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the never-read maps are gone from the node", () => {
    for (const name of ["terminalStatuses", "terminalContexts"]) {
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(hub, name),
        false,
        `${name} was dead state that looked alive; it must not come back`,
      );
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(peer, name),
        false,
        `${name} must not come back on the client either`,
      );
    }
  });

  test("peer status still reaches the callback that is actually read", async () => {
    // No node API sends a peer `status_update` today, so the frame is driven onto the wire by a
    // paired raw peer and observed at the hub's callback — the live path the dead maps were
    // mistaken for.
    const rawDir = mkTmp("lhf5-raw-");
    const rawId = getOrCreateDeviceIdentity(rawDir);
    savePairedDevice({
      principalId: rawId.principalId,
      fingerprint: rawId.fingerprint,
      certPem: rawId.certPem,
      deviceName: "lhf5-raw",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);

    const seen = [];
    hub.onPeerStatusUpdate = (name, status, context) => { seen.push({ name, status, context }); };

    const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
      cert: rawId.certPem,
      key: rawId.keyPem,
      rejectUnauthorized: false,
      handshakeTimeout: 5_000,
    });
    ws.on("error", () => {});
    ws.on("open", () => {
      ws.send(JSON.stringify({
        type: "client_hello",
        version: PROTOCOL_VERSION,
        clientNonce: crypto.randomBytes(16).toString("hex"),
        displayName: "lhf5-raw",
        agentInstanceId: crypto.randomUUID(),
      }));
    });
    let sent = false;
    ws.on("message", (raw) => {
      let msg = null;
      try { msg = JSON.parse(String(raw)); } catch {}
      if (!sent && msg?.type === "server_hello") {
        sent = true;
        ws.send(JSON.stringify({
          type: "status_update",
          version: PROTOCOL_VERSION,
          id: crypto.randomUUID(),
          from: "lhf5-raw",
          originPrincipalId: rawId.principalId,
          to: "*",
          status: { context: { sessionSummary: "lhf5 summary", tokensUsed: 1234 } },
          ts: Date.now(),
        }));
      }
    });

    assert.ok(
      await pollUntil(() => seen.some((s) => s.name === "lhf5-raw"), 4_000),
      "the live status path must still deliver without the dead caches",
    );
    assert.strictEqual(seen[seen.length - 1].status.context.tokensUsed, 1234);
    try { ws.terminate(); } catch {}
  });

  test("membership still comes from the roster, not from a status cache", async () => {
    const names = hub.getConnectedTerminalsList().map((t) => t.name);
    assert.ok(names.includes("lhf5-peer"), "the roster is the authoritative membership source");
  });
});
