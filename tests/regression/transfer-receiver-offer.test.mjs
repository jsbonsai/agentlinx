import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TransferReceiver } from "../../src/transfer-receiver.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// LHF #8: `fs.mkdirSync(inboxRoot)` and `fs.mkdtempSync(...)` sat outside any `try`, while every
// other failure mode in `handleOffer` returns `{ ok: false, error }`. On `EACCES`/`ENOSPC` the
// exception escaped into `handleLocalApplicationMessage` and then the fire-and-forget `.catch` in
// `routeApplicationMessage`, which audits `message_dispatch_failed` but sends nothing to the
// sender — so the sender blocked for its full ack timeout on a receiver that could have said "my
// inbox is not writable" in a millisecond.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const offer = (transferId) => ({
  type: "file_offer",
  version: 5,
  id: `offer-${transferId}`,
  transferId,
  from: "lhf8-sender",
  originPrincipalId: "ed25519-sha256:CC:CC",
  filename: "payload.bin",
  sizeBytes: 4096,
  totalChunks: 1,
  sha256: "0".repeat(64),
  ts: Date.now(),
});

describe("REGRESSION R72: an inbox failure answers the offer instead of escaping (LHF 8)", () => {
  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("an un-creatable quarantine directory returns a denial, it does not throw", () => {
    const ompDir = mkTmp("lhf8-blocked-");
    // A regular file where the inbox directory must go: `mkdir` fails with EEXIST/ENOTDIR for
    // any uid, which is what an unwritable or mis-mounted inbox looks like from here.
    fs.writeFileSync(path.join(ompDir, "inbox"), "not a directory");

    let receiver = null;
    assert.doesNotThrow(() => {
      receiver = new TransferReceiver(ompDir);
    }, "constructing a receiver against a broken inbox must not throw either");

    let res;
    assert.doesNotThrow(() => {
      res = receiver.handleOffer(offer("lhf8-1"), "default");
    }, "handleOffer must not let the filesystem error escape");
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /Cannot create quarantine directory/);
    assert.ok(res.error.length < 400, "the denial is a bounded string, not a stack");
  });

  test("a read-only inbox root is refused the same way", () => {
    const ompDir = mkTmp("lhf8-ro-");
    const inboxRoot = path.join(ompDir, "inbox");
    fs.mkdirSync(inboxRoot, { mode: 0o700 });
    fs.chmodSync(inboxRoot, 0o500); // r-x: no writes
    try {
      const receiver = new TransferReceiver(ompDir);
      let res;
      assert.doesNotThrow(() => {
        res = receiver.handleOffer(offer("lhf8-ro-1"), "writable-test");
      });
      assert.strictEqual(res.ok, false);
      assert.match(res.error, /Cannot create quarantine directory/);
    } finally {
      fs.chmodSync(inboxRoot, 0o700);
    }
  });

  test("control: a healthy inbox still accepts the offer", () => {
    const ompDir = mkTmp("lhf8-ok-");
    const receiver = new TransferReceiver(ompDir);
    const res = receiver.handleOffer(offer("lhf8-ok-1"), "default");
    assert.strictEqual(res.ok, true, `healthy receiver must accept: ${res.error}`);
    const inbox = path.join(ompDir, "inbox", "default");
    assert.ok(fs.existsSync(inbox), "staging must land under the inbox");
    receiver.abortTransfer("lhf8-ok-1");
  });
});
