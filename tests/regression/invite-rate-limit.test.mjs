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
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F11: the invite branch of `handleHubClientHello` ran BEFORE `initiatePairingForSocket()`,
// which is where the per-IP pairing rate limit lives. So the one pairing entry point that
// completes with no human interaction on the hub side was also the one with no rate limit. The
// 256-bit secret makes brute force impractical; the defect is the asymmetry — a single guard
// attached to only one of two branches, which breaks the moment a branch changes.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 4_000, stepMs = 25) {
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

describe("REGRESSION R60: invite submissions are rate limited on every branch (F11)", () => {
  let hubDir, hub;

  before(async () => {
    hubDir = mkTmp("f11-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f11-hub" });
    await hub.startHub();
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  /** A fresh device presenting a client_hello that carries an invite secret. */
  function connectWithInvite(inviteSecret, tag) {
    return new Promise((resolve) => {
      const dir = mkTmp(`f11-peer-${tag}-`);
      const identity = getOrCreateDeviceIdentity(dir);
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
          displayName: `f11-${tag}`,
          agentInstanceId: crypto.randomUUID(),
          inviteSecret,
        }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        done({ type: "server_hello", requiresPairing: msg.requiresPairing });
      });
      ws.on("close", (code) => done({ type: "closed", code }));
      ws.on("error", () => {});
    });
  }

  test("the first invite joins, the flood past the budget is refused and audited", async () => {
    const invites = [];
    for (let i = 0; i < 7; i++) invites.push(createInvite(hub.identity));

    const results = [];
    for (let i = 0; i < 7; i++) results.push(await connectWithInvite(invites[i].secret, `a${i}`));

    const admitted = results.filter((r) => r.type === "server_hello" && r.requiresPairing === false);
    const refused = results.filter((r) => r.type === "closed" && r.code === 4429);

    assert.strictEqual(admitted.length, 5, `expected 5 admits before the bucket empties, got ${JSON.stringify(results)}`);
    assert.strictEqual(refused.length, 2, `the 6th and 7th must be refused 4429, got ${JSON.stringify(results)}`);

    const limited = readAuditLogs(200).filter((r) => r.type === "pairing_rate_limited");
    assert.ok(limited.length >= 2, "every refusal must be audited");
    assert.strictEqual(limited[limited.length - 1].path, "invite");
    assert.strictEqual(limited[limited.length - 1].remoteAddress, "127.0.0.1");
  });

  test("an invalid secret past the budget is refused too, not silently downgraded", async () => {
    // The bucket is already exhausted by the previous case; a wrong secret must not buy a pass.
    const res = await connectWithInvite("f".repeat(64), "b0");
    assert.strictEqual(res.type, "closed");
    assert.strictEqual(res.code, 4429);
  });
});

describe("REGRESSION R60b: both invite entry points share one guard (F11)", () => {
  let hubDir, hub;

  before(async () => {
    hubDir = mkTmp("f11b-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f11b-hub" });
    await hub.startHub();
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the guard admits 5 per minute per IP then closes 4429 for every branch", () => {
    // The `client_hello` branch and the `pair_request` branch both call this helper, so the
    // ceiling cannot be sidestepped by choosing a message type. Driven directly because the
    // pair_request branch is only reachable from a state the ordinary handshake never produces.
    const closed = [];
    const fakeSocket = { close: (code) => closed.push(code), destroy: () => {} };
    const ctx = { remoteAddress: "203.0.113.77" };
    const verdicts = [];
    for (let i = 0; i < 7; i++) verdicts.push(hub.enforceInviteRateLimit(fakeSocket, ctx));

    assert.deepStrictEqual(
      verdicts,
      [true, true, true, true, true, false, false],
      "exactly five invite submissions per minute per IP are admitted",
    );
    assert.deepStrictEqual(closed, [4429, 4429], "over-budget submissions close with 4429");
    const limited = readAuditLogs(200).filter((r) => r.type === "pairing_rate_limited");
    assert.ok(limited.length >= 2, "each refusal must be audited");
    assert.strictEqual(limited[limited.length - 1].path, "invite");
    assert.strictEqual(limited[limited.length - 1].remoteAddress, "203.0.113.77");
  });

  test("the invite bucket is independent of the ordinary pairing bucket", () => {
    // Burning the invite bucket must not consume pairing attempts, and vice versa: otherwise a
    // flood on one path silently degrades the other, which is the coupling this split exists to
    // avoid.
    const closed = [];
    const fakeSocket = { close: (code) => closed.push(code), destroy: () => {} };
    const ctx = { remoteAddress: "203.0.113.88" };
    for (let i = 0; i < 5; i++) assert.strictEqual(hub.enforceInviteRateLimit(fakeSocket, ctx), true);
    assert.strictEqual(hub.enforceInviteRateLimit(fakeSocket, ctx), false);

    const pairingBucket = hub.pairingRateMap;
    assert.ok(
      !(pairingBucket instanceof Map && pairingBucket.has("203.0.113.88")),
      "invite traffic must not consume the ordinary pairing budget",
    );
    const inviteBucket = hub.inviteRateMap;
    assert.ok(
      inviteBucket instanceof Map && inviteBucket.get("203.0.113.88").length >= 5,
      "the invite bucket is the one that filled up",
    );
  });
});
