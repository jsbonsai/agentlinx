import { test, describe, after } from "node:test";
import assert from "node:assert";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { REPO_ROOT } from "../helpers/child.mjs";
import { McpChild, pollUntil as pollAsync } from "../helpers/mcp-child.mjs";
import { FULL_PERMISSIONS, NO_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice, inviteDefaultPermissions } from "../../src/identity.js";
import { LinkNode } from "../../src/link-node.js";
import { isActionPermitted } from "../../src/authorization.js";
import { loadRooms, discoverPairedRooms, passThroughTimeoutMs } from "../../src/multi/server.js";
import { AskBroker } from "../../src/ask.js";
import { Reconnector, backoffMs } from "../../src/reconnect.js";
import { PresenceStore } from "../../src/presence.js";
import { loadConfigOptions } from "../../src/options.js";
import { packageVersion } from "../../src/version.js";

// WO-005 Part A: seven gaps found dogfooding 3.5.4 on a real fleet. One group per gap.

const BIN = path.join(REPO_ROOT, "bin", "omp-link.mjs");
const MCP = path.join(REPO_ROOT, "bin", "agentlinx-mcp.mjs");
const roots = [];
const live = new Set();
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); roots.push(d); return d; };
after(() => { for (const p of live) try { p.kill("SIGKILL"); } catch {} for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, label) { assert.ok(await pollAsync(async () => !!(await fn()), ms, 100), `timed out after ${ms}ms: ${label}`); }
function run(args, env, input) {
  try { return { code: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 }) }; }
  catch (e) { return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") }; }
}
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

describe("WO-005 gap 1: connect --apply wires the rooms the device is paired in", () => {
  test("no rooms file: the paired room is registered, not an empty 'lab'", () => {
    const home = mk("wo5-home-");
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    const room = path.join(home, ".agentlinx", "rooms", "team-room");
    fs.mkdirSync(room, { recursive: true });
    fs.writeFileSync(path.join(room, "paired-devices.json"), "{}");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), PATH: path.dirname(process.execPath) + ":/usr/bin:/bin", AGENTLINX_DIR: "", OMP_DIR: "" };
    delete env.AGENTLINX_DIR; delete env.OMP_DIR;
    const r = run(["connect", "--apply", "--harness", "opencode", "--json"], env);
    assert.strictEqual(r.code, 0, r.stdout + (r.stderr ?? ""));
    const rooms = JSON.parse(r.stdout).rooms;
    assert.deepStrictEqual(rooms.rooms, ["team-room"]);
    const file = JSON.parse(fs.readFileSync(path.join(home, ".config", "agentlinx", "rooms.json"), "utf8"));
    assert.deepStrictEqual(file.rooms.map((x) => [x.name, x.dir]), [["team-room", room]]);
  });
  test("control: with pairedRoomsFallback off nothing is written; an existing rooms file is never overwritten", () => {
    const home = mk("wo5-home2-");
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    fs.mkdirSync(path.join(home, ".agentlinx", "rooms", "x"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agentlinx", "rooms", "x", "paired-devices.json"), "{}");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), PATH: path.dirname(process.execPath) + ":/usr/bin:/bin", AGENTLINX_PAIRED_ROOMS_FALLBACK: "0" };
    delete env.AGENTLINX_DIR; delete env.OMP_DIR;
    const r = run(["connect", "--apply", "--harness", "opencode", "--json"], env);
    assert.strictEqual(r.code, 0);
    assert.ok(!fs.existsSync(path.join(home, ".config", "agentlinx", "rooms.json")));
    fs.mkdirSync(path.join(home, ".config", "agentlinx"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "agentlinx", "rooms.json"), JSON.stringify({ rooms: [{ name: "mine", dir: "/tmp/mine" }] }));
    delete env.AGENTLINX_PAIRED_ROOMS_FALLBACK;
    run(["connect", "--apply", "--harness", "opencode", "--json"], env);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, ".config", "agentlinx", "rooms.json"), "utf8")).rooms.map((x) => x.name), ["mine"]);
  });
});

describe("WO-005 gap 2: agentlinx-mcp --rooms without a rooms file, and a room listed twice", () => {
  test("no rooms file: serves the paired rooms (stderr names them) and answers initialize", async () => {
    const home = mk("wo5-mcp-");
    const room = path.join(home, ".agentlinx", "rooms", "team-room");
    fs.mkdirSync(room, { recursive: true });
    fs.writeFileSync(path.join(room, "paired-devices.json"), "{}");
    const c = new McpChild(null, ["--rooms", "--name", "wo5"], { bin: MCP, cwd: home, env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, ".state") } });
    try {
      const init = await c.handshake();
      assert.ok(init.result, JSON.stringify(init));
      const list = await c.request("tools/call", { name: "link_rooms", arguments: {} });
      assert.match(JSON.stringify(list.result), /team-room/);
      assert.doesNotMatch(JSON.stringify(list.result), /"lab"|\blab\b/);
      assert.match(c.stderrRaw, /serving the rooms this device is paired in: team-room/);
      assert.doesNotMatch(c.stderrRaw, /ENOENT/);
    } finally { await c.close(); }
  });
  test("the same room from a file and --room is one room; a different dir under one name is still refused", () => {
    const d = mk("wo5-dup-");
    const f = path.join(d, "rooms.json");
    fs.writeFileSync(f, JSON.stringify({ rooms: [{ name: "fleet", dir: d }] }));
    assert.deepStrictEqual(loadRooms(f, [`fleet=${d}`], "t").rooms.map((r) => r.name), ["fleet"]);
    assert.throws(() => loadRooms(f, [`fleet=${path.join(d, "other")}`], "t"), /listed twice with different directories/);
    fs.writeFileSync(f, JSON.stringify({ rooms: [{ name: "fleet", dir: d }, { name: "fleet", dir: d }] }));
    assert.throws(() => loadRooms(f, [], "t"), /room "fleet" is listed twice$/, "a duplicate inside the file is still a mistake");
  });
  test("discoverPairedRooms reads only rooms that hold a store", () => {
    const home = mk("wo5-disc-");
    fs.mkdirSync(path.join(home, ".agentlinx", "rooms", "empty"), { recursive: true });
    fs.mkdirSync(path.join(home, ".agentlinx", "rooms", "real"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agentlinx", "rooms", "real", "paired-devices.json"), "{}");
    assert.deepStrictEqual(discoverPairedRooms(home).map((r) => r.name), ["real"]);
  });
});

describe("WO-005 gap 3: what a new device may do is an option, and the denial names the fix", () => {
  test("default is message only; the option adds observe; the denial says how to fix it", () => {
    const keep = process.env.AGENTLINX_INVITE_DEFAULT_GRANTS;
    try {
      delete process.env.AGENTLINX_INVITE_DEFAULT_GRANTS;
      assert.deepStrictEqual(inviteDefaultPermissions(), {});
      process.env.AGENTLINX_INVITE_DEFAULT_GRANTS = "observe, exec, readContent";
      assert.deepStrictEqual(inviteDefaultPermissions(), { observe: true, readContent: true }, "exec is never grantable this way");
    } finally { if (keep === undefined) delete process.env.AGENTLINX_INVITE_DEFAULT_GRANTS; else process.env.AGENTLINX_INVITE_DEFAULT_GRANTS = keep; }
    const denied = isActionPermitted({ ...NO_PERMISSIONS, message: true }, { type: "rpc_request", version: 5, id: "1", from: "a", to: "b", action: "presence_list", params: {}, ts: 1 });
    assert.strictEqual(denied.permitted, false);
    assert.match(denied.reason, /agentlinx devices allow <this device's name> observe/);
  });
});

describe("WO-005 gap 4: name collisions are surfaced", () => {
  test("overlapping device names show in the hub's collisions and in `doctor`", async () => {
    const hubDir = mk("wo5-col-hub-");
    for (const name of ["infra", "infra.mgr"]) {
      const d = mk("wo5-col-d-");
      const id = getOrCreateDeviceIdentity(d);
      savePairedDevice({ principalId: id.principalId, fingerprint: id.fingerprint, certPem: id.certPem, deviceName: name, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, hubDir);
    }
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "col-hub" });
    await hub.startHub();
    try {
      const c = hub.getNameCollisions();
      assert.deepStrictEqual(c.map((x) => [x.kind, x.name, x.with]), [["overlap", "infra", "infra.mgr"]]);
      assert.match(c[0].detail, /agentlinx devices rename/);
    } finally { await hub.stop(); }
    const r = run(["doctor", "--json"], { OMP_DIR: hubDir });
    const f = JSON.parse(r.stdout).findings.filter((x) => x.id === "name-collision");
    assert.strictEqual(f.length, 1, r.stdout);
    assert.match(f[0].fix, /devices rename/);
  });
  test("control: distinct names report nothing", async () => {
    const hubDir = mk("wo5-col2-hub-");
    for (const name of ["alpha", "beta"]) {
      const d = mk("wo5-col2-d-");
      const id = getOrCreateDeviceIdentity(d);
      savePairedDevice({ principalId: id.principalId, fingerprint: id.fingerprint, certPem: id.certPem, deviceName: name, permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, hubDir);
    }
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "col2-hub" });
    await hub.startHub();
    try { assert.deepStrictEqual(hub.getNameCollisions(), []); } finally { await hub.stop(); }
  });
});

describe("WO-005 gap 5: a seat rejoins by itself after a hub restart", () => {
  test("policy: backoff grows, is capped, jitters, stops when the link returns or is halted", async () => {
    const fixed = () => 0.5;
    assert.deepStrictEqual([0, 1, 2, 3].map((n) => backoffMs(n, 30, fixed)), [1000, 2000, 4000, 8000]);
    assert.strictEqual(backoffMs(20, 30, fixed), 30_000);
    assert.ok(backoffMs(5, 30, () => 0) < backoffMs(5, 30, () => 1));
    const timers = [];
    let tries = 0;
    let halted = false;
    const r = new Reconnector({ maxSec: () => 5, halted: () => halted, attempt: async () => { tries++; return tries === 3; }, setTimer: (fn, ms) => { timers.push(ms); queueMicrotask(fn); return {}; }, random: () => 0.5 });
    r.start();
    await sleep(30);
    assert.strictEqual(tries, 3);
    assert.deepStrictEqual(timers, [1000, 2000, 4000]);
    assert.strictEqual(r.active, false, "stops once the link is back");
    tries = 0; halted = true; timers.length = 0;
    r.start(); await sleep(30);
    assert.strictEqual(tries, 0, "a halted reconnector never tries (a pinned-identity change is a security stop)");
  });

  test("real nodes: an MCP seat is back in the roster after the hub restarts, with no tool call", async () => {
    const hubDir = mk("wo5-rc-hub-");
    const seatDir = mk("wo5-rc-seat-");
    const sid = getOrCreateDeviceIdentity(seatDir);
    savePairedDevice({ principalId: sid.principalId, fingerprint: sid.fingerprint, certPem: sid.certPem, deviceName: "rc-seat", permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, hubDir);
    const port = await freePort();
    const startHub = () => {
      const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", String(port), "--room", "rcroom", "--name", "rc-hub"], { env: { ...process.env, OMP_DIR: hubDir }, stdio: ["pipe", "pipe", "pipe"] });
      const p = { child, out: "" }; child.stdout.setEncoding("utf8"); child.stdout.on("data", (c) => { p.out += c; });
      child.stderr.on("data", () => {}); live.add(child); return p;
    };
    let hub = startHub();
    await until(() => hub.out.includes('"listening"'), 30_000, "hub listening");
    const info = JSON.parse(hub.out.split("\n").find((l) => l.includes('"listening"')));
    fs.writeFileSync(path.join(seatDir, "link.json"), JSON.stringify({
      currentRoomId: info.roomId,
      rooms: [{ roomId: info.roomId, label: "rcroom", hubPrincipalId: info.principalId, hubFingerprint: info.fingerprint, endpoint: `127.0.0.1:${port}`, lastJoinedAt: Date.now() }],
    }), { mode: 0o600 });
    const seat = new McpChild(seatDir, ["--name", "rc-seat"]);
    try {
      assert.ok((await seat.handshake()).result);
      await seat.request("tools/call", { name: "link_status", arguments: {} });
      const inRoster = () => { const r = run(["status", "--all", "--json"], { OMP_DIR: hubDir }); try { return JSON.parse(r.stdout).presence.some((x) => x.name === "rc-seat" && x.connected); } catch { return false; } };
      await until(inRoster, 30_000, "seat joined");
      hub.child.kill("SIGKILL");
      await until(() => !hub.child.exitCode === false || hub.child.killed, 5_000, "hub killed");
      await sleep(1500);
      hub = startHub();
      await until(() => hub.out.includes('"listening"'), 30_000, "hub relistening");
      // No tool call is made on the seat from here on.
      await until(inRoster, 60_000, "seat rejoined by itself");
    } finally { await seat.close(); }
  });
});

describe("WO-005 gap 6: a client that never published says why", () => {
  test("a hub row names the client version; one without says it predates presence", async () => {
    const store = new PresenceStore(60_000);
    const rows = store.list([
      { name: "new", principal: "p1", agentInstanceId: "i1", clientVersion: packageVersion() },
      { name: "old", principal: "p2", agentInstanceId: "i2" },
    ], Date.now());
    assert.deepStrictEqual(rows.map((r) => [r.name, r.client_version]), [["new", packageVersion()], ["old", null]]);
    assert.match(rows[0].note, new RegExp(`no presence yet \\(client ${packageVersion().replace(/\./g, "\\.")}\\)`));
    assert.match(rows[1].note, /no presence \(pre-3\.5\.5 client, or presence is off\)/);
  });
  test("real nodes: the hub learns the connected client's version from its hello", async () => {
    const hubDir = mk("wo5-ver-hub-");
    const cDir = mk("wo5-ver-c-");
    const id = getOrCreateDeviceIdentity(cDir);
    savePairedDevice({ principalId: id.principalId, fingerprint: id.fingerprint, certPem: id.certPem, deviceName: "ver-c", permissions: FULL_PERMISSIONS, pairedAt: Date.now() }, hubDir);
    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "ver-hub" });
    const info = await hub.startHub();
    const client = new LinkNode({ port: 0, customOmpDir: cDir, terminalName: "ver-c" });
    try {
      const o = await client.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
      assert.strictEqual(o.state, "authenticated");
      await until(() => hub.fetchPresence().then((rows) => rows.some((r) => r.name === "ver-c")), 10_000, "listed");
      const row = (await hub.fetchPresence()).find((r) => r.name === "ver-c");
      assert.strictEqual(row.client_version, packageVersion());
      assert.strictEqual(row.state, "unknown");
    } finally { await client.stop(); await hub.stop(); }
  });
});

describe("WO-005 gap 7: a late answer binds to its ask id, and the call outlasts the wait", () => {
  test("the multi-room call timeout covers the ask's own wait", () => {
    assert.strictEqual(passThroughTimeoutMs("link_send", {}), 30_000);
    assert.strictEqual(passThroughTimeoutMs("link_ask", { timeoutSec: 30 }), 45_000);
    assert.strictEqual(passThroughTimeoutMs("link_ask", {}), 135_000);
    assert.strictEqual(passThroughTimeoutMs("link_ask", { timeoutSec: 99999 }), 615_000);
  });
  test("a reply after the timeout is tagged with the ask id; a wrong sender or choice is not bound", async () => {
    loadConfigOptions(mk("wo5-ask-"));
    const b = new AskBroker();
    const out = await b.ask("peer", "p1", "Ship it?", ["yes", "no"], 0.05, async () => ({ delivered: true }));
    assert.deepStrictEqual([out.answered, out.reason], [false, "timeout"]);
    assert.strictEqual(b.inbound("other", "p1", `REPLY ${out.id}: yes`), "other", "a different sender");
    assert.strictEqual(b.inbound("peer", "p1", `REPLY ${out.id}: maybe`), "other", "not in the list");
    assert.strictEqual(b.inbound("peer", "p1", `REPLY ${out.id}: YES`), "late");
    assert.match(b.lastLate, new RegExp(`late answer to your ask ${out.id} "Ship it\\?".*peer answered: yes`));
    assert.strictEqual(b.inbound("peer", "p1", `REPLY ${out.id}: yes`), "other", "bound once");
  });
  test("control: askLateAnswerSec=0 keeps today's behavior (an ordinary message)", async () => {
    const keep = process.env.AGENTLINX_ASK_LATE_ANSWER_SEC;
    process.env.AGENTLINX_ASK_LATE_ANSWER_SEC = "0";
    try {
      const b = new AskBroker();
      const out = await b.ask("peer", "p1", "q", ["a"], 0.05, async () => ({ delivered: true }));
      assert.strictEqual(b.inbound("peer", "p1", `REPLY ${out.id}: a`), "other");
    } finally { if (keep === undefined) delete process.env.AGENTLINX_ASK_LATE_ANSWER_SEC; else process.env.AGENTLINX_ASK_LATE_ANSWER_SEC = keep; }
  });
});
