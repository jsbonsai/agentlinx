import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import {
  FULL_PERMISSIONS,
  getOrCreateDeviceIdentity,
  savePairedDevice,
} from "../../src/identity.js";
import { createExecGrant, revokeAllGrants } from "../../src/authorization.js";
import { registerWorkspace } from "../../src/inspection.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// LHF #4: `handleLocalRpcRequest` increments `activeRpcsByPeer` and releases it in a
// `finally`, but the `exec` branch called `exec(...)` and returned inside the try — so the slot
// came back the moment the child was *spawned*, not when it exited. The limit was genuinely
// enforced for the awaited git/file actions and a no-op for shell execution: a peer holding a
// multi-use grant could have N children running at once with no cap at all, and `exec` is the
// one action that actually consumes the machine.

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

describe("REGRESSION R68: the per-peer RPC slot is held for the life of an exec child (LHF 4)", () => {
  let hubDir, callerDir, hub, caller, callerPrincipal, calleeName;

  before(async () => {
    hubDir = mkTmp("lhf4-hub-");
    callerDir = mkTmp("lhf4-caller-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));

    const wsRoot = mkTmp("lhf4-ws-");
    registerWorkspace({ id: "default", rootDir: wsRoot, allowExec: true });

    hub = new LinkNode({
      port: 0,
      bindHost: "127.0.0.1",
      customOmpDir: hubDir,
      terminalName: "lhf4-hub",
      workspaceRoot: wsRoot,
      allowRemoteExec: true,
    });
    await hub.startHub();

    caller = new LinkNode({ port: 0, customOmpDir: callerDir, terminalName: "lhf4-caller" });
    const callerId = getOrCreateDeviceIdentity(callerDir);
    callerPrincipal = callerId.principalId;
    savePairedDevice({
      principalId: callerId.principalId,
      fingerprint: callerId.fingerprint,
      certPem: callerId.certPem,
      deviceName: "lhf4-caller",
      permissions: FULL_PERMISSIONS,
      pairedAt: Date.now(),
    }, hubDir);

    const out = await caller.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(out.state, "authenticated");
    calleeName = hub.terminalName;
    assert.ok(
      await pollUntil(() => caller.getConnectedTerminalsList().some((t) => t.name === calleeName)),
      "the caller never saw the callee in its roster",
    );
  });

  after(async () => {
    revokeAllGrants();
    try { await caller.stop(); } catch {}
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("concurrent execs cannot exceed MAX_CONCURRENT_RPCS live children", async () => {
    revokeAllGrants();
    // Unbound so the command text is not digest-bound; enough uses that the grant is not what
    // limits the fan-out.
    createExecGrant(callerPrincipal, caller.agentInstanceId, "lhf4-caller", {
      workspaceId: "default",
      allowUnboundCommand: true,
      maxUses: 12,
      durationMs: 120_000,
    });

    const N = LinkNode.MAX_CONCURRENT_RPCS + 3;
    const max = LinkNode.MAX_CONCURRENT_RPCS;

    let peakInflight = 0;
    const sampler = setInterval(() => {
      const v = hub.activeRpcsByPeer.get(callerPrincipal) || 0;
      if (v > peakInflight) peakInflight = v;
    }, 5);

    const started = Date.now();
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        caller.executeRemoteRpc(calleeName, "exec", { command: "sleep 0.6", workspace: "default" })
          .then((r) => r)
          .catch((e) => ({ ok: false, error: String(e && e.message || e) })),
      ),
    );
    clearInterval(sampler);

    const refusals = results.filter(
      (r) => !r.ok && /concurrency limit exceeded/i.test(String(r.error)),
    );

    assert.ok(peakInflight <= max, `peak in-flight was ${peakInflight}, limit is ${max}`);
    assert.ok(
      refusals.length >= N - max,
      `${N} concurrent execs with a ${max}-slot limiter must refuse at least ${N - max}; `
      + `refused ${refusals.length}. The slot is being released before the child exits.`,
    );
    // The refusals must arrive immediately, not after the whole batch.
    assert.ok(Date.now() - started < 20_000, "the batch should finish in about two waves");
    revokeAllGrants();
  });

  test("the awaited git actions were already covered — control (LHF 4 contrast)", async () => {
    // Same shape, but an action that is awaited: the limiter demonstrably works here today, so
    // the exec gap above is a real difference and not a broken harness.
    const N = LinkNode.MAX_CONCURRENT_RPCS + 3;
    let peakInflight = 0;
    const sampler = setInterval(() => {
      const v = hub.activeRpcsByPeer.get(callerPrincipal) || 0;
      if (v > peakInflight) peakInflight = v;
    }, 5);
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        caller.executeRemoteRpc(calleeName, "git_status", { workspace: "default" })
          .then((r) => r)
          .catch((e) => ({ ok: false, error: String(e && e.message || e) })),
      ),
    );
    clearInterval(sampler);
    assert.ok(peakInflight <= LinkNode.MAX_CONCURRENT_RPCS, `peak ${peakInflight}`);
    assert.ok(
      results.some((r) => !r.ok && /concurrency limit exceeded/i.test(String(r.error))),
      "the awaited path must also refuse over-limit fan-out, or this harness proves nothing",
    );
  });
});
