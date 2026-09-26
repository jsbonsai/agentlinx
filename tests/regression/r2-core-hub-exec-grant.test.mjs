import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS } from "../../src/identity.js";
import { createExecGrant, getActiveGrants, revokeAllGrants } from "../../src/authorization.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, security-core/f2-hub-originated-exec-never-matches-grant.
//
// A client keys exec grants on the caller's (principal, agent instance), and for traffic that
// arrives over the hub socket it reads the agent instance from `originAgentId`. Only the hub's
// relay path (`bindMessageOrigin`) ever set that field; a request the hub itself originated went
// out without it, so a grant the client issued to its hub's agent — `/link grant <hub>` — was
// looked up under `hubPrincipal::` and could never be consumed.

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

describe("REGRESSION r2-core G1: a grant issued to the hub's agent is spendable by that agent", () => {
  let hubDir, clientDir, workspaceDir;
  let hub, client;

  before(async () => {
    hubDir = mkTmp("r2-hg-hub-");
    clientDir = mkTmp("r2-hg-client-");
    workspaceDir = mkTmp("r2-hg-ws-");
    setCustomAuditLogPath(path.join(clientDir, "audit.log"));

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "hg-hub", workspaceRoot: workspaceDir });
    await hub.startHub();
    client = new LinkNode({
      port: 0, customOmpDir: clientDir, terminalName: "hg-client",
      workspaceRoot: workspaceDir, allowRemoteExec: true,
    });

    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(outcome.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req));
    assert.ok(hub.approvePairing(req.id, FULL_PERMISSIONS, outcome.sasCode));
    assert.ok(await pollUntil(() => client.isAuthenticated));

    // The operator lets the host they work with ask for commands at all (execRequest)...
    assert.strictEqual(client.updatePeerPermissions(hub.identity.principalId, FULL_PERMISSIONS), true);
    assert.ok(await pollUntil(() => client.clientContext?.permissions?.execRequest === true));
  });

  after(async () => {
    revokeAllGrants("test teardown");
    for (const n of [client, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  beforeEach(() => {
    revokeAllGrants("test reset");
  });

  test("the hub's exec runs on the grant bound to the hub's agent instance", async () => {
    // ...and issues one bound grant the way `/link grant <hub> --command ...` does: keyed on the
    // agent instance the roster names for the hub.
    const hubEntry = client.getConnectedTerminalsList().find((t) => t.name === "hg-hub");
    assert.ok(hubEntry, "the hub must be in the client's roster");
    assert.strictEqual(hubEntry.agentInstanceId, hub.agentInstanceId);
    createExecGrant(hub.identity.principalId, hubEntry.agentInstanceId, "hg-hub", {
      command: "echo granted-to-hub",
      maxUses: 1,
      durationMs: 20_000,
    });

    const res = await hub.executeRemoteRpc("hg-client", "exec", { command: "echo granted-to-hub" });
    assert.strictEqual(res.ok, true, `the hub's grant must be consumed: ${JSON.stringify(res)}`);
    assert.match(String(res.result), /granted-to-hub/);
    assert.strictEqual(getActiveGrants().length, 0, "the single-use grant is spent");

    const used = readAuditLogs(200).filter((r) => r.type === "grant_used");
    assert.strictEqual(used.at(-1).agentInstanceId, hub.agentInstanceId);
  });

  test("a grant for a different agent instance of the hub device is still not spendable (control)", async () => {
    createExecGrant(hub.identity.principalId, "some-other-terminal", "hg-hub", {
      command: "echo not-for-you",
      maxUses: 1,
      durationMs: 20_000,
    });
    const res = await hub.executeRemoteRpc("hg-client", "exec", { command: "echo not-for-you" });
    assert.strictEqual(res.ok, false, JSON.stringify(res));
    assert.match(String(res.error), /No active execution grant/);
  });

  test("a hub-originated compact_request carries the full origin too", async () => {
    let seen = null;
    client.onCompactRequest = async (req) => { seen = req; return { ok: true }; };
    const res = await hub.requestCompact("hg-client", "trim");
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(seen?.originAgentId, hub.agentInstanceId);
  });
});
