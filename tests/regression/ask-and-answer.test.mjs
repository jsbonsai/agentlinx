import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS } from "../../src/identity.js";
import { AskBroker } from "../../src/ask.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";

// WO-002, item 3: ask and answer.
//
// One question, a small set of allowed answers, a timeout that returns a clear "no answer"
// instead of hanging, and an answer bound to the ask id. Real mutual-TLS nodes, no models: the
// brokers are wired the way the extension and the MCP server wire theirs, and the audit log must
// let an operator reconstruct the ask afterwards (id, peer, timeout, choice — never the text).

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

function auditLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

describe("REGRESSION WO-002 F: ask and answer, with a clear no-answer inside the timeout", () => {
  let hub, asker, peer, auditFile, asksA, asksB;
  const inbox = { asker: [], peer: [] };
  let peerName;

  before(async () => {
    const root = mkTmp("ask-aa-");
    auditFile = path.join(root, "audit.log");
    setCustomAuditLogPath(auditFile);
    fs.writeFileSync(path.join(root, "hub-link.json"), "");
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: path.join(root, "hub"), terminalName: "hub" });
    fs.mkdirSync(path.join(root, "hub"), { recursive: true });
    fs.writeFileSync(path.join(root, "hub", "link.json"), JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, timings: { messageReceiptMs: 200 } }) + "\n", { mode: 0o600 });
    await hub.startHub();
    asker = new LinkNode({ port: 0, customOmpDir: path.join(root, "asker"), terminalName: "asker" });
    peer = new LinkNode({ port: 0, customOmpDir: path.join(root, "peer"), terminalName: "peer" });
    asksA = new AskBroker();
    asksB = new AskBroker();
    asker.onMessage = (m) => { inbox.asker.push(m); asksA.inbound(m.from || "peer", m.originPrincipalId, String(m.text ?? "")); };
    peer.onMessage = (m) => { inbox.peer.push(m); asksB.inbound(m.from || "peer", m.originPrincipalId, String(m.text ?? "")); };
    await pairToHub(hub, asker);
    await pairToHub(hub, peer);
    peerName = hub.getConnectedTerminalsList().find((t) => t.principalId === peer.identity.principalId)?.name ?? "peer";
  });

  after(async () => {
    for (const node of [asker, peer, hub]) { try { await node?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a peer that never answers returns 'no answer' inside the timeout, and the log names it", async () => {
    const started = Date.now();
    const out = await asksA.ask(peerName, peer.identity.principalId, "Ship it?", ["yes", "no"], 1, (text) => asker.sendMessageDetailed(peerName, text));
    const elapsed = Date.now() - started;
    assert.strictEqual(out.answered, false);
    assert.strictEqual(out.reason, "timeout");
    assert.match(String(out.detail), /no answer from/);
    assert.ok(typeof out.id === "string" && out.id.length === 8, "the ask id is the one a late reply must name");
    assert.ok(elapsed >= 900 && elapsed < 4_000, `the wait must end on its own timeout, took ${elapsed}ms`);

    // The question really was asked, one ASK line, addressed by that id.
    const ask = inbox.peer.find((m) => String(m.text).startsWith(`ASK ${out.id}:`));
    assert.ok(ask, "the peer received the ASK with its id");
    assert.match(String(ask.text), /\[choices: yes \| no\]/);

    assert.ok(await pollUntil(() => auditLines(auditFile).some((r) => r.type === "ask_expired" && r.askId === out.id)), "the log records the expiry");
    const sent = auditLines(auditFile).find((r) => r.type === "ask_sent" && r.askId === out.id);
    const expired = auditLines(auditFile).find((r) => r.type === "ask_expired" && r.askId === out.id);
    assert.strictEqual(sent.peer, peerName);
    assert.strictEqual(sent.timeoutSec, 1);
    assert.strictEqual(sent.choices, 2);
    assert.ok(!JSON.stringify(sent).includes("Ship it"), "the log never carries the question text");
    assert.strictEqual(expired.askId, sent.askId);
  });

  test("a peer that answers binds the choice to the ask id, and an off-list choice is refused", async () => {
    const started = Date.now();
    const mark = inbox.peer.length;
    // Ask and answer concurrently: the peer replies as soon as the ASK lands.
    const pending = asksA.ask(peerName, peer.identity.principalId, "Deploy now?", ["yes", "no"], 5, (text) => asker.sendMessageDetailed(peerName, text));
    let question = null;
    assert.ok(await pollUntil(() => {
      question = inbox.peer.slice(mark).find((m) => String(m.text).startsWith("ASK ")) ?? question;
      return !!question;
    }), "the peer received the question");
    const askId = /^ASK ([0-9a-f-]{8}):/.exec(String(question.text))[1];
    const reply = asksB.prepareReply(askId, "yes");
    assert.strictEqual(reply.ok, true);
    assert.ok((await peer.sendMessageDetailed(reply.to, reply.text)).delivered);
    const out = await pending;
    assert.strictEqual(out.answered, true, JSON.stringify(out));
    assert.strictEqual(out.choice, "yes");
    assert.strictEqual(out.id, askId);
    assert.ok(Date.now() - started < 4_000, "an answer resolves the ask, it does not wait out the timeout");

    // Control: the answerer cannot invent an answer; nothing is sent for an off-list choice.
    const mark2 = inbox.peer.length;
    const nextPending = asksA.ask(peerName, peer.identity.principalId, "Again?", ["yes", "no"], 5, (text) => asker.sendMessageDetailed(peerName, text));
    let second = null;
    assert.ok(await pollUntil(() => {
      second = inbox.peer.slice(mark2).find((m) => String(m.text).startsWith("ASK ")) ?? second;
      return !!second;
    }), "the peer received the second question");
    const nextId = /^ASK ([0-9a-f-]{8}):/.exec(String(second.text))[1];
    const before = inbox.asker.length;
    const refused = asksB.prepareReply(nextId, "maybe");
    assert.strictEqual(refused.ok, false);
    assert.match(String(refused.error), /is not one of the choices/);
    assert.strictEqual(inbox.asker.length, before, "a refused choice sends nothing");
    // And the ask is still answerable with a listed one.
    const accepted = asksB.prepareReply(nextId, "no");
    assert.strictEqual(accepted.ok, true);
    assert.strictEqual(accepted.text, `REPLY ${nextId}: no`);
    assert.ok((await peer.sendMessageDetailed(accepted.to, accepted.text)).delivered);
    const next = await nextPending;
    assert.strictEqual(next.answered, true, JSON.stringify(next));
    assert.strictEqual(next.choice, "no");
    assert.ok(await pollUntil(() => auditLines(auditFile).some((r) => r.type === "ask_answered" && r.askId === nextId)), "the log records the answer");
    assert.strictEqual(auditLines(auditFile).find((r) => r.type === "ask_answered" && r.askId === nextId).choice, "no");
  });
});
