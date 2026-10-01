import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import extension from "../../index.js";
import { LinkNode } from "../../src/link-node.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";
import {
  DEFAULT_PERMISSIONS,
  getOrCreateDeviceIdentity,
  loadPairedDevices,
  normalizeFingerprint,
  savePairedDevice,
} from "../../src/identity.js";
import { chainTrustFailureCode } from "../../src/tls.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 2 (docs-fixer code-bug: remembered-host key change). A remembered, paired host is
// pinned by installing its stored certificate as the only CA. When that host's key changes, node
// fails the handshake inside chain verification ("self-signed certificate",
// DEPTH_ZERO_SELF_SIGNED_CERT and friends) before checkServerIdentity or the post-handshake SPKI
// check can run. Nothing was audited as hub_pin_mismatch, and both hosts classify only
// /fingerprint mismatch|pinning mismatch/, so `/link` showed Off instead of Blocked and the MCP
// server told the model the room was merely unreachable.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 25) {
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

const started = [];
async function startHub(options) {
  const hub = new LinkNode({ bindHost: "127.0.0.1", ...options });
  started.push(hub);
  await hub.startHub();
  return hub;
}

function pinMismatches(endpoint) {
  return readAuditLogs(500).filter((r) => r.type === "hub_pin_mismatch" && r.endpoint === endpoint);
}

after(async () => {
  for (const node of started) { try { await node.stop(); } catch {} }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("REGRESSION r3 K1: a remembered host whose key changed is a pin mismatch, not an unreachable room", () => {
  test("only chain-trust verdicts count, never a validity date or a transport error", () => {
    for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_SIGNATURE_FAILURE"]) {
      assert.strictEqual(chainTrustFailureCode(Object.assign(new Error("x"), { code })), code);
    }
    for (const code of ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ECONNREFUSED", "ECONNRESET", undefined]) {
      assert.strictEqual(chainTrustFailureCode(Object.assign(new Error("x"), { code })), null, String(code));
    }
    assert.strictEqual(chainTrustFailureCode(null), null);
  });

  test("LinkNode: pair, change the host's key at the same endpoint, reconnect -> refused and audited", async () => {
    const auditFile = path.join(mkTmp("k1-audit-"), "audit.log");
    setCustomAuditLogPath(auditFile);
    const clientDir = mkTmp("k1-client-");

    const requests = [];
    const hubA = await startHub({ port: 0, customOmpDir: mkTmp("k1-hub-a-"), terminalName: "k1-hub" });
    hubA.onPairingRequested = (req) => requests.push(req);
    const port = hubA.port;
    const url = `wss://127.0.0.1:${port}`;

    // A real pairing: the SAS is compared and approved on the host, and the joining side stores
    // the host's certificate and address. That record is what "remembered" means.
    const first = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "k1-client" });
    started.push(first);
    const outcome = await first.connectToHub(url, hubA.identity.fingerprint);
    assert.strictEqual(outcome.state, "pairing-required");
    assert.ok(await pollUntil(() => requests.length === 1), "the host never saw the pairing request");
    assert.ok(hubA.approvePairing(requests[0].id, DEFAULT_PERMISSIONS, requests[0].sasCode));
    assert.ok(await pollUntil(() => first.isAuthenticated), "the approved client was never admitted");
    const record = [...loadPairedDevices(clientDir).values()].find((d) => d.principalId === hubA.identity.principalId);
    assert.ok(record?.certPem, "test setup: the joining side must hold the host's certificate");
    assert.strictEqual(new URL(record.lastAddress).port, String(port), "test setup: the record must remember this address");
    await first.stop();
    await hubA.stop();

    // Same address, different key.
    const hubB = await startHub({ port, customOmpDir: mkTmp("k1-hub-b-"), terminalName: "k1-hub" });
    const bRequests = [];
    hubB.onPairingRequested = (req) => bRequests.push(req);
    assert.notStrictEqual(hubB.identity.fingerprint, hubA.identity.fingerprint);

    const expected = normalizeFingerprint(hubA.identity.fingerprint);
    // The record's own spelling of the address (ws stores it with a trailing slash), and the
    // room's endpoint with its pinned fingerprint, which is how `/link on` and the MCP server
    // reconnect.
    for (const [label, target, pin] of [
      ["remembered by address", record.lastAddress, undefined],
      ["remembered room pin", url, hubA.identity.fingerprint],
    ]) {
      const client = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "k1-client" });
      started.push(client);
      const before = pinMismatches(target).length;
      await assert.rejects(
        client.connectToHub(target, pin),
        /fingerprint mismatch/i,
        `${label}: a changed key must be refused as a pin mismatch, not as a TLS error to retry`,
      );
      assert.strictEqual(client.role, "disconnected");
      assert.strictEqual(client.isAuthenticated, false);

      const audited = pinMismatches(target).slice(before);
      assert.strictEqual(audited.length, 1, `${label}: exactly one hub_pin_mismatch: ${JSON.stringify(audited)}`);
      const [rec] = audited;
      assert.strictEqual(normalizeFingerprint(rec.expectedFingerprint), expected);
      assert.ok(chainTrustFailureCode({ code: rec.tlsErrorCode }), `${label}: the TLS code is recorded: ${rec.tlsErrorCode}`);
      assert.strictEqual(
        rec.actualFingerprint,
        normalizeFingerprint(hubB.identity.fingerprint),
        `${label}: the certificate the host actually presented must be named`,
      );
      await client.stop();
    }

    await sleep(100);
    assert.strictEqual(bRequests.length, 0, "the impostor must never receive a client_hello");
    assert.deepStrictEqual(
      hubB.getConnectedTerminalsList().map((t) => t.name),
      ["k1-hub"],
      "nothing may have joined the impostor",
    );
  });

  test("/link on against the changed host shows Blocked, not Off", async () => {
    const root = mkTmp("k1-ext-");
    const extDir = path.join(root, "ext");
    fs.mkdirSync(extDir);
    const previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = extDir;
    setCustomAuditLogPath(path.join(root, "audit.log"));

    try {
      // Paired both ways, and the room remembered, exactly as a successful join leaves them.
      const extIdentity = getOrCreateDeviceIdentity(extDir);
      const hubADir = mkTmp("k1-ext-hub-a-");
      savePairedDevice({
        principalId: extIdentity.principalId,
        fingerprint: extIdentity.fingerprint,
        certPem: extIdentity.certPem,
        deviceName: "k1-ext",
        permissions: DEFAULT_PERMISSIONS,
        pairedAt: Date.now(),
      }, hubADir);
      const hubA = await startHub({ port: 0, customOmpDir: hubADir, terminalName: "k1-ext-hub" });
      const port = hubA.port;
      const endpoint = `127.0.0.1:${port}`;
      savePairedDevice({
        principalId: hubA.identity.principalId,
        fingerprint: hubA.identity.fingerprint,
        certPem: hubA.identity.certPem,
        deviceName: "k1-ext-hub",
        permissions: DEFAULT_PERMISSIONS,
        pairedAt: Date.now(),
      }, extDir);
      const room = {
        roomId: hubA.roomId,
        label: "k1-room",
        hubPrincipalId: hubA.identity.principalId,
        hubFingerprint: hubA.identity.fingerprint,
        endpoint,
        lastJoinedAt: Date.now(),
      };
      fs.writeFileSync(
        path.join(extDir, "link.json"),
        `${JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, terminalName: "k1-ext", currentRoomId: room.roomId, rooms: [room] }, null, 2)}\n`,
      );

      const notices = [];
      const commands = new Map();
      const tools = new Map();
      extension({
        registerFlag() {},
        getFlag() { return undefined; },
        registerTool(spec) { tools.set(spec.name, spec); },
        registerCommand(name, spec) { commands.set(name, spec); },
        registerMessageRenderer() {},
        sendMessage() {},
        on() {},
      });
      const ctx = {
        ui: { notify: (text, level) => notices.push({ text, level }), setStatus() {}, confirm: async () => false, select: async () => null },
      };
      const run = async (args) => {
        const from = notices.length;
        await commands.get("link").handler(args, ctx);
        return notices.slice(from);
      };
      const status = async () => (await tools.get("link_status").execute("k1", {})).details;

      try {
        // Control: the remembered room works while the host is the one that was paired.
        await run("on");
        assert.ok(await pollUntil(async () => (await status()).state === "connected"),
          `test setup: /link on never connected: ${JSON.stringify(notices)}`);
        await run("off");
        await hubA.stop();

        await startHub({ port, customOmpDir: mkTmp("k1-ext-hub-b-"), terminalName: "k1-ext-hub" });
        const before = pinMismatches(`wss://${endpoint}`).length;
        const onNotices = await run("on");

        const details = await status();
        assert.strictEqual(details.state, "blocked", `a changed key must block, got ${details.state}: ${JSON.stringify(onNotices)}`);
        assert.strictEqual(details.usable, false);
        const card = (await run("status")).map((n) => n.text).join("\n");
        assert.match(card, /Blocked/);
        assert.match(card, /no longer matches the identity pinned/);
        assert.strictEqual(pinMismatches(`wss://${endpoint}`).length, before + 1, "the refusal must be audited as hub_pin_mismatch");
      } finally {
        try { await run("off"); } catch {}
      }
    } finally {
      if (previousOmpDir === undefined) delete process.env.OMP_DIR;
      else process.env.OMP_DIR = previousOmpDir;
    }
  });
});
