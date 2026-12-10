import { test, describe, after } from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FIXTURE_DIR, REPO_ROOT } from "../helpers/child.mjs";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { clearTimingsCache } from "../../src/config.js";

// Fleet, 3.5.0: three omp/Pi members joined to a hub on another machine printed "Lost contact
// with the link hub (silent for 45s). Disconnected." when the hub went quiet, and never rejoined:
// each needed its session restarted. `attemptLocalSuccession` returned early for a remote hub and
// nothing else retried. Every test here uses real TLS nodes in real processes: the hub runs in its
// own state dir (its own device), so it can be frozen, killed and restarted; the member is the
// extension (`index.ts`) driven through its own `/link` command and `link_status` tool, reaching the
// hub as `localhost`, never `127.0.0.1`, so the local-succession path cannot be what rescues it.

const TIMINGS = { heartbeatIntervalMs: 1_000, heartbeatMissesBeforeDrop: 2, clientHubSilenceTimeoutMs: 3_500, handshakeTimeoutMs: 2_000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const live = new Set();
const roots = [];

after(() => {
  for (const p of [...live]) p.kill();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

async function pollUntil(predicate, timeoutMs, stepMs = 50) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const v = predicate();
    if (v) return v;
    await sleep(stepMs);
  }
  return null;
}

function start(name, env) {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(FIXTURE_DIR, name)], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const proc = {
    child, stdout: "", stderr: "", exited: false, stopped: false,
    lines: () => proc.stdout.split("\n").map((l) => l.trim()).filter(Boolean),
    has: (prefix) => proc.lines().find((l) => l.startsWith(prefix)) ?? null,
    signal: (sig) => { try { child.kill(sig); } catch {} },
    freeze: () => { proc.stopped = true; proc.signal("SIGSTOP"); },
    thaw: () => { proc.stopped = false; proc.signal("SIGCONT"); },
    kill: () => { if (proc.stopped) proc.thaw(); proc.signal("SIGKILL"); },
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { proc.stdout += c; });
  child.stderr.on("data", (c) => { proc.stderr += c; });
  child.on("exit", () => { proc.exited = true; live.delete(proc); });
  live.add(proc);
  return proc;
}

async function waitFor(proc, prefix, timeoutMs, why) {
  const found = await pollUntil(() => proc.has(prefix) || (proc.exited ? "exited" : null), timeoutMs);
  assert.ok(found && found !== "exited",
    `${why}: never printed ${prefix} within ${timeoutMs}ms (exited=${proc.exited})\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`);
  return found;
}

/** A hub on "another machine" and one extension member that remembers its room. */
async function setup(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  const dirs = { root, hub: path.join(root, "hub"), member: path.join(root, "member"), other: path.join(root, "other") };
  for (const d of [dirs.hub, dirs.member, dirs.other]) fs.mkdirSync(d, { recursive: true });
  for (const d of [dirs.hub, dirs.other]) {
    fs.writeFileSync(path.join(d, "link.json"), JSON.stringify({ timings: TIMINGS }), { mode: 0o600 });
  }
  const memberId = getOrCreateDeviceIdentity(dirs.member);
  for (const d of [dirs.hub, dirs.other]) {
    savePairedDevice({
      principalId: memberId.principalId, fingerprint: memberId.fingerprint, certPem: memberId.certPem,
      deviceName: "remote-member", permissions: FULL_PERMISSIONS, pairedAt: Date.now(),
    }, d);
  }
  clearTimingsCache();

  const revokeFile = path.join(root, "revoke");
  const hub = start("liveness-hub.mjs", { OMP_LINK_TEST_DIR: dirs.hub, OMP_LINK_HOLD_MS: "120000", OMP_LINK_REVOKE_FILE: revokeFile });
  await waitFor(hub, "READY", 20_000, "hub");
  const port = Number(hub.has("PORT:").slice(5));
  const fp = hub.has("FP:").slice(3);
  const hubPrincipal = getOrCreateDeviceIdentity(dirs.hub).principalId;

  const roomId = crypto.randomUUID();
  fs.writeFileSync(path.join(dirs.member, "link.json"), JSON.stringify({
    timings: TIMINGS,
    currentRoomId: roomId,
    rooms: [{ roomId, label: "fleet", hubPrincipalId: hubPrincipal, hubFingerprint: fp, endpoint: `localhost:${port}`, lastJoinedAt: Date.now() }],
  }), { mode: 0o600 });

  const files = { release: path.join(root, "release"), off: path.join(root, "off"), revoke: revokeFile };
  const member = start("reconnect-extension-member.mjs", {
    OMP_DIR: dirs.member,
    OMP_LINK_HOLD_MS: "90000",
    OMP_LINK_RELEASE_FILE: files.release,
    OMP_LINK_OFF_FILE: files.off,
  });
  const instance = (await waitFor(member, "JOINED:", 20_000, "member")).slice("JOINED:".length);
  return { dirs, hub, port, fp, member, files, instance, memberPrincipal: memberId.principalId };
}

/** Back on the hub as the same agent instance, and a request through the hub comes back. */
async function assertRejoined(member, instance, why) {
  const back = await waitFor(member, "BACK:", 45_000, why);
  const [, role, , id] = back.split(":");
  assert.strictEqual(role, "client");
  assert.strictEqual(id, instance, "the member must come back as the same agent instance");
  const rpc = await waitFor(member, "RPC:", 15_000, `${why}, round trip`);
  assert.strictEqual(rpc, "RPC:ok", `no round trip through the rejoined hub:\n${member.stdout}`);
}

const restartHub = (dir, port) => start("liveness-hub.mjs", { OMP_LINK_TEST_DIR: dir, OMP_LINK_HOLD_MS: "120000", OMP_LINK_PORT: String(port) });

describe("REGRESSION: an omp/Pi member rejoins a hub on another machine on its own", () => {
  test("a hub that went quiet: the member says it is reconnecting, counts attempts, and rejoins when the hub answers", async () => {
    const { hub, member, files, instance } = await setup("agentlinx-reconnect-quiet-");
    hub.freeze();
    await waitFor(member, "LOST", 10_000, "member after the hub froze");
    await waitFor(member, "RECONNECTING:", 10_000, "member while the hub is frozen");
    // Hold the hub silent long enough for more than one attempt to fail.
    await pollUntil(() => member.lines().some((l) => /^RECONNECTING:[2-9]/.test(l)), 30_000);
    assert.ok(member.lines().some((l) => /^RECONNECTING:[2-9]/.test(l)), `attempts must be counted:\n${member.stdout}`);
    hub.thaw();
    await assertRejoined(member, instance, "member after the hub came back");
    fs.writeFileSync(files.release, "");
    assert.match(await waitFor(member, "FINAL:", 5_000, "member"), /^FINAL:connected$/);
    hub.kill();
  });

  test("a hub that restarted on the same port under the same identity: the member rejoins", async () => {
    const { dirs, hub, port, member, files, instance } = await setup("agentlinx-reconnect-restart-");
    hub.kill();
    await waitFor(member, "LOST", 10_000, "member after the hub died");
    await sleep(2_500);
    const again = restartHub(dirs.hub, port);
    await waitFor(again, "READY", 20_000, "restarted hub");
    await assertRejoined(member, instance, "member after the hub restarted");
    fs.writeFileSync(files.release, "");
    assert.match(await waitFor(member, "FINAL:", 5_000, "member"), /^FINAL:connected$/);
    again.kill();
  });

  test("control: a different machine answering at the hub's address is refused, never joined", async () => {
    const { dirs, hub, port, member, files } = await setup("agentlinx-reconnect-impostor-");
    hub.kill();
    await waitFor(member, "LOST", 10_000, "member after the hub died");
    // Same port, different state dir: a different device certificate, so the recorded pin must refuse it.
    const impostor = restartHub(dirs.other, port);
    await waitFor(impostor, "READY", 20_000, "impostor hub");
    await sleep(8_000);
    assert.strictEqual(member.has("BACK:"), null, `the member joined a hub whose key it never pinned:\n${member.stdout}`);
    // The refusal must come from the pin, not from a loop that never tried: an attempt reached the
    // impostor and the member is now blocked, which is never retried.
    assert.ok(member.has("RECONNECTING:"), `the member never tried to reconnect:\n${member.stdout}`);
    fs.writeFileSync(files.release, "");
    assert.match(await waitFor(member, "FINAL:", 5_000, "member"), /^FINAL:blocked$/, member.stdout);
    impostor.kill();
  });

  test("control: /link off during reconnecting stops the retries, and a returning hub is not rejoined", async () => {
    const { dirs, hub, port, member, files } = await setup("agentlinx-reconnect-off-");
    hub.kill();
    await waitFor(member, "RECONNECTING:", 10_000, "member after the hub died");
    fs.writeFileSync(files.off, "");
    await waitFor(member, "OFF", 5_000, "member after /link off");
    const again = restartHub(dirs.hub, port);
    await waitFor(again, "READY", 20_000, "restarted hub");
    await sleep(6_000);
    assert.strictEqual(member.has("BACK:"), null, `the member rejoined after /link off:\n${member.stdout}`);
    fs.writeFileSync(files.release, "");
    assert.match(await waitFor(member, "FINAL:", 5_000, "member"), /^FINAL:off$/);
    again.kill();
  });

  test("control: the owner revoked this device: no reconnect, no pairing request, link off", async () => {
    const { hub, member, files, memberPrincipal } = await setup("agentlinx-reconnect-revoked-");
    fs.writeFileSync(files.revoke, memberPrincipal);
    await waitFor(hub, "REVOKED:true", 5_000, "hub revoking the member");
    await waitFor(member, "LOST", 10_000, "member after revocation");
    await sleep(6_000);
    assert.strictEqual(member.has("RECONNECTING:"), null, `the member retried a host that revoked it:\n${member.stdout}`);
    assert.strictEqual(hub.has("PAIR_REQUEST"), null, "the member knocked on a host that revoked it");
    assert.match(member.stdout, /ended this device's access/);
    fs.writeFileSync(files.release, "");
    assert.match(await waitFor(member, "FINAL:", 5_000, "member"), /^FINAL:off$/);
    hub.kill();
  });

  test("control: a host that forgot this device gets one pairing request at most, then the member stands down", async () => {
    const { dirs, hub, port, member, files } = await setup("agentlinx-reconnect-forgotten-");
    hub.kill();
    await waitFor(member, "LOST", 10_000, "member after the hub died");
    // Same identity, paired store reset.
    fs.rmSync(path.join(dirs.hub, "paired-devices.json"), { force: true });
    const again = restartHub(dirs.hub, port);
    await waitFor(again, "READY", 20_000, "restarted hub");
    await sleep(12_000);
    const knocks = again.lines().filter((l) => l === "PAIR_REQUEST").length;
    assert.ok(knocks <= 1, `the member knocked ${knocks} times unattended:\n${again.stdout}`);
    assert.strictEqual(member.has("BACK:"), null);
    assert.match(member.stdout, /no longer recognises this device/);
    fs.writeFileSync(files.release, "");
    assert.match(await waitFor(member, "FINAL:", 5_000, "member"), /^FINAL:off$/);
    again.kill();
  });
});
