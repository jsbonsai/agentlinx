import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, NO_PERMISSIONS } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// The hub keeps per-pair thread counters and an append-only journal of every chat/direct
// message it routes. This suite pins the counters, the journal lines, the owner-word rule
// (only the hub terminal's own send resets sinceOwner — a sibling's does not), the surfaces
// (`system_status`, `link_status`) and the failure mode (a broken journal never stops routing).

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

let hubUrlRef = "";
let seq = 0;
const uniqueBody = () => `tj-${Date.now()}-${seq++}`;

/** Pair `client` to `hub` the way an operator would: SAS compared, then approved. */
async function pairToHub(hub, client, permissions = DEFAULT_PERMISSIONS) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const outcome = await client.connectToHub(hubUrlRef);
  assert.strictEqual(outcome.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
  const paired = hub.approvePairing(req.id, permissions, outcome.sasCode);
  assert.ok(paired, "pairing must be approved with the matching SAS");
  assert.ok(await pollUntil(() => client.isAuthenticated), "client must reach authenticated");
}

function readJournal(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse);
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

describe("the hub counts per-pair threads and journals every routed message", () => {
  let hub, a, b, mute, b2;
  let hubDir, bDir;
  let aInbox = [], bInbox = [], hubInbox = [], b2Inbox = [];
  const jfile = () => path.join(hubDir, "journal", "lab_threads.jsonl");

  before(async () => {
    hubDir = mkTmp("tj-hub-");
    const logDir = mkTmp("tj-log-");
    setCustomAuditLogPath(path.join(logDir, "audit.log"));

    // sessionId is the human room label: the journal file is <hubDir>/journal/lab_threads.jsonl
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "tj-hub", sessionId: "lab threads" });
    await hub.startHub();
    hubUrlRef = `wss://127.0.0.1:${hub.port}`;
    hub.onMessage = (m) => hubInbox.push(m);

    a = new LinkNode({ port: 0, customOmpDir: mkTmp("tj-a-"), terminalName: "tj-a" });
    bDir = mkTmp("tj-b-");
    b = new LinkNode({ port: 0, customOmpDir: bDir, terminalName: "tj-b" });
    mute = new LinkNode({ port: 0, customOmpDir: mkTmp("tj-mute-"), terminalName: "tj-mute" });
    a.onMessage = (m) => aInbox.push(m);
    b.onMessage = (m) => bInbox.push(m);

    await pairToHub(hub, a);
    await pairToHub(hub, b);
    await pairToHub(hub, mute, NO_PERMISSIONS);
    assert.ok(
      await pollUntil(() => a.getConnectedTerminalsList().some((t) => t.name === "tj-b")),
      "test setup: tj-a never saw tj-b in the roster",
    );
  });

  after(async () => {
    for (const node of [b2, mute, b, a, hub]) { try { await node?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("both directions of one pair share a thread and the journal keeps them in order", async () => {
    const one = await a.sendMessageWithReceipt("tj-b", "one");
    assert.deepStrictEqual(one, { delivered: true });
    const two = await b.sendMessageWithReceipt("tj-a", "two");
    assert.deepStrictEqual(two, { delivered: true });

    const counters = hub.getThreadCounters();
    assert.strictEqual(counters.length, 1, "one pair, one thread");
    assert.deepStrictEqual(counters[0].pair, ["tj-a", "tj-b"]);
    assert.strictEqual(counters[0].count, 2);
    assert.strictEqual(counters[0].sinceOwner, 2);

    assert.strictEqual(fs.statSync(jfile()).mode & 0o777, 0o600, "journal file must be 0600");
    assert.strictEqual(fs.statSync(path.dirname(jfile())).mode & 0o777, 0o700, "journal dir must be 0700");

    const lines = readJournal(jfile());
    assert.strictEqual(lines.length, 2);
    assert.deepStrictEqual(pick(lines[0], ["pair", "from", "fromPrincipal", "to", "text", "outcome", "count", "sinceOwner"]), {
      pair: ["tj-a", "tj-b"],
      from: "tj-a",
      fromPrincipal: a.identity.principalId,
      to: "tj-b",
      text: "one",
      outcome: "delivered",
      count: 1,
      sinceOwner: 1,
    });
    assert.strictEqual(lines[1].count, 2);
    assert.strictEqual(lines[1].text, "two");
    assert.strictEqual(lines[1].from, "tj-b");

    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === "one")), "tj-b never saw \"one\"");
    assert.ok(await pollUntil(() => aInbox.some((m) => m.text === "two")), "tj-a never saw \"two\"");
  });

  test("a broadcast counts against the pair (sender, *) and is journaled once", async () => {
    const body = uniqueBody();
    assert.strictEqual(a.sendMessage("*", body), true);
    assert.ok(await pollUntil(() => hubInbox.some((m) => m.text === body)), "the hub terminal never saw the broadcast");
    assert.ok(await pollUntil(() => bInbox.some((m) => m.text === body)), "the other client never saw the broadcast");

    const matching = readJournal(jfile()).filter((l) => l.text === body);
    assert.strictEqual(matching.length, 1, "a broadcast must be journaled exactly once");
    assert.strictEqual(matching[0].to, "*");
    assert.deepStrictEqual(matching[0].pair, ["*", "tj-a"]);
    assert.strictEqual(matching[0].outcome, "delivered");

    const entry = hub.getThreadCounters().find((t) => t.pair[0] === "*" && t.pair[1] === "tj-a");
    assert.ok(entry, "no thread for the (sender, *) pair");
    assert.strictEqual(entry.count, 1);
  });

  test("an undeliverable message is journaled not-delivered with its reason", async () => {
    const res = await a.sendMessageWithReceipt("nobody", "x");
    assert.deepStrictEqual(res, { delivered: false, reason: "not delivered: nobody is not here" });

    const lines = readJournal(jfile());
    const last = lines[lines.length - 1];
    assert.strictEqual(last.outcome, "not-delivered");
    assert.strictEqual(last.reason, "nobody is not here");
    assert.deepStrictEqual(last.pair, ["nobody", "tj-a"]);
    assert.strictEqual(last.count, 1);
  });

  test("the hub's own word resets sinceOwner, a sibling's does not", async () => {
    await a.sendMessageWithReceipt("tj-hub", "to-hub-1");
    await a.sendMessageWithReceipt("tj-hub", "to-hub-2");
    let entry = hub.getThreadCounters().find((t) => t.pair[0] === "tj-a" && t.pair[1] === "tj-hub");
    assert.ok(entry, "no thread for (tj-a, tj-hub)");
    assert.strictEqual(entry.count, 2);
    assert.strictEqual(entry.sinceOwner, 2);

    const linesBefore = readJournal(jfile()).length;
    assert.strictEqual(hub.sendMessage("tj-a", "hi"), true, "the hub's own send must route");
    assert.ok(await pollUntil(() => aInbox.some((m) => m.text === "hi")), "tj-a never saw the hub's word");

    entry = hub.getThreadCounters().find((t) => t.pair[0] === "tj-a" && t.pair[1] === "tj-hub");
    assert.strictEqual(entry.count, 3);
    assert.strictEqual(entry.sinceOwner, 0, "an owner word resets sinceOwner");
    const lines = readJournal(jfile());
    assert.strictEqual(lines.length, linesBefore + 1);
    const last = lines[lines.length - 1];
    assert.strictEqual(last.from, "tj-hub");
    assert.strictEqual(last.fromPrincipal, hub.identity.principalId);
    assert.strictEqual(last.outcome, "delivered");

    // A sibling terminal of the hub's device is admitted without pairing but its word is not
    // an owner word: on a machine where every terminal shares the device key, only the hub
    // terminal's own voice can reset sinceOwner.
    const sib = new LinkNode({ port: 0, customOmpDir: hubDir, terminalName: "tj-sib" });
    const outcome = await sib.connectToHub(hubUrlRef, hub.identity.fingerprint);
    assert.strictEqual(outcome.state, "authenticated", "a sibling must be admitted without pairing");
    assert.strictEqual(sib.sendMessage("tj-a", "sib-hi"), true);
    assert.ok(await pollUntil(() => aInbox.some((m) => m.text === "sib-hi")), "tj-a never saw the sibling's word");

    const sibEntry = hub.getThreadCounters().find((t) => t.pair[0] === "tj-a" && t.pair[1] === "tj-sib");
    assert.ok(sibEntry, "no thread for (tj-a, tj-sib)");
    assert.strictEqual(sibEntry.count, 1);
    assert.strictEqual(sibEntry.sinceOwner, 1, "a sibling's word must not reset the owner counter");
    const hubEntry = hub.getThreadCounters().find((t) => t.pair[0] === "tj-a" && t.pair[1] === "tj-hub");
    assert.strictEqual(hubEntry.count, 3);
    assert.strictEqual(hubEntry.sinceOwner, 0, "the hub's own thread must be untouched by the sibling");
    await sib.stop();
  });

  test("counts survive a reconnect", async () => {
    await b.stop();
    assert.ok(
      await pollUntil(() => !hub.getConnectedTerminalsList().some((t) => t.name === "tj-b")),
      "tj-b never left the hub roster",
    );
    b2 = new LinkNode({ port: 0, customOmpDir: bDir, terminalName: "tj-b" });
    b2.onMessage = (m) => b2Inbox.push(m);
    const outcome = await b2.connectToHub(hubUrlRef, hub.identity.fingerprint);
    assert.strictEqual(outcome.state, "authenticated", "the paired record must survive, no SAS");
    assert.ok(
      await pollUntil(() => hub.getConnectedTerminalsList().some((t) => t.name === "tj-b")),
      "tj-b never rejoined the hub roster",
    );

    const res = await a.sendMessageWithReceipt("tj-b", "three");
    assert.deepStrictEqual(res, { delivered: true });
    const entry = hub.getThreadCounters().find((t) => t.pair[0] === "tj-a" && t.pair[1] === "tj-b");
    assert.ok(entry, "no thread for (tj-a, tj-b)");
    assert.strictEqual(entry.count, 3, "a reconnecting terminal keeps its pair's counters");
    assert.ok(await pollUntil(() => b2Inbox.some((m) => m.text === "three")), "the reconnected tj-b never saw \"three\"");
  });

  test("a NO_PERMISSIONS sender leaves no count and no line", async () => {
    const body = uniqueBody();
    assert.strictEqual(mute.sendMessage("tj-a", body), true, "the frame leaves the sender regardless");
    await sleep(300);
    assert.ok(
      !hub.getThreadCounters().some((t) => t.pair.includes("tj-mute")),
      "a refused sender must leave no thread",
    );
    assert.ok(
      !readJournal(jfile()).some((l) => l.text === body),
      "a refused frame must not be journaled",
    );
    const denied = readAuditLogs(100_000).filter(
      (r) => r.type === "authorization_denied" && r.action === "direct_message" && r.principalId === mute.identity.principalId,
    );
    assert.ok(denied.length > 0, "the refusal must be audited against the sender's principal");
  });

  test("system_status carries the same counters", async () => {
    const res = await a.executeRemoteRpc("tj-hub", "system_status");
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.result.threads, hub.getThreadCounters());
  });

  test("a broken journal never stops routing", async () => {
    const hub2Dir = mkTmp("tj-hub2-");
    // `journal` exists as a regular FILE, so the journal can never open its directory.
    fs.writeFileSync(path.join(hub2Dir, "journal"), "");
    const hub2 = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hub2Dir, terminalName: "tj-hub2" });
    await hub2.startHub();
    const hub2Inbox = [];
    hub2.onMessage = (m) => hub2Inbox.push(m);

    const oldUrl = hubUrlRef;
    hubUrlRef = `wss://127.0.0.1:${hub2.port}`;
    const c = new LinkNode({ port: 0, customOmpDir: mkTmp("tj-c-"), terminalName: "tj-c" });
    await pairToHub(hub2, c);
    hubUrlRef = oldUrl;

    const body = uniqueBody();
    const res = await c.sendMessageWithReceipt("tj-hub2", body);
    assert.deepStrictEqual(res, { delivered: true });
    assert.ok(await pollUntil(() => hub2Inbox.some((m) => m.text === body)), "routing must not depend on the journal");
    const counted = hub2.getThreadCounters().find((t) => t.pair[0] === "tj-c" && t.pair[1] === "tj-hub2");
    assert.ok(counted, "the counters must still count with a broken journal");
    const st = hub2.getThreadJournalStatus();
    assert.ok(st, "a hub must report journal status");
    assert.ok(typeof st.error === "string" && st.error.length > 0, `journal error must be non-empty: ${JSON.stringify(st)}`);
    assert.ok(st.error.includes(path.join(hub2Dir, "journal")), `journal error must name the path: ${st.error}`);
    await c.stop();
    await hub2.stop();
  });
});