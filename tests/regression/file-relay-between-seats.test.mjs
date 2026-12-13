import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// WO-003 item 1: two seats that hold only `message` on the hub (and grant each other nothing
// else) move a file through the hub, byte-exact, with the sha256 and size on the sender's result.
// Opt-in: AGENTLINX_FILES_VIA_MESSAGE=1. Control: without it the same transfer is refused.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(fn, ms = 6_000) { const t = Date.now(); for (;;) { if (await fn()) return true; if (Date.now() - t > ms) return false; await sleep(25); } }
const dirs = [];
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
async function pair(hub, client) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(out.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req));
  assert.ok(hub.approvePairing(req.id, DEFAULT_PERMISSIONS, out.sasCode));
  assert.ok(await pollUntil(() => client.isAuthenticated));
}

describe("REGRESSION WO-003.1: a file between unprivileged seats, relayed by the hub", () => {
  let hub, a, b, work, inbox;
  before(async () => {
    setCustomAuditLogPath(path.join(mk("fr-log-"), "audit.log"));
    work = mk("fr-work-");
    inbox = mk("fr-inbox-");
    const hubDir = mk("fr-hub-");
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "fr-hub", workspaceRoot: hubDir });
    await hub.startHub();
    a = new LinkNode({ port: 0, customOmpDir: mk("fr-a-"), terminalName: "fr-a", workspaceRoot: work });
    b = new LinkNode({ port: 0, customOmpDir: mk("fr-b-"), terminalName: "fr-b", workspaceRoot: mk("fr-bw-") });
    await pair(hub, a);
    await pair(hub, b);
    // Each seat grants the hub `message` and nothing else, as the fleet's seats do.
    for (const n of [a, b]) {
      savePairedDevice({
        principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem,
        deviceName: "fr-hub", permissions: { ...DEFAULT_PERMISSIONS, message: true, fileInbox: false }, pairedAt: Date.now(),
      }, n.customOmpDir);
    }
    assert.ok(await pollUntil(() => a.getConnectedTerminalsList().some((t) => t.name === "fr-b")));
  });
  after(async () => {
    delete process.env.AGENTLINX_FILES_VIA_MESSAGE; delete process.env.AGENTLINX_INBOX_DIR;
    for (const n of [a, b, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog(); setCustomAuditLogPath(null);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  const body = `${"k=v;".repeat(124)}\n`.padEnd(497, "x") + "\n" + crypto.randomBytes(2000).toString("base64").slice(0, 4000);

  test("control: without the opt-in the transfer is refused", async () => {
    delete process.env.AGENTLINX_FILES_VIA_MESSAGE;
    const f = path.join(work, "config.txt");
    fs.writeFileSync(f, body);
    process.env.AGENTLINX_INBOX_DIR = inbox;
    const settled = await Promise.race([a.sendFile("fr-b", f).catch(() => ({ ok: false })), sleep(3_000).then(() => "pending")]);
    assert.ok(settled === "pending" || settled.ok === false, "the transfer must not succeed");
    assert.strictEqual(fs.readdirSync(inbox).length, 0, "nothing may land without the opt-in");
  });

  test("with the opt-in a 4.6 KB file with a 497-character line arrives byte-exact; sha256 and size are reported", async () => {
    process.env.AGENTLINX_FILES_VIA_MESSAGE = "1";
    process.env.AGENTLINX_INBOX_DIR = inbox;
    // Receivers read the env when they start a transfer, so the live nodes pick it up.
    const f = path.join(work, "config.txt");
    const res = await a.sendFile("fr-b", f);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    const want = crypto.createHash("sha256").update(body).digest("hex");
    assert.strictEqual(res.sha256, want);
    assert.strictEqual(res.sizeBytes, Buffer.byteLength(body));
    const landed = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else landed.push(p); } })(inbox);
    const file = landed.find((p) => p.endsWith("config.txt"));
    assert.ok(file, `nothing landed in the configured inbox: ${landed}`);
    assert.strictEqual(fs.readFileSync(file, "utf8"), body);
    assert.strictEqual(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), want);
  });

  test("over the cap is refused", async () => {
    process.env.AGENTLINX_FILES_VIA_MESSAGE = "1";
    process.env.AGENTLINX_FILE_MAX_BYTES = "1000";
    const f = path.join(work, "big.txt");
    fs.writeFileSync(f, "y".repeat(5000));
    const res = await a.sendFile("fr-b", f);
    delete process.env.AGENTLINX_FILE_MAX_BYTES;
    assert.strictEqual(res.ok, false);
  });
});
