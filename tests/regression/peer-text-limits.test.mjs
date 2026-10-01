import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import {
  parseWireMessage,
  sanitizePeerText,
  sanitizePeerTextReporting,
  peerTextLimitFor,
  MAX_PEER_MESSAGE_LENGTH,
  MAX_PEER_TEXT_LENGTH,
  PROTOCOL_VERSION,
} from "../../src/protocol-schema.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// LHF #2: `sanitizePeerText` ended in `.slice(0, 2000)` with no marker and no error, on the
// field `link_send` uses for its payload. A 5 KB message arrived with 3 KB missing and no signal
// at either end — the sender was told "Message sent", the receiver held a partial payload with
// no `truncated` flag. Silent data loss on the happy path is worse than a refusal.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const frame = (type, extra) => JSON.stringify({
  type,
  version: PROTOCOL_VERSION,
  id: "f-1",
  from: "sender",
  originPrincipalId: "ed25519-sha256:AA:AA",
  to: "receiver",
  ts: Date.now(),
  ...extra,
});

describe("REGRESSION R66: peer text truncation is visible, and the payload cap is the payload's own (LHF 2)", () => {
  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("the payload field gets the payload bound, error/reason keep the tight one", () => {
    assert.strictEqual(peerTextLimitFor("text"), MAX_PEER_MESSAGE_LENGTH);
    assert.strictEqual(peerTextLimitFor("error"), MAX_PEER_TEXT_LENGTH);
    assert.strictEqual(peerTextLimitFor("reason"), MAX_PEER_TEXT_LENGTH);
    assert.ok(MAX_PEER_MESSAGE_LENGTH > MAX_PEER_TEXT_LENGTH, "the payload bound must stay the wider one");
  });

  test("a 5 KB message survives intact — the case the old 2 000-char cap ate", () => {
    const body = "x".repeat(5_000);
    const res = parseWireMessage(frame("direct_message", { text: body }));
    assert.ok(res.ok, res.error);
    assert.strictEqual(res.message.text.length, 5_000);
    assert.strictEqual(res.message.text, body);
    assert.ok(!res.message.text.includes("truncated"));
  });

  test("an over-cap payload is truncated with a visible marker naming the original size", () => {
    const body = "y".repeat(MAX_PEER_MESSAGE_LENGTH + 7_777);
    const res = parseWireMessage(frame("chat", { text: body }));
    assert.ok(res.ok, res.error);
    const text = res.message.text;
    assert.ok(text.length < body.length, "the bound still applies");
    assert.match(text, /…\[truncated from 71777 characters\]$/, "the reader must see it is partial");
  });

  test("error and reason truncation is visible too", () => {
    const long = "z".repeat(9_000);
    const res = parseWireMessage(frame("rpc_response", {
      id: "r-1", ok: false, error: long, originPrincipalId: "ed25519-sha256:AA:AA",
    }));
    assert.ok(res.ok, res.error);
    assert.match(res.message.error, /…\[truncated from 9000 characters\]$/);
    assert.ok(res.message.error.length <= MAX_PEER_TEXT_LENGTH, "the operator-facing bound stays the per-field one");
  });

  test("sanitizePeerTextReporting distinguishes clean input from lossy input", () => {
    const clean = sanitizePeerTextReporting("hello", 100);
    assert.deepStrictEqual(clean, { text: "hello", truncated: false });

    const lossy = sanitizePeerTextReporting("hello", 3);
    assert.strictEqual(lossy.truncated, true);
    assert.match(lossy.text, /^hello$|^hel/);
    assert.match(lossy.text, /truncated from 5 characters/);

    // Control stripping happens before the bound, so the reported length is the clean length.
    const escaped = sanitizePeerTextReporting(`a\u001b[31m${"b".repeat(120)}`, 100);
    assert.strictEqual(escaped.truncated, true);
    assert.match(escaped.text, /truncated from 121 characters/);
    assert.ok(!escaped.text.includes("\u001b"));
  });

  test("sanitizePeerText keeps its simple string contract for audit callers", () => {
    assert.strictEqual(sanitizePeerText(`a\u001b[2Jb`), "ab");
    // The cut now carries the marker instead of slicing dead.
    assert.match(sanitizePeerText("abc", 2), /…\[truncated from 3 characters\]$/);
  });

  test("sendMessage refuses an oversized payload instead of half-delivering it", async () => {
    const hubDir = mkTmp("lhf2-hub-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "lhf2-hub" });
    await hub.startHub();
    try {
      assert.strictEqual(hub.sendMessage("*", "x".repeat(MAX_PEER_MESSAGE_LENGTH + 1)), false,
        "an oversized message must not be written to the socket");
      const rec = readAuditLogs(50).filter((r) => r.type === "message_too_long");
      assert.ok(rec.length >= 1, "the refusal must be audited");
      assert.strictEqual(rec[rec.length - 1].limit, MAX_PEER_MESSAGE_LENGTH);
      assert.ok(rec[rec.length - 1].length > MAX_PEER_MESSAGE_LENGTH);

      // A message at exactly the limit is still sendable.
      assert.notStrictEqual(
        hub.sendMessage("*", "x".repeat(MAX_PEER_MESSAGE_LENGTH)),
        false,
        "the limit must be inclusive",
      );
    } finally {
      await hub.stop();
    }
  });
});
