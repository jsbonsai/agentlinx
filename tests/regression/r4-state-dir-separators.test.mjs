import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { isPathWithinDenyRoot, validateOutboundFile } from "../../src/inspection.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 4, security/F1. sendFile ran the state-directory deny on `path.resolve` of the raw
// request, and then streamed the path `validateOutboundFile` resolved. On POSIX `path.resolve`
// keeps `\` as an ordinary filename character while `validateOutboundFile` rewrites it to `/`,
// so `link_send_file ".omp\paired-devices.json"` passed the deny as a file named
// `.omp\paired-devices.json` and was sent as `.omp/paired-devices.json`: the whole trust graph,
// to a peer, from a tool a prompt injection can drive. The check must see the path that is opened.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function record(identity, deviceName, permissions) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions,
    pairedAt: Date.now(),
  };
}

/** Temporarily report another platform, the way the deny check reads it. */
async function asPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

describe("REGRESSION r4 F1: the state-directory deny checks the path that is sent", () => {
  let hub, client, workspace, stateDir;

  before(async () => {
    // The configuration F5's deny exists for: the state directory lives inside the workspace
    // (pi or omp run from $HOME), and the receiving hub lets this device drop files.
    const hubDir = mkTmp("r4-f1-hub-");
    setCustomAuditLogPath(path.join(mkTmp("r4-f1-log-"), "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r4-f1-hub", workspaceRoot: hubDir });
    await hub.startHub();

    workspace = mkTmp("r4-f1-ws-");
    stateDir = path.join(workspace, ".omp");
    fs.mkdirSync(stateDir);
    const identity = getOrCreateDeviceIdentity(stateDir);
    savePairedDevice(record(identity, "r4-f1-client", FULL_PERMISSIONS), hubDir);
    savePairedDevice(record(hub.identity, "r4-f1-hub", FULL_PERMISSIONS), stateDir);
    fs.writeFileSync(path.join(stateDir, "audit.log"), "{}\n");
    fs.writeFileSync(path.join(stateDir, "link.json"), "{}\n");
    fs.mkdirSync(path.join(workspace, "notes"));
    fs.writeFileSync(path.join(workspace, "notes", "shareable.txt"), "fine to share");

    client = new LinkNode({ port: 0, customOmpDir: stateDir, terminalName: "r4-f1-client", workspaceRoot: workspace });
    const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(out.state, "authenticated", "test setup: the client must be admitted");
  });

  after(async () => {
    for (const node of [client, hub]) { try { await node?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  const received = () => readAuditLogs(2000).filter((r) => r.type === "file_transfer_received");
  const refusals = () => readAuditLogs(2000).filter((r) => r.type === "outbound_state_dir_refused");

  test("backslash spellings of state-directory files are refused, audited, and never reach the peer", async () => {
    const spellings = [
      ".omp\\paired-devices.json",
      "x/..\\.omp\\audit.log",
      ".omp/..\\.omp\\link.json",
      path.join(stateDir, "paired-devices.json").replace(/\//g, "\\"),
    ];
    for (const requested of spellings) {
      const receivedBefore = received().length;
      const refusedBefore = refusals().length;
      const res = await client.sendFile("r4-f1-hub", requested);
      assert.strictEqual(res.ok, false, `${JSON.stringify(requested)} must not be sent: ${JSON.stringify(res)}`);
      assert.match(String(res.error), /state directory/i, `${JSON.stringify(requested)}: refused by the deny: ${res.error}`);
      const refused = refusals().slice(refusedBefore);
      assert.strictEqual(refused.length, 1, `${JSON.stringify(requested)}: exactly one outbound_state_dir_refused`);
      assert.strictEqual(refused[0].requested, requested, "the receipt names the request as typed");
      await sleep(150);
      assert.strictEqual(received().length, receivedBefore, `${JSON.stringify(requested)}: nothing may arrive at the peer`);
    }
  });

  test("a differently-cased backslash spelling is refused where the platform folds case", async () => {
    const requested = ".OMP\\paired-devices.json";
    const res = await asPlatform("darwin", () => client.sendFile("r4-f1-hub", requested));
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /state directory/i, JSON.stringify(res));
  });

  test("a backslash spelling of an ordinary workspace file still transfers (control)", async () => {
    const before = received().length;
    const res = await client.sendFile("r4-f1-hub", "notes\\shareable.txt");
    assert.strictEqual(res.ok, true, `workspace send must work: ${JSON.stringify(res)}`);
    await sleep(150);
    const got = received().slice(before);
    assert.strictEqual(got.length, 1);
    assert.strictEqual(fs.readFileSync(got[0].finalPath, "utf8"), "fine to share");
  });

  test("validateOutboundFile applies the deny to the path it returns", () => {
    const root = fs.realpathSync.native(stateDir);
    for (const requested of [".omp\\paired-devices.json", "x/..\\.omp\\audit.log", ".omp/audit.log"]) {
      const r = validateOutboundFile(workspace, requested, [], [root]);
      assert.strictEqual(r.allowed, false, JSON.stringify(requested));
      assert.strictEqual(r.deniedRoot, root, `${JSON.stringify(requested)} must be denied by the state root`);
      assert.strictEqual(r.canonicalPath, undefined, "a denied request yields no path to open");
    }
    const ok = validateOutboundFile(workspace, "notes\\shareable.txt", [], [root]);
    assert.strictEqual(ok.allowed, true, JSON.stringify(ok));
    assert.strictEqual(ok.canonicalPath, path.join(fs.realpathSync(workspace), "notes", "shareable.txt"));
  });

  test("the deny comparison treats / and \\ as one separator on Windows, and only there", () => {
    assert.strictEqual(isPathWithinDenyRoot("C:/Users/Me/.omp/paired-devices.json", "C:\\Users\\me\\.omp", "win32"), true);
    assert.strictEqual(isPathWithinDenyRoot("C:\\Users\\me/.OMP\\audit.log", "c:/users/me/.omp", "win32"), true);
    assert.strictEqual(isPathWithinDenyRoot("C:/Users/me/.omp", "C:\\Users\\me\\.omp", "win32"), true);
    assert.strictEqual(isPathWithinDenyRoot("C:/Users/me/.omp-other/x", "C:\\Users\\me\\.omp", "win32"), false);
    // On POSIX a backslash is a filename character: this is one entry named `.omp\audit.log`,
    // which is exactly why the deny has to run on the resolved path rather than the request.
    assert.strictEqual(isPathWithinDenyRoot("/home/me/.omp\\audit.log", "/home/me/.omp", "linux"), false);
  });
});
