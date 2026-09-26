import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import {
  DEFAULT_PERMISSIONS,
  FULL_PERMISSIONS,
  NO_PERMISSIONS,
  savePairedDevice,
  normalizeFingerprint,
} from "../../src/identity.js";
import {
  createExecGrant,
  getActiveGrants,
  revokeAllGrants,
} from "../../src/authorization.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// In the star topology a client's only peer is the hub, so every third-party frame arrives
// relayed. Authorizing (or auditing) that frame as the hub is the F2 defect: any peer borrows
// the hub's capabilities, and the receipt blames the wrong machine.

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

/** Pair `client` to `hub` the way an operator would: SAS compared, then approved. */
async function pairToHub(hub, client, permissions = FULL_PERMISSIONS) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const outcome = await client.connectToHub(hubUrlRef);
  assert.strictEqual(outcome.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
  const paired = hub.approvePairing(req.id, permissions, outcome.sasCode);
  assert.ok(paired, "pairing must be approved with the matching SAS");
  assert.ok(await pollUntil(() => client.isAuthenticated), "client must reach authenticated");
}

let hubUrlRef = "";

describe("REGRESSION R51: relayed traffic is authorized and audited as its real origin, not the hub (F2)", () => {
  let hubDir, victimDir, attackerDir, workspaceDir, auditFile;
  let hub, victim, attacker;
  let hubUrl;

  before(async () => {
    hubDir = mkTmp("f2-hub-");
    victimDir = mkTmp("f2-victim-");
    attackerDir = mkTmp("f2-attacker-");
    workspaceDir = mkTmp("f2-workspace-");
    auditFile = path.join(victimDir, "audit.log");
    setCustomAuditLogPath(auditFile);

    fs.writeFileSync(path.join(workspaceDir, "readable.txt"), "victim readable token");

    hub = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f2-hub",
    });
    await hub.startHub();
    hubUrl = `wss://127.0.0.1:${hub.port}`;
    hubUrlRef = hubUrl;

    victim = new LinkNode({
      port: 0, customOmpDir: victimDir, terminalName: "f2-victim",
      allowRemoteExec: true, workspaceRoot: workspaceDir,
    });
    attacker = new LinkNode({
      port: 0, customOmpDir: attackerDir, terminalName: "f2-attacker",
      workspaceRoot: workspaceDir,
    });

    await pairToHub(hub, victim);
    await pairToHub(hub, attacker);

    // The ordinary, reasonable thing an operator does: this terminal trusts the hub it joined.
    // That trust must not extend to every other peer behind the hub.
    assert.strictEqual(
      victim.updatePeerPermissions(hub.identity.principalId, FULL_PERMISSIONS),
      true,
      "victim must be able to grant its hub full inbound capability",
    );
    await pollUntil(
      () => victim.clientContext?.permissions?.readContent === true,
      2_000,
    );
    assert.strictEqual(victim.clientContext?.permissions?.readContent, true,
      "the hub's live capability on the victim must be raised with the stored grant");
  });

  after(async () => {
    revokeAllGrants("test teardown");
    for (const n of [hub, victim, attacker]) { try { await n?.stop(); } catch {} }
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  beforeEach(() => {
    revokeAllGrants("test reset");
  });

  test("a relayed read from a peer this machine has no record of is denied, though the hub is fully trusted", async () => {
    // The victim granted its hub FULL_PERMISSIONS. Pre-fix, handleLocalRpcRequest read
    // `senderCtx.permissions` — the hub's — for a frame the hub merely relayed, so the
    // attacker read the victim's file on borrowed authority.
    const res = await attacker.executeRemoteRpc("f2-victim", "read_file", {
      filePath: "readable.txt",
    });

    assert.strictEqual(res.ok, false, `relayed read_file must be denied, got: ${JSON.stringify(res)}`);
    assert.match(String(res.error), /Permission denied/);

    const denied = readAuditLogs(300).filter((r) => r.type === "authorization_denied");
    assert.ok(
      denied.some((r) => r.principalId === attacker.identity.principalId),
      "the denial must name the originating peer, not the hub",
    );
  });

  test("a relayed exec is audited against the originating peer, not the hub", async () => {
    // The victim knows this peer and gave it execRequest. The receipt must say so.
    const attackerFp = normalizeFingerprint(attacker.identity.fingerprint);
    savePairedDevice({
      principalId: attacker.identity.principalId,
      fingerprint: attackerFp,
      certPem: attacker.identity.certPem,
      deviceName: "f2-attacker",
      permissions: { ...FULL_PERMISSIONS },
      pairedAt: Date.now(),
      lastSeen: Date.now(),
    }, victimDir);
    // The connection's live capability set is raised from the local record on the next hop.
    victim.updatePeerPermissions(attackerFp, FULL_PERMISSIONS);

    createExecGrant(
      attacker.identity.principalId,
      attacker.agentInstanceId,
      "f2-attacker",
      { allowUnboundCommand: true, maxUses: 1, durationMs: 20_000 },
    );

    const res = await attacker.executeRemoteRpc("f2-victim", "exec", {
      command: "echo f2-relayed-exec",
    });
    assert.strictEqual(res.ok, true, `expected the attacker's own grant to be used: ${JSON.stringify(res)}`);
    assert.match(String(res.result), /f2-relayed-exec/);

    const executed = readAuditLogs(300).filter((r) => r.type === "exec_executed");
    assert.strictEqual(executed.length, 1);
    assert.strictEqual(
      executed[0].principalId,
      attacker.identity.principalId,
      "exec_executed must record the real caller",
    );
    assert.strictEqual(executed[0].peer, "f2-attacker");
    assert.notStrictEqual(executed[0].principalId, hub.identity.principalId);
  });

  test("a relayed request naming an origin outside the hub and roster is refused", async () => {
    // Forge nothing on the wire — instead drive the victim's handler directly with a frame whose
    // origin is a principal the hub never published and which is not the hub.
    const forged = {
      type: "rpc_request",
      version: 5,
      id: `forged-${Date.now()}`,
      from: "ghost",
      to: "f2-victim",
      action: "read_file",
      params: { filePath: "readable.txt" },
      originPrincipalId: "ed25519-sha256:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:01",
      originAgentId: "ghost-agent",
      ts: Date.now(),
    };
    await victim.handleLocalRpcRequest(forged, victim.clientWs ?? null, victim.clientContext);

    const denied = readAuditLogs(100).filter(
      (r) => r.type === "authorization_denied" && /cannot place|unplaceable/i.test(String(r.reason)),
    );
    assert.ok(denied.length >= 1, "an unplaceable relayed origin must be denied and audited");
  });

  test("the hub itself may still inspect the client with the capability this machine granted it (control)", async () => {
    const res = await hub.executeRemoteRpc("f2-victim", "read_file", { filePath: "readable.txt" });
    assert.strictEqual(res.ok, true, `hub->victim read must work: ${JSON.stringify(res)}`);
    assert.strictEqual(res.result, "victim readable token");
  });
});
