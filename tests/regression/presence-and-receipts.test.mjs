import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FIXTURE_DIR, REPO_ROOT } from "../helpers/child.mjs";
import { McpChild, pollUntil as pollAsync } from "../helpers/mcp-child.mjs";
import { FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { LinkNode } from "../../src/link-node.js";
import { clearTimingsCache } from "../../src/config.js";

// WO-001: what an agent says about itself (presence) and how a message fared (receipts), read
// from the hub with no agent woken. Real TLS nodes in real processes throughout:
//   hub          `omp-link serve`, the thing `agentlinx status` and `receipts` ask
//   pi seats     the shipped extension (index.ts) driven through its own event API
//   Claude seat  the real MCP server, fed by the real `presence hook` command
//   quiet seat   an extension seat with presence off: it joins and never publishes
//
// This file used to unpack the 3.5.0 MCP server from git commit 2c3693e. That object is not in
// the public history (the lineage was squashed before publication) and CI cannot build it, so
// the test no longer depends on an artifact the pipeline does not produce: a current seat with
// `presence: off` exercises the same hub path (no record -> `unknown`, never an error) and its
// send/receive is real.
//
// A pi host is a recording double (tests/fixtures/presence-extension-member.mjs): it stands in
// for pi's event dispatch, so no model runs. "Never woken" is therefore counted as the extension
// never calling `sendMessage({triggerTurn: true})`, not as a token count; a real-app run is the
// separate check that the host delivers these events (see docs/verification.md).

const BIN = path.join(REPO_ROOT, "bin", "omp-link.mjs");
const STALE_MS = 4_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const live = new Set();
const roots = [];

after(() => { for (const p of [...live]) p.kill(); for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

function spawnProc(command, args, env, cwd = REPO_ROOT) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const p = {
    child, stdout: "", stderr: "", exited: false,
    lines: () => p.stdout.split("\n").map((l) => l.trim()).filter(Boolean),
    find: (prefix) => p.lines().find((l) => l.startsWith(prefix)) ?? null,
    all: (prefix) => p.lines().filter((l) => l.startsWith(prefix)),
    send: (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`),
    kill: () => { try { child.kill("SIGKILL"); } catch {} },
  };
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { p.stdout += c; });
  child.stderr.on("data", (c) => { p.stderr += c; });
  child.on("exit", () => { p.exited = true; live.delete(p); });
  live.add(p);
  return p;
}

async function until(fn, ms, label) {
  const ok = await pollAsync(async () => !!(await fn()), ms, 100);
  assert.ok(ok, `timed out after ${ms}ms: ${label}`);
}

function cli(args, dir, extraEnv = {}, stdin) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      env: { ...process.env, OMP_DIR: dir, ...extraEnv }, input: stdin, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000,
    });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

describe("REGRESSION WO-001: presence and receipts, read from the hub", () => {
  let root, dirs, hub, info, members;
  const results = {};

  const hubDir = () => dirs.hub;
  // Polling goes through the owner's own sibling connection (what the CLI does, minus its /status
  // probe, which the hub rate limits to 30 a minute). The CLI is exercised on its own below.
  let owner;
  let presenceNow = [];
  let receiptsNow = new Map();
  const refresh = async (ids = []) => {
    const p = await owner.executeRemoteRpc(info.principalId, "snapshot_presence", {});
    presenceNow = p.result.presence;
    for (const id of ids) {
      const r = await owner.executeRemoteRpc(info.principalId, "snapshot_receipt", { id });
      receiptsNow.set(id, r.ok ? r.result : null);
    }
  };
  const row = (name) => presenceNow.find((r) => r.name === name) ?? null;
  const receipt = (id) => receiptsNow.get(id) ?? null;
  const untilFresh = async (fn, ms, label, ids = []) => {
    await until(async () => { await refresh(ids); return fn(); }, ms, label);
  };

  async function seat(name, env = {}) {
    const dir = dirs[name];
    const proc = spawnProc(process.execPath, ["--import", "tsx", path.join(FIXTURE_DIR, "presence-extension-member.mjs")], {
      OMP_DIR: dir, FIXTURE_NAME: name, ...env,
    });
    await until(() => proc.find("JOINED:") || proc.exited, 30_000, `${name} joined\n${proc.stdout}\n${proc.stderr}`);
    assert.ok(proc.find("JOINED:"), `${name} never joined:\n${proc.stdout}\n${proc.stderr}`);
    return proc;
  }

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-presence-"));
    roots.push(root);
    dirs = {};
    for (const n of ["hub", "alpha", "alpha2", "beta", "mini", "waker", "claude", "forger", "quiet"]) {
      dirs[n] = path.join(root, n);
      fs.mkdirSync(dirs[n], { recursive: true });
    }
    fs.writeFileSync(path.join(dirs.hub, "link.json"), JSON.stringify({ timings: { presenceStaleMs: STALE_MS } }), { mode: 0o600 });
    clearTimingsCache();
    const ids = {};
    for (const n of Object.keys(dirs)) if (n !== "hub") ids[n] = getOrCreateDeviceIdentity(dirs[n]);
    for (const [n, id] of Object.entries(ids)) {
      savePairedDevice({
        principalId: id.principalId, fingerprint: id.fingerprint, certPem: id.certPem,
        deviceName: n, permissions: FULL_PERMISSIONS, pairedAt: Date.now(),
      }, dirs.hub);
    }
    hub = spawnProc(process.execPath, [BIN, "serve", "--json", "--port", "0", "--room", "fleet", "--name", "fleet-hub"], { OMP_DIR: dirs.hub });
    await until(() => hub.lines().some((l) => l.includes('"listening"')), 30_000, `hub listening\n${hub.stdout}\n${hub.stderr}`);
    info = JSON.parse(hub.lines().find((l) => l.includes('"listening"')));
    for (const n of Object.keys(ids)) {
      fs.writeFileSync(path.join(dirs[n], "link.json"), JSON.stringify({
        currentRoomId: info.roomId,
        rooms: [{ roomId: info.roomId, label: "fleet", hubPrincipalId: info.principalId, hubFingerprint: info.fingerprint, endpoint: `127.0.0.1:${info.port}`, lastJoinedAt: Date.now() }],
      }), { mode: 0o600 });
    }
    members = {};
    members.alpha = await seat("alpha");
    members.beta = await seat("beta");
    members.mini = await seat("mini", { AGENTLINX_PRESENCE: "minimal" });
    members.waker = await seat("waker", { OMP_LINK_WAKE: "1", OMP_LINK_WAKE_BUDGET: "0" });
    // A seat that joins and never publishes: the same "no record" path an old client took.
    members.quiet = await seat("quiet", { AGENTLINX_PRESENCE: "off" });
    // The Claude Code seat: the real MCP server on this tree.
    members.claude = new McpChild(dirs.claude, ["--name", "claude"]);
    assert.ok((await members.claude.handshake()).result);
    await members.claude.request("tools/call", { name: "link_status", arguments: {} });
    owner = new LinkNode({ port: 0, customOmpDir: dirs.hub, terminalName: "owner-probe" });
    const own = await owner.connectToHub(`wss://127.0.0.1:${info.port}`, info.fingerprint);
    assert.strictEqual(own.state, "authenticated", "the owner's sibling connection");
    await untilFresh(() => presenceNow.length >= 6, 30_000, "all six members in the room");
    if (process.env.DEBUG_PRESENCE) console.error(`# roster ${JSON.stringify(presenceNow.map((r) => [r.name, r.state]))}`);
  });

  after(async () => {
    await owner?.stop?.();
    await members?.claude?.close?.();
    await members?.quiet?.kill?.();
    for (const m of Object.values(members ?? {})) m?.kill?.();
    hub?.kill();
  });

  test("1: a turn flips the seat working then idle within seconds, and a peer is never woken", async () => {
    members.alpha.send({ ev: "agent_start" });
    await untilFresh(() => row("alpha")?.state === "working", 8_000, "alpha working");
    const working = row("alpha");
    assert.strictEqual(working.model, "fixture-model-1");
    assert.strictEqual(working.context_used_pct, 12);
    assert.strictEqual(working.harness, "pi");
    const before = Date.now();
    members.alpha.send({ ev: "agent_end", payload: { messages: [{ role: "assistant", stopReason: "stop" }] } });
    await untilFresh(() => row("alpha")?.state === "idle" && row("alpha")?.last_turn_ended_at >= before, 12_000, "alpha idle with a new last_turn_ended_at");
    assert.strictEqual(row("alpha").stale, false);
    assert.strictEqual(members.beta.find("WOKE:"), null, "beta must never have been woken");
    assert.strictEqual(members.beta.find("INJECTED:"), null, "beta received nothing at all");
    // The CLI itself, once: the same record, as `agentlinx status alpha --json` prints it.
    const viaCli = cli(["status", "alpha", "--json"], hubDir());
    assert.strictEqual(viaCli.code, 0, viaCli.stdout);
    assert.strictEqual(JSON.parse(viaCli.stdout).presence[0].state, "idle");
    results.t1 = viaCli.stdout.replace(/\s+/g, " ");
  });

  test("2: Claude Code: UserPromptSubmit flips it to working, Stop to idle, through the real hook and the real MCP server", async () => {
    const hook = (event) => cli(["presence", "hook"], dirs.claude, { AGENTLINX_DIR: dirs.claude }, JSON.stringify({ hook_event_name: event, session_id: "s1", cwd: "/x" }));
    assert.strictEqual(hook("UserPromptSubmit").code, 0);
    await untilFresh(() => row("claude")?.state === "working", 12_000, "claude working");
    assert.strictEqual(row("claude").harness, "claude-code");
    const r = hook("Stop");
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.stdout, "", "a hook must print nothing");
    await untilFresh(() => row("claude")?.state === "idle", 12_000, "claude idle");
    // A hook that is given nonsense or an untracked event must neither fail nor change anything.
    assert.strictEqual(cli(["presence", "hook"], dirs.claude, { AGENTLINX_DIR: dirs.claude }, "not json").code, 0);
    assert.strictEqual(hook("PostToolUse").code, 0);
    await sleep(600);
    await refresh();
    assert.strictEqual(row("claude").state, "idle");
    results.t2 = JSON.stringify(row("claude"));
  });

  test("3: presence minimal sends the state and a time, and nothing else", async () => {
    members.mini.send({ ev: "agent_start" });
    await untilFresh(() => row("mini")?.state === "working", 8_000, "mini working");
    const r = row("mini");
    assert.deepStrictEqual(
      Object.keys(r).sort(),
      // client_version is not presence: the hub adds it from the connection's hello.
      ["agent_instance_id", "client_version", "connected", "level", "name", "principal", "stale", "state", "updated_at"],
    );
    assert.strictEqual(r.level, "minimal");
    // Control: the same event on a full seat does carry the model, so the absence above is the setting.
    assert.strictEqual(row("alpha").model, "fixture-model-1");
    results.t3 = JSON.stringify(r);
  });

  test("4: a send to a busy seat is delivered, then read at that seat's next turn start", async () => {
    members.beta.send({ ev: "agent_start" });
    members.beta.send({ idle: false });
    await untilFresh(() => row("beta")?.state === "working", 8_000, "beta working");
    members.alpha.send({ send: { to: "beta", message: "DONE x-1: nothing to do" } });
    await until(() => members.alpha.find("SENT:"), 8_000, "alpha send returned");
    const sent = JSON.parse(members.alpha.find("SENT:").slice(5));
    assert.strictEqual(sent.delivered, true);
    assert.strictEqual(sent.receipt, "delivered");
    assert.ok(typeof sent.id === "string" && sent.id.length > 8, "link_send returns the message id");
    await untilFresh(() => receipt(sent.id)?.status === "delivered", 5_000, "receipt delivered", [sent.id]);
    assert.deepStrictEqual(receipt(sent.id).events.map((e) => e.state), ["delivered"]);
    await until(() => members.beta.find(`INJECTED:${sent.id}`), 5_000, "beta injected the message");
    await refresh([sent.id]);
    assert.strictEqual(receipt(sent.id).status, "delivered", "injected is not read: the next turn start is");
    members.beta.send({ ev: "turn_start" });
    await untilFresh(() => receipt(sent.id)?.status === "read", 8_000, "receipt read", [sent.id]);
    assert.deepStrictEqual(receipt(sent.id).events.map((e) => e.state), ["delivered", "read"]);
    const viaCli = cli(["receipts", sent.id], hubDir());
    assert.strictEqual(viaCli.code, 0, viaCli.stdout);
    assert.match(viaCli.stdout, /: read\n[\s\S]*delivered[\s\S]*read/);
    results.t4 = viaCli.stdout;
    results.t4id = sent.id;
  });

  test("4b: control: nobody but the addressee can say a message was read, and a peer that left is a rejection", async () => {
    // A seat in the room that is not the addressee tries to mark beta's message read.
    const forger = new LinkNode({ port: 0, customOmpDir: dirs.forger, terminalName: "forger" });
    const outcome = await forger.connectToHub(`wss://127.0.0.1:${info.port}`, info.fingerprint);
    assert.strictEqual(outcome.state, "authenticated");
    const fresh = JSON.parse((await (async () => {
      members.alpha.send({ send: { to: "beta", message: "ASK x-2: still there?" } });
      await until(() => members.alpha.all("SENT:").length >= 2, 8_000, "second send");
      return members.alpha.all("SENT:")[1].slice(5);
    })()));
    assert.strictEqual(await forger.reportReceipt(fresh.id, "read"), false, "a stranger's read report is refused");
    await sleep(500);
    await refresh([fresh.id]);
    assert.ok(!receipt(fresh.id).events.some((e) => e.state === "read"), "the forged read must not be recorded");
    await forger.stop();
    // And the sender cannot see someone else's receipt through the seat tools: only the owner's CLI can list any.
    members.alpha.send({ send: { to: "ghost", message: "ASK x-3: anyone?" } });
    await until(() => members.alpha.all("SENT:").length >= 3, 8_000, "third send");
    const ghost = JSON.parse(members.alpha.all("SENT:")[2].slice(5));
    assert.strictEqual(ghost.error, "unknown_peer", "a name that is not in the room is refused before anything is sent");
    assert.notStrictEqual(ghost.delivered, true);
  });

  test("5: a seat over its wake budget shows held with the reason and what releases it, then read", async () => {
    members.alpha.send({ send: { to: "waker", message: "ASK w-1: status?" } });
    await until(() => members.alpha.all("SENT:").length >= 4, 8_000, "send to waker");
    const sent = JSON.parse(members.alpha.all("SENT:")[3].slice(5));
    assert.strictEqual(sent.delivered, true);
    await untilFresh(() => receipt(sent.id)?.events.some((e) => e.state === "held"), 8_000, "held receipt", [sent.id]);
    const held = receipt(sent.id).events.find((e) => e.state === "held");
    assert.strictEqual(held.reason, "wake-budget");
    assert.match(held.releases, /next turn|budget/);
    assert.strictEqual(members.waker.find("WOKE:"), null, "over budget: no turn was started");
    members.waker.send({ ev: "turn_start" });
    await untilFresh(() => receipt(sent.id)?.events.some((e) => e.state === "read"), 8_000, "read after the next turn", [sent.id]);
    results.t5 = JSON.stringify(receipt(sent.id));
  });

  test("6: a seat that is killed shows not connected at once and stale after the window", async () => {
    members.alpha.kill();
    await untilFresh(() => row("alpha")?.connected === false, 15_000, "alpha not connected");
    await untilFresh(() => row("alpha")?.stale === true, STALE_MS + 8_000, "alpha stale");
    assert.strictEqual(row("alpha").state, "idle", "the last thing it said is kept, marked stale");
    results.t6 = JSON.stringify(row("alpha"));
  });

  test("7: a seat that never publishes shows unknown, never an error, and still sends and receives", async () => {
    await refresh();
    const r = row("quiet");
    assert.ok(r, "the quiet seat is in the roster");
    assert.strictEqual(r.state, "unknown", "no presence record is not an error");
    assert.strictEqual(r.connected, true);
    assert.match(String(r.note), /no presence yet/);
    // The same path a 3.5.0 client took: state unknown, and the link still carries messages.
    members.quiet.send({ send: { to: "beta", message: "ASK quiet-1: hello from a quiet seat" } });
    await until(() => members.quiet.find("SENT:"), 8_000, "the quiet seat's send returned");
    const sent = JSON.parse(members.quiet.find("SENT:").slice(5));
    assert.strictEqual(sent.delivered, true, JSON.stringify(sent));
    await until(() => members.beta.all("INJECTED:").some((id) => id.includes(sent.id)), 8_000, "beta received the quiet seat's message");
    results.t7 = JSON.stringify(r);
  });

  test("8: asking for a name that is not in the room is an error, not an empty success", async () => {
    const r = cli(["status", "nobody", "--json"], hubDir());
    assert.strictEqual(r.code, 1);
    assert.deepStrictEqual(JSON.parse(r.stdout).presence, []);
    assert.strictEqual(cli(["receipts", "no-such-id"], hubDir()).code, 1);
  });

  test("9: a message that supersedes an unread one replaces it in the receiver's inbox", async () => {
    // The Claude seat (an MCP server) has not read anything yet: both messages wait in its inbox.
    const before = members.alpha.all("SENT:").length;
    const second = await seat("alpha2");
    second.send({ send: { to: "claude", message: "ASK s-1: draft one" } });
    await until(() => second.all("SENT:").length >= 1, 8_000, "first send");
    const first = JSON.parse(second.all("SENT:")[0].slice(5));
    second.send({ send: { to: "claude", message: "ASK s-1: final text", supersedes: first.id } });
    await until(() => second.all("SENT:").length >= 2, 8_000, "second send");
    await sleep(500);
    const res = await members.claude.request("tools/call", { name: "link_status", arguments: {} });
    const text = JSON.stringify(res.result);
    assert.ok(text.includes("final text"), "the replacement is delivered");
    assert.ok(!text.includes("draft one"), "the superseded draft is not shown");
    assert.ok(before >= 0);
    second.kill();
  });

  test("10: link_ask: a structured answer, a refused out-of-list choice, and a timeout that returns", async () => {
    const asker = await seat("alpha2");
    const toolOut = (p, n) => JSON.parse(p.all("TOOL:")[n].slice(5));
    // The ask blocks the asker's fixture until it is answered; the answerer is another process.
    asker.send({ tool: { name: "link_ask", params: { to: "beta", question: "Ship it?", choices: ["yes", "no"], timeoutSec: 30 } } });
    let q = null;
    await until(() => (q = members.beta.all("TEXT:").map((l) => JSON.parse(l.slice(5))).find((t) => /^ASK [0-9a-f-]+: Ship it\?/.test(t))), 10_000, "beta received the question");
    assert.match(q, /\[choices: yes \| no\]/);
    const id = /^ASK ([0-9a-f-]+):/.exec(q)[1];
    members.beta.send({ tool: { name: "link_reply", params: { id, choice: "maybe" } } });
    await until(() => members.beta.all("TOOL:").length >= 1, 8_000, "refusal returned");
    const refused = JSON.parse(members.beta.all("TOOL:")[0].slice(5));
    assert.strictEqual(refused.details.sent, false);
    assert.match(refused.text, /not one of the choices: yes, no/);
    assert.strictEqual(asker.all("TOOL:").length, 0, "the refused answer must not have reached the asker");
    members.beta.send({ tool: { name: "link_reply", params: { id, choice: "YES" } } });
    await until(() => asker.all("TOOL:").length >= 1, 10_000, "asker got the answer");
    assert.deepStrictEqual([toolOut(asker, 0).details.answered, toolOut(asker, 0).details.choice], [true, "yes"]);
    // Timeout: nobody answers; the call returns a clear result instead of hanging.
    const t0 = Date.now();
    asker.send({ tool: { name: "link_ask", params: { to: "mini", question: "Anyone?", choices: ["a"], timeoutSec: 5 } } });
    await until(() => asker.all("TOOL:").length >= 2, 12_000, "timeout result");
    const timedOut = toolOut(asker, 1);
    assert.deepStrictEqual([timedOut.details.answered, timedOut.details.reason], [false, "timeout"]);
    assert.match(timedOut.text, /No answer: no answer from "mini" within 5s/);
    assert.ok(Date.now() - t0 < 11_000);
    asker.kill();
  });

  test("results (printed for the report)", () => {
    console.log(`# RESULTS ${JSON.stringify(results, null, 1)}`);
  });
});
