import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

import { WebSocket } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { ThreadJournal } from "../../src/journal.js";
import { getOrCreateDeviceIdentity, withPairedStoreLock } from "../../src/identity.js";
import { loadConfig, saveConfig, updateConfig } from "../../src/config.js";
import {
  appendAuditLog,
  readAuditLogs,
  setCustomAuditLogPath,
  closeAuditLog,
  getAuditLogStatus,
} from "../../src/audit.js";
import { PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { findCommand, parseInvocation } from "../../src/command-registry.mjs";

// Hub hardening, part C (pre-deploy security review, L3/L5/L6/L7): the private-directory rule
// covers the state root and the log directories, symlinked logs are refused instead of appended
// through, link.json writes take the paired-store lock, loopback pairing traffic has its own
// budget and one source cannot fill the queue, serve/doctor expose the state dir explicitly, and
// a wrong pair_verify SAS is on the oracle.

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

function auditEntries(type) {
  return readAuditLogs(500).filter((entry) => entry.type === type);
}

function journalEntry(text) {
  return {
    ts: 1,
    pair: ["a", "b"],
    id: `id-${text}`,
    from: "a",
    fromPrincipal: "ed25519-sha256:AA",
    to: "b",
    text,
    outcome: "delivered",
    count: 1,
    sinceOwner: 1,
  };
}

const BIN = new URL("../../bin/omp-link.mjs", import.meta.url).pathname;

/** The full path of the device identity file, which exists only after first use. */
function deviceIdentityPath(ompDir) {
  return path.join(ompDir, "identity", "device-cert.pem");
}

describe("C7: the private-directory rule covers the state root and the logs (L5)", () => {
  before(() => {
    setCustomAuditLogPath(path.join(mkTmp("c7-audit-"), "audit.log"));
  });

  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a foreign-owned state root is refused before anything is written into it", (t) => {
    if (typeof process.getuid !== "function") {
      t.skip("no uid model on this platform");
      return;
    }
    const shared = "/tmp";
    let sharedStat;
    try {
      sharedStat = fs.statSync(shared);
    } catch {
      t.skip("no shared directory available to borrow");
      return;
    }
    if (sharedStat.uid === process.getuid()) {
      t.skip(`${shared} is owned by this user; cannot stage a foreign-owned state root`);
      return;
    }

    assert.throws(
      () => getOrCreateDeviceIdentity(shared),
      (err) => /owned by uid/.test(err.message) && /state directory/.test(err.message),
      "a state root owned by another user must be refused before an identity is created under it",
    );
    assert.strictEqual(fs.existsSync(path.join(shared, "device-key.pem")), false, "nothing was written");
    assert.ok(
      auditEntries("private_dir_foreign_owner").some((entry) => entry.path === shared && entry.ownerUid === sharedStat.uid),
      "the refusal must be on the oracle",
    );
  });

  test("a loose state root is tightened to 0700 and audited", () => {
    const root = mkTmp("c7-root-");
    fs.chmodSync(root, 0o755);

    getOrCreateDeviceIdentity(root);

    assert.strictEqual(fs.statSync(root).mode & 0o777, 0o700, "the state root must be tightened");
    assert.ok(
      auditEntries("private_dir_permissions_tightened").some((entry) => entry.path === root),
      "the tightening must be on the oracle",
    );
  });

  test("loose journal and audit-log directories are tightened to 0700", () => {
    const parent = mkTmp("c7-logdirs-");

    const journalDir = fs.mkdtempSync(path.join(parent, "journal-sub"));
    fs.chmodSync(journalDir, 0o755);
    const journal = new ThreadJournal(path.join(journalDir, "j.jsonl"));
    assert.strictEqual(journal.append(journalEntry("m0")), true, "an append must still succeed after tightening");
    assert.strictEqual(fs.statSync(journalDir).mode & 0o777, 0o700);
    assert.ok(
      auditEntries("private_dir_permissions_tightened").some((entry) => entry.path === journalDir),
      "the journal directory tightening must be on the oracle",
    );

    const auditDir = fs.mkdtempSync(path.join(parent, "audit-sub"));
    fs.chmodSync(auditDir, 0o755);
    setCustomAuditLogPath(path.join(auditDir, "audit.log"));
    appendAuditLog({ type: "hub_started", timestamp: Date.now() });
    assert.strictEqual(fs.statSync(auditDir).mode & 0o777, 0o700, "the audit-log directory must be tightened");
  });

  test("a symlinked audit log is refused, never appended through", () => {
    const dir = mkTmp("c7-audit-sym-");
    const file = path.join(dir, "audit.log");
    const target = path.join(dir, "real-target.log");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);
    setCustomAuditLogPath(file);

    appendAuditLog({ type: "pairing_denied", timestamp: Date.now() });

    const st = getAuditLogStatus();
    assert.strictEqual(st.writable, false, "a symlinked log must be reported unwritable");
    assert.match(st.error, /symbolic link/, "the refusal must name the reason");
    assert.ok(fs.lstatSync(file).isSymbolicLink(), "the symlink is left in place");
    assert.strictEqual(fs.statSync(target).size, 0, "nothing may land in the symlink's target");
  });

  test("a symlinked journal is refused, never appended through", () => {
    const dir = mkTmp("c7-journal-sym-");
    const file = path.join(dir, "j.jsonl");
    const target = path.join(dir, "real-target.jsonl");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);
    const journal = new ThreadJournal(file);

    assert.strictEqual(journal.append(journalEntry("s1")), false, "an append must be refused");
    assert.match(journal.status().error, /symbolic link/, "the journal must report why");
    assert.strictEqual(fs.statSync(target).size, 0, "the target must stay untouched");
  });
});

describe("C8: link.json writes take the paired-store lock (L6)", () => {
  before(() => {
    setCustomAuditLogPath(path.join(mkTmp("c8-audit-"), "audit.log"));
  });

  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("updateConfig merges onto the freshest read, so a sibling's write is never clobbered", () => {
    const dir = mkTmp("c8-merge-");
    const roomA = {
      roomId: "a",
      label: "alpha",
      hubPrincipalId: "ed25519-sha256:AA",
      hubFingerprint: "AA",
      endpoint: "127.0.0.1:1",
      lastJoinedAt: 1,
    };
    saveConfig({ rooms: [roomA], currentRoomId: "a" }, dir);
    // What a sibling writes between this process's snapshot and its own saveConfig.
    saveConfig({ terminalName: "sibling" }, dir);

    const roomB = { ...roomA, roomId: "b", label: "beta" };
    updateConfig((fresh) => {
      assert.strictEqual(fresh.terminalName, "sibling", "the read inside the lock must be freshest");
      const rooms = [...(fresh.rooms || [])];
      rooms.push(roomB);
      return { rooms, currentRoomId: "b" };
    }, dir);

    const config = loadConfig(dir).config;
    assert.strictEqual(config.rooms.length, 2, "both rooms survive a concurrent write");
    assert.ok(config.rooms.some((r) => r.roomId === "a") && config.rooms.some((r) => r.roomId === "b"));
    assert.strictEqual(config.terminalName, "sibling");
  });

  test("saveConfig under a live foreign hold still writes, never releases the hold, and audits", () => {
    const dir = mkTmp("c8-hold-");
    const lockPath = path.join(dir, "paired-devices.lock");
    const holdingToken = `${process.pid}:someone-elses-token`;
    fs.writeFileSync(lockPath, holdingToken, { mode: 0o600 });

    saveConfig({ terminalName: "blocked-writer" }, dir);

    assert.strictEqual(fs.readFileSync(lockPath, "utf8"), holdingToken, "a live holder's lock is not stealable");
    assert.strictEqual(loadConfig(dir).config.terminalName, "blocked-writer", "losing the lock must not lose the write");
    const timeouts = auditEntries("paired_store_lock_timeout");
    assert.ok(timeouts.length >= 1, "doctor must be able to see the write was not serialised");
    assert.strictEqual(timeouts.at(-1).lockPath, lockPath);
    fs.unlinkSync(lockPath);
  });
});

describe("C9: loopback pairing budget and the queue backstop (L3)", () => {
  let hub, hubDir;

  before(async () => {
    hubDir = mkTmp("c9-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "c9-hub" });
    await hub.startHub();
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  /** One unpaired device sends client_hello; resolves on server_hello (queued) or close. */
  function attemptPairing(tag) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `c9-peer-${tag}-`));
    tmpDirs.push(dir);
    const identity = getOrCreateDeviceIdentity(dir);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ outcome: "timeout" }); } }, 8_000);
      timer.unref?.();
      const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
        cert: identity.certPem,
        key: identity.keyPem,
        rejectUnauthorized: false,
        handshakeTimeout: 5_000,
      });
      ws.on("error", () => {});
      ws.on("open", () => {
        ws.send(JSON.stringify({
          type: "client_hello",
          version: PROTOCOL_VERSION,
          clientNonce: crypto.randomBytes(16).toString("hex"),
          displayName: `c9-${tag}`,
          agentInstanceId: crypto.randomUUID(),
        }));
      });
      ws.on("message", () => {
        if (!settled) { settled = true; clearTimeout(timer); resolve({ outcome: "queued", ws }); }
      });
      ws.on("close", (code) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve({ outcome: "closed", code }); }
      });
    });
  }

  test("loopback traffic has its own budget and one source cannot fill the queue", async () => {
    // A remote address's budget must not be spendable from the local machine: prime one and
    // check it is untouched by the loopback attempts below.
    const remote = "198.51.100.9";
    const now = Date.now();
    hub.pairingRateMap.set(remote, Array.from({ length: 10 }, () => now));

    const outcomes = [];
    for (let i = 0; i < 6; i++) outcomes.push(await attemptPairing(`a${i}`));

    // Five attempts queue (the per-source cap); the sixth is refused by the backstop.
    assert.strictEqual(outcomes.filter((o) => o.outcome === "queued").length, 5, "five loopback attempts queue");
    const refused = outcomes.filter((o) => o.outcome === "closed");
    assert.strictEqual(refused.length, 1, "the sixth attempt is refused");
    assert.strictEqual(refused[0].code, 4429);

    // The rate bucket records the loopback CLASS, not the raw 127.0.0.1 address, and never the
    // remote address: the budgets are separate.
    const loopbackStamps = hub.pairingRateMap.get("loopback") || [];
    assert.ok(loopbackStamps.length >= 5, "loopback attempts land in the loopback bucket");
    assert.strictEqual(hub.pairingRateMap.get("127.0.0.1"), undefined, "raw loopback addresses are not rate keys");
    assert.ok((hub.pairingRateMap.get(remote) || []).length === 10, "remote budget is untouched by local traffic");

    // The refusal is audited under the queue path, and no SAS words appear anywhere.
    const queueLimits = auditEntries("pairing_rate_limited").filter((entry) => entry.path === "queue");
    assert.ok(queueLimits.length >= 1, "the backstop refusal must be on the oracle");
    assert.ok(!JSON.stringify(queueLimits).match(/[A-Z]{4}-[A-Z]{4}-[A-Z]{4}-[A-Z]{4}/), "no SAS words in the record");

    for (const o of outcomes) { if (o.ws) { try { o.ws.terminate(); } catch {} } }
    hub.pendingPairRequests.clear();
    hub.pairingRateMap.delete("loopback");
    hub.pairingRateMap.delete(remote);
  });
});

describe("C10: serve --omp-dir and doctor's sibling identity (L7)", () => {
  after(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("serve registers --omp-dir", () => {
    const spec = findCommand("serve");
    assert.ok(spec.flags.some((f) => f.name === "--omp-dir"), "serve must advertise --omp-dir");
    const parsed = parseInvocation(["serve", "--omp-dir", "/some/dir", "--port", "0"], { surface: "cli" });
    assert.strictEqual(parsed.error, null);
    assert.strictEqual(parsed.flags.ompDir, "/some/dir");
  });

  test("serve --omp-dir points every artifact at the state dir, beating OMP_DIR", async () => {
    const flagDir = mkTmp("c10-serve-flag-");
    const envDir = path.join(mkTmp("c10-serve-env-"), "never-touched");

    const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", "0", "--omp-dir", flagDir], {
      env: { ...process.env, OMP_DIR: envDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const state = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { state.stdout += c; });
    child.stderr.on("data", (c) => { state.stderr += c; });

    const listening = new Promise((resolve, reject) => {
      const deadline = Date.now() + 25_000;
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
    listening.catch(() => {});

    try {
      const info = await listening;
      assert.ok(info.roomId, "the listening event must name the room");
      // The identity is the sibling credential the CLI will present: it must live in the
      // flag-named dir, not in visible-OMP_DIR's home.
      assert.ok(fs.existsSync(deviceIdentityPath(flagDir)), "identity must be created under --omp-dir");
      // The journal resolves through the node's customOmpDir, so it was never the split; what the
      // flag had to move too was the module-global audit path, which `hub_started` writes below.
      for (const name of ["identity", "journal", "audit.log", "link.json", "serve.pid"]) {
        assert.strictEqual(fs.existsSync(path.join(envDir, name)), false, `nothing may land under OMP_DIR as ${name}`);
      }
      assert.ok(fs.existsSync(path.join(flagDir, "serve.pid")), "the pid file must land under --omp-dir");
      // `hub_started` fires during startHub, so the audit descriptor — the one module-global
      // path that resolves through getOmpDir(), not customOmpDir — must already point into the
      // flag dir here, or the split-state bug the flag was added to prevent has regressed.
      assert.ok(fs.existsSync(path.join(flagDir, "audit.log")), "audit.log must land under --omp-dir");
      const config = JSON.parse(fs.readFileSync(path.join(flagDir, "link.json"), "utf8"));
      assert.strictEqual(config.currentRoomId, info.roomId, "the served room is remembered under --omp-dir");
      assert.strictEqual(config.rooms.length, 1);
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const done = () => resolve();
        child.on("close", done);
        setTimeout(done, 5_000).unref?.();
      });
    }
  });

  test("doctor prints the resolved state dir and the sibling identity fingerprint", async () => {
    const dir = mkTmp("c10-doctor-");
    // The identity the CLI will present as a sibling: create it in-process so the child
    // process has something to read.
    setCustomAuditLogPath(path.join(dir, "test-audit.log"));
    const identity = getOrCreateDeviceIdentity(dir);
    closeAuditLog();
    setCustomAuditLogPath(null);

    const child = spawn(process.execPath, [BIN, "doctor", "--json"], {
      env: { ...process.env, OMP_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const exitCode = await new Promise((resolve) => child.on("close", (code) => resolve(code)));

    assert.strictEqual(exitCode, 0);
    const report = JSON.parse(stdout);
    assert.strictEqual(report.ompDir, dir, "doctor must report the resolved state dir");
    assert.strictEqual(report.identity.exists, true);
    assert.strictEqual(report.identity.fingerprint, identity.fingerprint, "the sibling fingerprint the CLI would pin to");
    assert.ok(
      /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(report.identity.fingerprint || ""),
      "the fingerprint must be canonical colon hex",
    );
  });
});

describe("C11: a pair_verify mismatch is on the oracle (L3)", () => {
  let hub, hubDir;

  before(async () => {
    hubDir = mkTmp("c11-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "c11-hub" });
    await hub.startHub();
  });

  after(async () => {
    try { await hub.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a wrong SAS closes 4403 and audits pairing_rejected_invalid_sas with no words in it", async () => {
    const peerDir = fs.mkdtempSync(path.join(os.tmpdir(), "c11-peer-"));
    tmpDirs.push(peerDir);
    const identity = getOrCreateDeviceIdentity(peerDir);

    const closeCode = await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve("timeout"); } }, 8_000);
      timer.unref?.();
      const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
        cert: identity.certPem,
        key: identity.keyPem,
        rejectUnauthorized: false,
        handshakeTimeout: 5_000,
      });
      ws.on("error", () => {});
      ws.on("open", () => {
        ws.send(JSON.stringify({
          type: "client_hello",
          version: PROTOCOL_VERSION,
          clientNonce: crypto.randomBytes(16).toString("hex"),
          displayName: "c11-wrong-sas",
          agentInstanceId: crypto.randomUUID(),
        }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "server_hello" && msg.requiresPairing) {
          ws.send(JSON.stringify({
            type: "pair_verify",
            version: PROTOCOL_VERSION,
            sasCode: "ZZZZ-ZZZZ-ZZZZ-ZZZZ",
          }));
        }
      });
      ws.on("close", (code) => { if (!settled) { settled = true; clearTimeout(timer); resolve(code); } });
    });

    assert.strictEqual(closeCode, 4403, "a wrong code must fail the handshake with 4403");
    const record = auditEntries("pairing_rejected_invalid_sas")
      .filter((r) => r.principalId === identity.principalId)
      .at(-1);
    assert.ok(record, "the mismatch must be on the oracle");
    assert.match(record.reason, /pair_verify/);
    assert.ok(!("sasCode" in record), "never the code itself: a guessed code is still a secret");
  });
});