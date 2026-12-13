import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, NO_PERMISSIONS } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";

// A hub started with `holdEvery` keeps every N-th message of a pair since the owner last spoke
// for the owner instead of dispatching it, refuses further messages in that pair until the
// owner acts, and stops the pair at the constant 50. This suite pins the gate, the three owner
// decisions (approve/deny/resume), the expiry, the receipts, the journal and audit lines, the
// `thread_*` RPCs (answer only a full-permission terminal of the hub's own device), and the
// hold-nothing behaviour of a hub built without `holdEvery`.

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

function readJournal(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse);
}

/** Pair `client` to `hub` the way an operator would: SAS compared, then approved. */
async function pairToHub(hub, client, permissions = DEFAULT_PERMISSIONS) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(outcome.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
  const paired = hub.approvePairing(req.id, permissions, outcome.sasCode);
  assert.ok(paired, "pairing must be approved with the matching SAS");
  assert.ok(await pollUntil(() => client.isAuthenticated), "client must reach authenticated");
}

/** Write a hub's link.json before constructing it, so getTimings reads holdExpiryMs. */
function writeHubConfig(dir, holdExpiryMs) {
  fs.writeFileSync(
    path.join(dir, "link.json"),
    `${JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, timings: { holdExpiryMs } }, null, 2)}\n`,
  );
}

function counter(hub, a, b) {
  return hub.getThreadCounters().find((t) => t.pair[0] === a && t.pair[1] === b);
}

describe("the hub holds every N-th message of a thread for the owner until the owner acts", () => {
  let hub, a, b, mute, sib;
  let hub50, c, d;
  let hubx, e, f;
  let hub0, g, h;
  let jfile = () => "", jfile50 = () => "", jfilex = () => "";
  let aInbox = [], bInbox = [], hubInbox = [], dInbox = [], eInbox = [], fInbox = [], hInbox = [];

  before(async () => {
    const logDir = mkTmp("ha-log-");
    setCustomAuditLogPath(path.join(logDir, "audit.log"));

    // ha-hub: holdEvery 3, expiry 2000 ms.
    const hubDir = mkTmp("ha-hub-");
    writeHubConfig(hubDir, 2_000);
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "ha-hub", sessionId: "ha", holdEvery: 3 });
    await hub.startHub();
    hub.onMessage = (m) => hubInbox.push(m);
    jfile = () => path.join(hubDir, "journal", "ha.jsonl");

    a = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-a-"), terminalName: "ha-a" });
    b = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-b-"), terminalName: "ha-b" });
    mute = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-mute-"), terminalName: "ha-mute" });
    a.onMessage = (m) => aInbox.push(m);
    b.onMessage = (m) => bInbox.push(m);

    await pairToHub(hub, a);
    await pairToHub(hub, b);
    await pairToHub(hub, mute, NO_PERMISSIONS);
    assert.ok(
      await pollUntil(() => a.getConnectedTerminalsList().some((t) => t.name === "ha-b")),
      "test setup: ha-a never saw ha-b in the roster",
    );

    // ha-hub50: the last legal holdEvery, so the 49th is held and the 50th stops the thread.
    const hub50Dir = mkTmp("ha-hub50-");
    writeHubConfig(hub50Dir, 10_000);
    hub50 = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hub50Dir, terminalName: "ha-hub50", sessionId: "ha50", holdEvery: 49 });
    await hub50.startHub();
    jfile50 = () => path.join(hub50Dir, "journal", "ha50.jsonl");
    c = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-c-"), terminalName: "ha-c" });
    d = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-d-"), terminalName: "ha-d" });
    d.onMessage = (m) => dInbox.push(m);
    await pairToHub(hub50, c);
    await pairToHub(hub50, d);

    // ha-hubx: holdEvery 1 with a short expiry, so every message is held and expires quickly.
    const hubxDir = mkTmp("ha-hubx-");
    writeHubConfig(hubxDir, 200);
    hubx = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubxDir, terminalName: "ha-hubx", sessionId: "hax", holdEvery: 1 });
    await hubx.startHub();
    jfilex = () => path.join(hubxDir, "journal", "hax.jsonl");
    e = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-e-"), terminalName: "ha-e" });
    f = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-f-"), terminalName: "ha-f" });
    e.onMessage = (m) => eInbox.push(m);
    f.onMessage = (m) => fInbox.push(m);
    await pairToHub(hubx, e);
    await pairToHub(hubx, f);

    // ha-hub0: no holdEvery — the hub behaves exactly as before.
    const hub0Dir = mkTmp("ha-hub0-");
    writeHubConfig(hub0Dir, 2_000);
    hub0 = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hub0Dir, terminalName: "ha-hub0", sessionId: "ha0" });
    await hub0.startHub();
    g = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-g-"), terminalName: "ha-g" });
    h = new LinkNode({ port: 0, customOmpDir: mkTmp("ha-h-"), terminalName: "ha-h" });
    h.onMessage = (m) => hInbox.push(m);
    await pairToHub(hub0, g);
    await pairToHub(hub0, h);
  });

  after(async () => {
    for (const node of [sib, mute, b, a, hub, d, c, hub50, f, e, hubx, h, g, hub0]) {
      try { await node?.stop(); } catch {}
    }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the N-th message since the owner spoke is held, and nobody's onMessage sees it", async () => {
    const one = await a.sendMessageWithReceipt("ha-b", "m1");
    assert.deepStrictEqual(one, { delivered: true });
    const two = await a.sendMessageWithReceipt("ha-b", "m2");
    assert.deepStrictEqual(two, { delivered: true });
    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "m1")), "ha-b never saw \"m1\"");
    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "m2")), "ha-b never saw \"m2\"");

    const three = await a.sendMessageWithReceipt("ha-b", "m3");
    assert.deepStrictEqual(three, { delivered: false, reason: "held for the owner" });
    await sleep(300);
    assert.ok(!bInbox.some((m) => m.text === "m3"), "ha-b saw a held message");
    assert.ok(!hubInbox.some((m) => m.text === "m3"), "the hub terminal saw a held message");

    const lines = readJournal(jfile());
    const last = lines[lines.length - 1];
    assert.strictEqual(last.outcome, "held");
    assert.strictEqual(last.count, 3);
    assert.strictEqual(last.sinceOwner, 3);

    assert.strictEqual(counter(hub, "ha-a", "ha-b").held, 1);

    const heldAudit = readAuditLogs(100_000).find((r) => r.type === "message_held" && r.messageId === last.id);
    assert.ok(heldAudit, "no message_held audit line");
    assert.strictEqual(heldAudit.principalId, a.identity.principalId);
    assert.strictEqual(heldAudit.hasOwnProperty("text"), false, "message_held must not carry the text");

    const held = hub.getHeldMessages();
    assert.strictEqual(held.length, 1);
    assert.strictEqual(held[0].text, "m3");
  });

  test("while a message is held the thread refuses more, without counting", async () => {
    const four = await b.sendMessageWithReceipt("ha-a", "m4");
    assert.deepStrictEqual(four, { delivered: false, reason: "not delivered: thread held for the owner" });

    assert.strictEqual(counter(hub, "ha-a", "ha-b").count, 3);
    const lines = readJournal(jfile());
    const last = lines[lines.length - 1];
    assert.strictEqual(last.outcome, "not-delivered");
    assert.strictEqual(last.reason, "held");
    assert.strictEqual(last.count, 3, "a refused frame must not count");
    assert.ok(!aInbox.some((m) => m.text === "m4"), "ha-a saw a message refused while its pair was held");
  });

  test("approveMessage delivers once, under a new id, and is not an owner word", async () => {
    const held = hub.getHeldMessages()[0];
    assert.strictEqual(hub.approveMessage(held.id), true);

    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "m3")), "ha-b never saw the released \"m3\"");
    const seen = bInbox.filter((m) => m.text === "m3");
    assert.strictEqual(seen.length, 1, "the release must deliver exactly once");
    assert.notStrictEqual(seen[0].id, held.id, "a released message must carry a fresh id");
    assert.strictEqual(seen[0].from, "ha-a");
    assert.strictEqual(seen[0].originPrincipalId, a.identity.principalId);

    const lines = readJournal(jfile());
    const released = lines[lines.length - 2];
    const delivered = lines[lines.length - 1];
    assert.strictEqual(released.outcome, "released");
    assert.strictEqual(released.heldId, held.id);
    assert.strictEqual(delivered.outcome, "delivered");
    assert.strictEqual(delivered.id, released.id, "dispatch must journal the new id, not the held one");

    const relAudit = readAuditLogs(100_000).find((r) => r.type === "message_released" && r.heldId === held.id);
    assert.ok(relAudit, "no message_released audit line");
    assert.strictEqual(relAudit.by, "local");
    assert.strictEqual(relAudit.messageId, released.id);

    assert.strictEqual(hub.approveMessage(held.id), false, "a released id must not be released again");
    assert.deepStrictEqual(hub.getHeldMessages(), []);
    const counters = counter(hub, "ha-a", "ha-b");
    assert.strictEqual(counters.held, 0);
    assert.strictEqual(counters.sinceOwner, 3, "a release is not an owner word");
  });

  test("the next hold comes N messages later", async () => {
    await a.sendMessageWithReceipt("ha-b", "m5");
    await a.sendMessageWithReceipt("ha-b", "m6");
    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "m5")), "ha-b never saw \"m5\"");
    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "m6")), "ha-b never saw \"m6\"");

    const seven = await a.sendMessageWithReceipt("ha-b", "m7");
    assert.deepStrictEqual(seven, { delivered: false, reason: "held for the owner" });
    const counters = counter(hub, "ha-a", "ha-b");
    assert.strictEqual(counters.count, 6);
    assert.strictEqual(counters.held, 1);
  });

  test("denyMessage stops the thread until resumeThread", async () => {
    const m7 = hub.getHeldMessages()[0];
    assert.strictEqual(hub.denyMessage(m7.id), true);

    assert.ok(
      await pollUntil(() => aInbox.some((m) => m.from === "ha-hub" && m.text === "not delivered: the owner stopped this thread")),
      "the sender never got the owner-stopped receipt",
    );
    assert.ok(!bInbox.some((m) => m.text === "m7"), "ha-b saw a message the owner denied");

    const lines = readJournal(jfile());
    const last = lines[lines.length - 1];
    assert.strictEqual(last.outcome, "denied");
    assert.strictEqual(last.reason, "owner");
    assert.strictEqual(last.id, m7.id);

    const deniedAudit = readAuditLogs(100_000).find((r) => r.type === "message_denied" && r.messageId === m7.id);
    assert.ok(deniedAudit, "no message_denied audit line");
    assert.strictEqual(deniedAudit.by, "local");
    const stoppedAudit = readAuditLogs(100_000).find(
      (r) => r.type === "thread_stopped" && r.reason === "owner" && r.by === "local" && r.messageId === undefined,
    );
    assert.ok(stoppedAudit, "no owner thread_stopped audit line");
    assert.strictEqual(stoppedAudit.count, 6);

    assert.strictEqual(counter(hub, "ha-a", "ha-b").stopped, "owner");

    const eight = await a.sendMessageWithReceipt("ha-b", "m8");
    assert.deepStrictEqual(eight, { delivered: false, reason: "not delivered: the owner stopped this thread" });
    assert.strictEqual(counter(hub, "ha-a", "ha-b").count, 6, "a stopped-pair refusal must not count");

    assert.strictEqual(hub.resumeThread("ha-b", "ha-a"), true, "resume must be order-insensitive");
    const resumedAudit = readAuditLogs(100_000).find((r) => r.type === "thread_resumed");
    assert.ok(resumedAudit, "no thread_resumed audit line");
    const counters = counter(hub, "ha-a", "ha-b");
    assert.strictEqual(counters.stopped, null);
    assert.strictEqual(counters.sinceOwner, 0, "a resume is the owner's second word");

    await a.sendMessageWithReceipt("ha-b", "m9");
    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "m9")), "ha-b never saw \"m9\" after the resume");

    assert.strictEqual(hub.resumeThread("ha-a", "nobody"), false, "an unknown pair must not resume");
  });

  test("the owner's own word resets the count", async () => {
    await a.sendMessageWithReceipt("ha-hub", "to-hub-1");
    await a.sendMessageWithReceipt("ha-hub", "to-hub-2");
    assert.ok(await pollUntil(() => hubInbox.some((m) => m.text === "to-hub-1")), "hub never saw to-hub-1");
    assert.ok(await pollUntil(() => hubInbox.some((m) => m.text === "to-hub-2")), "hub never saw to-hub-2");

    assert.strictEqual(hub.sendMessage("ha-a", "word"), true, "the hub's own send must route");
    assert.ok(await pollUntil(() => aInbox.some((m) => m.text === "word")), "ha-a never saw the hub's word");

    const r1 = await a.sendMessageWithReceipt("ha-hub", "t1");
    const r2 = await a.sendMessageWithReceipt("ha-hub", "t2");
    const r3 = await a.sendMessageWithReceipt("ha-hub", "t3");
    assert.deepStrictEqual(r1, { delivered: true });
    assert.deepStrictEqual(r2, { delivered: true });
    assert.deepStrictEqual(r3, { delivered: false, reason: "held for the owner" });
    const counters = counter(hub, "ha-a", "ha-hub");
    assert.strictEqual(counters.count, 6);
    assert.strictEqual(counters.sinceOwner, 3);
    assert.strictEqual(counters.held, 1);
  });

  test("the 50th message since the owner spoke stops the thread", async () => {
    for (let i = 1; i <= 48; i++) {
      assert.strictEqual(c.sendMessage("ha-d", `s50-${i}`), true, "a fire-and-forget send failed");
    }
    assert.ok(
      await pollUntil(() => dInbox.filter((m) => m.text.startsWith("s50-")).length === 48),
      "ha-d never collected the 48 sent messages",
    );

    const fortyNine = await c.sendMessageWithReceipt("ha-d", "s50-49");
    assert.deepStrictEqual(fortyNine, { delivered: false, reason: "held for the owner" });
    const heldId = hub50.getHeldMessages()[0].id;
    assert.strictEqual(hub50.approveMessage(heldId), true);
    assert.ok(
      await pollUntil(() => dInbox.some((m) => m.text === "s50-49")),
      "ha-d never saw the released 49th",
    );

    const fiftieth = await c.sendMessageWithReceipt("ha-d", "s50-50");
    assert.deepStrictEqual(fiftieth, {
      delivered: false,
      reason: 'not delivered: thread stopped at 50 messages; resume it with: agentlinx resume "ha-c" "ha-d"',
    });

    const lines = readJournal(jfile50());
    const last = lines[lines.length - 1];
    assert.strictEqual(last.outcome, "not-delivered");
    assert.strictEqual(last.reason, "thread stopped at 50 messages");
    assert.strictEqual(last.count, 50);

    const limitAudit = readAuditLogs(100_000).find((r) => r.type === "thread_stopped" && r.reason === "limit");
    assert.ok(limitAudit, "no limit thread_stopped audit line");
    assert.strictEqual(limitAudit.count, 50);

    const counters = counter(hub50, "ha-c", "ha-d");
    assert.strictEqual(counters.stopped, "limit");
    assert.strictEqual(counters.count, 50);

    assert.strictEqual(hub50.resumeThread("ha-c", "ha-d"), true);
    await c.sendMessageWithReceipt("ha-d", "s50-51");
    assert.ok(
      await pollUntil(() => dInbox.some((m) => m.text === "s50-51")),
      "ha-d never saw the post-resume message",
    );
  });

  test("a held message expires and the thread goes on", async () => {
    const x = await e.sendMessageWithReceipt("ha-f", "x");
    assert.deepStrictEqual(x, { delivered: false, reason: "held for the owner" });
    const heldId = hubx.getHeldMessages()[0].id;

    await sleep(600);
    assert.deepStrictEqual(hubx.getHeldMessages(), [], "an expired hold was never cleaned up");
    const lines = readJournal(jfilex());
    const last = lines[lines.length - 1];
    assert.strictEqual(last.outcome, "denied");
    assert.strictEqual(last.reason, "expired");

    const expiredAudit = readAuditLogs(100_000).find((r) => r.type === "message_hold_expired" && r.messageId === heldId);
    assert.ok(expiredAudit, "no message_hold_expired audit line");

    assert.ok(
      await pollUntil(() => eInbox.some((m) => m.from === "ha-hubx" && m.text === "not delivered: held message expired")),
      "the sender never got the expiry receipt",
    );
    assert.ok(!fInbox.some((m) => m.text === "x"), "ha-f saw the expired message");
    assert.strictEqual(hubx.approveMessage(heldId), false, "an expired id must not be releasable");

    const counters = counter(hubx, "ha-e", "ha-f");
    assert.strictEqual(counters.stopped, null, "an expiry must not stop the thread");

    const y = await e.sendMessageWithReceipt("ha-f", "y");
    assert.deepStrictEqual(y, { delivered: false, reason: "held for the owner" }, "the next message must be held again, not refused");
  });

  test("thread actions answer only the hub's own full-permission terminal", async () => {
    // The (ha-a, ha-hub) hold from the owner-word test is still pending here (its 2 s expiry
    // can outlive tests 7-8); the owner's resume releases it deterministically so the held
    // list below holds exactly the message this test created.
    assert.strictEqual(hub.resumeThread("ha-a", "ha-hub"), true);

    // Hold a fresh message on ha-hub (the (ha-a, ha-b) thread was resumed: two sends).
    let res = null;
    const bodies = ["g1", "g2"];
    for (const body of bodies) {
      res = await a.sendMessageWithReceipt("ha-b", body);
      if (res.reason === "held for the owner") break;
    }
    assert.strictEqual(res.reason, "held for the owner");
    const heldId = hub.getHeldMessages()[0].id;
    const body = hub.getHeldMessages()[0].text;

    // A sibling terminal of the hub's own device is admitted without pairing (invariant 10).
    sib = new LinkNode({ port: 0, customOmpDir: dirOf(hub), terminalName: "ha-sib" });
    const outcome = await sib.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
    assert.strictEqual(outcome.state, "authenticated", "a sibling must be admitted without pairing");

    const heldRpc = await sib.executeRemoteRpc("ha-hub", "thread_held");
    assert.strictEqual(heldRpc.ok, true, JSON.stringify(heldRpc.error));
    assert.strictEqual(heldRpc.result.held.length, 1);
    assert.strictEqual(heldRpc.result.held[0].id, heldId);
    assert.strictEqual(heldRpc.result.held[0].text, body);
    assert.deepStrictEqual(heldRpc.result.threads, hub.getThreadCounters());

    const releaseRpc = await sib.executeRemoteRpc("ha-hub", "thread_release", { id: heldId });
    assert.strictEqual(releaseRpc.ok, true, JSON.stringify(releaseRpc.error));
    assert.ok(
      await pollUntil(() => bInbox.some((m) => m.text === body && m.id !== heldId)),
      "ha-b never saw the sibling-released message",
    );
    const relAudit = readAuditLogs(100_000).find(
      (r) => r.type === "message_released" && r.heldId === heldId && r.by === sib.agentInstanceId,
    );
    assert.ok(relAudit, "the release must be attributed to the deciding agent instance");

    const aHeld = await a.executeRemoteRpc("ha-hub", "thread_held");
    assert.strictEqual(aHeld.ok, false, "a paired peer must not list held messages");
    assert.ok(String(aHeld.error).includes("hub's own device"), aHeld.error);
    const aDenied = readAuditLogs(100_000).find(
      (r) => r.type === "authorization_denied" && r.action === "thread_held" && r.principalId === a.identity.principalId,
    );
    assert.ok(aDenied, "the peer's thread_held refusal must be audited against its principal");

    const aRelease = await a.executeRemoteRpc("ha-hub", "thread_release", { id: "x" });
    assert.strictEqual(aRelease.ok, false, "thread_release needs execRequest, which ha-a lacks");

    const muteHeld = await mute.executeRemoteRpc("ha-hub", "thread_held");
    assert.strictEqual(muteHeld.ok, false, "a NO_PERMISSIONS peer must be refused at the gate");

    const nope = await sib.executeRemoteRpc("ha-hub", "thread_release", { id: "nope" });
    assert.strictEqual(nope.ok, false);
    assert.strictEqual(nope.error, 'no held message with id "nope"');

    const resumeRpc = await sib.executeRemoteRpc("ha-hub", "thread_resume", { pair: ["ha-a", "ha-b"] });
    assert.strictEqual(resumeRpc.ok, true, JSON.stringify(resumeRpc.error));
    assert.strictEqual(counter(hub, "ha-a", "ha-b").sinceOwner, 0, "the sibling's resume must reset sinceOwner");
    await sib.stop();
    sib = null;
  });

  test("a hub built without holdEvery holds nothing", async () => {
    for (let i = 1; i <= 60; i++) {
      assert.strictEqual(g.sendMessage("ha-h", `z0-${i}`), true, "a fire-and-forget send failed");
    }
    assert.ok(
      await pollUntil(() => hInbox.filter((m) => m.text.startsWith("z0-")).length === 60),
      "ha-h never collected the 60 sent messages",
    );
    assert.deepStrictEqual(hub0.getHeldMessages(), [], "a no-holdEvery hub must hold nothing");
    const counters = counter(hub0, "ha-g", "ha-h");
    assert.strictEqual(counters.count, 60);
    assert.strictEqual(counters.stopped, null);
    assert.strictEqual(counters.held, 0);
  });
});

/** The customOmpDir a node was constructed with. */
function dirOf(node) {
  return node.customOmpDir;
}