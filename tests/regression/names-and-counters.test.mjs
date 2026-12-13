import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";
import { classifyRefusal } from "../../src/presence.js";

// WO-002 part B: names are labels the owner can move, counters belong to the seat, and a
// restarted agent gets its own name back. Real TLS nodes, no mocks.
//   1  a restart of the same agent replaces its stale connection: no `@fp` beside a ghost
//   2  hold/stop counters follow the device, not the name
//   3  the sender sees `held / thread-hold` and what releases it; release and resume are owner-only
//   4  the swap: lead -> lead-old, then lead-new -> lead; the mobile's `to: lead` reaches the new owner

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(fn, ms = 6_000) {
  const t = Date.now();
  for (;;) { if (await fn()) return true; if (Date.now() - t > ms) return false; await sleep(25); }
}
const dirs = [];
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };

async function pair(hub, client) {
  let req = null;
  hub.onPairingRequested = (r) => { req = r; };
  const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
  assert.strictEqual(out.state, "pairing-required");
  assert.ok(await pollUntil(() => !!req), "pairing request");
  assert.ok(hub.approvePairing(req.id, DEFAULT_PERMISSIONS, out.sasCode));
  assert.ok(await pollUntil(() => client.isAuthenticated), "authenticated");
}
const names = (hub) => hub.getConnectedTerminalsList().map((t) => t.name).sort();

describe("REGRESSION WO-002: names, counters and rename", () => {
  let hub, hubDir, lead, leadNew, mobile;
  const inbox = { lead: [], leadNew: [], mobile: [] };
  const dir = {};

  before(async () => {
    setCustomAuditLogPath(path.join(mk("wo2-log-"), "audit.log"));
    hubDir = mk("wo2-hub-");
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "wo2-hub", sessionId: "wo2", holdEvery: 3 });
    await hub.startHub();
    for (const n of ["lead", "leadNew", "mobile"]) dir[n] = mk(`wo2-${n}-`);
    lead = new LinkNode({ port: 0, customOmpDir: dir.lead, terminalName: "lead" });
    leadNew = new LinkNode({ port: 0, customOmpDir: dir.leadNew, terminalName: "lead-new" });
    mobile = new LinkNode({ port: 0, customOmpDir: dir.mobile, terminalName: "mobile" });
    lead.onMessage = (m) => inbox.lead.push(m);
    leadNew.onMessage = (m) => inbox.leadNew.push(m);
    mobile.onMessage = (m) => inbox.mobile.push(m);
    for (const c of [lead, leadNew, mobile]) await pair(hub, c);
    assert.ok(await pollUntil(() => mobile.getConnectedTerminalsList().some((t) => t.name === "lead-new")));
  });

  after(async () => {
    for (const n of [lead, leadNew, mobile, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog(); setCustomAuditLogPath(null);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  test("1: a restarted agent replaces its stale connection and keeps its name", async () => {
    // A second process of the same device and name, while the first is still connected, is a
    // sibling and is suffixed (the old behaviour, and the control for the claim below).
    const sib = new LinkNode({ port: 0, customOmpDir: dir.mobile, terminalName: "mobile" });
    assert.strictEqual((await sib.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");
    assert.ok(names(hub).some((n) => /^mobile@/.test(n)), `a live sibling is suffixed: ${names(hub)}`);
    await sib.stop();
    assert.ok(await pollUntil(() => !names(hub).some((n) => /^mobile@/.test(n))));

    // The restart: the recorded process of the old instance is gone, but the hub has not noticed.
    const dead = spawnSync(process.execPath, ["-e", "0"]);
    assert.ok(dead.pid > 0);
    const file = path.join(dir.mobile, "instances.json");
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    const slot = Object.keys(rec).find((k) => k.startsWith("mobile|"));
    rec[slot] = { id: mobile.agentInstanceId, pid: dead.pid };
    fs.writeFileSync(file, JSON.stringify(rec));
    const again = new LinkNode({ port: 0, customOmpDir: dir.mobile, terminalName: "mobile" });
    assert.strictEqual((await again.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");
    assert.ok(await pollUntil(() => names(hub).filter((n) => n === "mobile").length === 1 && !names(hub).some((n) => /^mobile@/.test(n))), `got ${names(hub)}`);
    assert.strictEqual(names(hub).filter((n) => /^mobile/.test(n)).length, 1, "exactly one mobile: the ghost is gone");
    assert.ok(readAuditLogs(100_000).some((r) => r.type === "peer_connection_superseded" && r.peer === "mobile"));
    // The old object is the ghost; the new one is the seat from here on.
    mobile = again;
    mobile.onMessage = (m) => inbox.mobile.push(m);
    assert.ok(await pollUntil(() => names(hub).includes("lead")));
  });

  test("2+3: the sender sees held/thread-hold; counters belong to the seat; release is owner-only", async () => {
    assert.strictEqual((await mobile.sendMessageDetailed("lead", "m1")).delivered, true);
    assert.strictEqual((await mobile.sendMessageDetailed("lead", "m2")).delivered, true);
    const third = await mobile.sendMessageDetailed("lead", "m3-held");
    assert.strictEqual(third.delivered, false);
    const c = classifyRefusal(String(third.reason));
    assert.strictEqual(c.state, "held");
    assert.strictEqual(c.reason, "thread-hold");
    assert.match(c.releases, /agentlinx release/);
    const held = hub.getHeldMessages();
    assert.strictEqual(held.length, 1);
    // A seat in the room cannot release or resume: the RPC is owner-only.
    const res = await mobile.executeRemoteRpc(hub.identity.principalId, "thread_release", { id: held[0].id });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(hub.getHeldMessages().length, 1);
    // Control: a fourth message in the pair is refused too, with the second wording.
    const fourth = await mobile.sendMessageDetailed("lead", "m4");
    assert.strictEqual(classifyRefusal(String(fourth.reason)).reason, "thread-hold");
  });

  test("4: the swap: lead -> lead-old, lead-new -> lead; nothing is inherited, the held message stays with its seat", async () => {
    const before = hub.getThreadCounters().find((t) => t.pair.includes("lead") && t.pair.includes("mobile"));
    assert.ok(before && before.held === 1 && before.count >= 3);
    const oldSeat = before.seats.find((s) => s.startsWith(lead.identity.principalId));
    assert.ok(oldSeat, "the thread is keyed by the lead device's seat");

    // Taking a name that is still held is refused: no merge, no suffix.
    const blocked = hub.renameDevice("lead-new", "lead", "test");
    assert.strictEqual(blocked.ok, false);
    assert.match(blocked.error, /rename that one first/);
    // Only the owner: a seat's RPC is refused.
    assert.strictEqual((await mobile.executeRemoteRpc(hub.identity.principalId, "device_rename", { device: "lead", to: "x" })).ok, false);

    assert.strictEqual(hub.renameDevice("lead", "lead-old", "test").ok, true);
    assert.ok(await pollUntil(() => names(hub).includes("lead-old") && !names(hub).includes("lead")));
    assert.strictEqual(hub.renameDevice("lead-new", "lead", "test").ok, true);
    assert.ok(await pollUntil(() => names(hub).includes("lead") && !names(hub).includes("lead-new")), `${names(hub)}`);
    assert.ok(
      await pollUntil(() => mobile.getConnectedTerminalsList().some((t) => t.name === "lead" && t.principalId === leadNew.identity.principalId)),
      "the sender's roster learns who holds `lead` now",
    );
    assert.ok(readAuditLogs(100_000).filter((r) => r.type === "device_renamed" && r.by === "test").length >= 2);

    // The thread moved with the device that earned it.
    const old = hub.getThreadCounters().find((t) => t.seats.includes(oldSeat));
    assert.deepStrictEqual(old.pair.includes("lead-old"), true);
    assert.strictEqual(old.held, 1);

    // The mobile's typed `to: lead` goes to the new owner, on a fresh thread: no hold, count 1.
    const toNew = await mobile.sendMessageDetailed("lead", "for the new lead");
    assert.strictEqual(toNew.delivered, true, JSON.stringify(toNew));
    assert.ok(await pollUntil(() => inbox.leadNew.some((m) => m.text === "for the new lead")));
    assert.ok(!inbox.lead.some((m) => m.text === "for the new lead"), "the old seat must not receive it");
    const fresh = hub.getThreadCounters().find((t) => !t.seats.includes(oldSeat) && t.pair.includes("lead") && t.pair.includes("mobile"));
    assert.strictEqual(fresh.count, 1);
    assert.strictEqual(fresh.held, 0);

    // The old thread still holds its message and still answers to the old seat: the owner's
    // release delivers it to lead-old, not to whoever has the name now.
    const refused = await mobile.sendMessageDetailed("lead-old", "still held?");
    assert.strictEqual(classifyRefusal(String(refused.reason)).reason, "thread-hold");
    const id = hub.getHeldMessages()[0].id;
    assert.strictEqual(hub.approveMessage(id, "test"), true);
    assert.ok(await pollUntil(() => inbox.lead.some((m) => m.text === "m3-held")), "released to the seat that was addressed");
    assert.ok(!inbox.leadNew.some((m) => m.text === "m3-held"));
  });

  test("5: a name that is taken by another device is never silently reused", () => {
    const r = hub.renameDevice("mobile", "lead", "test");
    assert.strictEqual(r.ok, false);
    assert.strictEqual(hub.renameDevice("nobody", "x", "test").ok, false);
    assert.strictEqual(hub.renameDevice("mobile", "bad‮name", "test").ok, false);
  });
});

describe("REGRESSION WO-003.2: the sender is warned before the stop", () => {
  test("a hub that holds threads tells the sender once at 45 of 50", async () => {
    setCustomAuditLogPath(path.join(mk("wo3w-log-"), "audit.log"));
    const hdir = mk("wo3w-hub-");
    const h = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hdir, terminalName: "w-hub", sessionId: "w", holdEvery: 49 });
    await h.startHub();
    const s1 = new LinkNode({ port: 0, customOmpDir: mk("wo3w-a-"), terminalName: "w-a" });
    const s2 = new LinkNode({ port: 0, customOmpDir: mk("wo3w-b-"), terminalName: "w-b" });
    const got = [];
    s1.onMessage = (m) => got.push(m.text);
    await pair(h, s1); await pair(h, s2);
    assert.ok(await pollUntil(() => s1.getConnectedTerminalsList().some((t) => t.name === "w-b")));
    for (let i = 1; i <= 46; i++) assert.strictEqual((await s1.sendMessageDetailed("w-b", `m${i}`)).delivered, true);
    assert.ok(await pollUntil(() => got.some((t) => /45 of 50 messages with "w-b"/.test(t))), `no warning in ${JSON.stringify(got)}`);
    assert.strictEqual(got.filter((t) => /45 of 50/.test(t)).length, 1, "once, not on every message");
    for (const n of [s1, s2, h]) await n.stop();
  });
});

describe("REGRESSION WO-003.7: a message to an offline owner device is never lost silently", () => {
  test("off: the sender is told it is not here. on: queued, counted, delivered in order on reconnect", async () => {
    setCustomAuditLogPath(path.join(mk("wo3q-log-"), "audit.log"));
    const hdir = mk("wo3q-hub-");
    const h = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hdir, terminalName: "q-hub", sessionId: "q" });
    await h.startHub();
    const ddir = mk("wo3q-owner-");
    const a = new LinkNode({ port: 0, customOmpDir: mk("wo3q-a-"), terminalName: "q-a" });
    let owner = new LinkNode({ port: 0, customOmpDir: ddir, terminalName: "q-owner" });
    await pair(h, a); await pair(h, owner);
    assert.ok(await pollUntil(() => a.getConnectedTerminalsList().some((t) => t.name === "q-owner")));
    await owner.stop();
    assert.ok(await pollUntil(() => !a.getConnectedTerminalsList().some((t) => t.name === "q-owner")));

    // Off (the default): loud, nothing kept.
    const off = await a.sendMessageDetailed("q-owner", "while away 0");
    assert.strictEqual(off.delivered, false);
    assert.match(String(off.reason), /is not here/);
    assert.deepStrictEqual(h.getOfflineQueueCounts(), {});

    // On: queued, with a visible count, then delivered in order.
    process.env.AGENTLINX_OFFLINE_QUEUE_MAX = "5";
    try {
      const r1 = await a.sendMessageDetailed("q-owner", "while away 1");
      const r2 = await a.sendMessageDetailed("q-owner", "while away 2");
      assert.strictEqual(r1.delivered, false);
      assert.match(String(r2.reason), /is offline; queued \(2 waiting\)/);
      assert.strictEqual(classifyRefusal(String(r2.reason)).reason, "offline-queued");
      assert.deepStrictEqual(h.getOfflineQueueCounts(), { "q-owner": 2 });
      const got = [];
      owner = new LinkNode({ port: 0, customOmpDir: ddir, terminalName: "q-owner" });
      owner.onMessage = (m) => got.push(m.text);
      assert.strictEqual((await owner.connectToHub(`wss://127.0.0.1:${h.port}`, h.identity.fingerprint)).state, "authenticated");
      assert.ok(await pollUntil(() => got.length >= 2), `got ${JSON.stringify(got)}`);
      assert.deepStrictEqual(got.slice(0, 2), ["while away 1", "while away 2"]);
      assert.deepStrictEqual(h.getOfflineQueueCounts(), {});
      assert.ok(readAuditLogs(100_000).some((r) => r.type === "queued_message_delivered"));
    } finally {
      delete process.env.AGENTLINX_OFFLINE_QUEUE_MAX;
    }
    for (const n of [a, owner, h]) await n.stop();
  });
});

describe("REGRESSION WO-003.2: both ends see a held message; the sender sees how close the stop is", () => {
  test("the recipient is told the id; the sender's view carries sinceOwner", async () => {
    setCustomAuditLogPath(path.join(mk("wo3h-log-"), "audit.log"));
    const h = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: mk("wo3h-hub-"), terminalName: "h-hub", sessionId: "h", holdEvery: 3 });
    await h.startHub();
    const s1 = new LinkNode({ port: 0, customOmpDir: mk("wo3h-a-"), terminalName: "h-a" });
    const s2 = new LinkNode({ port: 0, customOmpDir: mk("wo3h-b-"), terminalName: "h-b" });
    const got = [];
    s2.onMessage = (m) => got.push(m.text);
    await pair(h, s1); await pair(h, s2);
    assert.ok(await pollUntil(() => s1.getConnectedTerminalsList().some((t) => t.name === "h-b")));
    await s1.sendMessageDetailed("h-b", "one");
    await s1.sendMessageDetailed("h-b", "two");
    const held = await s1.sendMessageDetailed("h-b", "three");
    assert.strictEqual(held.delivered, false);
    assert.ok(await pollUntil(() => got.some((t) => /held message id [0-9a-f-]{36}; only the room owner releases it/.test(t))), `recipient saw ${JSON.stringify(got)}`);
    await s1.fetchPresence();
    assert.deepStrictEqual(s1.lastThreads.map((t) => [t.with, t.sinceOwner, t.stopAt, t.held]), [["h-b", 3, 50, true]]);
    for (const n of [s1, s2, h]) await n.stop();
  });
});
