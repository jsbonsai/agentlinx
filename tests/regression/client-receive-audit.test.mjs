import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// CLAIMS-CHECK P5: `docs/security.md` says the shared-receipt event list includes
// `file_transfer_received`, "so a file transfer shows up on both surfaces". Only the hub's
// receive path audited it. A file landing on a **client** terminal left no receipt on that
// machine — `/link shared` there showed nothing, and the quarantine directory was the only
// evidence anything had arrived.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 15_000, stepMs = 50) {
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

describe("REGRESSION R77: a client that receives a file records it (CLAIMS-CHECK P5)", () => {
  let hubDir, clientDir, hub, client, auditFile, hubWorkspace, clientWorkspace;

  before(async () => {
    hubDir = mkTmp("p5-hub-");
    clientDir = mkTmp("p5-client-");
    auditFile = path.join(hubDir, "audit.log");
    setCustomAuditLogPath(auditFile);

    hubWorkspace = mkTmp("p5-hub-ws-");
    clientWorkspace = mkTmp("p5-client-ws-");
    hub = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir,
      terminalName: "p5-hub", workspaceRoot: hubWorkspace,
    });
    await hub.startHub();

    client = new LinkNode({
      port: 0, customOmpDir: clientDir, terminalName: "p5-client",
      workspaceRoot: clientWorkspace,
    });
    const id = getOrCreateDeviceIdentity(clientDir);
    savePairedDevice({
      principalId: id.principalId,
      fingerprint: id.fingerprint,
      certPem: id.certPem,
      deviceName: "p5-client",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);

    // The receiver authorises the sender against its OWN local paired record, so the hub must be
    // paired on the client machine for the client to accept an inbound file from it.
    savePairedDevice({
      principalId: hub.identity.principalId,
      fingerprint: hub.identity.fingerprint,
      certPem: hub.identity.certPem,
      deviceName: "p5-hub",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, clientDir);

    const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(out.state, "authenticated");
    assert.ok(
      await pollUntil(() => hub.getConnectedTerminalsList().some((t) => t.name === "p5-client")),
      "the client never reached the hub roster",
    );
  });

  after(async () => {
    try { await client.stop(); } catch {}
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the receiving client audits file_transfer_received with its own quarantine path", async () => {
    const srcFile = path.join(hubWorkspace, "payload.txt");
    fs.writeFileSync(srcFile, "a file sent hub -> client\n".repeat(50));

    const res = await hub.sendFile("p5-client", srcFile);
    assert.ok(res.ok, `the transfer failed: ${res.error}`);

    const mine = () => readAuditLogs(200).filter(
      (r) => r.type === "file_transfer_received" && String(r.finalPath || "").startsWith(clientDir),
    );
    assert.ok(
      await pollUntil(mine, 10_000),
      "the client received the file but recorded nothing: `/link shared` on that machine would "
      + "show no receipt for a file that is sitting in its quarantine inbox",
    );
    const rec = mine()[0];
    assert.strictEqual(rec.from, "p5-hub");
    assert.ok(String(rec.finalPath).includes(path.join("inbox")), "it must land in the inbox");
    assert.ok(fs.existsSync(rec.finalPath), "the receipt must name a file that exists");
  });

  test("the hub's own receive path still records (control)", async () => {
    const srcFile = path.join(clientWorkspace, "to-hub.txt");
    fs.writeFileSync(srcFile, "a file sent client -> hub\n".repeat(40));

    const res = await client.sendFile("p5-hub", srcFile);
    assert.ok(res.ok, `the reverse transfer failed: ${res.error}`);
    const hubSide = () => readAuditLogs(200).filter(
      (r) => r.type === "file_transfer_received" && String(r.finalPath || "").startsWith(hubDir),
    );
    assert.ok(await pollUntil(hubSide, 10_000), "the hub must still audit what it receives");
  });
});
