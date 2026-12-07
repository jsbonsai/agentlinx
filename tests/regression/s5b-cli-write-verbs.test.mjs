import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, NO_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";

// S5b (ember-link): the write verbs `release`, `deny`, `resume`, `invite`, `accept`,
// `revoke`, `send` and `join` become surface "both" and are driven from a terminal against
// the local headless hub over the sibling RPC, exactly like S4's `thread_*` and S5a's
// snapshots: any caller that is not a terminal of the hub's own device is refused and
// audited. A second identity joins by invite and gets message-only rights. The SAS words
// never leave the local terminal (they appear in no --json output), and `omp-link doctor`
// stays green. Driven the way a person drives them: the real binary as a child under bare
// `node`, the pairings and holds driven exactly the way S4/S5a did.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const HOLD_ONE = `held-body-one-${Date.now()}`;
const HOLD_TWO = `held-body-two-${Date.now()}`;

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
    // A serve that exits before listening (a refused flag, a taken port) must fail the test, not
    // leave it waiting forever: rejecting after a resolve is a no-op.
    child.on("close", (code) => {
      clearInterval(timer);
      reject(new Error(`serve exited (${code}) before listening.\nstdout: ${state.stdout}\nstderr: ${state.stderr}`));
    });
  });
  info.catch(() => {});
  return { child, info, state };
}

function closeCode(child) {
  // A child that has already closed would never emit "close" again.
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 0);
  return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 0)));
}

/** The latest `pairing_request` event the serve child emitted, if any. */
function latestPairingId(state) {
  let id = null;
  for (const line of state.stdout.split("\n")) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed.event === "pairing_request" && Number.isInteger(parsed.id)) id = parsed.id;
  }
  return id;
}

/** Wait until the serve child published a pairing request NEWER than `beforeId`. */
async function waitForNewPairingId(state, beforeId) {
  return pollUntil(() => {
    const id = latestPairingId(state);
    return id !== null && id !== beforeId ? id : false;
  });
}

describe("REGRESSION S5B: write verbs on the local hub (release/deny/resume/invite/accept/revoke/send/join)", () => {
  let root;
  let serveDir;
  let joinerDir;
  let bobDir;
  let muteDir;
  let inviteDir;
  let joinerIdentity;
  let bobIdentity;
  let muteIdentity;
  let inviteePrincipal = null;
  let serving = null;
  let servingInfo = null;
  let joiner = null;
  let bob = null;
  let bobInbox = [];
  let mute = null;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "s5b-verbs-"));
    serveDir = path.join(root, "serve");
    joinerDir = path.join(root, "joiner");
    bobDir = path.join(root, "bob");
    muteDir = path.join(root, "mute");
    inviteDir = path.join(root, "invitee");
    for (const dir of [serveDir, joinerDir, bobDir, muteDir, inviteDir]) fs.mkdirSync(dir, { recursive: true });

    joinerIdentity = getOrCreateDeviceIdentity(joinerDir);
    bobIdentity = getOrCreateDeviceIdentity(bobDir);
    muteIdentity = getOrCreateDeviceIdentity(muteDir);
    // The serving hub approves nothing (invariant 31), so devices are paired on disk, the way
    // an operator's earlier `/link accept` left them.
    savePairedDevice(deviceRecord(joinerIdentity, "joiner", FULL_PERMISSIONS), serveDir);
    savePairedDevice(deviceRecord(bobIdentity, "bob", FULL_PERMISSIONS), serveDir);
    savePairedDevice(deviceRecord(muteIdentity, "mute", NO_PERMISSIONS), serveDir);
    setCustomAuditLogPath(path.join(root, "test-audit.log"));
    revokeAllGrants("s5b setup");

    serving = spawnServe(serveDir, ["--room", "lab", "--name", "ember", "--hold-every", "3"]);
    servingInfo = await serving.info;

    // A message recipient that is a real connected terminal, so held-message releases and the
    // owner send are observable there.
    joiner = new LinkNode({ port: 0, customOmpDir: joinerDir, terminalName: "joiner" });
    const joinerOutcome = await joiner.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(joinerOutcome.state, "authenticated");
    bob = new LinkNode({ port: 0, customOmpDir: bobDir, terminalName: "bob" });
    const bobOutcome = await bob.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(bobOutcome.state, "authenticated");
    bob.onMessage = (m) => bobInbox.push(m);

    mute = new LinkNode({ port: 0, customOmpDir: muteDir, terminalName: "mute" });
    const muteOutcome = await mute.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(muteOutcome.state, "authenticated");
    assert.ok(
      await pollUntil(() => joiner.getConnectedTerminalsList().some((t) => t.name === "bob")),
      "setup: joiner never saw bob in the roster",
    );
  });

  after(async () => {
    for (const node of [mute, bob, joiner]) {
      try { await node?.stop(); } catch {}
    }
    if (serving) {
      try { serving.child.kill("SIGKILL"); } catch {}
      await closeCode(serving.child).catch(() => {});
    }
    revokeAllGrants("s5b teardown");
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("invite --json prints the write envelope plus {code, expiresAt} with expires_at as alias", async () => {
    const res = await runCli(serveDir, ["invite", "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.deepStrictEqual(
      Object.keys(doc).sort(),
      ["code", "connected", "endpoint", "error", "expiresAt", "expires_at", "fingerprint", "joinCommand", "ok", "principalId", "room", "schema", "schemaVersion", "ts"],
      JSON.stringify(doc),
    );
    assert.strictEqual(doc.schema, "omp-link.write");
    assert.strictEqual(doc.schemaVersion, 1);
    assert.strictEqual(doc.connected, true);
    assert.strictEqual(doc.ok, true);
    assert.strictEqual(doc.error, null);
    assert.match(doc.code, /^[0-9a-f]{64}$/);
    const now = Date.now();
    assert.strictEqual(doc.expiresAt, doc.expires_at, "expires_at is the deprecated alias");
    assert.ok(doc.expiresAt > now + 4 * 60_000, "the invite must be valid for ~5 minutes");
    assert.ok(doc.expiresAt <= now + 6 * 60_000, "the invite must not outlive ~5 minutes");
    // The human card prints the paste line in the CLI's own verb.
    const human = await runCli(serveDir, ["invite"]);
    assert.strictEqual(human.code, 0, human.stderr);
    assert.match(human.stdout, /expires in 5 minutes/);
    // Its first paste line works on a machine with nothing installed: AgentLinx's own CLI, the
    // secret in the environment, a fresh room directory, and --connect to register and wire. It
    // named `omp-link join … ~/.omp-link/joined/…` until a launch-eve review on a fresh machine.
    assert.match(human.stdout, /AGENTLINX_INVITE_CODE=[0-9a-f]{64} (npx -y )?agentlinx join \S+ - [0-9A-F:]+ --omp-dir ~\/\.agentlinx\/rooms\/lab --room lab --connect/);
    assert.doesNotMatch(human.stdout, /omp-link/, "the invite card must not name the old CLI");
    assert.match(doc.joinCommand, /^AGENTLINX_INVITE_CODE=\S+ (npx -y )?agentlinx join /);
    // The code IS the credential; the audit log must never see it.
    assert.ok(
      readAudit(serveDir).every((r) => !JSON.stringify(r).includes(doc.code)),
      "the invite secret reached the audit log",
    );
  });

  test("join with no --omp-dir and no --room pairs into ~/.agentlinx/rooms/hub-<id> instead of exiting 2", async () => {
    const invite = JSON.parse((await runCli(serveDir, ["invite", "--json"])).stdout);
    const home = path.join(root, "join-home");
    fs.mkdirSync(home, { recursive: true });
    const res = await runCli(
      serveDir,
      ["join", `127.0.0.1:${servingInfo.port}`, "-", servingInfo.fingerprint, "--json"],
      { HOME: home, AGENTLINX_INVITE_CODE: invite.code },
    );
    assert.strictEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const expected = path.join(home, ".agentlinx", "rooms", `hub-${servingInfo.fingerprint.replace(/:/g, "").slice(0, 12).toLowerCase()}`);
    assert.strictEqual(doc.ompDir, expected);
    assert.ok(fs.existsSync(path.join(expected, "identity", "device-cert.pem")), "a fresh identity must exist in the default directory");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(expected, "link.json"), "utf8")).currentRoomId, servingInfo.roomId);
  });

  test("serve --bind listens on the named address", async () => {
    const dir = path.join(root, "serve-bind");
    fs.mkdirSync(dir, { recursive: true });
    const bound = spawnServe(dir, ["--network", "lan", "--bind", "127.0.0.1"]);
    try {
      const info = await bound.info;
      assert.strictEqual(info.bindHost, "127.0.0.1", JSON.stringify(info));
      assert.strictEqual(info.modeSource, "option", JSON.stringify(info));
    } finally {
      bound.child.kill("SIGTERM");
      await closeCode(bound.child).catch(() => {});
    }
  });

  test("join --omp-dir pairs a FRESH identity by invite, writes its link.json and exits 0", async () => {
    const invite = await runCli(serveDir, ["invite", "--json"]);
    const code = JSON.parse(invite.stdout).code;
    const fp = servingInfo.fingerprint;

    const res = await runCli(serveDir, ["join", `127.0.0.1:${servingInfo.port}`, code, fp, "--omp-dir", inviteDir, "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.ok, true);
    assert.strictEqual(doc.roomId, servingInfo.roomId);
    assert.strictEqual(doc.ompDir, inviteDir);

    // link.json in the fresh dir records the room, exactly like serve does.
    const config = JSON.parse(fs.readFileSync(path.join(inviteDir, "link.json"), "utf8"));
    assert.strictEqual(config.currentRoomId, servingInfo.roomId);
    assert.strictEqual(config.configVersion, 1);
    assert.strictEqual(config.rooms.length, 1);
    assert.strictEqual(config.rooms[0].roomId, servingInfo.roomId);
    assert.strictEqual(config.rooms[0].hubFingerprint, fp);
    assert.strictEqual(config.rooms[0].hubPrincipalId, servingInfo.principalId);
    assert.ok(fs.existsSync(path.join(inviteDir, "identity", "device-cert.pem")), "a fresh identity must exist in DIR");

    // The same identity, now paired by the invite, connects with message-only rights.
    const fresh = new LinkNode({ port: 0, customOmpDir: inviteDir, terminalName: "invitee-live" });
    try {
      const outcome = await fresh.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, fp);
      assert.strictEqual(outcome.state, "authenticated");
      inviteePrincipal = fresh.identity.principalId;

      // The paired record: message true, everything else false — no observe, no exec.
      const devices = await runCli(serveDir, ["devices", "--json"]);
      const mine = JSON.parse(devices.stdout).devices.find((d) => d.principalId === fresh.identity.principalId);
      assert.ok(mine, "the invitee must appear in the paired store");
      assert.strictEqual(mine.permissions.message, true);
      assert.strictEqual(mine.permissions.observe, false);
      assert.strictEqual(mine.permissions.execRequest, false);
      assert.strictEqual(mine.permissions.fileInbox, false);

      // Message-only rights WORK: a message to a real terminal is delivered.
      const sent = await fresh.sendMessageWithReceipt("joiner", "hi-from-invitee");
      assert.deepStrictEqual(sent, { delivered: true }, JSON.stringify(sent));

      // …and everything else is refused at the capability gate, audited on the hub.
      const held = await fresh.executeRemoteRpc("ember", "snapshot_held", {});
      assert.strictEqual(held.ok, false);
      assert.match(String(held.error), /observe/);
      const release = await fresh.executeRemoteRpc("ember", "thread_release", { id: "x" });
      assert.strictEqual(release.ok, false);
      assert.match(String(release.error), /execRequest/);
      const inviteRpc = await fresh.executeRemoteRpc("ember", "invite_create", {});
      assert.strictEqual(inviteRpc.ok, false);
      assert.match(String(inviteRpc.error), /execRequest/);
      // message passes the cap gate, so the OWNER gate must refuse and audit it.
      const sendRpc = await fresh.executeRemoteRpc("ember", "message_send", { to: "joiner", text: "x" });
      assert.strictEqual(sendRpc.ok, false);
      assert.match(String(sendRpc.error), /hub's own device/);

      const denials = readAudit(serveDir).filter(
        (r) => r.type === "authorization_denied" && r.principalId === fresh.identity.principalId,
      );
      // The capability-gate refusals audit the frame type `rpc_request` with the missing
      // capability; only message_send clears the gate and is refused at the owner gate, which
      // names the action.
      assert.ok(
        denials.some((d) => /\"observe\"/.test(String(d.reason))),
        "snapshot_held must be refused at the capability gate and audited",
      );
      assert.ok(
        denials.some((d) => /\"execRequest\"/.test(String(d.reason))),
        "thread_release and invite_create must be refused at the capability gate and audited",
      );
      const sendDenial = denials.find((d) => d.action === "message_send");
      assert.ok(sendDenial, "the message_send owner-gate refusal must be audited with its action");
      assert.match(String(sendDenial.reason), /hub's own device/);
    } finally {
      try { await fresh.stop(); } catch {}
    }
  });

  test("accept <id> <code> approves a pending pairing with its four SAS words; the SAS never prints", async () => {
    const pairDir = mkTmp("s5b-pairer-");
    const pairer = new LinkNode({ port: 0, customOmpDir: pairDir, terminalName: "pairer" });
    try {
      const outcome = await pairer.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
      assert.strictEqual(outcome.state, "pairing-required");
      const reqId = await waitForNewPairingId(serving.state, latestPairingId(serving.state));
      assert.ok(reqId !== false, "the hub must publish the pairing request");

      const res = await runCli(serveDir, ["accept", String(reqId), outcome.sasCode, "--json"]);
      assert.strictEqual(res.code, 0, res.stderr);
      const doc = JSON.parse(res.stdout);
      assert.strictEqual(doc.ok, true);
      assert.strictEqual(doc.error, null);
      assert.strictEqual(doc.id, reqId);
      assert.strictEqual(doc.deviceName, "pairer");
      assert.strictEqual(doc.principalId, pairer.identity.principalId);
      // DEFAULT_PERMISSIONS, like the agent's plain accept.
      assert.strictEqual(doc.permissions.observe, true);
      assert.strictEqual(doc.permissions.message, true);
      // The SAS words never reach --json or stderr.
      const words = outcome.sasCode.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      for (const word of words) {
        assert.ok(!res.stdout.toLowerCase().includes(word), `the SAS word "${word}" leaked into --json`);
        assert.ok(!res.stderr.toLowerCase().includes(word), `the SAS word "${word}" leaked into stderr`);
      }

      assert.ok(await pollUntil(() => pairer.isAuthenticated === true), "the pairer must reach authenticated");
      const approved = readAudit(serveDir).filter((r) => r.type === "pairing_approved" && r.principalId === pairer.identity.principalId);
      assert.strictEqual(approved.length, 1, "pairing_approved must be audited once");
      assert.strictEqual(approved[0].deviceName, "pairer");
    } finally {
      try { await pairer.stop(); } catch {}
    }
  });

  test("deny <numeric-id> rejects a pending pairing, closes the peer and audits pairing_denied", async () => {
    const pairDir = mkTmp("s5b-denier-");
    const denier = new LinkNode({ port: 0, customOmpDir: pairDir, terminalName: "denier" });
    try {
      const outcome = await denier.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
      assert.strictEqual(outcome.state, "pairing-required");
      const reqId = await waitForNewPairingId(serving.state, latestPairingId(serving.state));
      assert.ok(reqId !== false, "the hub must publish the pairing request");

      const res = await runCli(serveDir, ["deny", String(reqId), "--json"]);
      assert.strictEqual(res.code, 0, res.stderr);
      const doc = JSON.parse(res.stdout);
      assert.strictEqual(doc.ok, true);
      assert.strictEqual(doc.kind, "pairing");
      assert.strictEqual(doc.id, String(reqId));

      assert.ok(
        await pollUntil(() => !denier.isAuthenticated && denier.role === "disconnected"),
        "the denied device must be disconnected",
      );
      const denied = readAudit(serveDir).filter((r) => r.type === "pairing_denied" && r.principalId === denier.identity.principalId);
      assert.strictEqual(denied.length, 1, "pairing_denied must be audited once");
    } finally {
      try { await denier.stop(); } catch {}
    }
  });

  test("release <held-id> delivers the held message, once, under a fresh id", async () => {
    // First three of the joiner→bob pair: the third is held for the owner (holdEvery 3).
    const one = await joiner.sendMessageWithReceipt("bob", "m1");
    const two = await joiner.sendMessageWithReceipt("bob", "m2");
    assert.deepStrictEqual(one, { delivered: true }, JSON.stringify(one));
    assert.deepStrictEqual(two, { delivered: true }, JSON.stringify(two));
    const three = await joiner.sendMessageWithReceipt("bob", HOLD_ONE);
    assert.strictEqual(three.delivered, false, JSON.stringify(three));
    assert.strictEqual(three.reason, "held for the owner", JSON.stringify(three));

    const held = await runCli(serveDir, ["held", "--json"]);
    const heldDoc = JSON.parse(held.stdout);
    assert.strictEqual(heldDoc.held.length, 1, JSON.stringify(heldDoc.held));
    const heldId = heldDoc.held[0].id;
    assert.strictEqual(heldDoc.held[0].from, "joiner");
    assert.strictEqual(heldDoc.held[0].to, "bob");

    const res = await runCli(serveDir, ["release", heldId, "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.schema, "omp-link.write");
    assert.strictEqual(doc.schemaVersion, 1);
    assert.strictEqual(doc.ok, true);
    assert.strictEqual(doc.error, null);
    assert.strictEqual(doc.id, heldId);

    assert.ok(await pollUntil(() => bobInbox.some((m) => m.text === HOLD_ONE)), "bob never saw the released message");
    const seen = bobInbox.filter((m) => m.text === HOLD_ONE);
    assert.strictEqual(seen.length, 1, "the release must deliver exactly once");
    assert.notStrictEqual(seen[0].id, heldId, "a released message must carry a fresh id");
    assert.strictEqual(seen[0].from, "joiner");

    const released = readAudit(serveDir).filter((r) => r.type === "message_released" && r.heldId === heldId);
    assert.strictEqual(released.length, 1, "message_released must be audited once");
    // A release is not an owner word: sinceOwner stays at the held count.
    const status = await runCli(serveDir, ["status", "--json"]);
    const thread = JSON.parse(status.stdout).threads.find((t) => t.pair.join("↔") === "bob↔joiner");
    assert.ok(thread, "the joiner↔bob pair must exist");
    assert.strictEqual(thread.sinceOwner, 3);
    assert.strictEqual(thread.held, 0);

    const unknown = await runCli(serveDir, ["release", randomUUID(), "--json"]);
    // A write that cannot happen: refused (exit 4), JSON error.
    assert.strictEqual(unknown.code, 4, unknown.stderr);
    assert.strictEqual(JSON.parse(unknown.stdout).ok, false);
  });

  test("deny <held-id> stops the pair; resume <pairA> <pairB> un-stops it", async () => {
    // m4, m5 deliver; m6 (count 6, %3==0) is held again.
    const four = await joiner.sendMessageWithReceipt("bob", "m4");
    assert.deepStrictEqual(four, { delivered: true }, JSON.stringify(four));
    const five = await joiner.sendMessageWithReceipt("bob", "m5");
    assert.deepStrictEqual(five, { delivered: true }, JSON.stringify(five));
    const six = await joiner.sendMessageWithReceipt("bob", HOLD_TWO);
    assert.strictEqual(six.delivered, false, JSON.stringify(six));
    assert.strictEqual(six.reason, "held for the owner", JSON.stringify(six));

    const held = await runCli(serveDir, ["held", "--json"]);
    const heldId = JSON.parse(held.stdout).held[0].id;

    const deny = await runCli(serveDir, ["deny", heldId, "--json"]);
    assert.strictEqual(deny.code, 0, deny.stderr);
    const denyDoc = JSON.parse(deny.stdout);
    assert.strictEqual(denyDoc.ok, true);
    assert.strictEqual(denyDoc.kind, "thread");
    assert.strictEqual(denyDoc.id, heldId);

    const deniedAudit = readAudit(serveDir).filter((r) => r.type === "message_denied" && r.messageId === heldId);
    assert.strictEqual(deniedAudit.length, 1, "message_denied must be audited once");
    assert.ok(readAudit(serveDir).some((r) => r.type === "thread_stopped"), "thread_stopped must be audited");

    // The pair refuses further messages until the owner resumes.
    const seven = await joiner.sendMessageWithReceipt("bob", "m7");
    assert.strictEqual(seven.delivered, false, JSON.stringify(seven));
    assert.strictEqual(seven.reason, "not delivered: the owner stopped this thread", JSON.stringify(seven));

    const resume = await runCli(serveDir, ["resume", "joiner", "bob", "--json"]);
    assert.strictEqual(resume.code, 0, resume.stderr);
    assert.strictEqual(JSON.parse(resume.stdout).ok, true);

    const eight = await joiner.sendMessageWithReceipt("bob", "m8");
    assert.deepStrictEqual(eight, { delivered: true }, JSON.stringify(eight));
    assert.ok(await pollUntil(() => bobInbox.some((m) => m.text === "m8")), "bob never saw m8 after the resume");

    // resume of an unknown pair is refused (exit 4), not silent.
    const bogus = await runCli(serveDir, ["resume", "nobody", "nowhere", "--json"]);
    assert.strictEqual(bogus.code, 4, bogus.stderr);
    assert.strictEqual(JSON.parse(bogus.stdout).ok, false);
  });

  test("send <to> <text> speaks as the owner and resets sinceOwner", async () => {
    const res = await runCli(serveDir, ["send", "bob", "owner-gram", "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.ok, true);
    assert.strictEqual(doc.delivered, true);
    assert.strictEqual(doc.to, "bob");

    // The receiving side sees an ordinary frame FROM THE HUB's identity.
    assert.ok(await pollUntil(() => bobInbox.some((m) => m.text === "owner-gram")), "bob never saw the owner-gram");
    const ownerFrame = bobInbox.filter((m) => m.text === "owner-gram")[0];
    assert.strictEqual(ownerFrame.from, "ember");
    assert.strictEqual(ownerFrame.originPrincipalId, servingInfo.principalId);

    // The send is the owner's word: the (bob,ember) pair resets to 0.
    const status = await runCli(serveDir, ["status", "--json"]);
    const after = JSON.parse(status.stdout).threads.find((t) => t.pair.join("↔") === "bob↔ember");
    assert.ok(after, "the owner-send must create the pair");
    assert.strictEqual(after.sinceOwner, 0, "the owner send must reset sinceOwner");

    // Three further messages from bob land one-two-three with the third held.
    const b1 = await bob.sendMessageWithReceipt("ember", "b1");
    const b2 = await bob.sendMessageWithReceipt("ember", "b2");
    const b3 = await bob.sendMessageWithReceipt("ember", "b3");
    assert.deepStrictEqual(b1, { delivered: true }, JSON.stringify(b1));
    assert.deepStrictEqual(b2, { delivered: true }, JSON.stringify(b2));
    assert.strictEqual(b3.delivered, false, JSON.stringify(b3));
    assert.strictEqual(b3.reason, "held for the owner", JSON.stringify(b3));

    // The owner send to an unknown terminal is refused, not silently swallowed.
    const missing = await runCli(serveDir, ["send", "ghost", "hi", "--json"]);
    assert.strictEqual(missing.code, 4, missing.stderr);
    assert.strictEqual(JSON.parse(missing.stdout).ok, false);
  });

  test("a non-sibling full-permission peer is refused and audited for every S5b action", async () => {
    const actions = [
      ["invite_create", {}],
      ["pairing_accept", { id: 1, code: "A-B-C-D" }],
      ["pairing_deny", { id: 1 }],
      ["device_revoke", { principal: "x" }],
      ["message_send", { to: "bob", text: "x" }],
      ["thread_deny", { id: "nope" }],
    ];
    for (const [action, params] of actions) {
      const res = await joiner.executeRemoteRpc("ember", action, params);
      assert.strictEqual(res.ok, false, `${action} must be refused for a non-sibling`);
      assert.match(String(res.error), /hub's own device/, `${action} refusal must name the owner gate`);
    }
    const denials = readAudit(serveDir).filter(
      (r) => r.type === "authorization_denied" && r.principalId === joinerIdentity.principalId,
    );
    for (const [action] of actions) {
      assert.ok(
        denials.some((d) => d.action === action),
        `the hub must audit the ${action} refusal`,
      );
    }
  });

  test("a NO_PERMISSIONS caller is refused at the capability gate and audited", async () => {
    const inviteRpc = await mute.executeRemoteRpc("ember", "invite_create", {});
    assert.strictEqual(inviteRpc.ok, false);
    assert.match(String(inviteRpc.error), /execRequest/);
    const sendRpc = await mute.executeRemoteRpc("ember", "message_send", { to: "bob", text: "x" });
    assert.strictEqual(sendRpc.ok, false);
    assert.match(String(sendRpc.error), /message/);

    const denied = readAudit(serveDir).filter(
      (r) => r.type === "authorization_denied" && r.principalId === muteIdentity.principalId,
    );
    // The cap gate refuses before the handler, so the audit names the frame type `rpc_request`
    // and the missing capability, exactly like S4's mute (no per-action owner audit exists).
    assert.ok(
      denied.some((d) => /\"execRequest\"/.test(String(d.reason))),
      "the NO_PERMISSIONS invite_create refusal must be audited against execRequest",
    );
    assert.ok(
      denied.some((d) => /\"message\"/.test(String(d.reason))),
      "the NO_PERMISSIONS message_send refusal must be audited",
    );
  });

  test("revoke <principal> removes the paired device and audits device_revoked", async () => {
    assert.ok(inviteePrincipal, "the invitee must have joined first");
    const revoke = await runCli(serveDir, ["revoke", inviteePrincipal, "--json"]);
    assert.strictEqual(revoke.code, 0, revoke.stderr);
    const doc = JSON.parse(revoke.stdout);
    assert.strictEqual(doc.ok, true);
    assert.strictEqual(doc.revoked, true);
    assert.strictEqual(doc.principal, inviteePrincipal);

    const revokedAudit = readAudit(serveDir).filter((r) => r.type === "device_revoked");
    assert.strictEqual(revokedAudit.length, 1, "device_revoked must be audited once");
    assert.strictEqual(revokedAudit[0].target, inviteePrincipal);

    const devices = await runCli(serveDir, ["devices", "--json"]);
    assert.ok(
      !JSON.parse(devices.stdout).devices.some((d) => d.principalId === inviteePrincipal),
      "the revoked device must vanish from the paired store",
    );
    // Revoking an already-unpaired device is refused (exit 4).
    const again = await runCli(serveDir, ["revoke", inviteePrincipal, "--json"]);
    assert.strictEqual(again.code, 4, again.stderr);
  });

  test("omp-link doctor stays green while the hub serves", async () => {
    const res = await runCli(serveDir, ["doctor", "--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.serve.pid, serving.child.pid);
    assert.strictEqual(doc.serve.alive, true);
  });

  test("the human cards render the same decisions", async () => {
    const invite = await runCli(serveDir, ["invite"]);
    assert.strictEqual(invite.code, 0, invite.stderr);
    assert.match(invite.stdout, /Single use/);
    const release = await runCli(serveDir, ["release", "00000000-0000-0000-0000-000000000000"]);
    assert.strictEqual(release.code, 4, release.stderr);
    assert.match(release.stderr, /no held message/);
    const send = await runCli(serveDir, ["send", "bob", "human-gram"]);
    assert.strictEqual(send.code, 0, send.stderr);
    assert.match(send.stdout, /Sent to bob as the owner/);
    assert.ok(await pollUntil(() => bobInbox.some((m) => m.text === "human-gram")));
  });
});

describe("REGRESSION S5B: with no local hub the write verbs fail loudly (exit 3) instead of reporting", () => {
  let dir;

  before(() => {
    dir = mkTmp("s5b-nohub-");
    fs.mkdirSync(dir, { recursive: true });
  });

  after(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test("release, deny, resume, invite, accept, revoke and send print {connected:false, ok:false} and exit 3, with the write schema", async () => {
    const cases = [
      ["release", ["some-id"]],
      ["deny", ["some-id"]],
      ["resume", ["a", "b"]],
      ["invite", []],
      ["accept", ["1", "A-B-C-D"]],
      ["revoke", ["ghost"]],
      ["send", ["bob", "hi"]],
    ];
    for (const [verb, args] of cases) {
      const res = await runCli(dir, [verb, ...args, "--json"]);
      assert.strictEqual(res.code, 3, `${verb}: ${res.stderr}`);
      const doc = JSON.parse(res.stdout);
      assert.strictEqual(doc.schema, "omp-link.write", `${verb} schema`);
      assert.strictEqual(doc.schemaVersion, 1, `${verb} schemaVersion`);
      assert.strictEqual(doc.connected, false);
      assert.strictEqual(doc.ok, false);
      assert.match(doc.error, /no local hub answered/);
    }
  });

  test("join without a reachable hub exits non-zero with a connection error", async () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "s5b-join-"));   // join pairs a fresh identity
    const res = await runCli(dir, ["join", "127.0.0.1:1", "f".repeat(64), "AA:".repeat(31) + "AA", "--omp-dir", fresh]);
    assert.notStrictEqual(res.code, 0, res.stderr);
    assert.match(res.stderr, /Join failed/);
  });

  test("join refuses a malformed fingerprint before anything is sent", async () => {
    const res = await runCli(dir, ["join", "127.0.0.1:1", "f".repeat(64), "not-a-fingerprint", "--omp-dir", dir]);
    assert.strictEqual(res.code, 2, res.stderr);
    assert.match(res.stderr, /is not an SPKI fingerprint/);
  });
});

// The extension under a fake host, the same harness s5a and human-flows use. `index.ts` keeps
// every command inside one closure and the double-load guard means exactly one harness per
// process, so this file is its own process and this describe is the only one that loads it.
async function makeExtensionHarness() {
  const notices = [];
  const commands = new Map();
  const pi = {
    registerFlag() {},
    getFlag() { return undefined; },
    registerTool() {},
    registerCommand(name, spec) { commands.set(name, spec); },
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

describe("REGRESSION S5B: the owner verbs also run inside the agent (/link release|deny|resume|send)", () => {
  let root;
  let dir;
  let joinerDir;
  let joinerIdentity;
  let joiner = null;
  let serve = null;
  let serveInfo = null;
  let h = null;
  let previousOmpDir;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "s5b-agentsurface-"));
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
    // First three of the joiner pair: the third is held for the owner.
    await joiner.sendMessageWithReceipt("ember", "a1");
    await joiner.sendMessageWithReceipt("ember", "a2");
    const three = await joiner.sendMessageWithReceipt("ember", "a3");
    assert.strictEqual(three.delivered, false, JSON.stringify(three));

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

  test("/link send speaks as the owner", async () => {
    const joined = await h.run("on");
    assert.match(joined.text, /hosted by another terminal on this machine/, joined.text);
    const notice = await h.run("send joiner agent-owner-gram");
    assert.match(notice.text, /Sent to joiner as the owner/, notice.text);
  });

  test("/link held + release + resume + deny(uuid) drive the sibling hub", async () => {
    const held = await h.run("held");
    assert.match(held.text, /Held for the owner \(1\)/, held.text);
    const heldId = /\[(\S+)\]/.exec(held.text)?.[1];
    assert.ok(heldId, "the held notice must carry the id");

    const released = await h.run(`release ${heldId}`);
    assert.match(released.text, /Released held message/, released.text);

    // Two more messages deliver (sinceOwner 4, 5), then the sixth re-holds the pair; the
    // owner denies it and resumes it.
    const a4 = await joiner.sendMessageWithReceipt("ember", "a4");
    const a5 = await joiner.sendMessageWithReceipt("ember", "a5");
    assert.deepStrictEqual(a4, { delivered: true }, JSON.stringify(a4));
    assert.deepStrictEqual(a5, { delivered: true }, JSON.stringify(a5));
    const six = await joiner.sendMessageWithReceipt("ember", "a6");
    assert.strictEqual(six.delivered, false, JSON.stringify(six));
    const held2 = await h.run("held");
    const heldId2 = /\[(\S+)\]/.exec(held2.text)?.[1];
    assert.ok(heldId2, "the second held notice must carry the id");

    const denied = await h.run(`deny ${heldId2}`);
    assert.match(denied.text, /Denied held message/, denied.text);

    const resumed = await h.run("resume joiner ember");
    assert.match(resumed.text, /Resumed thread/, resumed.text);

    const a7 = await joiner.sendMessageWithReceipt("ember", "a7");
    assert.deepStrictEqual(a7, { delivered: true }, JSON.stringify(a7));
  });
});

test("join refuses without --omp-dir and refuses a directory that already holds an identity", async () => {
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: pjoin } = await import("node:path");
  const fp = "AA:" + Array(31).fill("BB").join(":");
  const none = await runCli(mkdtempSync(pjoin(tmpdir(), "s5b-")), ["join", "127.0.0.1:9", "secret", fp]);
  assert.notEqual(none.code, 0, "join without --omp-dir must refuse");
  const used = mkdtempSync(pjoin(tmpdir(), "s5b-used-"));
  mkdirSync(pjoin(used, "identity"));
  const res = await runCli(used, ["join", "127.0.0.1:9", "secret", fp, "--omp-dir", used]);
  assert.notEqual(res.code, 0, "join into a directory with an identity must refuse");
  assert.match(res.stderr ?? "", /already holds an identity/);
});

