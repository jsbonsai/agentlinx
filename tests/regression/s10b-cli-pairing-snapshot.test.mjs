import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, NO_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";
import { findCommand, renderHelp } from "../../src/command-registry.mjs";

// S10b (ember-link): `omp-link pairing [--json]` reads the hub's pending pairing requests
// (sibling RPC snapshot_pairing) for EMBER's Settings › Agents page: each request carries the
// id `accept`/`deny` take, the sanitized device name, the short fingerprint serve already
// prints, the four SAS words and the expiry. It is authorized exactly like pairing_accept —
// execRequest base capability, then the owner gate — and it is a read: listing a request must
// not drag it through the pairing state machine. Driven the way the S5a/S5b suites drive
// theirs: the real binary as a child under bare `node`, pairings opened the same way (a
// LinkNode that is not paired), refusals from in-process peers of the hub's own device vs.
// ones that are not.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const HOSTILE_NAME = `evil\u001b[31m\u200bdevice`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 15_000, stepMs = 50) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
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

function deviceRecord(identity, deviceName, permissions) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions,
    pairedAt: Date.now(),
  };
}

function readAudit(dir) {
  const file = path.join(dir, "audit.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** A child that runs to completion; resolves with its captured output. */
function runCli(ompDir, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, OMP_DIR: ompDir, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** `omp-link serve --json --port 0` as a child; `info` resolves on the listening line. */
function spawnServe(ompDir, args = []) {
  const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", "0", ...args], {
    env: { ...process.env, OMP_DIR: ompDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { state.stdout += c; });
  child.stderr.on("data", (c) => { state.stderr += c; });
  const info = new Promise((resolve, reject) => {
    const deadline = Date.now() + 20_000;
    const timer = setInterval(() => {
      for (const line of state.stdout.split("\n")) {
        if (!line.trim()) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed.event === "listening") {
          clearInterval(timer);
          resolve(parsed);
          return;
        }
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`serve never reported listening.\nstdout: ${state.stdout}\nstderr: ${state.stderr}`));
      }
    }, 50);
    child.on("close", () => clearInterval(timer));
  });
  info.catch(() => {});
  return { child, info, state };
}

function closeCode(child) {
  return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 0)));
}

/** The latest `pairing_request` event the serve child emitted, if any. */
function latestPairingId(state) {
  let id = null;
  for (const line of state.stdout.split("\n")) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed.event === "pairing_request" && Number.isInteger(parsed.id)) id = parsed.id;
  }
  return id;
}

/** Wait until the serve child published a pairing request NEWER than `beforeId`. */
async function waitForNewPairingId(state, beforeId) {
  return pollUntil(() => {
    const id = latestPairingId(state);
    return id !== null && id !== beforeId ? id : false;
  });
}

/** `omp-link pairing --json` against a state dir; parses and asserts the stable envelope. */
async function pairingSnapshot(dir, { expectedExit = 0, expectedReason = null } = {}) {
  const res = await runCli(dir, ["pairing", "--json"]);
  assert.strictEqual(res.code, expectedExit, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.deepStrictEqual(
    Object.keys(doc).sort(),
    ["connected", "error", "ok", "reason", "requests", "schema", "schemaVersion", "ts"],
    "the pairing envelope keys are the schema contract",
  );
  assert.strictEqual(doc.schema, "omp-link.pairing");
  assert.strictEqual(doc.schemaVersion, 1);
  assert.strictEqual(typeof doc.ts, "number");
  assert.strictEqual(doc.reason, expectedReason);
  assert.ok(Array.isArray(doc.requests));
  return { res, doc };
}

describe("REGRESSION S10B: pairing --json lists the local hub's pending pairing requests", () => {
  let root;
  let serveDir;
  let joinerDir;
  let muteDir;
  let joinerIdentity;
  let muteIdentity;
  let serving = null;
  let servingInfo = null;
  let joiner = null;
  let mute = null;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "s10b-pairing-"));
    serveDir = path.join(root, "serve");
    joinerDir = path.join(root, "joiner");
    muteDir = path.join(root, "mute");
    for (const dir of [serveDir, joinerDir, muteDir]) fs.mkdirSync(dir, { recursive: true });

    joinerIdentity = getOrCreateDeviceIdentity(joinerDir);
    muteIdentity = getOrCreateDeviceIdentity(muteDir);
    // The serving hub approves nothing (invariant 31), so devices are paired on disk, the way
    // an operator's earlier `/link accept` left them.
    savePairedDevice(deviceRecord(joinerIdentity, "joiner", FULL_PERMISSIONS), serveDir);
    savePairedDevice(deviceRecord(muteIdentity, "mute", NO_PERMISSIONS), serveDir);
    setCustomAuditLogPath(path.join(root, "test-audit.log"));
    revokeAllGrants("s10b setup");

    serving = spawnServe(serveDir, ["--room", "lab", "--name", "ember"]);
    servingInfo = await serving.info;

    joiner = new LinkNode({ port: 0, customOmpDir: joinerDir, terminalName: "joiner" });
    const joinerOutcome = await joiner.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(joinerOutcome.state, "authenticated");

    mute = new LinkNode({ port: 0, customOmpDir: muteDir, terminalName: "mute" });
    const muteOutcome = await mute.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(muteOutcome.state, "authenticated");
  });

  after(async () => {
    for (const node of [mute, joiner]) {
      try { await node?.stop(); } catch {}
    }
    if (serving) {
      try { serving.child.kill("SIGKILL"); } catch {}
      await closeCode(serving.child).catch(() => {});
    }
    revokeAllGrants("s10b teardown");
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Open one pairing attempt against the main hub and wait until it is announced. */
  async function openPairing(terminalName) {
    const pairDir = mkTmp("s10b-pairer-");
    const pairer = new LinkNode({ port: 0, customOmpDir: pairDir, terminalName });
    // The baseline must be taken BEFORE connecting: the hub emits `pairing_request` while the
    // handshake is in flight, so reading the latest id afterwards can already be the new one —
    // and then the wait below would sit out its whole timeout looking for a "newer" id that
    // will never come. CI caught this as two tests failing while a fast local run passed.
    const beforeId = latestPairingId(serving.state);
    const outcome = await pairer.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(outcome.state, "pairing-required");
    const reqId = await waitForNewPairingId(serving.state, beforeId);
    assert.ok(reqId !== false, "the hub must publish the pairing request");
    return { pairer, outcome, reqId };
  }

  test("the snapshot lists a pending request: id, sanitized name, short fingerprint, SAS, expiry", async () => {
    const { pairer, outcome, reqId } = await openPairing("pairer");
    try {
      const { doc } = await pairingSnapshot(serveDir);
      assert.strictEqual(doc.connected, true);
      assert.strictEqual(doc.ok, true);
      assert.strictEqual(doc.error, null);
      assert.strictEqual(doc.requests.length, 1, JSON.stringify(doc.requests));

      const req = doc.requests[0];
      // The field set EMBER reads; adding fields keeps schemaVersion 1, removing one bumps it.
      assert.deepStrictEqual(Object.keys(req).sort(), ["deviceName", "expiresAt", "fingerprint", "id", "requested", "sas"]);
      assert.strictEqual(req.id, reqId);
      assert.strictEqual(req.deviceName, "pairer");
      assert.match(req.fingerprint, /^[0-9A-F]{2}:[0-9A-F]{2}:…$/);
      assert.strictEqual(req.fingerprint.slice(0, 5), pairer.identity.fingerprint.slice(0, 5).toUpperCase());
      // The four words the joining screen shows, verbatim; null only when underivable.
      assert.strictEqual(req.sas, outcome.sasCode);
      // Requested permissions: the request carries none today, so the array is empty.
      assert.deepStrictEqual(req.requested, []);
      // Live request: expiry is a valid ISO timestamp inside the (default 60 s) window.
      const expires = Date.parse(req.expiresAt);
      assert.ok(Number.isFinite(expires), `expiresAt must be ISO: ${req.expiresAt}`);
      const now = Date.now();
      assert.ok(expires > now, "the request must not expire in the past");
      assert.ok(expires < now + 61_000, "the request must expire inside the pairing window");

      // Human mode prints one line per request, same data.
      const human = await runCli(serveDir, ["pairing"]);
      assert.strictEqual(human.code, 0, human.stderr);
      assert.match(human.stdout, new RegExp(`#${reqId} pairer · `));
      assert.match(human.stdout, /· expires \d{4}-\d{2}-\d{2}T/);
    } finally {
      try { await pairer.stop(); } catch {}
    }
  });

  test("reading a snapshot never changes pairing state: two reads are identical, accept still works", async () => {
    const { pairer, outcome, reqId } = await openPairing("reader");
    try {
      const first = await pairingSnapshot(serveDir);
      const second = await pairingSnapshot(serveDir);
      assert.deepStrictEqual(first.doc.requests, second.doc.requests, "a read must not mutate the queue");
      const req = first.doc.requests.find((r) => r.id === reqId);
      assert.ok(req, "the opened request must be listed");
      assert.strictEqual(req.sas, outcome.sasCode);
      assert.strictEqual(req.deviceName, "reader");

      // The request is still live and unanswered after both reads: the code from before the
      // reads still approves it, exactly once.
      const accepted = await runCli(serveDir, ["accept", String(reqId), outcome.sasCode, "--json"]);
      assert.strictEqual(accepted.code, 0, accepted.stderr);
      const doc = JSON.parse(accepted.stdout);
      assert.strictEqual(doc.ok, true);
      assert.strictEqual(doc.deviceName, "reader");
      const approved = readAudit(serveDir).filter(
        (r) => r.type === "pairing_approved" && r.principalId === pairer.identity.principalId,
      );
      assert.strictEqual(approved.length, 1, "pairing_approved must be audited once");
    } finally {
      try { await pairer.stop(); } catch {}
    }
  });

  test("the snapshot drops a request after accept, deny or expiry", async () => {
    // accept drops it.
    const accepter = await openPairing("drop-accept");
    try {
      const shown = await pairingSnapshot(serveDir);
      assert.ok(shown.doc.requests.some((r) => r.id === accepter.reqId), "listed before the accept");
      const approved = await runCli(serveDir, ["accept", String(accepter.reqId), accepter.outcome.sasCode, "--json"]);
      assert.strictEqual(approved.code, 0, approved.stderr);
      assert.strictEqual(JSON.parse(approved.stdout).ok, true);
      assert.ok(await pollUntil(async () => {
        const { doc } = await pairingSnapshot(serveDir);
        return !doc.requests.some((r) => r.id === accepter.reqId);
      }), "the accepted request must vanish from the queue");
    } finally {
      try { await accepter.pairer.stop(); } catch {}
    }

    // deny drops it.
    const denier = await openPairing("drop-deny");
    try {
      const shown = await pairingSnapshot(serveDir);
      assert.ok(shown.doc.requests.some((r) => r.id === denier.reqId), "listed before the deny");
      const denied = await runCli(serveDir, ["deny", String(denier.reqId), "--json"]);
      assert.strictEqual(denied.code, 0, denied.stderr);
      assert.strictEqual(JSON.parse(denied.stdout).ok, true);
      assert.ok(await pollUntil(async () => {
        const { doc } = await pairingSnapshot(serveDir);
        return !doc.requests.some((r) => r.id === denier.reqId);
      }), "the denied request must vanish from the queue");
    } finally {
      try { await denier.pairer.stop(); } catch {}
    }

    // expiry drops it: a 5 s window on its own hub (the floor), both directions asserted.
    const expiryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "s10b-expiry-"));
    try {
      const expiryDir = path.join(expiryRoot, "state");
      fs.mkdirSync(expiryDir, { recursive: true });
      // Same write shape serve itself produces; getTimings is cached per dir at construction.
      const config = {
        configVersion: 1,
        terminalName: "expiry-hub",
        timings: { pairingWindowMs: 5_000 },
      };
      fs.writeFileSync(path.join(expiryDir, "link.json"), `${JSON.stringify(config)}\n`, { mode: 0o600 });

      const expiring = spawnServe(expiryDir, ["--room", "expiry", "--name", "expiry-hub"]);
      try {
        const info = await expiring.info;
        const pairDir = mkTmp("s10b-expirer-");
        const pairer = new LinkNode({ port: 0, customOmpDir: pairDir, terminalName: "expirer" });
        try {
          // Same ordering rule as openPairing(): the baseline predates the handshake.
          const beforeId = latestPairingId(expiring.state);
          const outcome = await pairer.connectToHub(`wss://127.0.0.1:${info.port}`, info.fingerprint);
          assert.strictEqual(outcome.state, "pairing-required");
          const reqId = await waitForNewPairingId(expiring.state, beforeId);
          assert.ok(reqId !== false, "the expiring hub must publish the request");

          // Still listed with an ISO expiry near the 5 s deadline.
          const shown = await runCli(expiryDir, ["pairing", "--json"]);
          const shownDoc = JSON.parse(shown.stdout);
          assert.strictEqual(shownDoc.requests.length, 1, shown.stdout);
          assert.strictEqual(shownDoc.requests[0].sas, outcome.sasCode);
          const expires = Date.parse(shownDoc.requests[0].expiresAt);
          assert.ok(Number.isFinite(expires) && expires - Date.now() < 10_000, "the short window must show in expiresAt");

          // The hub closes the peer on its own; only then does the listing drop it.
          assert.ok(
            await pollUntil(() => !pairer.isAuthenticated && pairer.role === "disconnected"),
            "the hub must close the pairer when the window expires",
          );
          assert.ok(await pollUntil(async () => {
            const { doc } = await pairingSnapshot(expiryDir);
            return doc.requests.length === 0;
          }), "an expired request must never be listed");
        } finally {
          try { await pairer.stop(); } catch {}
        }
      } finally {
        try { expiring.child.kill("SIGKILL"); } catch {}
        await closeCode(expiring.child).catch(() => {});
      }
    } finally {
      fs.rmSync(expiryRoot, { recursive: true, force: true });
    }
  });

  test("a hostile device name is sanitized and capped at 64 in the snapshot", async () => {
    const { pairer, reqId } = await openPairing(HOSTILE_NAME);
    try {
      const { doc } = await pairingSnapshot(serveDir);
      const req = doc.requests.find((r) => r.id === reqId);
      assert.ok(req, "the hostile-named request must be listed");
      // ANSI escapes and zero-width formatting never survive either the wire sanitiser or the
      // snapshot's own pass; the name the operator sees is the printable remainder.
      assert.strictEqual(req.deviceName, "evildevice");
      assert.ok(!/[\u0000-\u001f\u007f-\u009f\u200b]/.test(req.deviceName), "control/format bytes leaked");

      // A long printable name is capped at 64, both by the wire and by the snapshot.
      const longPair = await openPairing("n".repeat(120));
      try {
        const longDoc = await pairingSnapshot(serveDir);
        const longReq = longDoc.doc.requests.find((r) => r.id === longPair.reqId);
        assert.ok(longReq, "the long-named request must be listed");
        assert.strictEqual(longReq.deviceName.length, 64, "deviceName must be capped at 64");
        assert.strictEqual(longReq.deviceName, "n".repeat(64));
      } finally {
        try { await longPair.pairer.stop(); } catch {}
      }
    } finally {
      try { await pairer.stop(); } catch {}
    }
  });

  test("authorization matches pairing_accept: same owner gate, same capability, same audit", async () => {
    // A non-sibling FULL_PERMISSIONS peer clears execRequest but is refused at the owner
    // gate, exactly like pairing_accept/deny — it must not read the queue either.
    const readSnapshot = await joiner.executeRemoteRpc("ember", "snapshot_pairing", {});
    assert.strictEqual(readSnapshot.ok, false);
    assert.match(String(readSnapshot.error), /hub's own device/);
    const readAccept = await joiner.executeRemoteRpc("ember", "pairing_accept", { id: 1, code: "X-Y-Z-W" });
    assert.strictEqual(readAccept.ok, false);
    assert.match(String(readAccept.error), /hub's own device/);

    const ownerDenials = readAudit(serveDir).filter(
      (r) => r.type === "authorization_denied"
        && r.principalId === joinerIdentity.principalId
        && ["snapshot_pairing", "pairing_accept"].includes(r.action),
    );
    assert.deepStrictEqual(
      [...new Set(ownerDenials.map((d) => d.action))].sort(),
      ["pairing_accept", "snapshot_pairing"],
    );
    for (const denial of ownerDenials) assert.match(String(denial.reason), /hub's own device/);

    // A NO_PERMISSIONS peer is refused at the capability gate first, on the execRequest bar
    // the pairing actions sit behind — observably the same refusal both actions get.
    const muteRead = await mute.executeRemoteRpc("ember", "snapshot_pairing", {});
    assert.strictEqual(muteRead.ok, false);
    assert.match(String(muteRead.error), /execRequest/);
    const muteAccept = await mute.executeRemoteRpc("ember", "pairing_accept", { id: 1, code: "X-Y-Z-W" });
    assert.strictEqual(muteAccept.ok, false);
    assert.match(String(muteAccept.error), /execRequest/);
    const capDenials = readAudit(serveDir).filter(
      (r) => r.type === "authorization_denied" && r.principalId === muteIdentity.principalId,
    );
    assert.ok(
      capDenials.some((d) => /\"execRequest\"/.test(String(d.reason))),
      "the NO_PERMISSIONS refusal must be audited against execRequest",
    );
  });

  test("the JSON shape and the schema name are stable, and the help text lists the verb", async () => {
    // With no local hub the envelope is identical, just disconnected — exit 3 with a stable
    // reason, never a crash and never a silent "no requests".
    const noHubDir = mkTmp("s10b-nohub-");
    const noHubRes = await pairingSnapshot(noHubDir, { expectedExit: 3, expectedReason: "no-hub" });
    assert.strictEqual(noHubRes.doc.connected, false);
    assert.strictEqual(noHubRes.doc.ok, false);
    assert.match(String(noHubRes.doc.error), /no local hub answered/);
    assert.deepStrictEqual(noHubRes.doc.requests, []);

    // The registry and help text advertise the verb.
    assert.match(findCommand("pairing").summary, /List the pending pairing requests/);
    const help = renderHelp("pairing", "cli");
    assert.match(help, /In a terminal: omp-link pairing/);
    assert.match(help, /List the pending pairing requests/);
    assert.match(renderHelp(null, "cli"), /\bpairing\b/);
  });
});