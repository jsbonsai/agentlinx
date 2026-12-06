import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { WebSocket } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { createInvite, getOrCreateDeviceIdentity } from "../../src/identity.js";
import { PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F25: the hub's first check on every inbound connection was a per-IP budget (60 a minute),
// taken before the client certificate was looked at. Paired devices and strangers shared it, and
// every process on the hub's own machine shares one address. A local flood of unknown keys (CI's
// concurrency test reaching a real room on 47900, 2026-12-06) spent the budget, and the owner's
// own agents were then refused 4429 ("Hub closed the connection before admitting this agent").
// The rule now: an address's budget limits unknown keys; a key that proves, over mutual TLS, that
// it is a paired device or the hub itself has a budget of its own that strangers cannot spend.

const BUDGET = 60;
let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe("REGRESSION F25: a flood of unknown keys cannot lock out paired devices", () => {
  let hubDir, hub;

  before(async () => {
    hubDir = mkTmp("f25-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f25-hub" });
    await hub.startHub();
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  /** One connection as `identity`; resolves with the hub's first answer or the close code. */
  function hello(identity, tag, inviteSecret) {
    return new Promise((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
        cert: identity.certPem,
        key: identity.keyPem,
        rejectUnauthorized: false,
        handshakeTimeout: 5_000,
      });
      const done = (r) => { clearTimeout(timer); try { ws.terminate(); } catch {} resolve(r); };
      const timer = setTimeout(() => done({ type: "timeout" }), 8_000);
      ws.on("open", () => {
        ws.send(JSON.stringify({
          type: "client_hello",
          version: PROTOCOL_VERSION,
          clientNonce: crypto.randomBytes(16).toString("hex"),
          displayName: `f25-${tag}`,
          agentInstanceId: crypto.randomUUID(),
          ...(inviteSecret ? { inviteSecret } : {}),
        }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        done({ type: msg.type, requiresPairing: msg.requiresPairing });
      });
      ws.on("close", (code) => done({ type: "closed", code }));
      ws.on("error", () => {});
    });
  }

  test("after a stranger spends the address's budget, a paired device and the hub's own key are still admitted", async () => {
    const device = getOrCreateDeviceIdentity(mkTmp("f25-device-"));
    const stranger = getOrCreateDeviceIdentity(mkTmp("f25-stranger-"));

    // The device pairs once by invite (one connection from this address).
    const paired = await hello(device, "device-pair", createInvite(hub.identity).secret);
    assert.deepStrictEqual(paired, { type: "server_hello", requiresPairing: false }, "the invite pairs the device");

    // The stranger spends the rest of 127.0.0.1's budget, ten connections at a time.
    const flood = [];
    for (let sent = 1; sent < BUDGET + 5; sent += 10) {
      const batch = [];
      for (let i = 0; i < 10; i++) batch.push(hello(stranger, `s${sent + i}`));
      flood.push(...(await Promise.all(batch)));
    }
    const refused = flood.filter((r) => r.type === "closed" && r.code === 4429).length;
    assert.ok(refused >= 5, `the flood must run past the budget (refused ${refused} of ${flood.length})`);

    // Control: the budget still holds for strangers.
    assert.deepStrictEqual(await hello(stranger, "after"), { type: "closed", code: 4429 }, "an unknown key over budget is still refused");

    // The paired device and the hub's own key prove themselves over mutual TLS, so they are admitted.
    assert.deepStrictEqual(await hello(device, "device-again"), { type: "server_hello", requiresPairing: false }, "the paired device is admitted");
    const own = await hello(hub.identity, "own");
    assert.strictEqual(own.type, "server_hello", `the hub's own key (its local agents) is admitted: ${JSON.stringify(own)}`);
  });
});
