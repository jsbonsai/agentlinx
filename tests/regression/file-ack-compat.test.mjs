import { test, describe } from "node:test";
import assert from "node:assert";

import { fileSendResult, fileDeliveryProof } from "../../src/link-node.js";
import { PROTOCOL_VERSION, parseWireMessage } from "../../src/protocol-schema.js";

// WO-002 item 4 follow-up: the old-peer path, offline.
//
// No 3.5.4 artifact exists in this clone (the history was scrubbed and there is no tag or cached
// tarball), so this test SIMULATES the ack an old receiver produces rather than talking to one.
// The shape is the contract, not a guess: `FileAckMsg.sha256`/`sizeBytes` are optional, so a
// pre-3.5.2 receiver answers `ok: true` with neither field. What must hold on the sender:
// the send is reported, `readBack` is false, and the text a maintainer reads says
// "NOT a verified delivery" — never merely "transferred".

const SENT = { sha256: "a".repeat(64), sizeBytes: 4_096 };

/** What a pre-3.5.2 receiver sends back: no read-back hash, no read-back size. */
function oldAck(extra = {}) {
  return {
    type: "file_ack",
    version: PROTOCOL_VERSION,
    id: "ack-old-1",
    transferId: "transfer-old-1",
    from: "old-peer",
    to: "sender",
    ok: true,
    ts: Date.now(),
    ...extra,
  };
}

describe("REGRESSION WO-002 I: a pre-3.5.2 ack is accepted, and never claims verification", () => {
  test("the old ack is a valid wire frame: the contract was not widened", () => {
    const parsed = parseWireMessage(JSON.stringify(oldAck()));
    assert.strictEqual(parsed.ok, true, JSON.stringify(parsed));
    assert.strictEqual(parsed.message.type, "file_ack");
    assert.strictEqual(parsed.message.ok, true);
    // No injected defaults: an absent read-back stays absent.
    assert.strictEqual(parsed.message.sha256, undefined);
    assert.strictEqual(parsed.message.sizeBytes, undefined);
  });

  test("an ack with no sha256 yields readBack false and says NOT a verified delivery", () => {
    const res = fileSendResult(oldAck(), SENT);
    assert.strictEqual(res.ok, true, "the old peer did receive the file");
    assert.strictEqual(res.readBack, false, "but it proved nothing by reading it back");
    assert.strictEqual(res.sha256, SENT.sha256, "the reported hash is the sender's own");
    assert.strictEqual(res.sentSha256, SENT.sha256);
    assert.strictEqual(res.receiverSha256, undefined, "nothing was computed by the receiver");
    assert.strictEqual(res.sizeBytes, SENT.sizeBytes);
    const text = fileDeliveryProof(res);
    assert.match(text, /NOT a verified delivery/);
    assert.match(text, /older version that returned no read-back hash/);
    assert.doesNotMatch(text, /the two match/);
  });

  test("a peer that does return the read-back hash gets the verified sentence", () => {
    const res = fileSendResult(oldAck({ sha256: SENT.sha256, sizeBytes: SENT.sizeBytes }), SENT);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.readBack, true);
    assert.strictEqual(res.receiverSha256, SENT.sha256);
    const text = fileDeliveryProof(res);
    assert.match(text, /the two match/);
    assert.doesNotMatch(text, /NOT a verified delivery/);
  });

  test("a tampered read-back names both hashes; a refusal is still a refusal", () => {
    const wrong = "b".repeat(64);
    const tampered = fileSendResult(oldAck({ sha256: wrong, sizeBytes: SENT.sizeBytes }), SENT);
    assert.strictEqual(tampered.ok, false);
    assert.match(String(tampered.error), new RegExp(wrong));
    assert.match(String(tampered.error), new RegExp(SENT.sha256));
    assert.strictEqual(tampered.sentSha256, SENT.sha256);
    assert.strictEqual(tampered.receiverSha256, wrong);
    assert.match(fileDeliveryProof(tampered), /^not delivered:/);

    const refused = fileSendResult(oldAck({ ok: false, error: "Quarantine storage quota exceeded (max 250MB)" }), SENT);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.error, "Quarantine storage quota exceeded (max 250MB)");
    assert.strictEqual(refused.sentSha256, SENT.sha256);
  });
});
