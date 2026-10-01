import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS } from "../../src/identity.js";
import {
  parseWireMessage,
  sanitizePeerTextReporting,
  peerTextLimitFor,
  MAX_PEER_MESSAGE_LENGTH,
  PROTOCOL_VERSION,
} from "../../src/protocol-schema.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, robustness/lhf2-truncation-marker-rewritten-per-hop.
//
// `sanitizePeerTextReporting` appended `…[truncated from N characters]` after slicing to the
// bound, so its output was longer than the bound. A hub parses a frame, relays the parsed object
// re-serialised, and the client parses it again: the second parse truncated a second time and
// replaced the real original size with the first hop's output length. A 70 000-character message
// reached a relayed client claiming to have been 64 035 characters.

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

const frame = (type, extra) => JSON.stringify({
  type,
  version: PROTOCOL_VERSION,
  id: "t-1",
  from: "sender",
  originPrincipalId: "ed25519-sha256:AA:AA",
  to: "receiver",
  ts: Date.now(),
  ...extra,
});

describe("REGRESSION r2-core T1: a truncated field is stable across hops", () => {
  after(async () => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the truncated output fits its own bound, marker included", () => {
    for (const field of ["text", "error", "reason"]) {
      const bound = peerTextLimitFor(field);
      const out = sanitizePeerTextReporting("q".repeat(bound + 12_345), bound);
      assert.strictEqual(out.truncated, true);
      assert.ok(out.text.length <= bound, `${field}: ${out.text.length} > ${bound}`);
      assert.match(out.text, new RegExp(`truncated from ${bound + 12_345} characters\\]$`));
    }
  });

  test("parsing a relayed frame a second time changes nothing", () => {
    const first = parseWireMessage(frame("direct_message", { text: "m".repeat(70_000) }));
    assert.ok(first.ok, first.error);
    assert.match(first.message.text, /…\[truncated from 70000 characters\]$/);

    // What a hub does with it: re-serialise the parsed object and send it on.
    const second = parseWireMessage(JSON.stringify(first.message));
    assert.ok(second.ok, second.error);
    assert.strictEqual(second.message.text, first.message.text, "the second hop must not re-truncate");

    const err1 = parseWireMessage(frame("rpc_response", { id: "r-1", ok: false, error: "e".repeat(9_000) }));
    assert.ok(err1.ok, err1.error);
    const err2 = parseWireMessage(JSON.stringify(err1.message));
    assert.strictEqual(err2.message.error, err1.message.error);
    assert.match(err2.message.error, /truncated from 9000 characters\]$/);
  });

  test("a relayed client sees the original size, not the hub's output length", async () => {
    const hubDir = mkTmp("r2-trunc-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "tr-hub" });
    await hub.startHub();
    const url = `wss://127.0.0.1:${hub.port}`;
    const sender = new LinkNode({ port: 0, customOmpDir: mkTmp("r2-trunc-a-"), terminalName: "tr-sender" });
    const receiver = new LinkNode({ port: 0, customOmpDir: mkTmp("r2-trunc-b-"), terminalName: "tr-receiver" });
    try {
      for (const client of [sender, receiver]) {
        let req = null;
        hub.onPairingRequested = (r) => { req = r; };
        const outcome = await client.connectToHub(url);
        assert.strictEqual(outcome.state, "pairing-required");
        assert.ok(await pollUntil(() => !!req));
        assert.ok(hub.approvePairing(req.id, FULL_PERMISSIONS, outcome.sasCode));
        assert.ok(await pollUntil(() => client.isAuthenticated));
      }
      assert.ok(await pollUntil(() => sender.getConnectedTerminalsList().some((t) => t.name === "tr-receiver")));
      const seen = [];
      receiver.onMessage = (m) => seen.push(m);

      // A sender that does not enforce the outbound cap (an old build, or a raw peer): bypass
      // `sendMessage` and write the oversized frame straight to the hub socket.
      const receiverPrincipal = sender.getConnectedTerminalsList().find((t) => t.name === "tr-receiver").principalId;
      sender.sendApplicationFrame(sender.clientWs, sender.clientContext, {
        type: "direct_message",
        version: PROTOCOL_VERSION,
        id: crypto.randomUUID(),
        from: "tr-sender",
        originPrincipalId: sender.identity.principalId,
        to: "tr-receiver",
        toPrincipalId: receiverPrincipal,
        text: "z".repeat(MAX_PEER_MESSAGE_LENGTH + 36_000),
        ts: Date.now(),
      });

      assert.ok(await pollUntil(() => seen.length > 0), "the relayed message must arrive");
      const text = seen[0].text;
      assert.ok(text.length <= MAX_PEER_MESSAGE_LENGTH, `delivered ${text.length} characters`);
      assert.match(
        text,
        new RegExp(`…\\[truncated from ${MAX_PEER_MESSAGE_LENGTH + 36_000} characters\\]$`),
        "the marker must carry the size the sender actually sent",
      );
    } finally {
      for (const n of [sender, receiver, hub]) { try { await n.stop(); } catch {} }
    }
  });
});
