import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { CHUNK_SIZE } from "../../src/transfer-receiver.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 4, correctness/denial-loop (from c5e3ead). A client answers a gate refusal to the
// relayed origin, and a refused chat or direct message used to be answered with an
// "[Access Denied]" chat. When two clients had both refused their hub's `message` (an ordinary
// `/link devices deny <hub> message`, shared by every terminal of a device), each refused the
// other's refusal: one link_send produced about 20,000 authorization_denied lines a second,
// pegged the CPU and filled the disk until one side disconnected. Only a request that waits for
// an answer may be answered, and only once; the answer is a correlated response no gate refuses.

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

function record(identity, deviceName, permissions) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions,
    pairedAt: Date.now(),
  };
}

describe("REGRESSION r4 D1: a refusal is never refused in turn", () => {
  let hub;
  const clients = {};
  const frames = [];

  before(async () => {
    const hubDir = mkTmp("r4-loop-hub-");
    setCustomAuditLogPath(path.join(mkTmp("r4-loop-log-"), "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "r4-loop-hub", workspaceRoot: hubDir });
    await hub.startHub();
    const url = `wss://127.0.0.1:${hub.port}`;

    // The hub relays anything; both clients have muted the hub, and grant it nothing else.
    const muted = { ...DEFAULT_PERMISSIONS, message: false };
    for (const name of ["loop-a", "loop-b"]) {
      const dir = mkTmp(`r4-${name}-`);
      const identity = getOrCreateDeviceIdentity(dir);
      savePairedDevice(record(identity, name, FULL_PERMISSIONS), hubDir);
      savePairedDevice(record(hub.identity, "r4-loop-hub", muted), dir);
      const client = new LinkNode({ port: 0, customOmpDir: dir, terminalName: name, workspaceRoot: dir });
      const out = await client.connectToHub(url, hub.identity.fingerprint);
      assert.strictEqual(out.state, "authenticated", `test setup: ${name} was not admitted`);
      clients[name] = client;
    }
    assert.ok(
      await pollUntil(() => clients["loop-a"].getConnectedTerminalsList().some((t) => t.name === "loop-b")),
      "test setup: loop-a never saw loop-b in the roster",
    );

    // Every application frame any of the three sends, by type.
    for (const [name, node] of [["hub", hub], ["loop-a", clients["loop-a"]], ["loop-b", clients["loop-b"]]]) {
      const original = node.sendApplicationFrame.bind(node);
      node.sendApplicationFrame = (socket, ctx, msg) => {
        frames.push({ node: name, type: msg.type });
        return original(socket, ctx, msg);
      };
    }
  });

  after(async () => {
    for (const node of [...Object.values(clients), hub]) { try { await node?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  const denials = () => readAuditLogs(100_000).filter((r) => r.type === "authorization_denied").length;

  test("a direct message between two clients that both muted the hub ends after one refusal", async () => {
    const deniedBefore = denials();
    const framesBefore = frames.length;
    const messages = () => frames.slice(framesBefore)
      .filter((f) => f.type === "chat" || f.type === "direct_message")
      .map((f) => `${f.node}:${f.type}`);
    let delivered = 0;
    clients["loop-b"].onMessage = () => { delivered++; };

    assert.strictEqual(clients["loop-a"].sendMessage("loop-b", "hello"), true);
    assert.ok(await pollUntil(() => denials() > deniedBefore), "loop-b must refuse the relayed message");
    await sleep(500);
    const deniedAt500 = denials() - deniedBefore;
    const messagesAt500 = messages().length;
    await sleep(500);

    assert.strictEqual(delivered, 0, "a muted hub's traffic is not shown");
    assert.strictEqual(deniedAt500, 1, `exactly one refusal is audited, got ${deniedAt500}`);
    assert.strictEqual(denials() - deniedBefore, 1, "and nothing more is audited afterwards");
    assert.deepStrictEqual(
      messages().slice(0, 10),
      // The third frame is the hub's positive "delivered" receipt to the sender (it sends one to every
      // client that asked). It is consumed on arrival: a client that muted the hub is not refused it.
      ["loop-a:direct_message", "hub:direct_message", "hub:direct_message"],
      "the message goes out once and is relayed once, the hub confirms once; nothing answers it",
    );
    assert.strictEqual(messages().length, messagesAt500, "no message frame after the refusal");
  });

  test("a refused request is still answered, once, and the requester fails fast", async () => {
    const deniedBefore = denials();
    const framesBefore = frames.length;
    const started = Date.now();
    // readContent is not granted to the hub on loop-b, so loop-b's gate refuses the relayed RPC.
    const res = await clients["loop-a"].executeRemoteRpc("loop-b", "read_file", { path: "x.txt" });
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /readContent/);
    assert.ok(Date.now() - started < 5_000, "the refusal must come back, not a timeout");
    await sleep(300);
    const answers = frames.slice(framesBefore).filter((f) => f.node === "loop-b");
    assert.deepStrictEqual(answers.map((f) => f.type), ["rpc_response"], "one answer, in the request's shape");
    assert.strictEqual(denials() - deniedBefore, 1);
  });

  test("a refused transfer is answered once, however many of its chunks were in flight", async () => {
    const a = clients["loop-a"];
    const b = clients["loop-b"];
    const bEntry = a.getConnectedTerminalsList().find((t) => t.name === "loop-b");
    const framesBefore = frames.length;
    const deniedBefore = denials();
    const transferId = crypto.randomUUID();
    const base = {
      version: PROTOCOL_VERSION,
      transferId,
      from: "loop-a",
      originPrincipalId: a.identity.principalId,
      to: "loop-b",
      toPrincipalId: bEntry.principalId,
      ts: Date.now(),
    };
    const chunks = 6;
    a.sendApplicationFrame(a.clientWs, a.clientContext, {
      ...base, type: "file_offer", id: crypto.randomUUID(), filename: "f.bin",
      sizeBytes: chunks * CHUNK_SIZE, totalChunks: chunks, sha256: "0".repeat(64),
    });
    for (let i = 0; i < chunks; i++) {
      a.sendApplicationFrame(a.clientWs, a.clientContext, {
        ...base, type: "file_chunk", id: `chunk-${transferId}-${i}`, chunkIndex: i, totalChunks: chunks,
        data: Buffer.from("x").toString("base64"),
      });
    }
    assert.ok(await pollUntil(() => denials() - deniedBefore >= chunks + 1), "every frame of the transfer is refused and audited");
    await sleep(300);
    const acks = frames.slice(framesBefore).filter((f) => f.node === "loop-b" && f.type === "file_ack");
    assert.strictEqual(acks.length, 1, `one file_ack for the refused transfer, got ${acks.length}`);
    assert.ok(a.isAuthenticated && b.isAuthenticated, "both links are still up");
  });
});
