import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";

import { LinkNode } from "../../src/link-node.js";
import { ThreadJournal, JOURNAL_MAX_BYTES, journalFileName } from "../../src/journal.js";
import {
  appendAuditLog,
  readAuditLogs,
  setCustomAuditLogPath,
  setAuditLogCapBytes,
  closeAuditLog,
  getAuditLogStatus,
  AUDIT_MAX_BYTES,
} from "../../src/audit.js";
import { saveConfig } from "../../src/config.js";

// Hub-growth fix T5: the per-room journal and the audit log are size-capped and rotate in
// place (`x` → `.1` → `.2` → `.3`, oldest dropped) instead of growing for the life of the
// installation — the main tailnet DoS-on-self a chatty room could drive. This pins the
// rename mechanics, the modes, the symlink rule, the read-back and the `status --json`
// surface (each journal's size and cap).

const fsCjs = createRequire(import.meta.url)("node:fs");

/**
 * Run `fn` with `renameSync`/`unlinkSync` replaced by a thrower, then restore. The modules
 * import the `node:fs` namespace, whose bindings track the CommonJS exports only after
 * `syncBuiltinESMExports()`, so the patch goes in through `require` and is synced back twice.
 * Rotation's per-file renames swallow their own errors; the final `main → .1` rename is the
 * unwrapped one, so a stub throw fails the rotation partway, exactly like a real FS fault.
 */
function withRotationStub(fn) {
  const { renameSync, unlinkSync } = fsCjs;
  fsCjs.renameSync = () => { throw new Error("stubbed-rename-throws"); };
  fsCjs.unlinkSync = () => { throw new Error("stubbed-rename-throws"); };
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    fsCjs.renameSync = renameSync;
    fsCjs.unlinkSync = unlinkSync;
    syncBuiltinESMExports();
  }
}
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

after(() => {
  closeAuditLog();
  setCustomAuditLogPath(null);
  setAuditLogCapBytes(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function totalBytes(...files) {
  let sum = 0;
  for (const f of files) {
    try { sum += fs.statSync(f).size; } catch {}
  }
  return sum;
}

/** Raw content for the folder's linear read; a missing file folds as an empty segment. */
function readLines(f) {
  try { return fs.readFileSync(f, "utf8"); } catch { return ""; }
}

const BIN = new URL("../../bin/omp-link.mjs", import.meta.url).pathname;

/** Run the real CLI as a child with OMP_DIR; resolves with the parsed --json document. */
function runCliJson(ompDir, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, OMP_DIR: ompDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => {
      try {
        resolve({ code, doc: JSON.parse(stdout), stderr });
      } catch {
        resolve({ code, doc: null, stderr: stderr + stdout });
      }
    });
  });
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

describe("the hub journal rotates at a size cap, keeping 3 files, 0600, in place", () => {
  test("rotation at the cap shifts .1→.2→.3 and drops the oldest", () => {
    const dir = mkTmp("rot-journal-");
    const file = path.join(dir, "j.jsonl");
    const lineLen = Buffer.byteLength(JSON.stringify(journalEntry("m0")) + "\n");
    const cap = lineLen * 3 + 7; // three lines fit; the fourth line of a file rotates it
    const journal = new ThreadJournal(file, cap);

    for (let i = 0; i < 20; i++) journal.append(journalEntry(`m${i}`));

    assert.ok(fs.existsSync(`${file}.1`), "a .1 must exist after rotations");
    assert.ok(fs.existsSync(`${file}.2`), "a .2 must exist after rotations");
    assert.ok(fs.existsSync(`${file}.3`), "a .3 must exist after rotations");
    assert.ok(!fs.existsSync(`${file}.4`), "nothing past .3 may exist — the oldest is dropped");

    for (const f of [file, `${file}.1`, `${file}.2`, `${file}.3`]) {
      assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, `${path.basename(f)} must be 0600`);
    }
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700, "the journal directory must be 0700");

    // A reader that folds the journal by byte offset across the chain sees every WHOLE line it
    // still holds, oldest first: .3, .2, .1, then the active file. Oldest lines are dropped by
    // design — that is what makes the chain bounded — so only m9..m19 survive 6 rotations.
    const folded = readLines(`${file}.3`) + readLines(`${file}.2`) + readLines(`${file}.1`) + readLines(file);
    const texts = folded
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l).text);
    assert.deepStrictEqual(texts, Array.from({ length: 11 }, (_, i) => `m${i + 9}`), "folded chain must hold every surviving line in order");

    const st = journal.status();
    assert.strictEqual(st.size, fs.statSync(file).size);
    assert.ok(st.size <= cap, "the active file must never exceed the cap");
    assert.strictEqual(st.capBytes, cap);
    assert.strictEqual(st.written, 20);
    journal.close();
  });

  test("the journal as a whole shrinks when it rotates (byte-offset readers restart from 0)", () => {
    const dir = mkTmp("rot-shrink-");
    const file = path.join(dir, "j.jsonl");
    const lineLen = Buffer.byteLength(JSON.stringify(journalEntry("m0")) + "\n");
    const cap = lineLen * 3 + 7;
    const journal = new ThreadJournal(file, cap);

    let shrank = 0;
    for (let i = 0; i < 40; i++) {
      const willRotate =
        journal.status().size > 0 && journal.status().size + lineLen > cap
        && fs.existsSync(`${file}.3`); // four files already: this rotation drops real bytes
      const before = totalBytes(file, `${file}.1`, `${file}.2`, `${file}.3`);
      journal.append(journalEntry(`m${i}`));
      if (willRotate) {
        assert.ok(
          totalBytes(file, `${file}.1`, `${file}.2`, `${file}.3`) < before,
          `rotation at m${i} must shrink the total: ${before} -> ${totalBytes(file, `${file}.1`, `${file}.2`, `${file}.3`)}`,
        );
        shrank++;
      }
    }
    assert.ok(shrank >= 1, "the loop must hit at least one true rotation");
    // Bounded regardless of how many more messages arrive: main + .1 + .2 + .3 ≤ 4 caps + a line.
    assert.ok(
      totalBytes(file, `${file}.1`, `${file}.2`, `${file}.3`) <= 4 * cap + lineLen,
      "the whole journal must stay bounded by the cap and the kept files",
    );
    journal.close();
  });

  test("rotation renames the directory entry and never follows a symlink", () => {
    const dir = mkTmp("rot-symlink-");
    const file = path.join(dir, "j.jsonl");
    const target = path.join(dir, "real-target.jsonl");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);
    const lineLen = Buffer.byteLength(JSON.stringify(journalEntry("s1")) + "\n");
    const cap = lineLen * 3 + 7; // three lines fit; the fourth rotates, so the symlink is still main then
    const journal = new ThreadJournal(file, cap);

    journal.append(journalEntry("s1"));
    journal.append(journalEntry("s2"));
    journal.append(journalEntry("s3"));
    assert.ok(fs.lstatSync(file).isSymbolicLink(), "setup: the main path is a symlink");
    assert.ok(fs.statSync(file).size > 0, "appends must have gone through the symlink to the target");
    const targetSizeBefore = fs.statSync(target).size;

    journal.append(journalEntry("s4")); // crosses the cap → rotates, renaming the symlink entry away
    assert.ok(fs.lstatSync(`${file}.1`).isSymbolicLink(), "the rotated entry is the symlink itself, not the target");
    assert.ok(!fs.lstatSync(file).isSymbolicLink(), "the fresh main file is a regular file");
    const mainLines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    assert.deepStrictEqual(mainLines.map((l) => JSON.parse(l).text), ["s4"], "the rotated-to line must land in the fresh main file");
    assert.strictEqual(fs.statSync(target).size, targetSizeBefore, "the symlink target must not be touched by rotation");
    journal.close();
  });
});

describe("the audit log rotates the same way and reports size and cap in status", () => {
  function logLine(body) {
    return Buffer.byteLength(JSON.stringify({ type: "grant_created", timestamp: 1, marker: body }) + "\n");
  }

  test("rotation at the cap, modes preserved, readAuditLogs reads the active file", () => {
    const dir = mkTmp("rot-audit-");
    const file = path.join(dir, "audit.log");
    const lineLen = logLine("m0");
    const cap = lineLen * 3 + 7;
    setCustomAuditLogPath(file);
    setAuditLogCapBytes(cap);
    closeAuditLog();

    for (let i = 0; i < 16; i++) appendAuditLog({ type: "grant_created", timestamp: 1, marker: `m${i}` });

    assert.ok(fs.existsSync(`${file}.1`) && fs.existsSync(`${file}.2`) && fs.existsSync(`${file}.3`));
    assert.ok(!fs.existsSync(`${file}.4`));
    for (const f of [file, `${file}.1`, `${file}.2`, `${file}.3`]) {
      assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, `${path.basename(f)} must stay 0600`);
    }
    const st = getAuditLogStatus();
    assert.strictEqual(st.size, fs.statSync(file).size);
    assert.ok(st.size <= cap, "the active audit log must never exceed the cap");
    assert.strictEqual(st.capBytes, cap);
    assert.strictEqual(st.writable, true);

    // `readAuditLogs` serves the UI; it must still see the lines in the active file.
    const markers = readAuditLogs(100).map((r) => r.marker).filter((m) => typeof m === "string");
    assert.ok(markers.includes("m15"), `the newest line must be readable after rotation: ${JSON.stringify(markers)}`);
  });

  test("status --json on a live hub reports journal and audit size and cap", async () => {
    const hubDir = mkTmp("rot-status-");
    const logDir = mkTmp("rot-status-log-");
    setCustomAuditLogPath(path.join(logDir, "audit.log"));
    setAuditLogCapBytes(null);

    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "rot-hub", sessionId: "rot room" });
    await hub.startHub();
    // Remember the room like `/link create` and `serve` do, so the CLI's room-aware probe finds it.
    const room = {
      roomId: hub.roomId,
      label: "rot room",
      hubPrincipalId: hub.identity.principalId,
      hubFingerprint: hub.identity.fingerprint,
      endpoint: `127.0.0.1:${hub.port}`,
      lastJoinedAt: Date.now(),
    };
    saveConfig({ rooms: [room], currentRoomId: hub.roomId }, hubDir);

    const jfile = path.join(hubDir, "journal", "rot_room.jsonl");
    hub.threadJournal = new ThreadJournal(jfile, 400);
    // A terminal of the hub's own device, so `snapshot_status` (S5a) answers — a paired peer
    // of another device is refused by the owner gate. Same ompDir = same device = sibling.
    const client = new LinkNode({ port: 0, customOmpDir: hubDir, terminalName: "rot-sib" });
    const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(outcome.state, "authenticated", "a sibling joins without pairing");
    for (let i = 0; i < 30; i++) {
      client.sendMessage("rot-hub", `hello-${i}`);
    }
    assert.ok(
      await pollUntil(() => fs.existsSync(`${jfile}.1`)),
      "the hub journal must rotate under the injected cap",
    );

    // The sibling snapshot is what the CLI prints; the in-process view must agree.
    const res = await client.executeRemoteRpc("rot-hub", "snapshot_status");
    assert.strictEqual(res.ok, true, `snapshot_status: ${JSON.stringify(res)}`);
    assert.ok(res.result.journal, "snapshot_status must carry the journal status");
    assert.strictEqual(res.result.journal.path, jfile);
    assert.ok(res.result.journal.size > 0 && res.result.journal.size <= 400);
    assert.strictEqual(res.result.journal.capBytes, 400);
    assert.ok(res.result.audit, "snapshot_status must carry the audit status");
    assert.ok(res.result.audit.size >= 0);
    assert.strictEqual(res.result.audit.capBytes, AUDIT_MAX_BYTES, "the hub keeps the default audit cap");

    await client.stop();
    await hub.stop();
  });

  test("the omp-link status --json CLI surface carries journal and audit size + cap", async () => {
    const hubDir = mkTmp("rot-cli-");
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "rot-cli-hub", sessionId: "cli room" });
    await hub.startHub();
    const room = {
      roomId: hub.roomId,
      label: "cli room",
      hubPrincipalId: hub.identity.principalId,
      hubFingerprint: hub.identity.fingerprint,
      endpoint: `127.0.0.1:${hub.port}`,
      lastJoinedAt: Date.now(),
    };
    saveConfig({ rooms: [room], currentRoomId: hub.roomId }, hubDir);
    const jfile = path.join(hubDir, "journal", journalFileName("cli room"));
    hub.threadJournal = new ThreadJournal(jfile, 300);
    for (let i = 0; i < 15; i++) hub.threadJournal.append(journalEntry(`c${i}`));

    const doc = await runCliJson(hubDir, ["status", "--json"]);
    assert.strictEqual(doc.code, 0, doc.stderr);
    assert.strictEqual(doc.doc.connected, true, JSON.stringify(doc.doc));
    assert.strictEqual(doc.doc.hub.roomId, hub.roomId);
    assert.ok(doc.doc.journal, "status --json must carry journal");
    assert.ok(doc.doc.journal.size > 0 && doc.doc.journal.size <= 300, `journal.size: ${JSON.stringify(doc.doc.journal)}`);
    assert.strictEqual(doc.doc.journal.capBytes, 300);
    assert.ok(doc.doc.audit, "status --json must carry audit");
    assert.ok(doc.doc.audit.size >= 0);
    assert.strictEqual(doc.doc.audit.capBytes, JOURNAL_MAX_BYTES);

    await hub.stop();
  });

  test("an audit rotation that throws partway keeps the line, reports once, and recovers", () => {
    const dir = mkTmp("rot-fail-audit-");
    const file = path.join(dir, "audit.log");
    setCustomAuditLogPath(file);
    closeAuditLog();
    appendAuditLog({ type: "grant_created", timestamp: 1, marker: "seed" });
    // Cap so the 4th append must rotate; measure the real line length (logSeq included).
    const lineLen = getAuditLogStatus().size;
    setAuditLogCapBytes(lineLen * 3 + 7);
    appendAuditLog({ type: "grant_created", timestamp: 1, marker: "m2" });
    appendAuditLog({ type: "grant_created", timestamp: 1, marker: "m3" });

    withRotationStub(() => {
      appendAuditLog({ type: "grant_created", timestamp: 1, marker: "m4" }); // rotation attempt throws
    });
    const st = getAuditLogStatus();
    assert.strictEqual(st.writable, true, "a failed rotation must not mark the log unwritable");
    assert.ok(st.rotationWarning?.includes("rotation failed"), `rotation must be reported: ${st.rotationWarning}`);
    assert.ok(
      st.rotationWarning?.includes("stubbed-rename-throws"),
      `the report must name the failure: ${st.rotationWarning}`,
    );
    const markers = readAuditLogs(100).map((r) => r.marker).filter((m) => typeof m === "string");
    assert.ok(markers.includes("m4"), `the append that hit the failed rotation must land: ${JSON.stringify(markers)}`);

    // Restored: the next append rotates normally and clears the warning.
    appendAuditLog({ type: "grant_created", timestamp: 1, marker: "m5" });
    assert.strictEqual(getAuditLogStatus().rotationWarning, null, "a later successful rotation clears the warning");
    assert.ok(fs.existsSync(`${file}.1`), "rotation must recover once renames work");
  });

  test("a journal rotation that throws partway keeps the line, reports once, and recovers", () => {
    const dir = mkTmp("rot-fail-journal-");
    const file = path.join(dir, "j.jsonl");
    const lineLen = Buffer.byteLength(JSON.stringify(journalEntry("m0")) + "\n");
    const journal = new ThreadJournal(file, lineLen * 3 + 7);
    assert.ok(journal.append(journalEntry("m1")));
    assert.ok(journal.append(journalEntry("m2")));
    assert.ok(journal.append(journalEntry("m3")));

    let returned = null;
    withRotationStub(() => {
      returned = journal.append(journalEntry("m4")); // 4th: rotation attempt throws
    });
    assert.strictEqual(returned, true, "the append must succeed through a failed rotation");
    const texts = readLines(file).split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    assert.deepStrictEqual(texts, ["m1", "m2", "m3", "m4"], "lines must continue in the unrotated file");
    assert.match(journal.status().error ?? "", /stubbed-rename-throws/, `must be reported: ${journal.status().error}`);

    assert.ok(journal.append(journalEntry("m5")), "the next append must work after the failure");
    assert.ok(fs.existsSync(`${file}.1`), "rotation must recover once renames work");
    assert.strictEqual(journal.status().error, null, "a later successful rotation clears the report");
    journal.close();
  });
});