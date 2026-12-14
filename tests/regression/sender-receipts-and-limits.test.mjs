import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";

// WO-002, item 1: a sender can see what became of its own message from its own machine, and a
// pair near the owner gate says so before it stops.
//
//  A. accepted -> held -> delivered, readable with `agentlinx receipts <id>` on the sender's
//     side, with the exact command that releases the hold. Guarded by a control: the sender's
//     record never gains a state the hub did not send.
//  B. a hold that expires turns the sender's record to expired (the receipt arrives after the
//     sender's wait already ended, so this is the late-receipt path).
//  C. the sender is warned at 45 of 50 with the exact resume command, and the stop at the 50th
//     names that same command in the refusal the sender reads.
//
// Real mutual-TLS nodes. No model runs and no agent is woken: a receipt is metadata.

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "omp-link.mjs");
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

function writeHubConfig(dir, timings) {
  fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, timings }) + "\n", { mode: 0o600 });
}

/** Pair `client` to `hub` the way an operator would: SAS compared, then approved. */
async function pairToHub(hub, client, permissions = DEFAULT_PERMISSIONS) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(outcome.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
  assert.ok(hub.approvePairing(req.id, permissions, outcome.sasCode), "pairing must be approved");
  assert.ok(await pollUntil(() => client.isAuthenticated), "client must reach authenticated");
}

/** Remember the hub in the seat's link.json, so the CLI can name the room it belongs to. */
function writeRoom(dir, hub, port) {
  fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({
    currentRoomId: hub.roomId,
    rooms: [{ roomId: hub.roomId, label: "lab", hubPrincipalId: hub.identity.principalId, hubFingerprint: hub.identity.fingerprint, endpoint: `127.0.0.1:${port}`, lastJoinedAt: Date.now() }],
  }, null, 2) + "\n", { mode: 0o600 });
}

/** The seat's own receipts.json, parsed, as the CLI reads it. */
function outbox(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "receipts.json"), "utf8"));
  } catch {
    return { entries: [] };
  }
}
function entry(dir, id) {
  return outbox(dir).entries.find((e) => e.id === id) ?? null;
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

after(() => {
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("REGRESSION WO-002 A/B: the sender's own receipt record", () => {
  // One hub per test, with its own expiry. A hold that must survive every CLI call needs a long
  // TTL (each `cli()` spawns a node process, which can outlast a short one); the expiry test needs
  // a short one. Sharing a hub made the pair a race in both directions.
  let hubA, senderA, dirHubA, dirSenderA;
  let hubB, senderB, dirHubB, dirSenderB;
  const inbox = [], seen = [];

  async function makePair(prefix, holdExpiryMs) {
    const hubDir = mkTmp(`${prefix}-hub-`);
    const senderDir = mkTmp(`${prefix}-sender-`);
    writeHubConfig(hubDir, { holdExpiryMs, messageReceiptMs: 100 });
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "hub", holdEvery: 1 });
    await hub.startHub();
    const sender = new LinkNode({ port: 0, customOmpDir: senderDir, terminalName: "sender" });
    sender.onMessage = (m) => { inbox.push(m); seen.push(m.id); };
    await pairToHub(hub, sender);
    writeRoom(senderDir, hub, hub.port);
    return { hub, sender, hubDir, senderDir };
  }

  before(async () => {
    const logDir = mkTmp("sr-log-");
    setCustomAuditLogPath(path.join(logDir, "audit.log"));
    // A: the hold must survive the CLI calls this test makes (long).
    ({ hub: hubA, sender: senderA, hubDir: dirHubA, senderDir: dirSenderA } = await makePair("sr-a", 60_000));
    // B: the same pair, on a hub whose holds expire while the test watches (short).
    ({ hub: hubB, sender: senderB, hubDir: dirHubB, senderDir: dirSenderB } = await makePair("sr-b", 600));
  });

  after(async () => {
    for (const node of [senderA, senderB, hubA, hubB]) { try { await node?.stop(); } catch {} }
  });

  test("A: accepted then held at once, and the CLI names the exact release command", async () => {
    const sent = await senderA.sendMessageDetailed("hub", "work-1");
    assert.strictEqual(sent.delivered, false);
    assert.strictEqual(sent.reason, "held for the owner");
    assert.ok(typeof sent.id === "string" && sent.id.length > 8, "the sender quotes this id");

    const held = entry(dirSenderA, sent.id);
    assert.ok(held, "the sender recorded its own send");
    assert.deepStrictEqual(held.events.map((e) => e.state), ["accepted", "held"]);

    const viaCli = cli(dirSenderA, ["receipts", sent.id]);
    assert.strictEqual(viaCli.code, 0, viaCli.stderr);
    assert.match(viaCli.stdout, /: held/);
    assert.match(viaCli.stdout, new RegExp(`agentlinx release ${sent.id}`), "the release command names the held id");
    assert.ok(!viaCli.stdout.includes("work-1"), "a receipt never carries message text");

    // Control: the record says held and nothing stronger until the hub says so.
    await sleep(200);
    assert.deepStrictEqual(entry(dirSenderA, sent.id).events.map((e) => e.state), ["accepted", "held"]);

    const heldId = hubA.getHeldMessages()[0].id;
    assert.strictEqual(hubA.approveMessage(heldId), true);
    assert.ok(
      await pollUntil(() => entry(dirSenderA, sent.id)?.events.some((e) => e.state === "delivered")),
      "release must reach the sender's own record as delivered",
    );
    assert.deepStrictEqual(entry(dirSenderA, sent.id).events.map((e) => e.state), ["accepted", "held", "delivered"]);
    const after = cli(dirSenderA, ["receipts", sent.id]);
    assert.match(after.stdout, /: delivered/);

    // Control: a second message is held for the same reason, and its record does not claim
    // anything the hub did not say — no delivered, no invented state.
    const second = await senderA.sendMessageDetailed("hub", "work-2");
    await sleep(200);
    assert.deepStrictEqual(entry(dirSenderA, second.id).events.map((e) => e.state), ["accepted", "held"]);
    assert.notStrictEqual(second.id, sent.id, "each send gets its own id");
  });

  test("B: a hold that expires turns the sender's record to expired, not silently held", async () => {
    const sent = await senderB.sendMessageDetailed("hub", "work-expiring");
    assert.strictEqual(sent.reason, "held for the owner");
    assert.deepStrictEqual(entry(dirSenderB, sent.id).events.map((e) => e.state), ["accepted", "held"]);
    // The expiry receipt arrives after the sender's wait ended: the late-receipt path.
    assert.ok(
      await pollUntil(() => entry(dirSenderB, sent.id)?.events.some((e) => e.state === "expired"), 5_000),
      "the sender must learn the hold expired",
    );
    const expired = entry(dirSenderB, sent.id).events.find((e) => e.state === "expired");
    assert.strictEqual(expired.reason, "hold-expired");
    const viaCli = cli(dirSenderB, ["receipts", sent.id]);
    assert.strictEqual(viaCli.code, 0, viaCli.stderr);
    assert.match(viaCli.stdout, /: expired/);
  });
});

describe("REGRESSION WO-002 C: warned at 45, stopped at 50 with the resume command", () => {
  let hub, sender, hubDir, senderDir;
  const inbox = [];

  before(async () => {
    hubDir = mkTmp("sr2-hub-");
    senderDir = mkTmp("sr2-sender-");
    writeHubConfig(hubDir, { holdExpiryMs: 10_000, messageReceiptMs: 100 });
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "hub", holdEvery: 49 });
    await hub.startHub();
    sender = new LinkNode({ port: 0, customOmpDir: senderDir, terminalName: "sender" });
    sender.onMessage = (m) => { inbox.push(m); };
    await pairToHub(hub, sender);
    writeRoom(senderDir, hub, hub.port);
  });

  after(async () => {
    try { await sender?.stop(); } catch {}
    try { await hub?.stop(); } catch {}
  });

  test("the 45th message warns the sender, the 49th holds, the 50th stops and names resume", async () => {
    for (let i = 1; i <= 48; i++) {
      assert.strictEqual(sender.sendMessage("hub", `m-${i}`), true, `send ${i} failed`);
    }
    const warned = await pollUntil(() => inbox.some((m) => typeof m.text === "string" && m.text.startsWith("[owner gate] 45 of 50")));
    assert.ok(warned, "the sender must be warned at 45, before the stop");
    const warning = inbox.find((m) => typeof m.text === "string" && m.text.startsWith("[owner gate] 45 of 50"));
    assert.match(String(warning.text), /agentlinx resume "hub" "sender"|agentlinx resume "sender" "hub"/, "the warning names the exact command");

    const held = await sender.sendMessageDetailed("hub", "m-49");
    assert.strictEqual(held.reason, "held for the owner");
    const heldId = hub.getHeldMessages()[0].id;
    assert.strictEqual(hub.approveMessage(heldId), true);
    assert.ok(
      await pollUntil(() => [...hub.hubConnections.values()].some((c) => c.phase === "authenticated")),
      "the room is still up",
    );

    const fiftieth = await sender.sendMessageDetailed("hub", "m-50");
    assert.strictEqual(fiftieth.delivered, false);
    const resume = /resume it with: agentlinx resume "([^"]+)" "([^"]+)"/.exec(String(fiftieth.reason));
    assert.ok(resume, `the stop at 50 must name the resume verb: ${fiftieth.reason}`);
    assert.deepStrictEqual([resume[1], resume[2]].sort(), ["hub", "sender"].sort(), "and the actual pair");

    // The sender's own record shows the stop as held, with the same exact command.
    assert.deepStrictEqual(entry(senderDir, fiftieth.id).events.map((e) => e.state), ["accepted", "held"]);
    const stopEvent = entry(senderDir, fiftieth.id).events.find((e) => e.state === "held" && e.reason === "thread-stop");
    assert.ok(stopEvent, "the sender's record classified it as the thread stop");
    assert.match(String(stopEvent.releases), /agentlinx resume "[^"]+" "[^"]+"/);
    const viaCli = cli(senderDir, ["receipts", fiftieth.id]);
    assert.strictEqual(viaCli.code, 0, viaCli.stderr);
    assert.match(viaCli.stdout, /agentlinx resume "[^"]+" "[^"]+"/);
  });
});
