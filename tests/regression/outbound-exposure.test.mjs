import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS } from "../../src/identity.js";
import { validateOutboundFile } from "../../src/inspection.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F5: `sendFile()` passed the node's own state directory to `validateOutboundFile` as an
// additional allowed root. `SENSITIVE_PATTERNS` is extension/name based and matches none of the
// files omp-link itself writes, so `link_send_file ~/.omp/paired-devices.json` shipped the whole
// trust graph and `~/.omp/audit.log` shipped the security receipt — from a tool a prompt
// injection can drive, in both the Pi and the MCP surface.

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

describe("REGRESSION R54: the state directory is never an outbound transfer source (F5)", () => {
  let senderDir, receiverDir, workspaceDir, auditFile;
  let sender, receiver, senderUrl;

  before(async () => {
    senderDir = mkTmp("f5-sender-");
    receiverDir = mkTmp("f5-receiver-");
    workspaceDir = mkTmp("f5-workspace-");
    auditFile = path.join(senderDir, "audit.log");
    setCustomAuditLogPath(auditFile);

    fs.writeFileSync(path.join(workspaceDir, "shareable.txt"), "fine to share");
    // The files that actually live in a running state directory.
    fs.writeFileSync(path.join(senderDir, "paired-devices.json"), JSON.stringify({ devices: [] }));
    fs.writeFileSync(path.join(senderDir, "link.json"), JSON.stringify({ rooms: [] }));
    fs.writeFileSync(path.join(senderDir, "audit.log"), "");
    fs.writeFileSync(path.join(senderDir, "paired-devices.v2.bak.json"), "{}");

    receiver = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: receiverDir, terminalName: "f5-receiver",
      workspaceRoot: workspaceDir,
    });
    await receiver.startHub();
    senderUrl = `wss://127.0.0.1:${receiver.port}`;

    sender = new LinkNode({
      port: 0, customOmpDir: senderDir, terminalName: "f5-sender", workspaceRoot: workspaceDir,
    });
    let req = null;
    receiver.onPairingRequested = (r) => { req = r; };
    const outcome = await sender.connectToHub(senderUrl);
    assert.strictEqual(outcome.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req), "pairing request must arrive");
    receiver.approvePairing(req.id, FULL_PERMISSIONS, outcome.sasCode);
    assert.ok(await pollUntil(() => sender.isAuthenticated));
    receiver.updatePeerPermissions(sender.identity.principalId, FULL_PERMISSIONS);
  });

  after(async () => {
    for (const n of [sender, receiver]) { try { await n.stop(); } catch {} }
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  for (const name of ["paired-devices.json", "link.json", "audit.log", "paired-devices.v2.bak.json"]) {
    test(`sending ${name} from the state directory is refused`, async () => {
      const res = await sender.sendFile("f5-receiver", path.join(senderDir, name));
      assert.strictEqual(res.ok, false, `${name} must not be sendable: ${JSON.stringify(res)}`);
      assert.match(String(res.error), /state directory/i);
    });
  }

  test("a workspace symlink pointing into the state directory is refused too", async () => {
    const link = path.join(workspaceDir, "innocent-looking.txt");
    try { fs.unlinkSync(link); } catch {}
    fs.symlinkSync(path.join(senderDir, "paired-devices.json"), link);
    const res = await sender.sendFile("f5-receiver", link);
    assert.strictEqual(res.ok, false, "a symlink is not a way past the state-directory deny");
    assert.match(String(res.error), /state directory/i);
    fs.unlinkSync(link);
  });

  test("the refusal is on the receipt", async () => {
    const res = await sender.sendFile("f5-receiver", path.join(senderDir, "paired-devices.json"));
    assert.strictEqual(res.ok, false);
    const events = readAuditLogs(200).filter((r) => r.type === "outbound_state_dir_refused");
    assert.ok(events.length >= 1, "a refused state-dir send must be audited");
  });

  test("an ordinary workspace file still transfers (control)", async () => {
    const res = await sender.sendFile("f5-receiver", path.join(workspaceDir, "shareable.txt"));
    assert.strictEqual(res.ok, true, `workspace send must work: ${JSON.stringify(res)}`);
  });

  test("validateOutboundFile with no extra roots does not reach the state directory", () => {
    const r = validateOutboundFile(workspaceDir, path.join(senderDir, "paired-devices.json"));
    assert.strictEqual(r.allowed, false, "no additional root means no state-directory escape");
  });
});
