import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, NO_PERMISSIONS } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// A client's `*` used to reach nobody: `routeApplicationMessage` matched displayNames, `*`
// matched none, and only an `rpc_request` to a missing peer got an answer. This suite pins the
// fan-out (hub terminal included), the `not delivered: <name> is not here` receipt in the
// frame's own shape, and the surface that waits for it.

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
const uniqueBody = () => `bc-${Date.now()}-${seq++}`;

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

describe("hub fans a client's * broadcast out and answers undeliverable messages with a receipt", () => {
  let hub, a, b, mute;
  let aInbox = [], bInbox = [], hubInbox = [];

  before(async () => {
    const hubDir = mkTmp("bc-hub-");
    const logDir = mkTmp("bc-log-");
    setCustomAuditLogPath(path.join(logDir, "audit.log"));

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "bc-hub" });
    await hub.startHub();
    hubUrlRef = `wss://127.0.0.1:${hub.port}`;
    hub.onMessage = (m) => hubInbox.push(m);

    a = new LinkNode({ port: 0, customOmpDir: mkTmp("bc-a-"), terminalName: "bc-a" });
    b = new LinkNode({ port: 0, customOmpDir: mkTmp("bc-b-"), terminalName: "bc-b" });
    mute = new LinkNode({ port: 0, customOmpDir: mkTmp("bc-mute-"), terminalName: "bc-mute" });
    a.onMessage = (m) => aInbox.push(m);
    b.onMessage = (m) => bInbox.push(m);
    mute.onMessage = (m) => {};

    await pairToHub(hub, a);
    await pairToHub(hub, b);
    await pairToHub(hub, mute, NO_PERMISSIONS);
    assert.ok(
      await pollUntil(() => a.getConnectedTerminalsList().some((t) => t.name === "bc-b")),
      "test setup: bc-a never saw bc-b in the roster",
    );
  });

  after(async () => {
    for (const node of [mute, b, a, hub]) { try { await node?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a client's `*` reaches the hub terminal and the other client, not the sender", async () => {
    const body = uniqueBody();
    assert.strictEqual(a.sendMessage("*", body), true, "the frame must leave the sender");
    assert.ok(
      await pollUntil(() => hubInbox.some((m) => m.text === body)),
      "the hub terminal never received the broadcast",
    );
    assert.ok(
      await pollUntil(() => bInbox.some((m) => m.text === body)),
      "the other client never received the broadcast",
    );
    const atHub = hubInbox.find((m) => m.text === body);
    const atB = bInbox.find((m) => m.text === body);
    assert.strictEqual(atHub.from, "bc-a");
    assert.strictEqual(atHub.to, "*");
    assert.strictEqual(atHub.originPrincipalId, a.identity.principalId);
    assert.deepStrictEqual(
      { from: atB.from, to: atB.to, originPrincipalId: atB.originPrincipalId },
      { from: "bc-a", to: "*", originPrincipalId: a.identity.principalId },
      "the relayed copy must carry the hub's attestation of the sender",
    );
    await sleep(300);
    assert.ok(!aInbox.some((m) => m.text === body), "the sender must not receive its own broadcast");
  });

  test("a NO_PERMISSIONS client cannot broadcast", async () => {
    const body = uniqueBody();
    const hubCount = hubInbox.length;
    assert.strictEqual(mute.sendMessage("*", body), true, "the frame leaves the sender regardless");
    await sleep(300);
    assert.ok(!hubInbox.some((m) => m.text === body), "the hub terminal must not see the mute's chat");
    assert.ok(!bInbox.some((m) => m.text === body), "the other client must not see the mute's chat");
    const denied = readAuditLogs(100_000).filter((r) => r.type === "authorization_denied");
    assert.ok(
      denied.some((r) => r.action === "chat" && r.principalId === mute.identity.principalId),
      "the hub must audit the refusal against the mute's principal",
    );
    assert.strictEqual(hubInbox.length, hubCount, "no broadcast may have been fanned out");
  });

  test("a direct message to a peer that left comes back as a receipt the sender reads", async () => {
    const c = new LinkNode({ port: 0, customOmpDir: mkTmp("bc-c-"), terminalName: "bc-c" });
    await pairToHub(hub, c);
    assert.ok(
      await pollUntil(() => hub.getConnectedTerminalsList().some((t) => t.name === "bc-c")),
      "test setup: bc-c never reached the hub",
    );
    await c.stop();
    assert.ok(
      await pollUntil(() => !hub.getConnectedTerminalsList().some((t) => t.name === "bc-c")),
      "test setup: the hub never dropped bc-c",
    );

    const outcome = await a.sendMessageWithReceipt("bc-c", "x");
    assert.deepStrictEqual(outcome, { delivered: false, reason: "not delivered: bc-c is not here" });
    assert.ok(!aInbox.some((m) => m.text === "not delivered: bc-c is not here"),
      "a receipt consumed by its wait must never reach onMessage");
  });

  test("a delivered direct message resolves after the receipt window", async () => {
    const body = uniqueBody();
    const outcome = await a.sendMessageWithReceipt("bc-hub", body);
    assert.deepStrictEqual(outcome, { delivered: true }, "no reason key: the wait is not a failure");
    assert.ok(
      await pollUntil(() => hubInbox.some((m) => m.text === body)),
      "the hub terminal never received the direct message",
    );
  });

  test("a hub answers from its own connections without waiting", async () => {
    const started = Date.now();
    const outcome = await hub.sendMessageWithReceipt("nobody", "x");
    assert.deepStrictEqual(outcome, { delivered: false, reason: "not delivered: nobody is not here" });
    assert.ok(Date.now() - started < 100, "a hub must never arm a receipt window");
  });

  test("a receipt-shaped message with nothing pending is an ordinary message", async () => {
    const text = "not delivered: ghost is not here";
    assert.strictEqual(hub.sendMessage("bc-a", text), true, "the hub must route to a live client");
    assert.ok(
      await pollUntil(() => aInbox.some((m) => m.text === text)),
      "a late or unrelated receipt-shaped frame must reach onMessage, not vanish",
    );
  });
});