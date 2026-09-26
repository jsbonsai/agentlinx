import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, security-core/f2-sibling-hub-to-client-regression.
//
// F2 made a client take a relayed caller's capabilities from its own paired record of that
// caller, defaulting to NO_PERMISSIONS. A sibling terminal on the same device shares this
// machine's principal, and there is never a paired record for self, so every request from a
// sibling hub (or from another sibling behind it) was refused — where before F2 it ran with the
// FULL_PERMISSIONS `applyStoredHubPermissions` gives a hub that is this same device.
// docs/scenarios.md promises "web can read_file inside api, and vice versa".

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

describe("REGRESSION r2-core S1: sibling terminals of one device reach each other through their own hub", () => {
  let stateDir, workspaceDir;
  let api, web, docs;

  before(async () => {
    // One device, three terminals: they share the state directory and therefore the identity.
    stateDir = mkTmp("r2-sib-state-");
    workspaceDir = mkTmp("r2-sib-ws-");
    setCustomAuditLogPath(path.join(stateDir, "audit.log"));
    fs.writeFileSync(path.join(workspaceDir, "readable.txt"), "sibling readable token");

    api = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: stateDir, terminalName: "sib-api",
      workspaceRoot: workspaceDir,
    });
    await api.startHub();
    const url = `wss://127.0.0.1:${api.port}`;

    web = new LinkNode({ port: 0, customOmpDir: stateDir, terminalName: "sib-web", workspaceRoot: workspaceDir });
    docs = new LinkNode({ port: 0, customOmpDir: stateDir, terminalName: "sib-docs", workspaceRoot: workspaceDir });

    // The way index.ts joins a sibling's room: pinned to this device's own fingerprint.
    assert.deepStrictEqual(await web.connectToHub(url, web.identity.fingerprint), { state: "authenticated" });
    assert.deepStrictEqual(await docs.connectToHub(url, docs.identity.fingerprint), { state: "authenticated" });
    assert.strictEqual(web.identity.principalId, api.identity.principalId, "test setup: one device");
    assert.ok(
      await pollUntil(() =>
        web.getConnectedTerminalsList().some((t) => t.name === "sib-docs")
        && docs.getConnectedTerminalsList().some((t) => t.name === "sib-web")),
      "both clients must see each other in the hub's roster",
    );
  });

  after(async () => {
    revokeAllGrants("test teardown");
    for (const n of [docs, web, api]) { try { await n?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  beforeEach(() => {
    revokeAllGrants("test reset");
  });

  test("the hosting terminal can inspect a sibling client (hub -> sibling client)", async () => {
    const status = await api.executeRemoteRpc("sib-web", "system_status");
    assert.strictEqual(status.ok, true, `system_status must be allowed: ${JSON.stringify(status)}`);
    assert.strictEqual(status.result.terminalName, "sib-web", "the answer must come from the sibling client");

    const read = await api.executeRemoteRpc("sib-web", "read_file", { filePath: "readable.txt" });
    assert.strictEqual(read.ok, true, `read_file must be allowed: ${JSON.stringify(read)}`);
    assert.strictEqual(read.result, "sibling readable token");

    const list = await api.executeRemoteRpc("sib-web", "list_dir", { filePath: "." });
    assert.strictEqual(list.ok, true, `list_dir must be allowed: ${JSON.stringify(list)}`);

    const denied = readAuditLogs(500).filter(
      (r) => r.type === "authorization_denied" && r.principalId === api.identity.principalId,
    );
    assert.strictEqual(denied.length, 0, "this device must never be refused by its own terminals");
  });

  test("a sibling client can inspect another sibling client through their hub", async () => {
    // All three terminals hold one principal. Addressed by principal alone, the hub used to take
    // this request as its own and answer it from its own workspace, then swallow the sibling's
    // reply as if that were for the hub too.
    const status = await docs.executeRemoteRpc("sib-web", "system_status");
    assert.strictEqual(status.ok, true, `system_status must be allowed: ${JSON.stringify(status)}`);
    assert.strictEqual(
      status.result.terminalName,
      "sib-web",
      "the request must reach the named sibling, not be answered by the hub that shares its principal",
    );

    const read = await docs.executeRemoteRpc("sib-web", "read_file", { filePath: "readable.txt" });
    assert.strictEqual(read.ok, true, `read_file must be allowed: ${JSON.stringify(read)}`);
    assert.strictEqual(read.result, "sibling readable token");

    // And the other way round, so the reply routing is exercised in both directions.
    const back = await web.executeRemoteRpc("sib-docs", "system_status");
    assert.strictEqual(back.ok, true, JSON.stringify(back));
    assert.strictEqual(back.result.terminalName, "sib-docs");
  });

  test("a sibling client still reaches the hosting terminal itself (control)", async () => {
    const status = await web.executeRemoteRpc("sib-api", "system_status");
    assert.strictEqual(status.ok, true, JSON.stringify(status));
    assert.strictEqual(status.result.terminalName, "sib-api");
  });
});

describe("REGRESSION r2-core S1b: a foreign hub cannot claim this device's own principal for full access", () => {
  let hubDir, victimDir, workspaceDir;
  let hub, victim;

  before(async () => {
    hubDir = mkTmp("r2-foreign-hub-");
    victimDir = mkTmp("r2-foreign-victim-");
    workspaceDir = mkTmp("r2-foreign-ws-");
    setCustomAuditLogPath(path.join(victimDir, "audit.log"));
    fs.writeFileSync(path.join(workspaceDir, "readable.txt"), "victim readable token");

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r2-foreign-hub" });
    await hub.startHub();
    victim = new LinkNode({ port: 0, customOmpDir: victimDir, terminalName: "r2-foreign-victim", workspaceRoot: workspaceDir });

    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const outcome = await victim.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(outcome.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
    assert.ok(hub.approvePairing(req.id, DEFAULT_PERMISSIONS, outcome.sasCode));
    assert.ok(await pollUntil(() => victim.isAuthenticated), "victim must reach authenticated");
  });

  after(async () => {
    for (const n of [victim, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a relayed frame naming this device as its origin gets no capabilities through a foreign hub", async () => {
    // A hostile hub can publish any roster and stamp any origin. Put this device's own principal
    // in the roster, as a hub claiming "your sibling terminal is asking" would, and relay a read.
    victim.hubRoster.push({
      principalId: victim.identity.principalId,
      agentInstanceId: "claimed-sibling",
      name: "claimed-sibling",
    });
    const forged = {
      type: "rpc_request",
      version: 5,
      id: `forged-self-${Date.now()}`,
      from: "claimed-sibling",
      to: "r2-foreign-victim",
      action: "read_file",
      params: { filePath: "readable.txt" },
      originPrincipalId: victim.identity.principalId,
      originAgentId: "claimed-sibling",
      ts: Date.now(),
    };
    await victim.handleLocalRpcRequest(forged, victim.clientWs ?? null, victim.clientContext);

    const denied = readAuditLogs(200).filter(
      (r) => r.type === "authorization_denied"
        && r.principalId === victim.identity.principalId
        && r.action === "read_file",
    );
    assert.strictEqual(denied.length, 1, "the claim must be refused and the refusal audited");
    assert.match(String(denied[0].reason), /readContent/);
  });
});
