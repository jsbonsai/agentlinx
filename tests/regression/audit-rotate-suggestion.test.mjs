import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  appendAuditLog,
  closeAuditLog,
  setAuditLogCapBytes,
  setCustomAuditLogPath,
  AUDIT_ROTATE_KEEP,
} from "../../src/audit.js";

// WO-002 item 2 follow-up: a soft threshold that only *says* the log needs rotating.
//
// The hard cap already rotates on write (`audit.log` -> `.1` -> ...). This guard adds one
// `audit_rotate_suggested` line at 75% of that cap, once per path per process, and must never
// rotate anything by itself: an operator may archive the file first.

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function lines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function sizeOf(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

after(() => {
  closeAuditLog();
  setCustomAuditLogPath(null);
  setAuditLogCapBytes(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("REGRESSION WO-002 E: the audit log asks to be rotated, and never rotates itself", () => {
  const CAP = 4_096;
  let file;

  before(() => {
    const dir = mkTmp("audit-suggest-");
    file = path.join(dir, "audit.log");
    setCustomAuditLogPath(file);
    setAuditLogCapBytes(CAP);
  });

  test("one suggestion at 75%, before any rotation, and it says nothing was rotated", () => {
    const pad = "x".repeat(40);
    let sawSuggestionAt = null;
    for (let i = 0; i < 40; i++) {
      appendAuditLog({ type: "grant_used", timestamp: Date.now(), pad, i });
      const suggestion = lines(file).find((r) => r.type === "audit_rotate_suggested");
      if (suggestion && sawSuggestionAt === null) {
        sawSuggestionAt = sizeOf(file);
        assert.ok(sawSuggestionAt < CAP, "the suggestion must land below the hard cap");
        assert.ok(sawSuggestionAt >= Math.floor(CAP * 0.75), "and at or past the soft threshold");
        assert.strictEqual(suggestion.capBytes, CAP);
        assert.strictEqual(suggestion.keep, AUDIT_ROTATE_KEEP);
        assert.match(String(suggestion.note), /Nothing was rotated\./);
        // The guard itself did not rotate: the active file is the one it just named, no `.1`.
        assert.ok(!fs.existsSync(`${file}.1`), "a suggestion must not rotate the log");
      }
      // Stop before the hard cap for this half: the point is that the guard fired first.
      if (sawSuggestionAt !== null) break;
    }
    assert.ok(sawSuggestionAt !== null, "the soft threshold must produce one suggestion line");
    assert.strictEqual(lines(file).filter((r) => r.type === "audit_rotate_suggested").length, 1);
  });

  test("many more writes do not repeat it, and the hard cap still owns rotation", () => {
    const pad = "y".repeat(80);
    for (let i = 0; i < 20; i++) appendAuditLog({ type: "grant_used", timestamp: Date.now(), pad, i });
    // One line in total, wherever the rotations have carried it: still once per path.
    const seen = [file, ...Array.from({ length: AUDIT_ROTATE_KEEP }, (_, i) => `${file}.${i + 1}`)]
      .flatMap((f) => lines(f))
      .filter((r) => r.type === "audit_rotate_suggested");
    assert.strictEqual(seen.length, 1, "no suggestion per write, and none after rotation");
    assert.ok(fs.existsSync(`${file}.1`), "the hard cap still rotates as before");
    // The control: the suggestion is a log record like any other, with a sequence number.
    const suggestion = seen[0];
    assert.ok(Number.isInteger(suggestion.logSeq));
  });

  test("control: under the soft threshold nothing is suggested", () => {
    const dir = mkTmp("audit-nosuggest-");
    const other = path.join(dir, "audit.log");
    setCustomAuditLogPath(other);
    setAuditLogCapBytes(1024 * 1024);
    appendAuditLog({ type: "grant_used", timestamp: Date.now(), small: true });
    assert.strictEqual(lines(other).filter((r) => r.type === "audit_rotate_suggested").length, 0);
  });
});
