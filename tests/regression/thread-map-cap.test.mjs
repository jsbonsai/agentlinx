import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { pairKey } from "../../src/journal.js";
import { DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { closeAuditLog, readAuditLogs, setCustomAuditLogPath } from "../../src/audit.js";

// Hub-growth fix T6: `threadFor` used to insert a new pair past `MAX_THREADS` when every
// candidate was held or stopped — and a stopped thread never expired, so a paired peer with
// `message` could stop thousands of pairs and leave permanent entries, each new pair paying an
// O(n) eviction scan. Now the cap is a cap: the LRU pair is evicted first, then the oldest
// stopped pair older than 24 h, and if nothing qualifies the new pair is refused to the sender
// (receipt + `thread_map_full` audit) instead of growing the map. This pins all three paths.
//
// The map is seeded directly (`seedThreads`): these tests only need a FULL map, and the seat
// of the bug is the insert path, not the flood that fills the map — so instead of 4,100 wire
// receipts, a couple of real sends drive the eviction/refusal under test.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 5_000, stepMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

const MAX_THREADS = 4096; // must track `const MAX_THREADS` in src/link-node.ts
const STOPPED_AGE_MS = 24 * 60 * 60 * 1000; // must track `STOPPED_THREAD_EVICT_MS`

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

let hub, client;

before(async () => {
  const hubDir = mkTmp("cap-hub-");
  setCustomAuditLogPath(path.join(mkTmp("cap-log-"), "audit.log"));
  hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "cap-hub" });
  await hub.startHub();

  client = new LinkNode({ port: 0, customOmpDir: mkTmp("cap-client-"), terminalName: "cap-a" });
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(outcome.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "hub must raise a pairing request");
  assert.ok(hub.approvePairing(req.id, DEFAULT_PERMISSIONS, outcome.sasCode), "pairing must be approved");
  assert.ok(await pollUntil(() => client.isAuthenticated), "client must reach authenticated");
});

after(async () => {
  for (const node of [client, hub]) { try { await node?.stop(); } catch {} }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

/**
 * Replace the hub's thread map with `names` seeded directly, oldest first. Seeding is the
 * honest starting state for a cap test: what is under test is how a NEW pair lands on a full
 * map, not the 4,100 receipts that would have filled it in production.
 */
function seedThreads(names, { stopped = null, stoppedAt = null } = {}) {
  hub.threads.clear();
  const base = Date.now();
  for (let i = 0; i < names.length; i++) {
    const pair = pairKey("cap-a", names[i]);
    hub.threads.set(`${pair[0]}\n${pair[1]}`, {
      pair,
      count: 0,
      sinceOwner: 0,
      lastAt: base - (names.length - i), // names[0] is the least-recently-touched
      held: 0,
      stopped,
      stoppedAt,
    });
  }
  assert.strictEqual(hub.threads.size, names.length, "seeding must land the whole map");
}

const NAMES = Array.from({ length: MAX_THREADS }, (_, i) => `p${i}`);

describe("REGRESSION T6: the thread map never grows past MAX_THREADS", () => {
  test("the LRU pair is evicted past the cap and the map stays at MAX_THREADS", async () => {
    seedThreads(NAMES);
    // Four genuine new pairs over the wire: each must evict the oldest untouched pair.
    for (let i = MAX_THREADS; i < MAX_THREADS + 4; i++) {
      await client.sendMessageWithReceipt(`p${i}`, "x");
    }
    const counters = hub.getThreadCounters();
    assert.strictEqual(counters.length, MAX_THREADS, "the map must never exceed MAX_THREADS");

    const pairs = new Set(counters.map((t) => t.pair.join("|")));
    for (let i = 0; i < 4; i++) {
      assert.ok(!pairs.has(`cap-a|p${i}`), `the four oldest pairs must be evicted: p${i} is still present`);
    }
    for (let i = 4; i < MAX_THREADS; i++) {
      assert.ok(pairs.has(`cap-a|p${i}`), `p${i} must survive (LRU eviction only removes the oldest)`);
    }
  });

  test("a fresh new pair is refused when everything is held or freshly stopped — never inserted", async () => {
    seedThreads(NAMES, { stopped: "limit", stoppedAt: Date.now() });

    const res = await client.sendMessageWithReceipt("brandNew1", "x");
    assert.strictEqual(
      res.delivered,
      false,
      "a pair that cannot be created must be refused, not accepted",
    );
    assert.match(res.reason ?? "", /thread map is full/, `receipt must say why: ${JSON.stringify(res)}`);
    assert.strictEqual(hub.threads.size, MAX_THREADS, "refusal must not insert past the cap");
    assert.ok(
      !hub.getThreadCounters().some((t) => t.pair.includes("brandNew1")),
      "the refused pair must leave no thread",
    );

    const denied = readAuditLogs(100_000).filter((r) => r.type === "thread_map_full");
    assert.ok(denied.length >= 1, "the refusal must be audited");
    assert.ok(
      denied.some((r) => r.pair.includes("brandNew1")),
      `the audit must name the refused pair: ${JSON.stringify(denied)}`,
    );

    // The transcript records the refused message even though no thread was created for it:
    // the line carries the refused pair and count 0, the same shape the hub's own refused send
    // writes.
    const st = hub.getThreadJournalStatus();
    const lines = fs.readFileSync(st.path, "utf8").split("\n").filter(Boolean).map(JSON.parse);
    const refused = lines.filter((l) => l.pair.includes("brandNew1"));
    assert.strictEqual(refused.length, 1, "the inbound refusal must be journaled exactly once");
    assert.strictEqual(refused[0].outcome, "not-delivered");
    assert.strictEqual(refused[0].reason, "thread map is full and every thread is held or freshly stopped");
    assert.strictEqual(refused[0].count, 0);
  });

  test("a stopped pair older than 24 h is evictable when nothing else is", async () => {
    // p0..p4 stopped 25 h ago (p0 the oldest), everything else freshly stopped: only an aged
    // stopped pair may go, and the oldest one must be the one evicted.
    const old = Date.now() - STOPPED_AGE_MS - 60_000;
    seedThreads(NAMES, { stopped: "limit", stoppedAt: Date.now() });
    for (let i = 0; i < 5; i++) {
      // p0 has the smallest stoppedAt => the oldest-stopped of the aged five.
      const pair = pairKey("cap-a", `p${i}`);
      hub.threads.get(`${pair[0]}\n${pair[1]}`).stoppedAt = old - (4 - i);
    }

    await client.sendMessageWithReceipt("brandNew2", "x");
    assert.strictEqual(hub.threads.size, MAX_THREADS, "eviction must keep the map at the cap");
    const counters = hub.getThreadCounters();
    assert.ok(
      counters.some((t) => t.pair.includes("brandNew2")),
      "the new pair must be created when an old stopped pair is evictable",
    );
    assert.ok(
      !counters.some((t) => t.pair.includes("p0")),
      "the OLDEST stopped pair past 24 h must be the one evicted",
    );
    assert.ok(
      counters.some((t) => t.pair.includes("p1") && t.stopped === "limit"),
      "the other aged stopped pairs must survive — one victim per insert",
    );
    const freshStopped = counters.find((t) => t.pair.includes("p9") && t.stopped === "limit");
    assert.ok(freshStopped, "freshly stopped pairs must survive");
    assert.ok(freshStopped.stoppedAt > Date.now() - STOPPED_AGE_MS, "their age must be untouched");
  });

  test("the hub's own refused send is journaled like an inbound refusal", async () => {
    seedThreads(NAMES, { stopped: "limit", stoppedAt: Date.now() });

    const res = await hub.sendMessageWithReceipt("brandNewHub", "x");
    assert.strictEqual(res.delivered, false, "the owner's own word must be refused too");
    assert.match(res.reason ?? "", /thread map is full/, `the caller must get the refusal reason: ${JSON.stringify(res)}`);

    const st = hub.getThreadJournalStatus();
    assert.ok(st && st.path, "the hub journal must exist");
    const lines = fs.readFileSync(st.path, "utf8").split("\n").filter(Boolean).map(JSON.parse);
    const refused = lines.filter((l) => l.from === "cap-hub" && l.pair.includes("brandNewHub"));
    assert.strictEqual(refused.length, 1, "the refused own-send must be journaled exactly once");
    assert.strictEqual(refused[0].outcome, "not-delivered");
    assert.strictEqual(refused[0].reason, "thread map is full and every thread is held or freshly stopped");
    assert.strictEqual(refused[0].count, 0, "a refused pair has no thread counters");

    const audit = readAuditLogs(100_000).filter((r) => r.type === "thread_map_full");
    assert.ok(audit.some((r) => r.pair.includes("brandNewHub")), "the refused own-send must be audited too");
  });

  test("resumeThread clears stoppedAt so a resumed pair is evictable again next round", async () => {
    seedThreads(["p0", "p1"], { stopped: "owner", stoppedAt: Date.now() });
    assert.ok(hub.resumeThread("cap-a", "p0"), "resumeThread must succeed");
    const after = hub.getThreadCounters().find((t) => t.pair.includes("p0"));
    assert.ok(after, "the resumed pair still exists");
    assert.strictEqual(after.stopped, null);
    assert.strictEqual(after.stoppedAt, null, "resume must clear stoppedAt");

    // The resumed pair routes again: the owner's stop is gone, not merely hidden.
    await client.sendMessageWithReceipt("p0", "x");
    const routed = hub.getThreadCounters().find((t) => t.pair.includes("p0"));
    assert.ok(routed && routed.count >= 1, "a resumed pair must take messages");
  });
});