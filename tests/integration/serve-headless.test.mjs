import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import https from "node:https";
import net from "node:net";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { getNetworkInfo } from "../../src/discovery.js";
import { DEFAULT_PERMISSIONS, FULL_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { revokeAllGrants } from "../../src/authorization.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";
import { parseInvocation } from "../../src/command-registry.mjs";
import { networkTestsEnabled } from "../helpers/network-opt-in.mjs";

// `omp-link serve`: the real binary as a child under bare `node`.
//
// Serve is a long-lived process whose behaviour is its exit codes, its json lines and its pid
// file, so everything here drives bin/omp-link.mjs as a child process (the shape mcp.test.mjs
// uses for the MCP binary). In-process LinkNodes provide the peers: a pre-paired device, a
// sibling terminal (same identity), and a stranger that must be shown a code it can never get
// into stdout.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const NETWORK_TESTS = networkTestsEnabled();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 100) {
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

function getStatus(port) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: "127.0.0.1", port, path: "/status", rejectUnauthorized: false, timeout: 5_000 },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("status probe timed out")); });
  });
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
    child.on("close", (code) => resolve({ code, stdout, stderr, child }));
  });
}

/**
 * `omp-link serve --json --port 0` as a child. `info` resolves once the `listening` line
 * arrives, so a caller can `await s.info` after checking a serve refused to listen.
 */
function spawnServe(ompDir, args = [], env = {}) {
  const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", "0", ...args], {
    env: { ...process.env, OMP_DIR: ompDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => { state.stdout += c; });
  child.stderr.on("data", (c) => { state.stderr += c; });

  const info = new Promise((resolve, reject) => {
    const deadline = Date.now() + 20_000;
    let done = false;
    const timer = setInterval(() => {
      if (done) return;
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
    // A refused serve (exit 4/3) never reports listening; stop polling so the interval does
    // not outlive the child and the promise does not reject after the test ended.
    child.on("close", () => {
      if (done) return;
      done = true;
      clearInterval(timer);
    });
  });
  // Refused launchers are asserted by exit code and stderr, never awaited through `info`.
  info.catch(() => {});

  return {
    child,
    info,
    stdout: () => state.stdout,
    stderr: () => state.stderr,
    stdoutLines: () => state.stdout.split("\n").filter(Boolean),
  };
}

function eventLines(serve) {
  const out = [];
  for (const line of serve.stdoutLines()) {
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

function closeCode(child) {
  return new Promise((resolve) => child.on("close", (code, signal) => resolve(signal ? 128 + signal : (code ?? 0))));
}

describe("serve: a headless hub run from a shell", () => {
  let root;
  let serveDir;
  let clientDir;
  let clientIdentity;
  let children = [];
  let serving = null;
  let servingInfo = null;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-headless-"));
    serveDir = path.join(root, "serve");
    fs.mkdirSync(serveDir, { recursive: true });
    clientDir = path.join(root, "client");
    fs.mkdirSync(clientDir, { recursive: true });
    clientIdentity = getOrCreateDeviceIdentity(clientDir);
    savePairedDevice(deviceRecord(clientIdentity, "joiner-plant-7f3a", FULL_PERMISSIONS), serveDir);
    setCustomAuditLogPath(path.join(root, "audit.log"));
    revokeAllGrants("serve-headless setup");
  });

  after(async () => {
    for (const child of children) {
      try { child.kill("SIGKILL"); } catch {}
    }
    revokeAllGrants("serve-headless teardown");
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("listening: reports the bound hub, writes serve.pid and audits hub_started", async () => {
    serving = spawnServe(serveDir, ["--room", "lab", "--name", "ember", "--hold-every", "7"]);
    children.push(serving.child);
    servingInfo = await serving.info;

    assert.strictEqual(servingInfo.event, "listening");
    assert.strictEqual(servingInfo.networkMode, "loopback");
    assert.strictEqual(servingInfo.bindHost, "127.0.0.1");
    assert.ok(servingInfo.port > 0, "port must be the bound ephemeral port");
    assert.strictEqual(servingInfo.name, "ember");
    assert.strictEqual(servingInfo.room, "lab");
    assert.strictEqual(servingInfo.holdEvery, 7);
    assert.strictEqual(servingInfo.pid, serving.child.pid);

    const pidFile = path.join(serveDir, "serve.pid");
    assert.ok(fs.existsSync(pidFile), "serve.pid was not written");
    const st = fs.statSync(pidFile);
    assert.strictEqual(st.mode & 0o777, 0o600, `serve.pid mode is ${(st.mode & 0o777).toString(8)}, expected 600`);
    assert.strictEqual(fs.readFileSync(pidFile, "utf8").trim(), String(serving.child.pid));

    const audits = readAudit(serveDir);
    const started = audits.find((r) => r.type === "hub_started");
    assert.ok(started, "no hub_started in the serve's audit.log");
    assert.ok(started.agentInstanceId, "hub_started lacks the node's agentInstanceId");
    assert.strictEqual(started.roomId, servingInfo.roomId);
    assert.strictEqual(started.port, servingInfo.port);

    const status = await getStatus(servingInfo.port);
    assert.strictEqual(status.status, 200);
    const body = JSON.parse(status.body);
    assert.strictEqual(body.service, "omp-link");
    assert.strictEqual(body.roomId, servingInfo.roomId);
  });

  test("a pre-paired device joins: peers and message events, never the text", async () => {
    const joiner = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "joiner" });
    const outcome = await joiner.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(outcome.state, "authenticated");

    assert.ok(
      await pollUntil(() => {
        const names = eventLines(serving).filter((e) => e.event === "peers").flatMap((e) => e.names || []);
        return names.includes("joiner-plant-7f3a");
      }),
      "the roster's display name (the stored deviceName) never appeared in a peers event",
    );

    assert.ok(joiner.sendMessage("ember", "hello-planted-7f3a"), "sendMessage reported failure");
    const msg = await pollUntil(() => {
      const lines = eventLines(serving).filter((e) => e.event === "message");
      return lines.find((e) => e.from === "joiner-plant-7f3a" && e.chars === 18) || null;
    });
    assert.ok(msg, "no message event with the right count arrived");

    const planted = "hello-planted-7f3a";
    assert.ok(!serving.stdout().includes(planted), "message text leaked to stdout");
    assert.ok(!serving.stderr().includes(planted), "message text leaked to stderr");

    // `--hold-every 7`: the seventh message of the (ember, joiner) pair since the owner spoke
    // is held for the owner, and serve reports it as a `thread` event without the text.
    let heldRes = null;
    const bodies = [];
    for (let i = 2; i <= 7; i++) {
      const body = `planted-${i}-${Date.now()}`;
      bodies.push(body);
      const res = await joiner.sendMessageWithReceipt("ember", body);
      if (i === 7) heldRes = res;
    }
    assert.ok(heldRes, "the 7th message never returned a receipt");
    assert.strictEqual(heldRes.delivered, false);
    assert.strictEqual(heldRes.reason, "held for the owner");

    const thread = await pollUntil(() => {
      const lines = eventLines(serving).filter((e) => e.event === "thread");
      return lines.find((e) => e.kind === "held") || null;
    });
    assert.ok(thread, "no thread held event arrived");
    assert.deepStrictEqual(thread.pair, ["ember", "joiner-plant-7f3a"]);
    assert.strictEqual(thread.from, "joiner-plant-7f3a");
    assert.strictEqual(thread.to, "ember");
    assert.strictEqual(thread.chars, bodies[5].length);
    assert.strictEqual(thread.hasOwnProperty("text"), false, "the thread event must not carry the body");
    for (const body of bodies) {
      assert.ok(!serving.stdout().includes(body), "a held body leaked to stdout");
      assert.ok(!serving.stderr().includes(body), "a held body leaked to stderr");
    }
    await joiner.stop();
  });

  test("a sibling terminal (same identity) is admitted without pairing", async () => {
    // The serve's own state dir: same device certificate, a different agent instance.
    const sibling = new LinkNode({ port: 0, customOmpDir: serveDir, terminalName: "sibling" });
    const outcome = await sibling.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(outcome.state, "authenticated");
    assert.ok(
      readAudit(serveDir).some((r) => r.type === "local_sibling_admitted"),
      "no local_sibling_admitted audit record",
    );
    await sibling.stop();
  });

  test("a stranger gets the code on stderr and nothing else", async () => {
    const strangerDir = mkTmp("serve-stranger-");
    const stranger = new LinkNode({ port: 0, customOmpDir: strangerDir, terminalName: "stranger" });
    const outcome = await stranger.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(outcome.state, "pairing-required");
    const code = outcome.sasCode;
    assert.ok(code && code.split("-").length === 4, "sasCode is not four words");

    assert.ok(
      await pollUntil(() => serving.stderr().includes(code), 5_000),
      "the SAS code never reached stderr",
    );
    assert.ok(!serving.stdout().includes(code), "the SAS code leaked to stdout");

    const request = await pollUntil(() => eventLines(serving).find((e) => e.event === "pairing_request") || null);
    assert.ok(request, "no pairing_request event");
    assert.strictEqual(request.displayName, "stranger");
    assert.ok(request.host, "pairing_request has no host");
    assert.strictEqual(request.id, 1, "first pairing request id");
    assert.strictEqual(request.hasOwnProperty("sasCode"), false, "pairing_request must not carry the code");
    assert.ok(request.expiresInMs >= 1, "pairing_request has no expiresInMs");
    assert.ok(request.fingerprint, "pairing_request has no fingerprint");

    await sleep(1_000);
    assert.strictEqual(stranger.isAuthenticated, false, "the stranger was admitted without approval");
    assert.ok(
      !readAudit(serveDir).some((r) => r.type === "pairing_approved"),
      "pairing_approved was audited without an approval",
    );
    await stranger.stop();
  });

  test("a second serve on the same state dir is refused with its pid named", async () => {
    const second = spawnServe(serveDir, []);
    children.push(second.child);
    const code = await closeCode(second.child);
    assert.strictEqual(code, 4, `second serve exited ${code}`);
    assert.match(second.stderr(), /already serving from/);
    assert.match(second.stderr(), new RegExp(String(serving.child.pid)), "stderr does not name the first pid");

    const status = await getStatus(servingInfo.port);
    assert.strictEqual(status.status, 200, "the first serve stopped answering /status");
  });

  test("a stale pid file is overwritten", async () => {
    const staleDir = mkTmp("serve-stale-");
    // A real, already-exited node pid: dead at check time, and certainly not this process's.
    const dummy = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
    await new Promise((resolve) => dummy.on("close", resolve));
    fs.writeFileSync(path.join(staleDir, "serve.pid"), `${dummy.pid}\n`);

    const s = spawnServe(staleDir, []);
    children.push(s.child);
    const info = await s.info;
    const pidFile = path.join(staleDir, "serve.pid");
    assert.ok(fs.existsSync(pidFile), "serve.pid missing after start");
    assert.strictEqual(fs.readFileSync(pidFile, "utf8").trim(), String(info.pid));
  });

  test("a held port exits 3 and writes no pid file", async () => {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const heldPort = blocker.address().port;
    const portDir = mkTmp("serve-port-");
    fs.writeFileSync(path.join(portDir, "link.json"), `${JSON.stringify({ configVersion: 1 }, null, 2)}\n`);

    const res = await runCli(portDir, ["serve", "--json", "--port", String(heldPort)]);
    assert.strictEqual(res.code, 3, `serve on a held port exited ${res.code}: ${res.stderr}`);
    assert.match(res.stderr, new RegExp(String(heldPort)), "stderr does not name the port");
    assert.match(res.stderr, /omp-link doctor/);
    assert.ok(!fs.existsSync(path.join(portDir, "serve.pid")), "a failed bind left a pid file");

    // The holder is untouched.
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.once("error", () => resolve(false));
      probe.once("listening", () => probe.close(() => resolve(true)));
      probe.listen(heldPort, "127.0.0.1");
    }).then((free) => assert.strictEqual(free, false, "the held port became free"));
    await new Promise((resolve) => blocker.close(resolve));
  });

  test("SIGTERM stops it: exit 0, pid file gone, stopping event last, clients disconnected", async () => {
    const termDir = mkTmp("serve-term-");
    const termClientDir = mkTmp("serve-term-client-");
    fs.mkdirSync(termClientDir, { recursive: true });
    const termIdentity = getOrCreateDeviceIdentity(termClientDir);
    savePairedDevice(deviceRecord(termIdentity, "term-client", FULL_PERMISSIONS), termDir);

    const s = spawnServe(termDir, []);
    children.push(s.child);
    const info = await s.info;
    const client = new LinkNode({ port: 0, customOmpDir: termClientDir, terminalName: "term-client" });
    const outcome = await client.connectToHub(`wss://127.0.0.1:${info.port}`, info.fingerprint);
    assert.strictEqual(outcome.state, "authenticated");

    const started = Date.now();
    s.child.kill("SIGTERM");
    const code = await closeCode(s.child);
    const elapsed = Date.now() - started;
    assert.strictEqual(code, 0, `SIGTERM ended with exit ${code}, not 0`);
    assert.ok(elapsed < 5_000, `stop took ${elapsed}ms`);

    assert.ok(!fs.existsSync(path.join(termDir, "serve.pid")), "serve.pid survived the stop");
    const lines = s.stdoutLines();
    assert.strictEqual(lines[lines.length - 1].includes("\"event\":\"stopping\""), true, "last stdout line is not stopping");
    const stopping = lines.map((l) => { try { return JSON.parse(l); } catch {} }).find((e) => e && e.event === "stopping");
    assert.strictEqual(stopping.signal, "SIGTERM");

    assert.ok(
      await pollUntil(() => client.role === "disconnected", 5_000),
      "the connected client never reached role disconnected",
    );
    await client.stop();
  });

  test("usage errors exit 2 without loading TypeScript", async () => {
    const dir = mkTmp("serve-usage-");
    const cases = [
      { args: ["serve", "--json", "--network", "bogus"], flag: "--network" },
      { args: ["serve", "--json", "--hold-every", "-1"], flag: "--hold-every" },
      { args: ["serve", "--json", "--hold-every", "50"], flag: "--hold-every" },
      { args: ["serve", "--json", "--port", "x"], flag: "--port" },
    ];
    for (const { args, flag } of cases) {
      const started = Date.now();
      const res = await runCli(dir, args);
      assert.strictEqual(res.code, 2, `${flag}: exited ${res.code}, stderr ${res.stderr}`);
      assert.match(res.stderr, new RegExp(flag), `${flag}: stderr does not name the flag`);
      assert.ok(Date.now() - started < 2_000, `${flag}: took too long for a pure-usage refusal`);
    }

    const positional = await runCli(dir, ["serve", "--json", "extra"]);
    assert.strictEqual(positional.code, 2);
    assert.match(positional.stderr, /Unexpected argument/);

    const agentParse = parseInvocation(["serve"], { surface: "agent" });
    assert.match(agentParse.error || "", /runs in a terminal/);
  });

  test("--network beats OMP_LINK_NETWORK", async () => {
    const dir = mkTmp("serve-option-");
    const s = spawnServe(dir, ["--network", "loopback"], { OMP_LINK_NETWORK: "lan" });
    children.push(s.child);
    const info = await s.info;
    assert.strictEqual(info.networkMode, "loopback");
    assert.strictEqual(info.modeSource, "option");
    assert.strictEqual(info.bindHost, "127.0.0.1");
  });

  test("OMP_LINK_NETWORK=lan with no address binds the machine's LAN address, never 0.0.0.0", { skip: !NETWORK_TESTS }, async (t) => {
    const dir = mkTmp("serve-lan-");
    const lanIp = getNetworkInfo().lanIps[0];
    if (!lanIp) {
      t.skip("this host has no private LAN address, so a bare lan serve cannot bind one");
      return;
    }
    const s = spawnServe(dir, [], { OMP_LINK_NETWORK: "lan" });
    children.push(s.child);
    const info = await s.info;
    assert.strictEqual(info.networkMode, "lan");
    assert.strictEqual(info.modeSource, "env");
    assert.strictEqual(info.bindHost, lanIp);
    assert.notStrictEqual(info.bindHost, "0.0.0.0");
    assert.ok(Array.isArray(info.listen) && info.listen.includes(lanIp), `listen must name ${lanIp}: ${JSON.stringify(info.listen)}`);
  });

  test("the served room survives a restart: same roomId, currentRoomId follows it, endpoint re-recorded", async () => {
    const restartDir = mkTmp("serve-restart-");
    const s1 = spawnServe(restartDir, ["--room", "lab"]);
    children.push(s1.child);
    const info1 = await s1.info;

    // serve remembers the room it hosts, exactly like /link create, with the real bound port.
    const readConfig = () => JSON.parse(fs.readFileSync(path.join(restartDir, "link.json"), "utf8"));
    const cfg1 = readConfig();
    assert.strictEqual(cfg1.currentRoomId, info1.roomId);
    const lab1 = cfg1.rooms.filter((r) => r.label === "lab");
    assert.strictEqual(lab1.length, 1, `expected one lab record after first start: ${JSON.stringify(cfg1.rooms)}`);
    assert.strictEqual(lab1[0].hubPrincipalId, info1.principalId);
    assert.strictEqual(lab1[0].hubFingerprint, info1.fingerprint);
    assert.strictEqual(lab1[0].endpoint, `127.0.0.1:${info1.port}`);
    const mode = fs.statSync(path.join(restartDir, "link.json")).mode & 0o777;
    assert.strictEqual(mode, 0o600, `link.json mode is ${mode.toString(8)}, expected 600`);

    s1.child.kill("SIGTERM");
    assert.strictEqual(await closeCode(s1.child), 0);

    // Same label, same device: the same room, remembered roomId and all.
    const s2 = spawnServe(restartDir, ["--room", "lab"]);
    children.push(s2.child);
    const info2 = await s2.info;
    assert.strictEqual(info2.roomId, info1.roomId, "the restart minted a fresh roomId");
    const cfg2 = readConfig();
    assert.strictEqual(cfg2.currentRoomId, info1.roomId);
    const lab2 = cfg2.rooms.filter((r) => r.label === "lab");
    assert.strictEqual(lab2.length, 1, `expected one lab record after restart: ${JSON.stringify(cfg2.rooms)}`);
    assert.strictEqual(lab2[0].endpoint, `127.0.0.1:${info2.port}`, "endpoint did not follow the new port");
    assert.strictEqual(lab2[0].hubFingerprint, info2.fingerprint);

    s2.child.kill("SIGTERM");
    assert.strictEqual(await closeCode(s2.child), 0);

    // A different label is a different room and the current room follows it; lab stays a record.
    const s3 = spawnServe(restartDir, ["--room", "other"]);
    children.push(s3.child);
    const info3 = await s3.info;
    assert.notStrictEqual(info3.roomId, info1.roomId, "--room other reused the lab roomId");
    const cfg3 = readConfig();
    assert.strictEqual(cfg3.currentRoomId, info3.roomId);
    assert.strictEqual(cfg3.rooms.filter((r) => r.label === "lab").length, 1, "the lab record was lost");
    assert.strictEqual(cfg3.rooms.filter((r) => r.label === "other").length, 1);
    s3.child.kill("SIGTERM");
    assert.strictEqual(await closeCode(s3.child), 0);
  });

  test("two paired devices talk through the hub while no agent is attached", async () => {
    const aDir = mkTmp("serve-two-a-");
    const bDir = mkTmp("serve-two-b-");
    const aIdentity = getOrCreateDeviceIdentity(aDir);
    const bIdentity = getOrCreateDeviceIdentity(bDir);
    savePairedDevice(deviceRecord(aIdentity, "device-a", DEFAULT_PERMISSIONS), serveDir);
    savePairedDevice(deviceRecord(bIdentity, "device-b", DEFAULT_PERMISSIONS), serveDir);

    const a = new LinkNode({ port: 0, customOmpDir: aDir, terminalName: "device-a" });
    const b = new LinkNode({ port: 0, customOmpDir: bDir, terminalName: "device-b" });
    const bInbox = [];
    b.onMessage = (msg) => { bInbox.push(msg); };
    const outA = await a.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    const outB = await b.connectToHub(`wss://127.0.0.1:${servingInfo.port}`, servingInfo.fingerprint);
    assert.strictEqual(outA.state, "authenticated");
    assert.strictEqual(outB.state, "authenticated");

    const text = `two-devices-${Date.now()}`;
    assert.ok(a.sendMessage("device-b", text), "sendMessage reported failure");
    assert.ok(
      await pollUntil(() => bInbox.some((m) => m.text === text)),
      `device b never received the message; inbox: ${JSON.stringify(bInbox)}`,
    );
    const msg = bInbox.find((m) => m.text === text);
    assert.strictEqual(msg.from, "device-a", "the routed message lost its origin name");
    assert.strictEqual(msg.originPrincipalId, aIdentity.principalId);

    // The hub routed it: no message event of its own, and the text stays off its streams.
    assert.ok(!serving.stdout().includes(text), "message text leaked to the hub's stdout");
    assert.ok(!serving.stderr().includes(text), "message text leaked to the hub's stderr");
    assert.ok(
      !eventLines(serving).some((e) => e.event === "message" && e.from === "device-a"),
      "the hub logged a message event for a peer-to-peer frame it only routed",
    );
    await a.stop();
    await b.stop();
  });

  test("status and doctor see the serve pid, running and gone", async () => {
    // With the serve running, both verbs read <OMP_DIR>/serve.pid and say the pid is alive.
    const running = await runCli(serveDir, ["status", "--json"]);
    assert.strictEqual(running.code, 0, running.stderr);
    const status = JSON.parse(running.stdout);
    assert.strictEqual(status.serve.pid, serving.child.pid);
    assert.strictEqual(status.serve.alive, true);
    assert.strictEqual(status.serve.pidFile, path.join(serveDir, "serve.pid"));

    const doctor = await runCli(serveDir, ["doctor", "--json"]);
    assert.strictEqual(doctor.code, 0, doctor.stderr);
    assert.deepStrictEqual(JSON.parse(doctor.stdout).serve, status.serve);

    const card = await runCli(serveDir, ["status"]);
    assert.strictEqual(card.code, 0, card.stderr);
    assert.ok(card.stdout.includes(`Serve     : pid ${serving.child.pid} (running)`), card.stdout);

    // A stopped serve removes its pid file: the same verbs report none, and no hub answering
    // is UNAVAILABLE (3), never a successful "empty" read.
    serving.child.kill("SIGTERM");
    assert.strictEqual(await closeCode(serving.child), 0);
    const gone = await runCli(serveDir, ["status", "--json"]);
    assert.strictEqual(gone.code, 3, gone.stderr);
    const goneDoc = JSON.parse(gone.stdout);
    assert.strictEqual(goneDoc.serve.pid, null);
    assert.strictEqual(goneDoc.serve.alive, false);
    assert.strictEqual(goneDoc.connected, false);
    assert.strictEqual(goneDoc.ok, false);
    assert.strictEqual(goneDoc.reason, "no-hub", gone.stdout);
  });

  test("a stale serve.pid is reported stale, never signalled or deleted", async () => {
    const staleDir = mkTmp("serve-status-stale-");
    // A real, already-exited node pid: dead at check time, and certainly not this process's.
    const dummy = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
    await new Promise((resolve) => dummy.on("close", resolve));
    fs.writeFileSync(path.join(staleDir, "serve.pid"), `${dummy.pid}\n`);

    const stale = await runCli(staleDir, ["status", "--json"]);
    assert.strictEqual(stale.code, 3, stale.stderr);
    assert.strictEqual(JSON.parse(stale.stdout).serve.pid, dummy.pid);
    assert.strictEqual(JSON.parse(stale.stdout).serve.alive, false);
    assert.strictEqual(JSON.parse(stale.stdout).reason, "no-hub", stale.stdout);

    const staleCard = await runCli(staleDir, ["status"]);
    assert.strictEqual(staleCard.code, 3, staleCard.stderr);
    assert.ok(staleCard.stdout.includes(`Serve     : pid ${dummy.pid} (stale pid file)`), staleCard.stdout);

    const doctor = await runCli(staleDir, ["doctor", "--json"]);
    assert.strictEqual(doctor.code, 0, doctor.stderr);
    assert.strictEqual(JSON.parse(doctor.stdout).serve.pid, dummy.pid);
    assert.strictEqual(JSON.parse(doctor.stdout).serve.alive, false);

    // Reporting is read-only: the file survives for a later `serve` to overwrite.
    assert.ok(fs.existsSync(path.join(staleDir, "serve.pid")), "status deleted the stale pid file");
  });
});