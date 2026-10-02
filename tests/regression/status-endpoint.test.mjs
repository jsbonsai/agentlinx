import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import https from "node:https";

import { WebSocket } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { getOrCreateDeviceIdentity } from "../../src/identity.js";
import { PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F15: `/status` is unauthenticated by design, so two things about it must be true rather than
// assumed. It must not be free to sweep (a range scan of a LAN or a mis-scoped Tailnet should
// cost something), and `pairingAvailable` must be a measurement, not a literal — a constant
// `true` advertised an availability that did not depend on the pairing queue being full or the
// caller's pairing budget being spent, which is the one question a probe actually asks.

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

function getStatus(port) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: "127.0.0.1", port, path: "/status", rejectUnauthorized: false, timeout: 5_000 },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("status probe timed out")); });
  });
}

/** A fresh device that sends a client_hello and starts the pairing handshake. */
function startPairing(port, tag) {
  const dir = mkTmp(`f15-peer-${tag}-`);
  const identity = getOrCreateDeviceIdentity(dir);
  const ws = new WebSocket(`wss://127.0.0.1:${port}`, {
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
      displayName: `f15-${tag}`,
      agentInstanceId: crypto.randomUUID(),
    }));
  });
  return { ws, dir, identity };
}

async function withHub(fn) {
  const hubDir = mkTmp("f15-hub-");
  setCustomAuditLogPath(path.join(hubDir, "audit.log"));
  const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f15-hub" });
  await hub.startHub();
  const sockets = [];
  try {
    return await fn(hub, sockets);
  } finally {
    for (const s of sockets) { try { s.terminate(); } catch {} }
    await hub.stop();
  }
}

describe("REGRESSION R64: /status is rate limited and reports the truth (F15)", () => {
  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a quiet hub reports pairing available and keeps its security headers", async () => {
    await withHub(async (hub) => {
      const res = await getStatus(hub.port);
      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.pairingAvailable, true);
      assert.strictEqual(res.headers["cache-control"], "no-store");
      assert.strictEqual(res.headers["content-security-policy"], "default-src 'none'");
      assert.strictEqual(res.headers["x-content-type-options"], "nosniff");
      // Still no room label, terminal name or cwd.
      assert.ok(!("label" in body) && !("terminalName" in body) && !("cwd" in body));
    });
  });

  test("the status endpoint is rate limited per IP", async () => {
    await withHub(async (hub) => {
      let saw429 = null;
      for (let i = 0; i < 34; i++) {
        const res = await getStatus(hub.port);
        if (res.status === 429) { saw429 = { i, headers: res.headers }; break; }
      }
      assert.ok(saw429, "a sweep of /status must stop being free");
      assert.ok(saw429.i >= 25, `refused too early (request #${saw429.i}) to allow honest polling`);
      assert.strictEqual(saw429.headers["cache-control"], "no-store");
      assert.ok(saw429.headers["retry-after"], "a 429 must say when to come back");
    });
  });

  test("a full pairing queue is reported as unavailable", async () => {
    await withHub(async (hub) => {
      assert.strictEqual(JSON.parse((await getStatus(hub.port)).body).pairingAvailable, true);
      // The queue cap is 16 and the per-IP pairing limit is 10/min, so a single address cannot
      // fill it through the door. The reported value is what is under test, so the queue is
      // filled directly to the cap.
      const fill = (count, startId) => {
        for (let i = 0; i < count; i++) {
          hub.pendingPairRequests.set(startId + i, {
            socket: { close() {}, terminate() {} },
            displayName: `ghost-${startId + i}`,
            peerCert: { principalId: `ed25519-sha256:${"AA".repeat(32)}`, fingerprint: "AA" },
            clientNonce: "x",
            sasCode: "AAAA-BBBB-CCCC-DDDD",
            host: "198.51.100.9",
            createdAt: Date.now(),
            timer: setTimeout(() => {}, 60_000),
          });
        }
      };
      fill(16, 9100);
      assert.strictEqual(hub.pendingPairRequests.size, 16, "test setup: the queue must be at its cap");
      const res = await getStatus(hub.port);
      assert.strictEqual(res.status, 200, "a full queue is still a status answer, not an error");
      assert.strictEqual(
        JSON.parse(res.body).pairingAvailable,
        false,
        "`pairingAvailable` must reflect the full queue instead of asserting availability",
      );
      for (const [, v] of hub.pendingPairRequests) clearTimeout(v.timer);
      hub.pendingPairRequests.clear();
    });
  });

  test("a spent pairing budget is reported as unavailable, and probing does not spend it", async () => {
    await withHub(async (hub, sockets) => {
      // Ten real pairing attempts from this address exhaust the 10/min pairing limit; the
      // per-source queue backstop (L3, max 5 pending) refuses the surplus, so only five queue.
      for (let i = 0; i < 10; i++) {
        const { ws } = startPairing(hub.port, `p${i}`);
        sockets.push(ws);
      }
      await pollUntil(() => hub.pendingPairRequests.size >= 5, 3_000);
      assert.ok(hub.pendingPairRequests.size >= 5, "test setup: the per-source pending cap must be reached");

      const res = await getStatus(hub.port);
      assert.strictEqual(
        JSON.parse(res.body).pairingAvailable,
        false,
        "the address has no pairing budget left, so the answer must not be a bare true",
      );

      // Probing /status must not itself consume pairing budget: another 10 status reads leave
      // the pairing limiter exactly where it was.
      const before = (hub.pairingRateMap.get("loopback") || []).length;
      for (let i = 0; i < 10; i++) await getStatus(hub.port);
      const after = (hub.pairingRateMap.get("loopback") || []).length;
      assert.strictEqual(after, before, "a status read must not burn a pairing attempt");
    });
  });
});
