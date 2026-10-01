import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { normalizeFingerprint } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, security-core/f3-pin-not-enforced-audit-noise.
//
// `hub_pin_not_tls_enforced` ("Investigate" in docs/security.md) was written on every sibling
// join and every local succession: those joins pin this device's own fingerprint, and there is
// never a paired record for self to anchor TLS on. A routine event dressed as an alarm teaches
// the operator to ignore the real one, a typed fingerprint on a first join.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const pinEvents = () => readAuditLogs(500).filter((r) => r.type === "hub_pin_not_tls_enforced");

describe("REGRESSION r2-core P1: a pin on this device's own fingerprint is not reported as unenforced", () => {
  let stateDir, host, hostUrl;

  before(async () => {
    stateDir = mkTmp("r2-selfpin-state-");
    setCustomAuditLogPath(path.join(stateDir, "audit.log"));
    host = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: stateDir, terminalName: "selfpin-host" });
    await host.startHub();
    hostUrl = `wss://127.0.0.1:${host.port}`;
  });

  after(async () => {
    try { await host?.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a sibling join pinned to this device writes no hub_pin_not_tls_enforced", async () => {
    const before = pinEvents().length;
    const sibling = new LinkNode({ port: 0, customOmpDir: stateDir, terminalName: "selfpin-sibling" });
    try {
      const outcome = await sibling.connectToHub(hostUrl, sibling.identity.fingerprint);
      assert.deepStrictEqual(outcome, { state: "authenticated" });
      assert.strictEqual(pinEvents().length, before, "a routine sibling join must not read as an alarm");
    } finally {
      await sibling.stop();
    }
  });

  test("the self-pin is still enforced: another device answering on that address is refused", async () => {
    // A different device's hub where this device expected its own sibling.
    const otherDir = mkTmp("r2-selfpin-other-");
    const other = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: otherDir, terminalName: "selfpin-other" });
    await other.startHub();
    const joiner = new LinkNode({ port: 0, customOmpDir: stateDir, terminalName: "selfpin-joiner" });
    try {
      await assert.rejects(
        joiner.connectToHub(`wss://127.0.0.1:${other.port}`, joiner.identity.fingerprint),
        /fingerprint mismatch/i,
      );
      const mismatch = readAuditLogs(200).filter((r) => r.type === "hub_pin_mismatch");
      assert.ok(mismatch.length >= 1, "the impostor must still be audited as a pin mismatch");
      assert.strictEqual(mismatch.at(-1).expectedFingerprint, joiner.identity.fingerprint);
    } finally {
      await joiner.stop();
      await other.stop();
    }
  });

  test("a typed fingerprint on a first join is still reported (control)", async () => {
    const before = pinEvents().length;
    const stranger = new LinkNode({ port: 0, customOmpDir: mkTmp("r2-selfpin-stranger-"), terminalName: "selfpin-stranger" });
    try {
      const outcome = await stranger.connectToHub(hostUrl, normalizeFingerprint(host.identity.fingerprint));
      assert.strictEqual(outcome.state, "pairing-required");
      assert.strictEqual(pinEvents().length, before + 1, "the event's real case must still be recorded");
    } finally {
      await stranger.stop();
    }
  });
});
