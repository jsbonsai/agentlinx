import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { getNetworkInfo, resolveListenAddresses } from "../../src/discovery.js";
import { DEFAULT_PERMISSIONS, loadPairedDevices } from "../../src/identity.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";
import {
  isWildcardBind,
  lanExposureNotice,
  resolveBindPlan,
  LAN_BIND_HOST,
  LOOPBACK_BIND_HOST,
} from "../../src/config.js";
import { networkTestsEnabled } from "../helpers/network-opt-in.mjs";
import { parseInvocation } from "../../src/command-registry.mjs";

// EMBER's auth review: exposure is a choice, not a default. Loopback is the only bind that
// happens without being asked for; a wildcard (0.0.0.0/::) needs --allow-any-interface; a lan
// hub without a named address binds one concrete LAN address and refuses when the machine has
// none; a tailnet hub refuses when there is no tailnet address. And every non-loopback bind
// says, in one sentence, that anyone on the network can try to pair.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const NETWORK_TESTS = networkTestsEnabled();
const NETWORK_OPT_IN = "set OMP_LINK_TEST_NETWORK=1 to listen off loopback from the test suite";

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const startedNodes = [];
async function startNode(node) {
  startedNodes.push(node);
  await node.startHub();
  return node;
}

const children = [];
function spawnServe(ompDir, args = [], env = {}) {
  const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", "0", ...args], {
    env: { ...process.env, OMP_DIR: ompDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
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
  const closeCode = new Promise((resolve) => child.on("close", (code, signal) => resolve(signal ? 128 + signal : (code ?? 0))));
  return { child, info, closeCode, stderr: () => state.stderr };
}

/** A one-shot `omp-link <args>` child; resolves with exit code and captured output. */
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

function readAudit(dir) {
  const file = path.join(dir, "audit.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 50) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

let auditDir = null;

before(() => {
  auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bind-audit-"));
  setCustomAuditLogPath(path.join(auditDir, "audit.log"));
});

after(async () => {
  for (const node of startedNodes) {
    try { await node.stop(); } catch {}
  }
  for (const child of children) {
    try { child.kill("SIGKILL"); } catch {}
  }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  if (auditDir) fs.rmSync(auditDir, { recursive: true, force: true });
});

describe("REGRESSION: the default bind is loopback and the wildcard is a flagged privilege", () => {
  test("a fresh hub binds 127.0.0.1 and reports exactly one listen address", async () => {
    const dir = mkTmp("hub-bind-default-");
    const hub = await startNode(new LinkNode({ port: 0, customOmpDir: dir, terminalName: "hb-default" }));
    assert.strictEqual(hub.bindHost, "127.0.0.1");
    assert.strictEqual(hub.loopbackOnly, true);
    assert.deepStrictEqual(hub.listenAddresses(), ["127.0.0.1"]);
    assert.strictEqual(hub.allowAnyInterface, false);
  });

  test("isWildcardBind recognises 0.0.0.0 and :: and nothing else", () => {
    assert.strictEqual(isWildcardBind("0.0.0.0"), true);
    assert.strictEqual(isWildcardBind("::"), true);
    assert.strictEqual(isWildcardBind("::1"), false, "::1 is loopback, not a wildcard");
    assert.strictEqual(isWildcardBind("127.0.0.1"), false);
    assert.strictEqual(isWildcardBind("192.168.1.5"), false);
    assert.strictEqual(isWildcardBind(""), false);
  });

  test("resolveListenAddresses maps a bind to the concrete addresses it answers on", () => {
    assert.deepStrictEqual(resolveListenAddresses("127.0.0.1"), ["127.0.0.1"]);
    assert.deepStrictEqual(resolveListenAddresses("192.168.1.5"), ["192.168.1.5"]);
    // A wildcard means every non-internal interface plus loopback, never a fraction of them.
    const v4 = resolveListenAddresses("0.0.0.0");
    assert.ok(v4.includes("127.0.0.1"));
    const info = getNetworkInfo();
    for (const ip of info.lanIps) assert.ok(v4.includes(ip), `${ip} must be listed for a 0.0.0.0 bind`);
    const v6 = resolveListenAddresses("::");
    assert.ok(v6.includes("::1"));
  });

  test("a plan may still name 0.0.0.0 (doctor reports it); the socket is where the flag is enforced", () => {
    // OMP_LINK_BIND=0.0.0.0 survives into the plan unchanged — `doctor` and the CLI's mirror
    // ladder describe the bind that is configured. The refusal lives in startHub, the moment
    // a wildcard would actually listen, so an operator can still see what they asked for.
    const plan = resolveBindPlan({ env: { OMP_LINK_BIND: "0.0.0.0" } });
    assert.strictEqual(plan.networkMode, "lan");
    assert.strictEqual(plan.bindHost, "0.0.0.0");
    assert.strictEqual(plan.explicitBindHost, "0.0.0.0");
    assert.strictEqual(plan.loopbackOnly, false);
  });

  test("the CLI parses serve --allow-any-interface as a boolean flag", () => {
    const parsed = parseInvocation(["serve", "--allow-any-interface"], { surface: "cli" });
    assert.strictEqual(parsed.error, null, parsed.error);
    assert.strictEqual(parsed.command, "serve");
    assert.strictEqual(parsed.flags.allowAnyInterface, true);
  });

  test("an explicitly named wildcard is refused at startHub without --allow-any-interface", async () => {
    const dir = mkTmp("hub-bind-wildcard-");
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "hb-wild", networkMode: "lan", bindHost: "0.0.0.0" });
    await assert.rejects(() => hub.startHub(), /allow-any-interface/);
    // The refusal happened before any listen: nothing was bound, no hub_started was audited.
    assert.strictEqual(hub.role, "disconnected");
    assert.strictEqual(readAudit(dir).some((e) => e.type === "hub_started"), false);
  });

  test("the same wildcard with --allow-any-interface passes the gate and really listens", async (t) => {
    if (!NETWORK_TESTS) {
      t.skip(`a 0.0.0.0 listener answers on every interface of this host; ${NETWORK_OPT_IN}`);
      return;
    }
    const dir = mkTmp("hub-bind-wildcard-ok-");
    const notices = [];
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "hb-wild-ok", networkMode: "lan", bindHost: "0.0.0.0", allowAnyInterface: true });
    hub.onNotification = (text, level) => notices.push({ text, level });
    await startNode(hub);
    assert.strictEqual(hub.bindHost, "0.0.0.0");
    assert.deepStrictEqual(notices.map((n) => n.text), [lanExposureNotice()], "a wildcard hub must print the exposure warning, once");
    const listen = hub.listenAddresses();
    assert.ok(listen.includes("127.0.0.1"));
  });
});

describe("REGRESSION: lan and tailnet binds resolve to real addresses or refuse — never 0.0.0.0", () => {
  test("networkMode lan without a named address picks the first LAN address, never the wildcard", async (t) => {
    const dir = mkTmp("hub-bind-lan-");
    const lanIp = getNetworkInfo().lanIps[0];
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "hb-lan", networkMode: "lan" });
    assert.strictEqual(hub.bindPlan.explicitBindHost, null, "a bare lan mode names no address");
    if (!lanIp) {
      // No interface to bind: the mode must fail loudly, and must never fall back to 0.0.0.0.
      await assert.rejects(() => hub.startHub(), /no LAN address/);
      assert.strictEqual(hub.role, "disconnected");
      return;
    }
    if (!NETWORK_TESTS) {
      t.skip(`a lan hub binds ${lanIp}, reachable from this network; ${NETWORK_OPT_IN}`);
      return;
    }
    const notices = [];
    hub.onNotification = (text, level) => notices.push({ text, level });
    await startNode(hub);
    assert.strictEqual(hub.bindHost, lanIp);
    assert.strictEqual(hub.loopbackOnly, false);
    assert.deepStrictEqual(hub.listenAddresses(), [lanIp, "127.0.0.1"]);
    assert.deepStrictEqual(notices.map((n) => n.text), [lanExposureNotice()]);
  });

  test("networkMode tailscale with no tailnet address refuses to start and never binds 0.0.0.0", async (t) => {
    const info = getNetworkInfo();
    if (info.tailscaleIp) {
      t.skip(`a tailnet is up (${info.tailscaleIp}); there is no way to force the absence of a tailnet on this host`);
      return;
    }
    const dir = mkTmp("hub-bind-tailscale-");
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "hb-ts", networkMode: "tailscale" });
    await assert.rejects(() => hub.startHub(), /Tailscale IPv4 address not found/);
    assert.strictEqual(hub.role, "disconnected", "a refused tailnet hub must have listened on nothing");
    assert.strictEqual(readAudit(dir).some((e) => e.type === "hub_started"), false);
    // The plan still carries the 0.0.0.0 placeholder; the refusal is what happened — the mode
    // went from the plan straight to the error and no socket was ever created. Nothing is
    // listening and the process never claimed otherwise.
    assert.strictEqual(hub.loopbackOnly, false, "tailscale must never be reported as loopback");
  });

  test("a tailnet hub binds the 100.x address and prints the exposure warning", async (t) => {
    const info = getNetworkInfo();
    if (!info.tailscaleIp) {
      t.skip("no tailnet address on this host");
      return;
    }
    if (!NETWORK_TESTS) {
      t.skip(`a tailnet is up (${info.tailscaleIp}) and a tailscale hub would bind it; ${NETWORK_OPT_IN}`);
      return;
    }
    const dir = mkTmp("hub-bind-tailscale-ok-");
    const notices = [];
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "hb-ts-ok", networkMode: "tailscale" });
    hub.onNotification = (text, level) => notices.push({ text, level });
    await startNode(hub);
    assert.strictEqual(hub.bindHost, info.tailscaleIp);
    assert.deepStrictEqual(notices.map((n) => n.text), [lanExposureNotice()]);
  });
});

describe("REGRESSION: a newly paired device gets observe + message only", () => {
  test("DEFAULT_PERMISSIONS is exactly observe + message, nothing more", () => {
    const expected = {
      observe: true,
      message: true,
      compact: false,
      inspectMetadata: false,
      readContent: false,
      readDiff: false,
      fileInbox: false,
      execRequest: false,
      inspect: false,
    };
    assert.deepStrictEqual({ ...DEFAULT_PERMISSIONS }, expected);
    assert.deepStrictEqual(DEFAULT_PERMISSIONS, expected);
  });

  test("an interactive approval with no permission list stores DEFAULT_PERMISSIONS", async () => {
    const hubDir = mkTmp("hb-pair-hub-");
    const clientDir = mkTmp("hb-pair-client-");
    const hub = await startNode(new LinkNode({ port: 0, customOmpDir: hubDir, terminalName: "hb-pair-hub" }));
    const client = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "hb-pair-client" });
    let req = null;
    hub.onPairingRequested = (r) => { req = r; };

    const out = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(out.state, "pairing-required");
    assert.ok(await pollUntil(() => !!req), "the hub never surfaced the pairing request");
    // The literal default path: no permissions object, so approvePairing's
    // `permissions = DEFAULT_PERMISSIONS` is what the device gets.
    const paired = hub.approvePairing(req.id, undefined, out.sasCode);
    assert.ok(paired, "approval with the correct code must succeed");
    assert.deepStrictEqual(paired.permissions, DEFAULT_PERMISSIONS);
    const stored = loadPairedDevices(hubDir).get(paired.fingerprint);
    assert.ok(stored, "the approved device must be persisted");
    assert.deepStrictEqual(stored.permissions, DEFAULT_PERMISSIONS, "the store must hold observe + message and no more");
    await client.stop();
  });
});

describe("REGRESSION: serve and status --json name the bound addresses", () => {
  test("serve's listening event carries the concrete listen addresses", async () => {
    const dir = mkTmp("hb-serve-");
    const s = spawnServe(dir.length ? dir : dir, [], { OMP_LINK_NETWORK: "loopback" });
    const info = await s.info;
    assert.strictEqual(info.bindHost, "127.0.0.1");
    assert.deepStrictEqual(info.listen, ["127.0.0.1"]);
    assert.strictEqual(info.loopbackOnly, true);
  });

  test("status --json lists the hub's listen addresses", async () => {
    const dir = mkTmp("hb-status-");
    const s = spawnServe(dir);
    await s.info;
    const status = await runCli(dir, ["status", "--json"]);
    assert.strictEqual(status.code, 0, status.stderr);
    const doc = JSON.parse(status.stdout.trim());
    assert.strictEqual(doc.connected, true, status.stdout);
    assert.ok(doc.hub, "status --json must report the live hub");
    assert.deepStrictEqual(doc.hub.listen, ["127.0.0.1"]);
  });

  test("serve refuses an explicitly named wildcard without --allow-any-interface", async () => {
    const dir = mkTmp("hb-serve-wild-");
    const s = spawnServe(dir, [], { OMP_LINK_BIND: "0.0.0.0" });
    const code = await s.closeCode;
    assert.strictEqual(code, 4, "a wildcard without the flag must be REFUSED");
    assert.match(s.stderr(), /allow-any-interface/);
    assert.strictEqual(fs.existsSync(path.join(dir, "serve.pid")), false, "a refused serve must leave no pid file");
  });

  test("serve refuses lan with no LAN address instead of binding 0.0.0.0", async (t) => {
    if (getNetworkInfo().lanIps.length > 0) {
      t.skip("this host has a LAN address, so a bare lan serve binds it (network-gated elsewhere)");
      return;
    }
    const dir = mkTmp("hb-serve-lan-");
    const s = spawnServe(dir, ["--network", "lan"]);
    const code = await s.closeCode;
    assert.match(s.stderr(), /no LAN address/);
    assert.strictEqual(code, 3, "no LAN address is an unavailable state, not a refusal");
    assert.strictEqual(fs.existsSync(path.join(dir, "serve.pid")), false);
  });
});