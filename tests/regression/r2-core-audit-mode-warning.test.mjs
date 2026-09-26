import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

import {
  appendAuditLog,
  getAuditLogStatus,
  setCustomAuditLogPath,
  closeAuditLog,
} from "../../src/audit.js";

// Review round 1, robustness/f13-mode-failure-never-surfaced.
//
// F13 tightens a pre-existing loose audit log to 0600 and claimed a failure to do so is
// "remembered and surfaced by getAuditLogStatus()". The failure was written to `lastWriteError`
// from inside the open that `appendAuditLog` performs, and the same call cleared `lastWriteError`
// right after its write succeeded — so the status read `{ writable: true, error: null }` for a
// world-readable log. On a mount where fchmod cannot narrow the mode, that is every call.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Run `fn` with fchmod turned into a no-op, the way a filesystem without chmod behaves. */
function withInertFchmod(fn) {
  const original = fs.fchmodSync;
  fs.fchmodSync = () => {};
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    fs.fchmodSync = original;
    syncBuiltinESMExports();
  }
}

describe("REGRESSION r2-core A1: a mode the audit log could not tighten stays reported", () => {
  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the warning survives the successful write that found it, and the ones after", () => {
    const file = path.join(mkTmp("r2-mode-"), "audit.log");
    fs.writeFileSync(file, "", { mode: 0o644 });
    fs.chmodSync(file, 0o644);

    withInertFchmod(() => {
      setCustomAuditLogPath(file);
      closeAuditLog();
      appendAuditLog({ type: "grant_created", timestamp: Date.now() });
    });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644, "test setup: the mode must not have been narrowed");

    const status = getAuditLogStatus();
    assert.strictEqual(status.writable, true, "the append itself succeeded");
    assert.strictEqual(status.error, null);
    assert.match(String(status.modeWarning), /0644/, `the loose mode must be reported: ${JSON.stringify(status)}`);
    assert.match(String(status.modeWarning), /could not be tightened/);

    appendAuditLog({ type: "grant_used", timestamp: Date.now() });
    assert.ok(getAuditLogStatus().modeWarning, "a later successful write must not clear it");
  });

  test("a log that is private once reopened clears it, and a new destination starts clean", () => {
    const dir = mkTmp("r2-mode-fixed-");
    const file = path.join(dir, "audit.log");
    fs.writeFileSync(file, "", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    withInertFchmod(() => {
      setCustomAuditLogPath(file);
      closeAuditLog();
      appendAuditLog({ type: "grant_created", timestamp: Date.now() });
    });
    assert.ok(getAuditLogStatus().modeWarning);

    // The operator fixes it; the next open sees a private file.
    fs.chmodSync(file, 0o600);
    closeAuditLog();
    appendAuditLog({ type: "grant_used", timestamp: Date.now() });
    assert.strictEqual(getAuditLogStatus().modeWarning, null);

    withInertFchmod(() => {
      fs.writeFileSync(file, "", { mode: 0o644 });
      fs.chmodSync(file, 0o644);
      closeAuditLog();
      appendAuditLog({ type: "grant_used", timestamp: Date.now() });
    });
    assert.ok(getAuditLogStatus().modeWarning);
    setCustomAuditLogPath(path.join(dir, "elsewhere.log"));
    assert.strictEqual(getAuditLogStatus().modeWarning, null, "a new destination has its own fate");
  });

  test("an ordinary tighten leaves no warning (control)", () => {
    const file = path.join(mkTmp("r2-mode-ok-"), "audit.log");
    fs.writeFileSync(file, "", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    setCustomAuditLogPath(file);
    closeAuditLog();
    appendAuditLog({ type: "grant_created", timestamp: Date.now() });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(getAuditLogStatus().modeWarning, null);
  });
});
