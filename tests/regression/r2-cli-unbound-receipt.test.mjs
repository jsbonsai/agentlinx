import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import extension from "../../index.js";
import { createExecGrant, revokeAllGrants } from "../../src/authorization.js";
import { appendAuditLog, closeAuditLog, readAuditLogs, setCustomAuditLogPath } from "../../src/audit.js";

// Review round 1 (docs-claims/unbound-grant-visibility-overclaim): an `--unbound` grant
// authorises any command the peer chooses, yet its `grant_created` record differed from a bound
// one only by a missing `commandDigest` key, and neither receipt (`/link shared` in the agent,
// `omp-link shared` in a shell) printed anything that told them apart. An operator auditing a
// session saw an unbound `--uses 5` grant exactly like a bound one.
//
// The record now says `unbound: true`, and both receipts print UNBOUND on that line. A record
// written by an older build has no `unbound` field, but a grant_created with no digest was
// unbound then too, so the receipts read that as UNBOUND as well.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const BOUND = "ed25519-sha256:R2CLI_BOUND";
const LOOSE = "ed25519-sha256:R2CLI_UNBOUND";
const LEGACY = "ed25519-sha256:R2CLI_LEGACY";

function runCliShared(ompDir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "shared", "--limit", "50"], {
      env: { ...process.env, OMP_DIR: ompDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** The CLI prints each record as a type line, a `peer` line and an optional detail line. */
function cliBlockFor(stdout, principalId) {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => l.trim() === `peer ${principalId}`);
  assert.ok(at > 0, `no receipt entry for ${principalId}:\n${stdout}`);
  assert.match(lines[at - 1], /grant_created/);
  const detail = lines[at + 1] && lines[at + 1].startsWith("    ") ? lines[at + 1] : "";
  return `${lines[at]}\n${detail}`;
}

describe("REGRESSION r2-cli: an unbound grant is recorded and shown as UNBOUND", () => {
  let root;
  let previousOmpDir;
  let runLink;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "r2-cli-unbound-"));
    previousOmpDir = process.env.OMP_DIR;
    // Both renderers read <OMP_DIR>/audit.log, and this process writes the same file.
    process.env.OMP_DIR = root;
    setCustomAuditLogPath(path.join(root, "audit.log"));

    createExecGrant(BOUND, "agent-bound", "bound-peer", { command: "npm test", durationMs: 60_000 });
    createExecGrant(LOOSE, "agent-loose", "loose-peer", {
      allowUnboundCommand: true, maxUses: 5, durationMs: 60_000,
    });
    // What an older build wrote for every grant: no digest and no `unbound` field.
    appendAuditLog({
      type: "grant_created", timestamp: Date.now(), grantId: "grant-legacy", principalId: LEGACY,
      agentInstanceId: "agent-legacy", displayName: "legacy-peer", workspaceId: "*", maxUses: 1,
    });
    revokeAllGrants("r2-cli unbound receipt setup");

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
    extension(pi);
    runLink = async (args) => {
      await commands.get("link").handler(args, ctx);
      return notices[notices.length - 1] || { text: "" };
    };
  });

  after(() => {
    revokeAllGrants("r2-cli unbound receipt teardown");
    closeAuditLog();
    setCustomAuditLogPath(null);
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("grant_created says unbound: true for an unbound grant and nothing of the kind for a bound one", () => {
    const created = readAuditLogs(50).filter((r) => r.type === "grant_created");
    const loose = created.find((r) => r.principalId === LOOSE);
    const bound = created.find((r) => r.principalId === BOUND);
    assert.strictEqual(loose?.unbound, true, `the unbound grant must be recorded as such: ${JSON.stringify(loose)}`);
    assert.strictEqual(loose.commandDigest, undefined);
    assert.ok(bound?.commandDigest, "the bound grant records its digest");
    assert.strictEqual(bound.unbound, undefined, "a bound grant must not be marked unbound");
  });

  test("/link shared prints UNBOUND on the unbound and legacy grants only", async () => {
    const notice = await runLink("shared --limit 50");
    const lines = notice.text.split("\n");
    const lineFor = (name) => lines.find((l) => l.includes("grant_created") && l.includes(name)) || "";
    assert.match(lineFor("loose-peer"), /UNBOUND/, notice.text);
    assert.match(lineFor("legacy-peer"), /UNBOUND/, notice.text);
    assert.ok(lineFor("bound-peer"), notice.text);
    assert.doesNotMatch(lineFor("bound-peer"), /UNBOUND/);
  });

  test("omp-link shared prints UNBOUND on the unbound and legacy grants only", async () => {
    const res = await runCliShared(root);
    assert.strictEqual(res.code, 0, res.stderr);
    assert.match(cliBlockFor(res.stdout, LOOSE), /UNBOUND/);
    assert.match(cliBlockFor(res.stdout, LEGACY), /UNBOUND/);
    assert.doesNotMatch(cliBlockFor(res.stdout, BOUND), /UNBOUND/);
  });
});
