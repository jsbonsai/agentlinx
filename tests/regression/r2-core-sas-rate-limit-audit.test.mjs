import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { WebSocket } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { getOrCreateDeviceIdentity } from "../../src/identity.js";
import { PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, docs-claims/pairing-rate-limited-sas-path-unaudited.
//
// docs/security.md says `pairing_rate_limited` is emitted with `path` "sas" or "invite". Only the
// invite bucket audited; the SAS-path limit (10/min per IP) closed 4429 silently, so a SAS pairing
// flood left no record for an operator grepping the receipt.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe("REGRESSION r2-core RL1: the SAS-path pairing limit is audited", () => {
  let hubDir, hub;

  before(async () => {
    hubDir = mkTmp("r2-rl-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "rl-hub" });
    await hub.startHub();
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("an unpaired hello past the SAS budget closes 4429 and leaves a pairing_rate_limited record", async () => {
    // Spend this address's SAS budget up front; ten real pairing attempts would only fill the
    // pending queue with the same outcome. The loopback class is one source: every local
    // (127.0.0.1/::1) attempt is metered under the single "loopback" key (L3), so a flood from
    // one local process cannot split across addresses.
    const now = Date.now();
    hub.pairingRateMap.set("loopback", Array.from({ length: 10 }, () => now));

    const identity = getOrCreateDeviceIdentity(mkTmp("r2-rl-peer-"));
    const result = await new Promise((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
        cert: identity.certPem,
        key: identity.keyPem,
        rejectUnauthorized: false,
        handshakeTimeout: 5_000,
      });
      const done = (r) => { clearTimeout(timer); try { ws.terminate(); } catch {} resolve(r); };
      const timer = setTimeout(() => done({ type: "timeout" }), 7_000);
      ws.on("open", () => {
        ws.send(JSON.stringify({
          type: "client_hello",
          version: PROTOCOL_VERSION,
          clientNonce: crypto.randomBytes(16).toString("hex"),
          displayName: "rl-flooder",
          agentInstanceId: crypto.randomUUID(),
        }));
      });
      ws.on("message", (raw) => done({ type: "message", msg: JSON.parse(String(raw)) }));
      ws.on("close", (code) => done({ type: "closed", code }));
      ws.on("error", () => {});
    });

    assert.deepStrictEqual(result, { type: "closed", code: 4429 }, "the over-budget hello must be refused");
    const limited = readAuditLogs(100).filter((r) => r.type === "pairing_rate_limited");
    assert.strictEqual(limited.length, 1, "the SAS-path refusal must be on the receipt");
    assert.strictEqual(limited[0].path, "sas");
    assert.strictEqual(limited[0].remoteAddress, "127.0.0.1");
  });
});
