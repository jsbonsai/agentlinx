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
// The security review's rules: the RECEIVER's owner names the sender (fileSenders / AGENTLINX_FILE_SENDERS,
// never implied by `message`); the hub must also have granted that sender `fileInbox`; delivery is
// confirmed by the receiver hashing the bytes back from its own disk.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(fn, ms = 6_000) { const t = Date.now(); for (;;) { if (await fn()) return true; if (Date.now() - t > ms) return false; await sleep(25); } }
const dirs = [];
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
async function pair(hub, client, perms = DEFAULT_PERMISSIONS) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(out.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req));
  assert.ok(hub.approvePairing(req.id, perms, out.sasCode));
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
    await pair(hub, a, { ...DEFAULT_PERMISSIONS, message: true, fileInbox: true });
    await pair(hub, b, { ...DEFAULT_PERMISSIONS, message: true, fileInbox: false });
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
    delete process.env.AGENTLINX_FILE_SENDERS; delete process.env.AGENTLINX_INBOX_DIR;
    for (const n of [a, b, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog(); setCustomAuditLogPath(null);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  const body = `${"k=v;".repeat(124)}\n`.padEnd(497, "x") + "\n" + crypto.randomBytes(2000).toString("base64").slice(0, 4000);

  test("control: the receiver's owner has not named the sender: refused, nothing lands", async () => {
    delete process.env.AGENTLINX_FILE_SENDERS;
    const f = path.join(work, "config.txt");
    fs.writeFileSync(f, body);
    process.env.AGENTLINX_INBOX_DIR = inbox;
    const settled = await Promise.race([a.sendFile("fr-b", f).catch(() => ({ ok: false })), sleep(3_000).then(() => "pending")]);
    assert.ok(settled === "pending" || settled.ok === false, "the transfer must not succeed");
    assert.strictEqual(fs.readdirSync(inbox).length, 0);
  });

  test("control: a sender the hub only granted `message` is refused even when the receiver names it", async () => {
    process.env.AGENTLINX_FILE_SENDERS = b.identity.principalId;
    process.env.AGENTLINX_INBOX_DIR = inbox;
    const f = path.join(b.workspaceRoot, "c2.txt");
    fs.writeFileSync(f, "x");
    // b holds only `message` on the hub; naming itself on a is irrelevant: b -> a must fail at the hub.
    const settled = await Promise.race([b.sendFile("fr-a", f).catch(() => ({ ok: false })), sleep(3_000).then(() => "pending")]);
    assert.ok(settled === "pending" || settled.ok === false, "the hub must refuse a sender without fileInbox");
    assert.ok(settled === "pending" || !/escapes workspace/.test(settled.error ?? ""), "must fail at the hub, not at the sender's own path check");
    assert.strictEqual(fs.readdirSync(inbox).length, 0);
  });

  test("granted by both owners: a 4.6 KB file arrives byte-exact and the receiver's read-back hash is on the sender's result", async () => {
    process.env.AGENTLINX_FILE_SENDERS = `${a.identity.principalId}`;
    process.env.AGENTLINX_INBOX_DIR = inbox;
    const f = path.join(work, "config.txt");
    const res = await a.sendFile("fr-b", f);
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    const want = crypto.createHash("sha256").update(body).digest("hex");
    assert.deepStrictEqual([res.sha256, res.sizeBytes, res.readBack], [want, Buffer.byteLength(body), true]);
    const landed = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else landed.push(p); } })(inbox);
    const file = landed.find((p) => p.endsWith("config.txt"));
    assert.ok(file, `nothing landed in the configured inbox: ${landed}`);
    assert.strictEqual(fs.readFileSync(file, "utf8"), body);
  });

  test("over the cap is refused", async () => {
    process.env.AGENTLINX_FILE_SENDERS = a.identity.principalId;
    process.env.AGENTLINX_FILE_MAX_BYTES = "1000";
    const f = path.join(work, "big.txt");
    fs.writeFileSync(f, "y".repeat(5000));
    const res = await a.sendFile("fr-b", f);
    delete process.env.AGENTLINX_FILE_MAX_BYTES;
    assert.strictEqual(res.ok, false);
  });
});
