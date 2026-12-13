import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog, appendAuditLog } from "../../src/audit.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";

// WO-002, item 2: one message's whole path must be reconstructable from the audit log alone.
// sent -> held -> released (the hold re-mints the id) -> delivered, plus the query surface:
// `agentlinx log --id`, `--pair` with `--since`, and the newest-N cap. The log never carries
// the message body: only ids, names, types and sizes.

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "omp-link.mjs");
const BODY_MARKER = "audit-path-body-marker";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 5_000, stepMs = 20) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function pairToHub(hub, client, permissions = DEFAULT_PERMISSIONS) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(outcome.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
  assert.ok(hub.approvePairing(req.id, permissions, outcome.sasCode), "pairing must be approved");
  assert.ok(await pollUntil(() => client.isAuthenticated), "client must reach authenticated");
}

function cli(dir, args) {
  try {
    return { code: 0, stdout: execFileSync(process.execPath, [BIN, ...args], {
      env: { ...process.env, OMP_DIR: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
    }) };
  } catch (e) {
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

function logJson(dir, args) {
  const r = cli(dir, ["log", ...args, "--json"]);
  assert.strictEqual(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe("REGRESSION WO-002 D: one message's path is reconstructable from audit.log alone", () => {
  let hub, alpha, beta, hubDir, alphaDir, betaDir, betaName;

  before(async () => {
    hubDir = mkTmp("ap-hub-");
    alphaDir = mkTmp("ap-alpha-");
    betaDir = mkTmp("ap-beta-");
    // The hub writes the log the CLI will read, in the hub's own state directory.
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    fs.writeFileSync(path.join(hubDir, "link.json"), JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, timings: { holdExpiryMs: 30_000 } }) + "\n", { mode: 0o600 });
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "hub", holdEvery: 1 });
    await hub.startHub();
    alpha = new LinkNode({ port: 0, customOmpDir: alphaDir, terminalName: "alpha" });
    beta = new LinkNode({ port: 0, customOmpDir: betaDir, terminalName: "beta" });
    await pairToHub(hub, alpha);
    await pairToHub(hub, beta);
    const row = hub.getConnectedTerminalsList().find((t) => t.principalId === beta.identity.principalId);
    betaName = row?.name ?? "beta";
    // A record that predates the window, with the same pair, so --since has something to exclude.
    appendAuditLog({ type: "message_sent", timestamp: Date.now() - 2 * 60 * 60 * 1000, pair: ["alpha", betaName], messageId: "11111111-0000-4000-8000-000000000000", chars: 0 });
  });

  after(async () => {
    try { await alpha?.stop(); } catch {}
    try { await beta?.stop(); } catch {}
    try { await hub?.stop(); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  test("sent -> held -> released -> delivered, by --id, and never the body", async () => {
    const sent = await alpha.sendMessageDetailed(betaName, BODY_MARKER);
    assert.strictEqual(sent.delivered, false);
    assert.strictEqual(sent.reason, "held for the owner");
    const heldId = hub.getHeldMessages()[0]?.id;
    assert.strictEqual(heldId, sent.id, "the hold keeps the sender's id");
    assert.strictEqual(hub.approveMessage(heldId), true, "the owner releases the hold");
    assert.ok(
      await pollUntil(() => {
        const doc = logJson(hubDir, ["--id", sent.id]);
        return doc.records.some((r) => r.type === "message_delivered");
      }),
      "the delivery is in the log",
    );

    const doc = logJson(hubDir, ["--id", sent.id]);
    const types = doc.records.map((r) => r.type);
    assert.deepStrictEqual(types, ["message_sent", "message_held", "message_released", "message_delivered"]);
    assert.strictEqual(doc.id, sent.id);
    assert.strictEqual(doc.count, 4);
    // The release names both ids: following it is what makes the path whole.
    const released = doc.records.find((r) => r.type === "message_released");
    assert.strictEqual(released.heldId, sent.id);
    assert.notStrictEqual(released.messageId, sent.id);
    assert.strictEqual(doc.records.find((r) => r.type === "message_delivered").messageId, released.messageId);
    // No record carries the body, and the human output is capped.
    const json = JSON.stringify(doc);
    assert.ok(!json.includes(BODY_MARKER), "the audit log must not carry message text");
    const human = cli(hubDir, ["log", "--id", sent.id]);
    assert.strictEqual(human.code, 0, human.stderr);
    assert.ok(!human.stdout.includes(BODY_MARKER));
    assert.strictEqual(human.stdout.trim().split("\n").length, 4, "one line per event, newest last");
    assert.match(human.stdout, /message_sent[\s\S]*message_held[\s\S]*message_released[\s\S]*message_delivered/);
  });

  test("--pair with --since keeps the thread and excludes the old record; --limit caps", async () => {
    const all = logJson(hubDir, ["--pair", `alpha,${betaName}`]);
    assert.ok(all.records.some((r) => r.messageId === "11111111-0000-4000-8000-000000000000"), "the old record is matched without --since");
    const recent = logJson(hubDir, ["--pair", `alpha,${betaName}`, "--since", "1h"]);
    assert.ok(!recent.records.some((r) => r.messageId === "11111111-0000-4000-8000-000000000000"), "--since 1h excludes the 2h-old record");
    assert.ok(recent.records.some((r) => r.type === "message_sent"), "and keeps this hour's path");
    const one = logJson(hubDir, ["--pair", `alpha,${betaName}`, "--limit", "1"]);
    assert.strictEqual(one.count, 1, "the newest-N cap is what keeps output bounded");
    // Control: a pair that never spoke yields nothing rather than everything.
    const none = logJson(hubDir, ["--pair", "alpha,nobody-here"]);
    assert.strictEqual(none.count, 0);
    // Control: an id that does not exist says so, and is not an error.
    const missing = cli(hubDir, ["log", "--id", "99999999-0000-4000-8000-000000000000"]);
    assert.strictEqual(missing.code, 0);
    assert.match(missing.stdout, /No audit record names/);
  });
});
