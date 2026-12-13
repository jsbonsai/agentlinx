import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { TransferReceiver } from "../../src/transfer-receiver.js";
import { DEFAULT_PERMISSIONS, savePairedDevice } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// WO-002, item 4: the fileInbox relay. The receiver's origin check and quarantine stay, the
// receiver's own owner names who may send (`fileSenders`), the hub must also have granted that
// sender `fileInbox`, and a size ceiling applies. By-message relay stays refused: this path is
// the only one.
//
// The receipt is the point of this test: the sender reports the sha256 IT computed and the
// sha256 the receiver computed from the bytes on its own disk, and both must match. A tampered
// payload is rejected by the receiver's verification, not by trust.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(fn, ms = 6_000) {
  const t = Date.now();
  for (;;) { if (await fn()) return true; if (Date.now() - t > ms) return false; await sleep(25); }
}
const dirs = [];
function mk(p) { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; }

function pair(hub, client, perms) {
  return (async () => {
    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(out.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req));
    assert.ok(hub.approvePairing(req.id, perms, out.sasCode));
    assert.ok(await pollUntil(() => client.isAuthenticated));
  })();
}

function walkFiles(dir) {
  const out = [];
  try {
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else out.push(p);
      }
    })(dir);
  } catch {}
  return out;
}

describe("REGRESSION WO-002 G: a file lands in the inbox only for a permitted sender, with two hashes", () => {
  let hub, a, b, work, inbox;
  const body = `file-relay-${crypto.randomBytes(700).toString("base64")}`;
  const bodySha = crypto.createHash("sha256").update(body).digest("hex");

  before(async () => {
    setCustomAuditLogPath(path.join(mk("fi-log-"), "audit.log"));
    work = mk("fi-work-");
    inbox = mk("fi-inbox-");
    const hubDir = mk("fi-hub-");
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "fi-hub", workspaceRoot: hubDir });
    await hub.startHub();
    a = new LinkNode({ port: 0, customOmpDir: mk("fi-a-"), terminalName: "fi-a", workspaceRoot: work });
    b = new LinkNode({ port: 0, customOmpDir: mk("fi-b-"), terminalName: "fi-b", workspaceRoot: mk("fi-bw-") });
    // a may send files through the hub; b may not (its hub grant stays without fileInbox).
    await pair(hub, a, { ...DEFAULT_PERMISSIONS, message: true, fileInbox: true });
    await pair(hub, b, { ...DEFAULT_PERMISSIONS, message: true, fileInbox: false });
    for (const n of [a, b]) {
      savePairedDevice({
        principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem,
        deviceName: "fi-hub", permissions: { ...DEFAULT_PERMISSIONS, message: true, fileInbox: false }, pairedAt: Date.now(),
      }, n.customOmpDir);
    }
    fs.writeFileSync(path.join(work, "payload.txt"), body);
    process.env.AGENTLINX_INBOX_DIR = inbox;
    assert.ok(await pollUntil(() => a.getConnectedTerminalsList().some((t) => t.name === "fi-b")));
  });

  after(async () => {
    delete process.env.AGENTLINX_FILE_SENDERS;
    delete process.env.AGENTLINX_INBOX_DIR;
    for (const n of [a, b, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  test("unpermitted: the receiver's owner has not named the sender, so nothing lands", async () => {
    delete process.env.AGENTLINX_FILE_SENDERS;
    const res = await a.sendFile("fi-b", path.join(work, "payload.txt"));
    assert.strictEqual(res.ok, false, JSON.stringify(res));
    assert.match(String(res.error), /not (permitted|accepted)|refused|denied|fileInbox/i);
    assert.deepStrictEqual(walkFiles(inbox), [], "a refused transfer must write nothing");
  });

  test("permitted: the sender's receipt names its own sha and the receiver's read-back sha, and they match", async () => {
    process.env.AGENTLINX_FILE_SENDERS = a.identity.principalId;
    const res = await a.sendFile("fi-b", path.join(work, "payload.txt"));
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.sentSha256, bodySha, "the sha the sender computed over the bytes it streamed");
    assert.strictEqual(res.receiverSha256, bodySha, "the sha the receiver computed from its own disk");
    assert.strictEqual(res.sha256, res.receiverSha256, "the delivery hash is the receiver's read-back");
    assert.strictEqual(res.readBack, true);
    assert.strictEqual(res.sizeBytes, Buffer.byteLength(body));
    const landed = walkFiles(inbox);
    assert.strictEqual(landed.length, 1, `the file must be quarantined under the inbox: ${landed}`);
    assert.strictEqual(fs.readFileSync(landed[0], "utf8"), body, "and byte-exact");
    // Control: it is in the quarantine, not in the receiver's working tree.
    assert.ok(landed[0].startsWith(inbox), landed[0]);
    assert.ok(!landed[0].includes("fi-bw-"), "never written into the receiver's workspace");
  });

  test("tampered: a payload that does not match the offer is rejected by the receiver's verification", () => {
    const ompDir = mk("fi-rx-");
    const receiver = new TransferReceiver(ompDir);
    const evil = "evil bytes, not what was promised";
    const offer = {
      type: "file_offer", version: 5, id: crypto.randomUUID(), transferId: "tamper-1",
      from: "fi-a", originPrincipalId: "ed25519-sha256:TAMPER", originAgentId: "agent",
      to: "fi-b", toPrincipalId: "ed25519-sha256:RX",
      filename: "invoice.txt", sizeBytes: Buffer.byteLength(evil),
      totalChunks: 1, sha256: bodySha, ts: Date.now(),
    };
    assert.strictEqual(receiver.handleOffer(offer).ok, true);
    const chunk = {
      type: "file_chunk", version: 5, id: crypto.randomUUID(), transferId: "tamper-1",
      from: "fi-a", originPrincipalId: "ed25519-sha256:TAMPER", originAgentId: "agent",
      to: "fi-b", toPrincipalId: "ed25519-sha256:RX",
      chunkIndex: 0, totalChunks: 1, data: Buffer.from(evil).toString("base64"), ts: Date.now(),
    };
    const res = receiver.handleChunk(chunk);
    assert.strictEqual(res.complete, true);
    assert.strictEqual(res.ok, false, "a tampered payload must not be accepted");
    assert.match(String(res.error), /SHA-256 verification mismatch/);
    assert.deepStrictEqual(walkFiles(path.join(ompDir, "inbox")), [], "and its staging file is discarded, not renamed into place");
  });
});
