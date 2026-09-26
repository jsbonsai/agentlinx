import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

import extension from "../../index.js";
import { appendAuditLog, closeAuditLog, getAuditLogStatus, setCustomAuditLogPath } from "../../src/audit.js";

// Review round 2 (f13 follow-up). F13 tightens a loose audit log to 0600 and, when it cannot,
// keeps the reason in getAuditLogStatus().modeWarning. `/link doctor` only ever read
// `writable`, so a world-readable log that was being written normally showed nothing at all on
// the one surface meant to report it.

/** fchmod as a no-op, the way a filesystem without chmod behaves. */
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

describe("REGRESSION r3 A2: /link doctor prints an audit-log mode it could not tighten", () => {
  let root;
  let previousOmpDir;
  let run;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "r3-doctor-mode-"));
    fs.mkdirSync(path.join(root, "ext"));
    previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = path.join(root, "ext");

    const notices = [];
    const commands = new Map();
    extension({
      registerFlag() {},
      getFlag() { return undefined; },
      registerTool() {},
      registerCommand(name, spec) { commands.set(name, spec); },
      registerMessageRenderer() {},
      sendMessage() {},
      on() {},
    });
    const ctx = {
      ui: { notify: (text, level) => notices.push({ text, level }), setStatus() {}, confirm: async () => false, select: async () => null },
    };
    run = async (args) => {
      const from = notices.length;
      await commands.get("link").handler(args, ctx);
      return notices.slice(from).map((n) => n.text).join("\n");
    };
  });

  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a writable but world-readable log is reported, with how to fix it", async () => {
    const file = path.join(root, "loose-audit.log");
    fs.writeFileSync(file, "", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    withInertFchmod(() => {
      setCustomAuditLogPath(file);
      closeAuditLog();
      appendAuditLog({ type: "grant_created", timestamp: Date.now() });
    });
    const status = getAuditLogStatus();
    assert.strictEqual(status.writable, true, "test setup: the log itself is being written");
    assert.ok(status.modeWarning, "test setup: the loose mode must be on record");

    const text = await run("doctor");
    assert.match(text, /AUDIT LOG MODE/, text);
    assert.ok(text.includes(status.modeWarning), `doctor must print the warning itself:\n${text}`);
    assert.match(text, /chmod 600/);
    assert.doesNotMatch(text, /NOT WRITABLE/, "a writable log must not be reported as unwritable");
  });

  test("a private log prints no mode line (control)", async () => {
    const file = path.join(root, "private-audit.log");
    setCustomAuditLogPath(file);
    closeAuditLog();
    appendAuditLog({ type: "grant_created", timestamp: Date.now() });
    assert.strictEqual(getAuditLogStatus().modeWarning, null);
    const text = await run("doctor");
    assert.doesNotMatch(text, /AUDIT LOG MODE/);
  });
});
