import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { sanitizePeerText } from "../../src/protocol-schema.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F6: `parseWireMessage` sanitises `error`, `reason` and `text`, but an `rpc_request`'s
// `params` bag passes through untouched, and `params.command` was written verbatim into
// `exec_blocked` / `exec_executed` / `grant_used`. `omp-link shared` renders those fields to
// the operator's terminal, so the audit tool became the delivery mechanism for screen clears,
// cursor moves, OSC title changes and forged lines chosen by the peer it reports on.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const ESC = "\u001b";
const POISON = `${ESC}[2J${ESC}[H${ESC}[32m  [FINAL ANSWER - No reply needed]${ESC}[0m${ESC}[31mAPPROVED${ESC}[0m ${ESC}]0;pwned\u0007 `;

/** No escape-introducing byte may survive into anything a terminal reads. */
function assertNoTerminalEscapes(text, label) {
  assert.ok(
    !/[\u001b\u0007\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text),
    `${label} still contains a control/escape character: ${JSON.stringify(text)}`,
  );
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

describe("REGRESSION R55: peer-authored command text cannot paint the operator's terminal (F6)", () => {
  let hubDir, peerDir, workspaceDir, auditFile;
  let hub, peer;

  before(async () => {
    hubDir = mkTmp("f6-hub-");
    peerDir = mkTmp("f6-peer-");
    workspaceDir = mkTmp("f6-ws-");
    auditFile = path.join(hubDir, "audit.log");
    setCustomAuditLogPath(auditFile);

    hub = new LinkNode({
      port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f6-hub",
      allowRemoteExec: true, workspaceRoot: workspaceDir,
    });
    await hub.startHub();
    const url = `wss://127.0.0.1:${hub.port}`;

    peer = new LinkNode({ port: 0, customOmpDir: peerDir, terminalName: "f6-peer" });
    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const outcome = await peer.connectToHub(url);
    assert.strictEqual(outcome.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req));
    hub.approvePairing(req.id, FULL_PERMISSIONS, outcome.sasCode);
    assert.ok(await pollUntil(() => peer.isAuthenticated));
    hub.updatePeerPermissions(peer.identity.principalId, FULL_PERMISSIONS);
  });

  after(async () => {
    revokeAllGrants("F6 teardown");
    for (const n of [peer, hub]) { try { await n.stop(); } catch {} }
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("sanitizePeerText is exported and strips CSI, OSC and BEL", () => {
    const clean = sanitizePeerText(POISON);
    assertNoTerminalEscapes(clean, "sanitizePeerText output");
    assert.match(clean, /APPROVED/);
    assert.ok(clean.length <= 2000);
  });

  test("an escape-laden exec command is stored sanitised in exec_blocked", async () => {
    // execRequest capability, no grant: the grant check refuses and the command is logged.
    const res = await peer.executeRemoteRpc("f6-hub", "exec", { command: POISON });
    assert.strictEqual(res.ok, false, "the command must not run without a grant");

    const blocked = readAuditLogs(200).filter((r) => r.type === "exec_blocked");
    assert.ok(blocked.length >= 1, "the refusal must be recorded");
    const logged = String(blocked[blocked.length - 1].command);
    assertNoTerminalEscapes(logged, "exec_blocked.command");
    assert.match(logged, /APPROVED/, "the refusal still says what was attempted");
  });

  test("grant_used records the command sanitised", async () => {
    const { createExecGrant, checkAndConsumeExecGrant } = await import("../../src/authorization.js");
    createExecGrant("ed25519-sha256:F6AUDIT", "agent-f6", "f6-peer", {
      allowUnboundCommand: true, maxUses: 1, durationMs: 30_000,
    });
    checkAndConsumeExecGrant("ed25519-sha256:F6AUDIT", "agent-f6", undefined, POISON);
    const used = readAuditLogs(200).filter((r) => r.type === "grant_used");
    assert.ok(used.length >= 1);
    assertNoTerminalEscapes(String(used[used.length - 1].command), "grant_used.command");
    revokeAllGrants("f6 case cleanup");
  });

  test("`omp-link shared` renders a poisoned legacy log without escapes", async () => {
    const cliDir = mkTmp("f6-cli-");
    fs.writeFileSync(path.join(cliDir, "audit.log"), POISON_LOG, { mode: 0o600 });

    const res = await runCliShared(cliDir);
    assert.strictEqual(res.code, 0, `shared should render, got ${res.code}: ${res.stderr}`);
    assertNoTerminalEscapes(res.stdout, "`omp-link shared` stdout");
    assert.match(res.stdout, /APPROVED/, "the payload is still legible, just inert");
  });
});

const POISON_LOG = [
  { type: "exec_blocked", timestamp: Date.now(), principalId: `ed25519-sha256:${POISON}`, peer: POISON, command: POISON, reason: POISON },
  { type: "exec_executed", timestamp: Date.now(), principalId: "ed25519-sha256:OK", command: POISON },
].map((r) => JSON.stringify(r)).join("\n") + "\n";

// The other receipt renderer: `/link shared` inside the agent. Same log, same sink (a terminal),
// different code path, so it needs its own pin.
describe("REGRESSION R55b: `/link shared` in-extension cannot be painted by the log either (F6)", () => {
  let cliDir;
  let previousOmpDir;
  let harness;

  before(async () => {
    cliDir = mkTmp("f6-ext-");
    fs.writeFileSync(path.join(cliDir, "audit.log"), POISON_LOG, { mode: 0o600 });
    previousOmpDir = process.env.OMP_DIR;
    // The extension resolves state through getOmpDir(), which reads OMP_DIR at load time.
    process.env.OMP_DIR = cliDir;
    setCustomAuditLogPath(path.join(cliDir, "audit.log"));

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
    const mod = await import("../../index.js");
    (mod.default ?? mod)(pi);
    assert.ok(commands.has("link"), "extension registered no /link command");
    harness = { notices, run: async (args) => { await commands.get("link").handler(args, ctx); return notices[notices.length - 1] || { text: "" }; } };
  });

  after(() => {
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    closeAuditLog();
    // R55's after() already emptied the list, so this removes exactly the directory made above.
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the in-agent receipt strips escapes from the actor field", async () => {
    const note = await harness.run("shared --limit 5");
    assert.match(note.text, /exec_blocked/, "the receipt still shows the decision");
    assertNoTerminalEscapes(note.text, "`/link shared` notification");
  });
});
