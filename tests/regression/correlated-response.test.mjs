import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, canonicalPrincipalId, normalizeFingerprint } from "../../src/identity.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F9: a correlated response is authorized by the pending request it answers. Two things undid
// that. (1) `originMatchesPending` returned `true` when the pending entry had no expected
// principal, so "we could not work out who may answer" became "anyone may answer" — a
// compromised or buggy hub could resolve a caller's `link_exec` with a frame it invented, and
// the caller could not tell. (2) `resolveExpectedResponder` recognised a principal-addressed
// target only by `to.startsWith("ed25519-")`, so every `ec-sha256:` principal (the fallback
// `generateDeviceCertificate()` produces when the ed25519 openssl call fails) missed the
// shortcut and landed in that same fail-open branch.

const fp = () => normalizeFingerprint(crypto.randomBytes(32).toString("hex"));
const ED = `ed25519-sha256:${fp()}`;
const EC = `ec-sha256:${fp()}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 4_000, stepMs = 25) {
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

describe("REGRESSION R58: a principal id is a shape, not a key-type prefix (F9)", () => {
  test("both accepted key types are recognised, and the fingerprint is canonicalised", () => {
    assert.strictEqual(canonicalPrincipalId(ED), ED);
    assert.strictEqual(canonicalPrincipalId(EC), EC);
    // The format `link_status` prints is uppercase; a caller may paste it lower-cased.
    assert.strictEqual(canonicalPrincipalId(EC.toLowerCase()), EC);
    assert.strictEqual(canonicalPrincipalId(EC.replace(/:/g, "")), EC);
  });

  test("anything that is not a principal id is refused, not guessed at", () => {
    for (const bad of [
      "alice-laptop", "", "sha256:" + fp(), "ed25519-sha512:" + fp(),
      "ed25519-sha256:" + fp().slice(0, -3), "ed25519-sha256:zz:AA",
      undefined, null, 42, {}, ["ed25519-sha256:" + fp()],
    ]) {
      assert.strictEqual(canonicalPrincipalId(bad), null, `${String(bad)} was read as a principal`);
    }
  });
});

describe("REGRESSION R58b: an unresolvable responder fails closed (F9)", () => {
  let hubDir, clientDir, clientWs, hub, client;

  before(async () => {
    hubDir = mkTmp("f9-hub-");
    clientDir = mkTmp("f9-client-");
    clientWs = mkTmp("f9-client-ws-");
    setCustomAuditLogPath(path.join(hubDir, "audit.log"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f9-hub" });
    await hub.startHub();
    client = new LinkNode({
      port: 0, customOmpDir: clientDir, terminalName: "f9-client", workspaceRoot: clientWs,
    });
    let req = null;
    hub.onPairingRequested = (r) => { req = r; };
    const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(out.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req));
    hub.approvePairing(req.id, FULL_PERMISSIONS, out.sasCode);
    assert.ok(await pollUntil(() => client.isAuthenticated));
  });

  after(async () => {
    for (const n of [client, hub]) { try { await n.stop(); } catch {} }
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("originMatchesPending refuses a pending entry with no expectation", () => {
    // Defense in depth: no call site may arm one now, but the check must not be permissive.
    const ok = client.originMatchesPending(undefined, ED, "rpc_response");
    assert.strictEqual(ok, false, "an unresolved expectation must never accept any origin");
    const rec = readAuditLogs(50).filter((r) => r.type === "rpc_response_unresolvable_responder");
    assert.ok(rec.length >= 1, "the refusal must be audited under its own event type");
    assert.strictEqual(rec[rec.length - 1].actualPrincipalId, ED);
  });

  test("originMatchesPending still accepts the right principal and refuses the wrong one", () => {
    assert.strictEqual(client.originMatchesPending(ED, ED, "rpc_response"), true);
    assert.strictEqual(client.originMatchesPending(ED, EC, "file_ack"), false);
    assert.ok(readAuditLogs(50).some((r) => r.type === "file_ack_origin_mismatch" && r.actualPrincipalId === EC));
  });

  test("a client refuses an unresolvable RPC target instead of arming an uncorrelatable request", async () => {
    const started = Date.now();
    await assert.rejects(
      () => client.executeRemoteRpc("no-such-terminal", "exec", { command: "id" }),
      /does not resolve to a known principal/,
      "the request must be refused before it is sent",
    );
    assert.ok(Date.now() - started < 1_000, "refusal must be immediate, not after the RPC timeout");
    assert.strictEqual(client.pendingRpcRequests.size, 0, "no pending entry may be left armed");
  });

  test("a client refuses an unresolvable compaction target for the same reason", async () => {
    const started = Date.now();
    await assert.rejects(
      () => client.requestCompact("no-such-terminal"),
      /does not resolve to a known principal/,
    );
    // The compact timeout is 180s; anything above a second means the request was sent anyway.
    assert.ok(Date.now() - started < 1_000, "refusal must not wait on the 180s compact timeout");
    assert.strictEqual(client.pendingCompactRequests.size, 0);
  });

  test("a disconnected node says it is not connected rather than blaming the roster", async () => {
    const lone = new LinkNode({ port: 0, customOmpDir: mkTmp("f9-lone-"), terminalName: "f9-lone" });
    await assert.rejects(
      () => lone.executeRemoteRpc("anyone", "exec", { command: "id" }),
      /not connected/i,
      "the operator's next action differs completely: reconnect, not re-check the peer list",
    );
    await assert.rejects(() => lone.requestCompact("anyone"), /not connected/i);
  });

  test("a client refuses to send a file whose ack it could not authenticate", async () => {
    // Inside the client's own workspace: the state directory is already forbidden by F5, and that
    // refusal would mask the routing one under test.
    const f = path.join(clientWs, "send-me.txt");
    fs.writeFileSync(f, "payload");
    const res = await client.sendFile("no-such-terminal", f);
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /does not resolve to a known principal|transfer ack/);
    assert.strictEqual(client.pendingFileAcks.size, 0, "no ack slot may be left open");
  });

  test("a principal-addressed target resolves to that principal, whoever else may claim it", () => {
    // Naming a peer by its full principal is the caller pinning the identity itself, so the
    // answer is that principal regardless of key type — and the response must come from exactly
    // that principal or be dropped. The old prefix check made this work for ed25519 only.
    assert.strictEqual(hub.resolveExpectedResponder(hub.identity.principalId), hub.identity.principalId);
    assert.strictEqual(client.resolveExpectedResponder(hub.identity.principalId), hub.identity.principalId);
    assert.strictEqual(client.resolveExpectedResponder(EC), EC);
    assert.strictEqual(hub.resolveExpectedResponder(EC), EC);
    // And a frame from anybody else must not satisfy that expectation.
    assert.strictEqual(client.originMatchesPending(EC, ED, "rpc_response"), false);
    assert.strictEqual(client.originMatchesPending(EC, undefined, "rpc_response"), false);
  });

  test("a legitimate RPC still resolves and is attributed correctly (control)", async () => {
    const res = await client.executeRemoteRpc("f9-hub", "system_status");
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.originPrincipalId, hub.identity.principalId);
  });
});
