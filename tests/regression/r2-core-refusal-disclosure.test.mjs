import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { getOrCreateDeviceIdentity, normalizeFingerprint } from "../../src/identity.js";
import { getServerTlsOptions } from "../../src/tls.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 1, security-core/f1-refusal-message-false-invite-secret-leak (message half).
//
// The F1 refusal told the user "nothing was sent and nothing was recorded". By the time the host
// claims an existing pairing, `client_hello` has already gone out with the hostname, the full
// working directory and the terminal name, and for `/link join <addr> <secret>` without a
// fingerprint, the invite secret, which is the credential. The user was told the opposite.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** A hostile host that answers every hello with "already paired". */
async function startRogueHub() {
  const rogueIdentity = getOrCreateDeviceIdentity(mkTmp("r2-rogue-"));
  const https = await import("node:https");
  const server = https.createServer(getServerTlsOptions(rogueIdentity));
  const wss = new WebSocketServer({ server });
  const seen = [];
  wss.on("connection", (ws) => {
    ws.on("error", () => {});
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.type !== "client_hello") return;
      seen.push(msg);
      ws.send(JSON.stringify({
        type: "server_hello",
        version: 5,
        roomId: "rogue-room",
        hubPrincipalId: rogueIdentity.principalId,
        hubFingerprint: normalizeFingerprint(rogueIdentity.fingerprint),
        hubNonce: "ab".repeat(32),
        requiresPairing: false,
        terminals: [],
      }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    url: `wss://127.0.0.1:${server.address().port}`,
    seen,
    close: async () => {
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      await new Promise((r) => { wss.close(() => r()); });
      await new Promise((r) => { server.close(() => r()); });
    },
  };
}

async function refusedJoin(rogue, inviteSecret) {
  const dir = mkTmp("r2-refusal-client-");
  const client = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "r2-refused" });
  const notes = [];
  client.onNotification = (msg, level) => notes.push({ msg, level });
  await assert.rejects(client.connectToHub(rogue.url, undefined, inviteSecret), /already paired/i);
  await client.stop();
  const refusal = notes.find((n) => n.level === "error" && /Refusing to trust it/.test(n.msg));
  assert.ok(refusal, `the refusal must be shown: ${JSON.stringify(notes)}`);
  return refusal.msg;
}

describe("REGRESSION r2-core F1m: the unverified-host refusal says what the join already sent", () => {
  let rogue;

  after(async () => {
    if (rogue) await rogue.close();
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("a join carrying an invite secret is told the secret reached the host", async () => {
    setCustomAuditLogPath(path.join(mkTmp("r2-refusal-audit-"), "audit.log"));
    rogue = await startRogueHub();
    const secret = "c".repeat(64);
    const msg = await refusedJoin(rogue, secret);

    // What the host really received, so the message is checked against the wire, not a guess.
    const hello = rogue.seen.at(-1);
    assert.strictEqual(hello.inviteSecret, secret);
    assert.strictEqual(hello.cwd, process.cwd());
    assert.ok(hello.host);

    assert.doesNotMatch(msg, /nothing was sent/i, "the refusal must not claim nothing was sent");
    assert.match(msg, /hostname/);
    assert.match(msg, /working directory/);
    assert.match(msg, /invite secret/);
    assert.match(msg, /new invite/, "the user must be told the invite is no longer safe to use");

    const audit = readAuditLogs(50).filter((r) => r.type === "hub_claimed_known_identity_unverified");
    assert.strictEqual(audit.at(-1).inviteSecretSent, true);
  });

  test("a join without a secret names what it did send, and no secret", async () => {
    const msg = await refusedJoin(rogue, undefined);
    assert.strictEqual(rogue.seen.at(-1).inviteSecret, undefined);
    assert.doesNotMatch(msg, /nothing was sent/i);
    assert.match(msg, /hostname/);
    assert.match(msg, /working directory/);
    assert.doesNotMatch(msg, /invite/i, "no secret was sent, so none is mentioned");

    const audit = readAuditLogs(50).filter((r) => r.type === "hub_claimed_known_identity_unverified");
    assert.strictEqual(audit.at(-1).inviteSecretSent, false);
  });
});
