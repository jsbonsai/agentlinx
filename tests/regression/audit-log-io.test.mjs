import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  appendAuditLog,
  readAuditLogs,
  setCustomAuditLogPath,
  closeAuditLog,
} from "../../src/audit.js";

const fsCjs = createRequire(import.meta.url)("node:fs");

/**
 * Counts the bytes every `fs.readSync` / `fs.readFileSync` hands back while `fn` runs.
 * `audit.ts` imports the `node:fs` namespace, whose bindings track the CommonJS exports only
 * after `syncBuiltinESMExports()`, so the patch goes in through `require` and is synced twice.
 */
function countBytesRead(fn) {
  const { readSync, readFileSync } = fsCjs;
  let bytes = 0;
  fsCjs.readSync = (...args) => {
    const n = readSync(...args);
    bytes += n;
    return n;
  };
  fsCjs.readFileSync = (...args) => {
    const out = readFileSync(...args);
    bytes += Buffer.byteLength(out);
    return out;
  };
  syncBuiltinESMExports();
  try {
    const result = fn();
    return { result, bytes };
  } finally {
    fsCjs.readSync = readSync;
    fsCjs.readFileSync = readFileSync;
    syncBuiltinESMExports();
  }
}

// F13: two defects on the file that is both the security oracle and the operator's receipt.
//
// (a) `openSync(file, "a", 0o600)` applies the mode only when the file is CREATED. A log
//     restored from a backup, made under a loose umask, or left by an older build kept its loose
//     mode forever — and this file holds exec command text and every pairing/grant decision.
// (b) `readAuditLogs` read the whole file into one string, split it, then discarded all but the
//     tail. The log never rotates, so `/link shared` and `/link doctor` paid a multi-megabyte
//     synchronous read to show fifteen lines.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("REGRESSION R62: the audit log is private on disk and cheap to read (F13)", () => {
  test("a pre-existing world-readable log is tightened to 0600 on first use", () => {
    const dir = mkTmp("f13-mode-");
    const file = path.join(dir, "audit.log");
    fs.writeFileSync(file, '{"type":"hub_started","timestamp":1}\n', { mode: 0o644 });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644, "test setup: loose mode on purpose");

    setCustomAuditLogPath(file);
    closeAuditLog();
    appendAuditLog({ type: "grant_created", timestamp: Date.now() });

    const mode = fs.statSync(file).mode & 0o777;
    assert.strictEqual(mode, 0o600, `audit log left at 0${mode.toString(8)}, expected 0600`);
    closeAuditLog();
  });

  test("tightening does not disturb an already-correct log", () => {
    const dir = mkTmp("f13-mode-ok-");
    const file = path.join(dir, "audit.log");
    fs.writeFileSync(file, "", { mode: 0o600 });
    setCustomAuditLogPath(file);
    appendAuditLog({ type: "grant_created", timestamp: Date.now() });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    closeAuditLog();
  });

  test("the tail read returns exactly the last N records, in order, from a large log", () => {
    const dir = mkTmp("f13-tail-");
    const file = path.join(dir, "audit.log");

    const TOTAL = 4_000;
    const lines = [];
    for (let i = 0; i < TOTAL; i++) {
      lines.push(JSON.stringify({
        type: "grant_used",
        timestamp: 1_700_000_000_000 + i,
        seq: i,
        note: `record ${i}`,
      }));
    }
    fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    setCustomAuditLogPath(file);

    const tail = readAuditLogs(15);
    assert.strictEqual(tail.length, 15);
    assert.strictEqual(tail[0].seq, TOTAL - 15, "must start at the right offset");
    assert.strictEqual(tail[14].seq, TOTAL - 1, "must end at the newest record");
    for (let i = 1; i < tail.length; i++) {
      assert.strictEqual(tail[i].seq, tail[i - 1].seq + 1, "chronological order must be preserved");
    }
    closeAuditLog();
  });

  test("multi-byte characters straddling a read-window boundary survive intact", () => {
    const dir = mkTmp("f13-utf8-");
    const file = path.join(dir, "audit.log");

    // Lines deliberately not a divisor of the 64 KiB window, with multi-byte payloads, so some
    // record is guaranteed to be cut mid-character by a backwards window. Decoding per window
    // would put U+FFFD in the text or break the JSON parse.
    const TOTAL = 1_200;
    const written = [];
    const lines = [];
    for (let i = 0; i < TOTAL; i++) {
      const rec = {
        type: "exec_executed",
        timestamp: 1_700_000_000_000 + i,
        seq: i,
        command: `echo "héllo wörld — 日本語ターミナル 🚀 #${i}"`,
      };
      written.push(rec);
      lines.push(JSON.stringify(rec));
    }
    fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    setCustomAuditLogPath(file);
    assert.ok(fs.statSync(file).size > 64 * 1024, "test setup: the log must span a window");

    const tail = readAuditLogs(40);
    assert.strictEqual(tail.length, 40);
    const expected = written.slice(-40);
    for (let i = 0; i < tail.length; i++) {
      assert.deepStrictEqual(tail[i], expected[i], `record ${i} differs (window boundary?)`);
      assert.ok(!tail[i].command.includes("\uFFFD"), "no replacement characters from a split code point");
    }
    closeAuditLog();
  });

  test("a log with no trailing newline still yields its last record", () => {
    const dir = mkTmp("f13-nonl-");
    const file = path.join(dir, "audit.log");
    fs.writeFileSync(file, '{"type":"grant_used","seq":1}\n{"type":"grant_used","seq":2}', { mode: 0o600 });
    setCustomAuditLogPath(file);
    const tail = readAuditLogs(2);
    assert.deepStrictEqual(tail.map((r) => r.seq), [1, 2]);
    closeAuditLog();
  });

  test("a single tiny record and an empty file both read cleanly", () => {
    const dir = mkTmp("f13-small-");
    const file = path.join(dir, "audit.log");
    setCustomAuditLogPath(file);
    assert.deepStrictEqual(readAuditLogs(10), [], "missing file reads as empty");

    fs.writeFileSync(file, "", { mode: 0o600 });
    assert.deepStrictEqual(readAuditLogs(10), [], "empty file reads as empty");

    fs.writeFileSync(file, '{"type":"grant_used","seq":9}\n', { mode: 0o600 });
    assert.deepStrictEqual(readAuditLogs(10).map((r) => r.seq), [9]);
    assert.deepStrictEqual(readAuditLogs(0), [], "a zero limit asks for nothing and gets nothing");
    closeAuditLog();
  });

  test("reads stay bounded: a huge log does not scale with its total size", () => {
    const dir = mkTmp("f13-bound-");
    const file = path.join(dir, "audit.log");
    const TOTAL = 30_000;
    const lines = [];
    for (let i = 0; i < TOTAL; i++) {
      lines.push(JSON.stringify({ type: "grant_used", timestamp: 1_700_000_000_000 + i, seq: i, pad: "x".repeat(120) }));
    }
    fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    setCustomAuditLogPath(file);
    const sizeMb = fs.statSync(file).size / (1024 * 1024);
    assert.ok(sizeMb > 3, `test setup: expected a multi-megabyte log, got ${sizeMb.toFixed(2)} MB`);

    const started = Date.now();
    const { result: tail, bytes } = countBytesRead(() => readAuditLogs(10));
    const elapsed = Date.now() - started;
    assert.strictEqual(tail.length, 10);
    assert.strictEqual(tail[9].seq, TOTAL - 1);
    // The pin is bytes, not milliseconds: a whole-file read of a 4 MB log still finishes well
    // inside any wall-clock bound a CI runner can be trusted with, so timing alone never told
    // the old implementation from this one. Ten records live in the last few kilobytes, so one
    // 64 KiB window is enough; the read this replaced pulled every byte of the file.
    assert.ok(bytes > 0, "the read counter saw nothing: the spy is not reaching audit.ts");
    assert.ok(
      bytes <= 2 * 64 * 1024,
      `reading 10 records pulled ${bytes} bytes of a ${sizeMb.toFixed(1)} MB log: the tail read no longer bounds its I/O`,
    );
    assert.ok(elapsed < 150, `reading 10 records from a ${sizeMb.toFixed(1)} MB log took ${elapsed} ms`);
    closeAuditLog();
  });
});
