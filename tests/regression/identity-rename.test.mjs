import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog, readAuditLogs } from "../../src/audit.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";

// WO-002, item 5: one stable identity per principal.
//
// A principal (device) is the identity. Its display name is cosmetic and belongs to the terminal,
// not to the peer: the owner renames it with `agentlinx devices rename` and the hub re-derives the
// names of every live seat of that device. What must NOT change is what the seat owns: thread
// counters, the held message and the journal history stay keyed to the seat.
//
// A colliding seat is shown as `<name>@<fingerprint prefix>` (invariant 22), and that visible
// name is the only handle when two stored devices share the requested name. This test renames by
// exactly that string, from the CLI, and reads the result back from the hub.

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "omp-link.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(fn, ms = 6_000) {
  const t = Date.now();
  for (;;) { if (await fn()) return true; if (Date.now() - t > ms) return false; await sleep(25); }
}
const dirs = [];
function mk(p) { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; }

// Asynchronous on purpose: the hub under test runs in THIS process, and a synchronous
// execFileSync would block its event loop, so the CLI's /status probe could never be answered.
function cli(dir, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], {
      env: { ...process.env, OMP_DIR: dir }, encoding: "utf8", timeout: 30_000,
    }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
  });
}

function journalLines(file) {
  try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length; } catch { return 0; }
}

describe("REGRESSION WO-002 H: the identity is stable, the display name is the terminal's", () => {
  let hub, one, two, hubDir, oneDir, twoDir, sessionId;
  const inbox = [];

  before(async () => {
    setCustomAuditLogPath(path.join(mk("id-log-"), "audit.log"));
    hubDir = mk("id-hub-");
    oneDir = mk("id-one-");
    twoDir = mk("id-two-");
    sessionId = "idsess";
    fs.writeFileSync(path.join(hubDir, "link.json"), JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, timings: { holdExpiryMs: 30_000 } }) + "\n", { mode: 0o600 });
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "id-hub", sessionId, holdEvery: 3 });
    await hub.startHub();
    // The hub's own state dir remembers its room on its own port, which is how the CLI finds
    // the local hub (a `serve`/`up` hub writes this; a test hub must too).
    fs.writeFileSync(path.join(hubDir, "link.json"), JSON.stringify({
      currentRoomId: hub.roomId,
      rooms: [{ roomId: hub.roomId, label: "lab", hubPrincipalId: hub.identity.principalId, hubFingerprint: hub.identity.fingerprint, endpoint: `127.0.0.1:${hub.port}`, lastJoinedAt: Date.now() }],
    }) + "\n", { mode: 0o600 });
    const oneIdentity = getOrCreateDeviceIdentity(oneDir);
    const twoIdentity = getOrCreateDeviceIdentity(twoDir);
    // Two stored devices under the SAME name: the collision the suffix exists for. Both records
    // are paired on the hub, and the hub is paired on each client.
    for (const [id, dir] of [[oneIdentity, oneDir], [twoIdentity, twoDir]]) {
      savePairedDevice({
        principalId: id.principalId, fingerprint: id.fingerprint, certPem: id.certPem,
        deviceName: "dup", permissions: DEFAULT_PERMISSIONS, pairedAt: Date.now(),
      }, hubDir);
      savePairedDevice({
        principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem,
        deviceName: "id-hub", permissions: DEFAULT_PERMISSIONS, pairedAt: Date.now(),
      }, dir);
      fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({
        currentRoomId: hub.roomId,
        rooms: [{ roomId: hub.roomId, label: "lab", hubPrincipalId: hub.identity.principalId, hubFingerprint: hub.identity.fingerprint, endpoint: `127.0.0.1:${hub.port}`, lastJoinedAt: Date.now() }],
      }) + "\n", { mode: 0o600 });
    }
    one = new LinkNode({ port: 0, customOmpDir: oneDir, terminalName: "dup" });
    two = new LinkNode({ port: 0, customOmpDir: twoDir, terminalName: "dup" });
    one.onMessage = (m) => inbox.push({ to: "one", text: m.text });
    two.onMessage = (m) => inbox.push({ to: "two", text: m.text });
    assert.strictEqual((await one.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");
    assert.strictEqual((await two.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint)).state, "authenticated");
    assert.ok(await pollUntil(() => {
      const list = hub.getConnectedTerminalsList();
      return list.some((t) => t.principalId === one.identity.principalId)
        && list.some((t) => t.principalId === two.identity.principalId);
    }), `roster ${JSON.stringify(hub.getConnectedTerminalsList())}`);
  });

  after(async () => {
    for (const n of [one, two, hub]) { try { await n?.stop(); } catch {} }
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  const visibleName = (node) => {
    const stub = node.identity.fingerprint.replace(/:/g, "").slice(0, 6);
    return hub.getConnectedTerminalsList().find((t) => t.name.endsWith(`@${stub}`))?.name;
  };

  test("a colliding seat is shown with its own suffix, and its identity stays its principal", () => {
    const names = hub.getConnectedTerminalsList().map((t) => t.name);
    // Both stored devices share the name, so both are shown suffixed with their own fingerprint.
    for (const node of [one, two]) {
      const shown = visibleName(node);
      assert.ok(shown && /^dup@[0-9a-fA-F]{6}$/.test(shown), `expected a suffixed name for one principal, got ${names}`);
      const row = hub.getConnectedTerminalsList().find((t) => t.name === shown);
      assert.strictEqual(row.principalId, node.identity.principalId, "the suffix is that principal's, not a new identity");
    }
    assert.notStrictEqual(visibleName(one), visibleName(two), "two principals never share a routing name");
  });

  test("rename from the terminal by the visible name; counters, held message and history stay", async () => {
    const suffixed = visibleName(two);
    const otherName = visibleName(one);
    assert.ok(suffixed, "the CLI is given exactly the name people see");
    const seatKey = hub.getThreadCounters()[0]?.seats.find((s) => s.startsWith(two.identity.principalId));
    assert.ok(!seatKey, "no thread has been opened yet");

    // Build counters and a held message on the pair, so there is history to preserve.
    for (const text of ["r1", "r2"]) assert.strictEqual((await two.sendMessageDetailed(otherName, text)).delivered, true);
    const third = await two.sendMessageDetailed(otherName, "r3-held");
    assert.strictEqual(third.delivered, false, JSON.stringify(third));
    const before = hub.getThreadCounters().find((t) => t.seats.some((s) => s.startsWith(two.identity.principalId)));
    assert.ok(before, "the pair has counters");
    assert.deepStrictEqual([before.count, before.sinceOwner, before.held], [3, 3, 1]);
    const heldId = hub.getHeldMessages()[0].id;
    const journalFile = path.join(hubDir, "journal", `${sessionId}.jsonl`);
    const linesBefore = journalLines(journalFile);
    assert.ok(linesBefore >= 3, "the journal has the pair's history");

    // From the terminal, as the owner, naming the seat exactly as it is shown.
    const renamed = await cli(hubDir, ["devices", "rename", suffixed, "dup-two"]);
    assert.strictEqual(renamed.code, 0, renamed.stdout + renamed.stderr);
    assert.match(renamed.stdout, /dup-two/);

    // Read back from the hub: the roster, the store and the audit all agree.
    const names = hub.getConnectedTerminalsList().map((t) => t.name);
    assert.ok(names.includes("dup-two"), `roster: ${names}`);
    assert.ok(!names.some((n) => n.startsWith(suffixed)), "the suffixed name is gone");
    assert.ok(names.includes(otherName), "the other device keeps its own name");
    const stored = JSON.parse(fs.readFileSync(path.join(hubDir, "paired-devices.json"), "utf8"));
    const record = stored.devices.find((d) => d.principalId === two.identity.principalId);
    assert.strictEqual(record.deviceName, "dup-two");
    assert.ok(readAuditLogs(100_000).some((r) => r.type === "device_renamed" && r.to === "dup-two" && r.principalId === two.identity.principalId));

    // Nothing the seat owns moved: same seat key, same counters, same held message, same history.
    const after = hub.getThreadCounters().find((t) => t.seats.some((s) => s.startsWith(two.identity.principalId)));
    assert.deepStrictEqual([after.count, after.sinceOwner, after.held], [before.count, before.sinceOwner, before.held]);
    assert.deepStrictEqual(after.seats, before.seats, "the ThreadCounters are keyed by seat, not by name");
    assert.deepStrictEqual(after.pair.includes("dup-two"), true);
    assert.strictEqual(hub.getHeldMessages()[0].id, heldId, "the held message is still the same message");
    assert.strictEqual(journalLines(journalFile), linesBefore, "and the journal was not rewritten");
    // It still releases to the same seat, under its new name.
    assert.strictEqual(hub.approveMessage(heldId, "test"), true);
    assert.ok(await pollUntil(() => inbox.some((m) => m.text === "r3-held" && m.to === "one")), "the released message arrives at the seat it was held for");
    assert.strictEqual(inbox.filter((m) => m.text === "r3-held").length, 1, "once, and only there");
  });

  test("control: an unknown or mismatched name is refused, and nothing is renamed by a guess", async () => {
    const unknown = await cli(hubDir, ["devices", "rename", "nobody", "x"]);
    assert.notStrictEqual(unknown.code, 0);
    const stubOne = one.identity.fingerprint.replace(/:/g, "").slice(0, 6);
    const stubTwo = two.identity.fingerprint.replace(/:/g, "").slice(0, 6);
    const wrong = await cli(hubDir, ["devices", "rename", `${stubOne}@${stubTwo}`, "x"]);
    assert.notStrictEqual(wrong.code, 0, "the text before @ must be that device's own name");
    assert.ok(hub.getConnectedTerminalsList().some((t) => t.name === "dup-two"), "nothing was renamed by a guess");
  });
});
