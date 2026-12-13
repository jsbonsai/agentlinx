import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, NO_PERMISSIONS, getOrCreateDeviceIdentity, removePairedDevice, savePairedDevice } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";

// S5a (ember-link): the terminal read verbs `status`, `peers`, `held` and `devices` ask the
// local hub (a headless `serve`, or any sibling-hosted hub on this machine) over the RPC path
// and print stable `--json` snapshots (`schema` + `schemaVersion` + `ts` + `connected` +
// `error`). Driven the way a person drives them: the real binary as a child under bare `node`,
// exactly as serve-headless.test.mjs drives `serve`. Refusals are driven the way S4 did —
// an in-process peer of the hub's own device vs. one that is not.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 50) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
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

function deviceRecord(identity, deviceName, permissions) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions,
    pairedAt: Date.now(),
  };
}

function readAudit(dir) {
  const file = path.join(dir, "audit.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** A child that runs to completion; resolves with its captured output. */
function runCli(ompDir, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, OMP_DIR: ompDir, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** `omp-link serve --json --port 0` as a child; `info` resolves on the listening line. */
function spawnServe(ompDir, args = []) {
  const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", "0", ...args], {
    env: { ...process.env, OMP_DIR: ompDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { state.stdout += c; });
  child.stderr.on("data", (c) => { state.stderr += c; });
  const info = new Promise((resolve, reject) => {
    const deadline = Date.now() + 20_000;
    const timer = setInterval(() => {
      for (const line of state.stdout.split("\n")) {
        if (!line.trim()) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed.event === "listening") {
          clearInterval(timer);
          resolve(parsed);
          return;
        }
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`serve never reported listening.\nstdout: ${state.stdout}\nstderr: ${state.stderr}`));
      }
    }, 50);
    child.on("close", () => clearInterval(timer));
  });
  info.catch(() => {});
  return { child, info };
}

function closeCode(child) {
  return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 0)));
}

/** Deep-scan a parsed JSON document for a key (e.g. `text` must never appear in `held`). */
function deepKeyCount(value, key) {
  if (Array.isArray(value)) return value.reduce((n, v) => n + deepKeyCount(v, key), 0);
  if (value && typeof value === "object") {
    let n = Object.prototype.hasOwnProperty.call(value, key) ? 1 : 0;
    for (const v of Object.values(value)) n += deepKeyCount(v, key);
    return n;
  }
  return 0;
}

const HOLD_BODY = `held-body-${Date.now()}`;

describe("REGRESSION S5A: terminal read verbs snapshot the local hub over the sibling RPC", () => {
  let root;
  let serveDir;
  let joinerDir;
  let muteDir;
  let joinerIdentity;
  let muteIdentity;
  let serving = null;
  let servingInfo = null;
  let joiner = null;
  let joinerOutcome = null;
  let mute = null;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "s5a-verbs-"));
    serveDir = path.join(root, "serve");
    joinerDir = path.join(root, "joiner");
    muteDir = path.join(root, "mute");
    fs.mkdirSync(serveDir, { recursive: true });
    fs.mkdirSync(joinerDir, { recursive: true });
    fs.mkdirSync(muteDir, { recursive: true });
    joinerIdentity = getOrCreateDeviceIdentity(joinerDir);
    muteIdentity = getOrCreateDeviceIdentity(muteDir);
    // The serving hub approves nothing (invariant 31), so devices are paired on disk, the way
    // an operator's earlier `/link accept` left them.
    savePairedDevice(deviceRecord(joinerIdentity, "joiner", FULL_PERMISSIONS), serveDir);
    savePairedDevice(deviceRecord(muteIdentity, "mute", NO_PERMISSIONS), serveDir);
    setCustomAuditLogPath(path.join(root, "test-audit.log"));
    revokeAllGrants("s5a setup");

    serving = spawnServe(serveDir, ["--room", "lab", "--name", "ember", "--hold-every", "3"]);
    servingInfo = await serving.info;

    // joiner: a full-permission peer of a DIFFERENT device, connected. It sends exactly three
    // messages to the hub; with `--hold-every 3` the third is held for the owner.
    joiner = new LinkNode({ port: 0, customOmpDir: joinerDir, terminalName: "joiner" });
    joinerOutcome = await joiner.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    const first = await joiner.sendMessageWithReceipt("ember", "m1");
    const second = await joiner.sendMessageWithReceipt("ember", "m2");
    const third = await joiner.sendMessageWithReceipt("ember", HOLD_BODY);
    assert.strictEqual(joinerOutcome.state, "authenticated");
    assert.deepStrictEqual(first, { delivered: true });
    assert.deepStrictEqual(second, { delivered: true });
    assert.strictEqual(third.delivered, false, JSON.stringify(third));
    assert.strictEqual(third.reason, "held for the owner", JSON.stringify(third));

    mute = new LinkNode({ port: 0, customOmpDir: muteDir, terminalName: "mute" });
    const muteOutcome = await mute.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(muteOutcome.state, "authenticated");
  });

  after(async () => {
    for (const node of [mute, joiner]) {
      try { await node?.stop(); } catch {}
    }
    if (serving) {
      try { serving.child.kill("SIGKILL"); } catch {}
      await closeCode(serving.child).catch(() => {});
    }
    revokeAllGrants("s5a teardown");
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("status --json reports hub role, room, peers count, threads and held count", async () => {
    const res = await runCli(serveDir, ["status", "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.schema, "omp-link.status");
    assert.strictEqual(doc.schemaVersion, 1);
    assert.strictEqual(doc.connected, true);
    assert.strictEqual(doc.error, null);
    assert.strictEqual(doc.hub.role, "hub");
    assert.strictEqual(doc.hub.roomId, servingInfo.roomId);
    assert.strictEqual(doc.hub.terminalName, "ember");
    assert.strictEqual(doc.hub.holdEvery, 3);
    assert.strictEqual(doc.hub.principalId, servingInfo.principalId);
    assert.strictEqual(doc.hub.fingerprint, servingInfo.fingerprint);
    // The room has the hub's own terminal plus `joiner` and `mute`; the asker and the hub are not peers.
    assert.strictEqual(doc.peersCount, 2);
    assert.strictEqual(doc.heldCount, 1);
    assert.strictEqual(doc.threads.length, 1);
    assert.strictEqual(doc.threads[0].count, 3);
    assert.strictEqual(doc.threads[0].sinceOwner, 3);
    assert.strictEqual(doc.threads[0].held, 1);
    assert.strictEqual(doc.threads[0].stopped, null);
    // WO-002: the hold is identifiable without reading anything else — id and size, never text.
    assert.strictEqual(doc.threads[0].heldMessages.length, 1);
    assert.ok(typeof doc.threads[0].heldMessages[0].id === "string" && doc.threads[0].heldMessages[0].id.length > 8);
    assert.strictEqual(doc.threads[0].heldMessages[0].chars, HOLD_BODY.length);
    assert.ok(doc.threads[0].heldMessages[0].expiresAt > Date.now());
    // The legacy fields S2a introduced are still there.
    assert.strictEqual(doc.serve.pid, serving.child.pid);
    assert.strictEqual(doc.serve.alive, true);
    assert.strictEqual(doc.serve.pidFile, path.join(serveDir, "serve.pid"));
    assert.strictEqual(doc.localHub.reachable, true);
    assert.strictEqual(doc.localHub.roomId, servingInfo.roomId);
  });

  test("peers --json filters verified local siblings but never a CLI-named outsider", async () => {
    // A paired device of a DIFFERENT key that names itself like a CLI poll must still be
    // listed: ephemerality is a verdict about the connection's verified principal, and no
    // peer may hide itself by its name.
    const imposterDir = fs.mkdtempSync(path.join(os.tmpdir(), "s5a-imposter-"));
    const imposterIdentity = getOrCreateDeviceIdentity(imposterDir);
    savePairedDevice(deviceRecord(imposterIdentity, "omp-link-cli-999", NO_PERMISSIONS), serveDir);
    const imposter = new LinkNode({ port: 0, customOmpDir: imposterDir, terminalName: "not-cli" });
    // A second sibling of the hub's own device whose terminal name is exactly what an
    // in-flight `omp-link` poll uses; it must never surface in another invocation's roster.
    const clipper = new LinkNode({ port: 0, customOmpDir: serveDir, terminalName: `omp-link-cli-${process.pid}` });
    // An agent on the hub's own computer: also a local sibling (same device key), but a peer.
    // Hiding it made `peers` and `status` show no agents on the computer that runs `up`, and
    // agents read the flag as "may disconnect".
    const localAgent = new LinkNode({ port: 0, customOmpDir: serveDir, terminalName: "claude-web" });
    try {
      const imposterOutcome = await imposter.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
      assert.strictEqual(imposterOutcome.state, "authenticated");
      const clipperOutcome = await clipper.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
      assert.strictEqual(clipperOutcome.state, "authenticated");
      const localOutcome = await localAgent.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
      assert.strictEqual(localOutcome.state, "authenticated");

      const res = await runCli(serveDir, ["peers", "--json"]);
      assert.strictEqual(res.code, 0, res.stderr);
      const doc = JSON.parse(res.stdout);
      assert.strictEqual(doc.schema, "omp-link.peers");
      assert.strictEqual(doc.connected, true);
      assert.strictEqual(doc.error, null);
      const names = doc.peers.map((t) => t.name);
      assert.ok(names.includes("omp-link-cli-999"), `a CLI-named outsider must stay listed: ${JSON.stringify(doc.peers)}`);
      assert.ok(!names.includes(`omp-link-cli-${process.pid}`), "the local-sibling poll must be filtered");
      assert.deepStrictEqual([...names].sort(), ["claude-web", "joiner", "mute", "omp-link-cli-999"]);
      const joinerPeer = doc.peers.find((t) => t.name === "joiner");
      assert.strictEqual(joinerPeer.principalId, joinerIdentity.principalId);
      // No listed descriptor carries the field at all: the hub sets it only for local
      // siblings, so other terminals' wire descriptors do not change.
      assert.ok(doc.peers.every((t) => !Object.prototype.hasOwnProperty.call(t, "ephemeral")), JSON.stringify(doc.peers));
      assert.ok(doc.peers.every((t) => t.isSelf !== true));
    } finally {
      try { await clipper.stop(); } catch {}
      try { await localAgent.stop(); } catch {}
      try { await imposter.stop(); } catch {}
      // Leave the paired store as the suite found it: later devices tests expect exactly two.
      removePairedDevice(imposterIdentity.principalId, serveDir);
      fs.rmSync(imposterDir, { recursive: true, force: true });
    }
  });

  test("held --json lists sender, recipient, chars, held-at and id — never the text", async () => {
    const res = await runCli(serveDir, ["held", "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.schema, "omp-link.held");
    assert.strictEqual(doc.connected, true);
    assert.strictEqual(doc.error, null);
    assert.strictEqual(doc.held.length, 1, JSON.stringify(doc.held));
    const held = doc.held[0];
    assert.strictEqual(held.from, "joiner");
    assert.strictEqual(held.to, "ember");
    assert.strictEqual(held.chars, HOLD_BODY.length);
    assert.strictEqual(typeof held.heldAt, "number");
    assert.ok(held.expiresAt > held.heldAt);
    assert.ok(typeof held.id === "string" && held.id.length > 0);
    assert.deepStrictEqual([...held.pair].sort(), ["ember", "joiner"]);
    // The body, and any `text` key at all, must never cross the CLI's stdout.
    assert.strictEqual(deepKeyCount(doc, "text"), 0);
    assert.ok(!res.stdout.includes(HOLD_BODY), "the held body reached the snapshot");
    assert.ok(!res.stdout.includes("m1"), "a delivered earlier body leaked into the held list");
  });

  test("devices --json lists paired devices and permissions; show and the write-verb refusal", async () => {
    const list = await runCli(serveDir, ["devices", "--json"]);
    assert.strictEqual(list.code, 0, list.stderr);
    const doc = JSON.parse(list.stdout);
    assert.strictEqual(doc.schema, "omp-link.devices");
    assert.strictEqual(doc.connected, true);
    assert.strictEqual(doc.error, null);
    assert.strictEqual(doc.devices.length, 2);
    const joinerRecord = doc.devices.find((d) => d.deviceName === "joiner");
    assert.ok(joinerRecord, JSON.stringify(doc.devices));
    assert.strictEqual(joinerRecord.principalId, joinerIdentity.principalId);
    assert.strictEqual(joinerRecord.permissions.execRequest, true);
    assert.strictEqual(joinerRecord.permissions.observe, true);
    const muteRecord = doc.devices.find((d) => d.deviceName === "mute");
    assert.strictEqual(muteRecord.permissions.observe, false, "NO_PERMISSIONS must be reported as-is");

    // `show` is read-only and resolves by name or fingerprint prefix, like the agent's devices.
    const show = await runCli(serveDir, ["devices", "show", "joiner", "--json"]);
    assert.strictEqual(show.code, 0, show.stderr);
    assert.strictEqual(JSON.parse(show.stdout).devices.length, 1);
    const prefix = joinerIdentity.fingerprint.replace(/:/g, "").slice(0, 8);
    const byPrefix = await runCli(serveDir, ["devices", "show", prefix, "--json"]);
    assert.strictEqual(byPrefix.code, 0, byPrefix.stderr);
    assert.strictEqual(JSON.parse(byPrefix.stdout).devices[0].deviceName, "joiner");
    const missing = await runCli(serveDir, ["devices", "show", "ghost-laptop", "--json"]);
    assert.strictEqual(missing.code, 2, missing.stderr);
    assert.match(JSON.parse(missing.stdout).error, /ghost-laptop.*not found/);

    // `allow` and `deny` are available from the terminal since 2026-12-04 (owner decision: a
    // room hosted by `agentlinx up` has no agent terminal to run `/link devices allow` in). They
    // go through the hub's owner gate. `workspace` and `remove` are still agent-only.
    const write = await runCli(serveDir, ["devices", "allow", "joiner", "metadata"]);
    assert.strictEqual(write.code, 0, write.stderr);
    assert.match(write.stdout, /"joiner" can now: .*inspectMetadata/);
    const stillRefused = await runCli(serveDir, ["devices", "workspace", "joiner", "default"]);
    assert.strictEqual(stillRefused.code, 4, stillRefused.stderr);
    assert.match(stillRefused.stderr, /is a write verb and is not available from the terminal/);
    assert.match(stillRefused.stderr, /\/link devices workspace/);
  });

  test("every verb's snapshot carries the stable envelope: schema, schemaVersion, ts, connected, ok, reason, error", async () => {
    // Re-run all four to pin the envelope independently of the content tests (EMBER reads it).
    const expected = ["status", "peers", "held", "devices"];
    for (const verb of expected) {
      const res = await runCli(serveDir, [verb, "--json"]);
      assert.strictEqual(res.code, 0, `${verb}: ${res.stderr}`);
      const doc = JSON.parse(res.stdout);
      assert.strictEqual(doc.schema, `omp-link.${verb}`, `${verb} schema mismatch`);
      assert.strictEqual(doc.schemaVersion, 1, `${verb} schemaVersion`);
      assert.strictEqual(typeof doc.ts, "number", `${verb} ts`);
      assert.ok(doc.ts > 0, `${verb} ts value`);
      assert.strictEqual(doc.connected, true, `${verb} connected`);
      assert.strictEqual(doc.ok, true, `${verb} ok`);
      assert.strictEqual(doc.reason, null, `${verb} reason must be null when a hub answered`);
      assert.ok(
        doc.error === null || typeof doc.error === "string",
        `${verb} error must be null or a string`,
      );
      for (const key of ["peers", "held", "devices"]) {
        if (Object.prototype.hasOwnProperty.call(doc, key)) {
          assert.ok(Array.isArray(doc[key]), `${verb}.${key} is not an array`);
        }
      }
    }
  });

  test("a non-sibling full-permission peer is refused and audited, exactly like S4's thread RPCs", async () => {
    // The joiner is paired with FULL_PERMISSIONS but is a different device: sibling-only actions
    // must be refused at the owner gate and the refusal must land in the hub's audit log.
    const status = await joiner.executeRemoteRpc("ember", "snapshot_status", {});
    assert.strictEqual(status.ok, false);
    assert.match(String(status.error), /hub's own device/);

    const held = await joiner.executeRemoteRpc("ember", "snapshot_held", {});
    assert.strictEqual(held.ok, false);
    assert.match(String(held.error), /hub's own device/);

    const denials = readAudit(serveDir).filter(
      (r) => r.type === "authorization_denied"
        && r.principalId === joinerIdentity.principalId
        && (r.action === "snapshot_status" || r.action === "snapshot_held"),
    );
    assert.strictEqual(denials.length, 2, `expected two audited refusals, got ${JSON.stringify(denials)}`);
    assert.deepStrictEqual([...new Set(denials.map((d) => d.action))].sort(), ["snapshot_held", "snapshot_status"]);
    for (const denial of denials) {
      assert.match(String(denial.reason), /hub's own device/);
    }
  });

  test("a NO_PERMISSIONS peer is refused at the capability gate and audited", async () => {
    const res = await mute.executeRemoteRpc("ember", "snapshot_held", {});
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /observe/);

    // A NO_PERMISSIONS frame is refused at the inbound gate (before the handler), so the audit
    // names the frame type `rpc_request` and the missing capability, exactly like S4's mute.
    const denied = readAudit(serveDir).filter(
      (r) => r.type === "authorization_denied"
        && r.principalId === muteIdentity.principalId
        && /\"observe\"/.test(String(r.reason)),
    );
    assert.ok(denied.length > 0, "the NO_PERMISSIONS refusal must be audited");
    assert.match(String(denied[0].reason), /explicitly denied/);
  });

  test("omp-link doctor --json is still green while the hub is serving", async () => {
    const res = await runCli(serveDir, ["doctor", "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    // doctor's own probe is the default port, so with `serve --port 0` it reports the pid file
    // and not the hub; what must stay green is the exit code and the serve fields.
    assert.strictEqual(doc.serve.pid, serving.child.pid);
    assert.strictEqual(doc.serve.alive, true);
    assert.strictEqual(doc.serve.pidFile, path.join(serveDir, "serve.pid"));
  });

  test("the human cards render the same data and never print the held body", async () => {
    const status = await runCli(serveDir, ["status"]);
    assert.strictEqual(status.code, 0, status.stderr);
    assert.match(status.stdout, /Live\s+: role hub/);
    assert.match(status.stdout, /2 peer\(s\), 1 held/);
    assert.ok(!status.stdout.includes(HOLD_BODY));

    const peers = await runCli(serveDir, ["peers"]);
    assert.strictEqual(peers.code, 0, peers.stderr);
    assert.match(peers.stdout, /Connected terminals \(2\)/);
    assert.match(peers.stdout, /joiner/);
    assert.match(peers.stdout, /mute/);

    const held = await runCli(serveDir, ["held"]);
    assert.strictEqual(held.code, 0, held.stderr);
    assert.match(held.stdout, /joiner → ember, \d+ chars, held at/);
    assert.ok(!held.stdout.includes(HOLD_BODY));

    const devices = await runCli(serveDir, ["devices"]);
    assert.strictEqual(devices.code, 0, devices.stderr);
    assert.match(devices.stdout, /Paired devices \(2\):/);
    assert.match(devices.stdout, /joiner/);
    assert.match(devices.stdout, /execRequest/);
  });
});

describe("REGRESSION S5A: with no local hub the snapshots say so: exit 3, reason no-hub", () => {
  let dir;

  before(() => {
    dir = mkTmp("s5a-nohub-");
    fs.mkdirSync(dir, { recursive: true });
  });

  after(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test("status, peers, held, pairing and devices --json print {connected:false, ok:false, reason:no-hub} and exit 3", async () => {
    for (const verb of ["status", "peers", "held", "pairing", "devices"]) {
      const res = await runCli(dir, [verb, "--json"]);
      assert.strictEqual(res.code, 3, `${verb}: ${res.stderr}`);
      const doc = JSON.parse(res.stdout);
      assert.strictEqual(doc.schema, `omp-link.${verb}`, `${verb} schema`);
      assert.strictEqual(doc.schemaVersion, 1, `${verb} schemaVersion`);
      assert.strictEqual(doc.connected, false, `${verb} connected`);
      assert.strictEqual(doc.ok, false, `${verb} ok`);
      assert.strictEqual(doc.reason, "no-hub", `${verb} reason`);
      assert.ok(typeof doc.error === "string" && doc.error.length > 0, `${verb} error must name the miss`);
      assert.match(doc.error, /no local hub answered/);
    }
  });

  test("the status card still renders with nothing listening, but exits 3; doctor stays 0", async () => {
    const status = await runCli(dir, ["status"]);
    assert.strictEqual(status.code, 3, status.stderr);
    assert.match(status.stdout, /Local hub : none/);
    const doctor = await runCli(dir, ["doctor", "--json"]);
    assert.strictEqual(doctor.code, 0, doctor.stderr);
    assert.strictEqual(JSON.parse(doctor.stdout).localHub.reachable, false);
  });
});

// The extension under a fake host, the same build human-flows.test.mjs uses. `index.ts` keeps
// every command inside one closure and the double-load guard means exactly one harness per
// process, so this file is its own process and this describe is the only one that loads it.
async function makeExtensionHarness() {
  const notices = [];
  const commands = new Map();
  const pi = {
    registerFlag() {},
    getFlag() {
      return undefined;
    },
    registerTool() {},
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    registerMessageRenderer() {},
    sendMessage() {},
    on() {},
  };
  const ctx = {
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      setStatus() {},
      confirm: async () => false,
      select: async () => null,
    },
  };
  const { default: extension } = await import("../../index.js");
  extension(pi);
  return {
    async run(args) {
      notices.length = 0;
      await commands.get("link").handler(args, ctx);
      return notices[notices.length - 1] || { text: "", level: "none" };
    },
  };
}

describe("REGRESSION S5A: /link held in the agent lists what the sibling hub holds", () => {
  let root;
  let dir;
  let joinerDir;
  let joinerIdentity;
  let serve = null;
  let serveInfo = null;
  let joiner = null;
  let h = null;
  let previousOmpDir;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "s5a-agentheld-"));
    dir = path.join(root, "state");
    joinerDir = path.join(root, "joiner");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(joinerDir, { recursive: true });
    joinerIdentity = getOrCreateDeviceIdentity(joinerDir);
    savePairedDevice(deviceRecord(joinerIdentity, "joiner", FULL_PERMISSIONS), dir);
    setCustomAuditLogPath(path.join(root, "audit.log"));

    serve = spawnServe(dir, ["--room", "lab", "--name", "ember", "--hold-every", "3"]);
    serveInfo = await serve.info;
    joiner = new LinkNode({ port: 0, customOmpDir: joinerDir, terminalName: "joiner" });
    const outcome = await joiner.connectToHub(`wss://127.0.0.1:${serveInfo.port}`, serveInfo.fingerprint);
    assert.strictEqual(outcome.state, "authenticated");
    // Non-hex body: a uuid's hex could otherwise accidentally contain the body string.
    const AGENT_HOLD_BODY = "message-three";
    for (const body of ["a1", "a2", AGENT_HOLD_BODY]) {
      await joiner.sendMessageWithReceipt("ember", body);
    }

    // The extension has no customOmpDir seam: set OMP_DIR before the factory runs.
    previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = dir;
    h = await makeExtensionHarness();
  });

  after(async () => {
    try { await h.run(["off"]); } catch {}
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    try { await joiner?.stop(); } catch {}
    if (serve) {
      try { serve.child.kill("SIGKILL"); } catch {}
      await closeCode(serve.child).catch(() => {});
    }
    setCustomAuditLogPath(null);
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("/link held over the sibling RPC shows id, sender, recipient, chars — never the text", async () => {
    const joined = await h.run(["on"]);
    assert.match(joined.text, /hosted by another terminal on this machine/, joined.text);

    const notice = await h.run(["held"]);
    assert.match(notice.text, /Held for the owner \(1\)/, notice.text);
    assert.match(notice.text, /joiner → ember, 13 chars, held at/);
    assert.match(notice.text, /held at \d{4}-\d{2}-\d{2}/);
    assert.ok(!notice.text.includes("message-three"), "the held body reached the agent notice");
  });
});