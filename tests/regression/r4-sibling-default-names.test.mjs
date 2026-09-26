import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 4, correctness/sibling-name-collision (cba5c56). The hub picks the terminal a
// frame is for by its name among the connections holding the addressed principal, on the premise
// that names are unique (uniqueDisplayName). They were not in the default configuration: every
// terminal of a device takes the same name (link.json terminalName, else the hostname), and
// uniqueDisplayName never counted the hub's own name, so the first sibling kept it and every
// reply addressed to that sibling was consumed by the hub. Its "@<fp6>" suffix was never
// re-checked either, and siblings share the fingerprint, so a third terminal got the second's
// name and its replies went to the second.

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

const nodes = [];
after(async () => {
  for (const node of nodes) { try { await node.stop(); } catch {} }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function record(identity, deviceName) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions: FULL_PERMISSIONS,
    pairedAt: Date.now(),
  };
}

/** A hub named "laptop", `siblings` more terminals of the same device all named "laptop", and a remote peer. */
async function room(siblings) {
  const deviceDir = mkTmp("r4-names-dev-");
  const remoteDir = mkTmp("r4-names-remote-");
  setCustomAuditLogPath(path.join(mkTmp("r4-names-log-"), "audit.log"));
  savePairedDevice(record(getOrCreateDeviceIdentity(remoteDir), "remote"), deviceDir);
  savePairedDevice(record(getOrCreateDeviceIdentity(deviceDir), "laptop"), remoteDir);

  const make = (dir, terminalName) => {
    const node = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: dir, terminalName, workspaceRoot: dir });
    node.timings = { ...node.timings, rpcTimeoutMs: 3_000 };
    nodes.push(node);
    return node;
  };
  const hub = make(deviceDir, "laptop");
  await hub.startHub();
  const url = `wss://127.0.0.1:${hub.port}`;
  const sibs = [];
  for (let i = 0; i < siblings; i++) {
    const sib = make(deviceDir, "laptop");
    assert.strictEqual((await sib.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
    sibs.push(sib);
  }
  const remote = make(remoteDir, "remote");
  assert.strictEqual((await remote.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
  assert.ok(
    await pollUntil(() => sibs.every((s) => s.getConnectedTerminalsList().some((t) => t.name === "remote"))),
    "test setup: every sibling must see the remote peer",
  );
  return { hub, sibs, remote };
}

async function assertEverySiblingReachesRemote(sibs) {
  for (const [i, sib] of sibs.entries()) {
    let outcome;
    try {
      const res = await sib.executeRemoteRpc("remote", "system_status");
      outcome = res.ok ? "ok" : `refused: ${res.error}`;
    } catch (err) {
      outcome = `failed: ${err.message}`;
    }
    assert.strictEqual(outcome, "ok", `sibling #${i + 1}: its reply must come back to it`);
  }
}

describe("REGRESSION r4 N1: default-named terminals of one device get distinct routing names", () => {
  test("hub and two siblings, all named by default: every name is distinct and every reply arrives", async () => {
    const { hub, sibs } = await room(2);
    const names = hub.getConnectedTerminalsList().map((t) => t.name);
    assert.strictEqual(new Set(names).size, names.length, `two participants share a name: ${JSON.stringify(names)}`);
    assert.strictEqual(names.filter((n) => n === "laptop").length, 1, `only the hub answers to "laptop": ${JSON.stringify(names)}`);
    await assertEverySiblingReachesRemote(sibs);
  });

  test("a third sibling does not inherit the second's suffixed name", async () => {
    const { hub, sibs } = await room(3);
    const names = hub.getConnectedTerminalsList().map((t) => t.name);
    assert.strictEqual(new Set(names).size, names.length, `two participants share a name: ${JSON.stringify(names)}`);
    for (const name of names.filter((n) => n !== "laptop" && n !== "remote")) {
      assert.match(name, /^laptop@[0-9A-F]{6}(-\d+)?$/, `a sibling's name is the device name with its fingerprint stub: ${name}`);
    }
    await assertEverySiblingReachesRemote(sibs);
  });
});
