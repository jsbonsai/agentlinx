import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { isPathWithinDenyRoot } from "../../src/inspection.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, robustness/f5-state-dir-deny-case-sensitive.
//
// F5's state-directory deny compared the requested path with the state roots using `===` and
// `startsWith`. `fs.realpathSync` (the JS implementation) and `path.resolve` keep the caller's
// spelling, so on a case-insensitive filesystem — macOS APFS and Windows NTFS by default —
// `~/.OMP/paired-devices.json` is the trust graph but did not look like the state directory, and
// with the state directory inside the workspace (pi run from $HOME, or OMP_DIR in the project)
// nothing else stops it: no SENSITIVE_PATTERNS entry matches omp-link's own files.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Temporarily report another platform, the way the deny check reads it. */
function asPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

function tmpIsCaseInsensitive() {
  const dir = mkTmp("r2-case-probe-");
  fs.writeFileSync(path.join(dir, "Probe"), "");
  return fs.existsSync(path.join(dir, "PROBE"));
}

describe("REGRESSION r2-core C1: the state-directory deny holds for a differently-cased spelling", () => {
  let workspaceDir, stateDir, node;

  before(() => {
    // The configuration the review names: the state directory lives inside the workspace.
    workspaceDir = mkTmp("r2-case-ws-");
    stateDir = path.join(workspaceDir, ".omp");
    fs.mkdirSync(stateDir);
    setCustomAuditLogPath(path.join(stateDir, "audit.log"));
    node = new LinkNode({ port: 0, customOmpDir: stateDir, terminalName: "case-sender", workspaceRoot: workspaceDir });
    fs.writeFileSync(path.join(stateDir, "paired-devices.json"), JSON.stringify({ devices: [] }));
  });

  after(async () => {
    try { await node?.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the comparison folds case where the platform's filesystems do, and only there", () => {
    assert.strictEqual(isPathWithinDenyRoot("/Users/me/.OMP/paired-devices.json", "/Users/me/.omp", "darwin"), true);
    assert.strictEqual(isPathWithinDenyRoot("/Users/me/.OMP", "/Users/me/.omp", "darwin"), true);
    assert.strictEqual(isPathWithinDenyRoot("C:\\Users\\Me\\.OMP\\audit.log", "c:\\users\\me\\.omp", "win32"), true);
    assert.strictEqual(isPathWithinDenyRoot("/home/me/.OMP/paired-devices.json", "/home/me/.omp", "linux"), false,
      "a case-sensitive filesystem has two different directories here");
    assert.strictEqual(isPathWithinDenyRoot("/home/me/.omp/audit.log", "/home/me/.omp", "linux"), true);
    // A shared prefix is not containment, whatever the platform.
    assert.strictEqual(isPathWithinDenyRoot("/Users/me/.omp-other/x", "/Users/me/.omp", "darwin"), false);
    assert.strictEqual(isPathWithinDenyRoot("/home/me/.omp2/x", "/home/me/.omp", "linux"), false);
  });

  test("on a case-insensitive platform a differently-cased request is refused as the state directory", async () => {
    const res = await asPlatform("darwin", () =>
      node.sendFile("anyone", path.join(workspaceDir, ".OMP", "paired-devices.json")));
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /state directory/i, `must be refused by the state-directory deny: ${JSON.stringify(res)}`);
    const refused = readAuditLogs(50).filter((r) => r.type === "outbound_state_dir_refused");
    assert.ok(refused.length >= 1, "the refusal must be on the receipt");
    assert.strictEqual(refused.at(-1).requested, path.join(workspaceDir, ".OMP", "paired-devices.json"));
  });

  test("on a real case-insensitive filesystem the altered spelling is refused", async (t) => {
    if (!tmpIsCaseInsensitive()) {
      t.skip("this host's temp filesystem is case-sensitive; the platform case above covers the comparison");
      return;
    }
    const res = await node.sendFile("anyone", path.join(workspaceDir, ".OMP", "paired-devices.json"));
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /state directory/i, JSON.stringify(res));
  });
});
