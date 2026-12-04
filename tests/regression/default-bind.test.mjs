import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import https from "node:https";

import { LinkNode } from "../../src/link-node.js";
import { getNetworkInfo } from "../../src/discovery.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";
import {
  DEFAULT_NETWORK_MODE,
  LAN_BIND_HOST,
  LOOPBACK_BIND_HOST,
  NETWORK_MODES,
  isLoopbackBind,
  lanExposureNotice,
  loadConfig,
  loopbackOnlyNotice,
  normalizeNetworkMode,
  resolveBindPlan,
} from "../../src/config.js";
import extension from "../../index.js";
import { networkTestsEnabled } from "../helpers/network-opt-in.mjs";

// F15 (maintainer decision: option b). Before this, a hub bound `0.0.0.0` unless the operator
// said otherwise, so "my coordination hub answers every host that can route a packet to 9900"
// was the default and a private network was the only thing between it and a stranger. Now the
// default is loopback and remote reach is a decision someone made — with `lan`, `tailscale` and
// an explicit address all behaving exactly as they did before.
//
// What is pinned here, in order:
//   1. the default, decided once in `resolveBindPlan` and honoured down to the socket;
//   2. every opt-in path (mode `lan`, mode `tailscale`, an explicit address, the config file,
//      the environment, the `--bind` flag) still binds what the operator asked for;
//   3. the operator is told — at startup, in `/link status`, in `/link doctor` — in one
//      sentence defined in exactly one place.

const repoRoot = path.join(new URL(".", import.meta.url).pathname, "..", "..");

/**
 * Listening off loopback is an opt-in for the test suite too. A `lan` hub binds a real LAN
 * address (0.0.0.0 only with `--allow-any-interface`), a `tailscale` hub binds the tailnet
 * address, and both answer UDP discovery on 9901 for every host on the operator's network.
 * Those cases assert the resolved plan on every run and bring the listener up only when the
 * operator running the tests has said so, or in CI (`tests/helpers/network-opt-in.mjs`).
 */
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

function getLoopbackStatus(port) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: "127.0.0.1", port, path: "/status", rejectUnauthorized: false, timeout: 5_000 },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("status probe timed out")); });
  });
}

/** True only when a TCP connection to host:port actually establishes. */
function canConnect(host, port, timeoutMs = 1_500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: timeoutMs });
    const done = (reachable) => {
      try { socket.destroy(); } catch {}
      resolve(reachable);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

/**
 * A second loopback address. Linux routes the whole 127/8 block to `lo`, so a listener on
 * 127.0.0.1 can be told apart from one on 0.0.0.0 by dialling this; macOS gives `lo0` only
 * 127.0.0.1, so there a bind to it fails with EADDRNOTAVAIL and a connection to it proves
 * nothing about the hub. Cases that need it probe first and skip where it is not local.
 */
const LOOPBACK_ALIAS = "127.0.0.2";

/** True when a listener can actually be bound to host on this machine. */
function canBind(host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(0, host, () => server.close(() => resolve(true)));
  });
}

after(async () => {
  for (const node of startedNodes) {
    try { await node.stop(); } catch {}
  }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ── 1. The default ──────────────────────────────────────────────────────────────────────────

describe("REGRESSION R78: nothing set means loopback, not 0.0.0.0 (F15 option b)", () => {
  test("the declared default is loopback and it is the only default bind", () => {
    assert.strictEqual(DEFAULT_NETWORK_MODE, "loopback");
    assert.ok(NETWORK_MODES.includes("loopback"));
    // `0.0.0.0` must never be reachable as a default: it is only ever the `lan` bind.
    assert.notStrictEqual(DEFAULT_NETWORK_MODE, "lan");
    assert.strictEqual(LAN_BIND_HOST, "0.0.0.0");
    assert.strictEqual(LOOPBACK_BIND_HOST, "127.0.0.1");
    assert.ok(!isLoopbackBind(LAN_BIND_HOST), "0.0.0.0 must never be mistaken for loopback");
    assert.ok(isLoopbackBind("127.0.0.1") && isLoopbackBind("::1") && isLoopbackBind("localhost")
      && isLoopbackBind("127.5.5.5"), "every loopback spelling must be recognised");
  });

  test("resolveBindPlan with no channel set anywhere returns loopback and says it defaulted", () => {
    const plan = resolveBindPlan({ env: {} });
    assert.strictEqual(plan.networkMode, "loopback");
    assert.strictEqual(plan.bindHost, "127.0.0.1");
    assert.strictEqual(plan.modeSource, "default");
    assert.strictEqual(plan.explicitBindHost, null);
    assert.strictEqual(plan.defaulted, true);
    assert.strictEqual(plan.loopbackOnly, true);
    assert.deepStrictEqual(plan.rejected, []);
  });

  test("a LinkNode built with no bind option binds 127.0.0.1", () => {
    const dir = mkTmp("f15-default-node-");
    const node = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-default" });
    assert.strictEqual(node.networkMode, "loopback");
    assert.strictEqual(node.bindHost, "127.0.0.1");
    assert.strictEqual(node.loopbackOnly, true);
    assert.strictEqual(node.bindPlan.defaulted, true);
  });

  test("startHub really binds loopback, says so once, and audits the address it took", async () => {
    const dir = mkTmp("f15-default-hub-");
    const auditFile = path.join(dir, "audit.log");
    setCustomAuditLogPath(auditFile);

    const notices = [];
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-hub" });
    hub.onNotification = (text, level) => notices.push({ text, level });
    await startNode(hub);

    assert.strictEqual(hub.bindHost, "127.0.0.1");
    // The socket itself, not just the field: a bindHost that disagreed with the listener would
    // make every assertion above worthless. The off-loopback half of that proof (a connection
    // addressed to 127.0.0.2 is refused) is the next case, because it needs a second local
    // loopback address and not every host has one.
    assert.ok(await canConnect("127.0.0.1", hub.port), "loopback must still work");
    const status = await getLoopbackStatus(hub.port);
    assert.strictEqual(status.status, 200, "the hub answers on loopback");

    assert.strictEqual(notices.length, 1, `exactly one startup notice, got: ${JSON.stringify(notices)}`);
    assert.match(notices[0].text, /Listening on 127\.0\.0\.1:\d+ only/);
    assert.match(notices[0].text, /other machines cannot join/);

    const started = readAuditLogs(200).filter((e) => e.type === "hub_started");
    assert.ok(started.length >= 1, "hub_started must be audited");
    assert.strictEqual(started[started.length - 1].bindHost, "127.0.0.1");
    assert.strictEqual(started[started.length - 1].networkMode, "loopback");
  });

  test("the default socket refuses a connection addressed to another loopback address", async (t) => {
    // A listener on 127.0.0.1 does not accept a connection addressed to 127.0.0.2; a listener
    // on 0.0.0.0 does. This proves the *socket* is loopback-bound with no LAN interface
    // required — the strongest form of the claim available without a second machine — but
    // only where 127.0.0.2 is itself local: elsewhere the dial fails against any bind and the
    // assertion would pass against a hub on 0.0.0.0. The LAN-address case in R78c carries the
    // claim on such hosts.
    if (!(await canBind(LOOPBACK_ALIAS))) {
      t.skip(`${LOOPBACK_ALIAS} is not a local address on this host (macOS gives lo0 only 127.0.0.1)`);
      return;
    }
    const dir = mkTmp("f15-alias-");
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-alias" });
    await startNode(hub);

    assert.ok(await canConnect("127.0.0.1", hub.port), "control: loopback connects");
    assert.strictEqual(
      await canConnect(LOOPBACK_ALIAS, hub.port),
      false,
      "a default hub must not accept a connection addressed off 127.0.0.1",
    );
  });
});

// ── 2. Every opt-in path still works ──────────────────────────────────────────────────────────

describe("REGRESSION R78b: lan, tailscale and an explicit address are honoured unchanged", () => {
  test("networkMode lan keeps the wildcard only as the plan placeholder, never as a real bind", () => {
    const dir = mkTmp("f15-lan-plan-");
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-lan", networkMode: "lan" });
    assert.strictEqual(hub.networkMode, "lan");
    // The plan still resolves 0.0.0.0 (doctor reports the config, not the socket); startHub
    // replaces it with a concrete LAN address, and an explicit wildcard needs the flag.
    assert.strictEqual(hub.bindHost, "0.0.0.0");
    assert.strictEqual(hub.loopbackOnly, false);
    assert.strictEqual(hub.bindPlan.modeSource, "option");
    assert.strictEqual(hub.bindPlan.defaulted, false);
    assert.strictEqual(hub.allowAnyInterface, false);
  });

  test("networkMode lan binds a real LAN address and says so — the wildcard needs the flag", async (t) => {
    if (!NETWORK_TESTS) {
      t.skip(`a lan hub is reachable from every host on this network; ${NETWORK_OPT_IN}`);
      return;
    }
    const lanIp = getNetworkInfo().lanIps[0];
    if (!lanIp) {
      t.skip("this host has no LAN address, so a bare lan hub cannot start here");
      return;
    }
    const dir = mkTmp("f15-lan-");
    const notices = [];
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-lan", networkMode: "lan" });
    hub.onNotification = (text, level) => notices.push({ text, level });
    await startNode(hub);

    assert.strictEqual(hub.networkMode, "lan");
    assert.strictEqual(hub.bindHost, lanIp);
    assert.strictEqual(hub.loopbackOnly, false);
    assert.deepStrictEqual(notices.map((n) => n.text), [lanExposureNotice()],
      "a LAN hub must print the exposure warning and never the loopback notice");
  });

  test("an explicit bindHost is used verbatim, and naming an address is itself the opt-in", async (t) => {
    const dir = mkTmp("f15-bindhost-");
    const node = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-bind", bindHost: LOOPBACK_ALIAS });
    assert.strictEqual(node.bindHost, LOOPBACK_ALIAS);
    // No mode was named. An operator who typed an address plainly means "off loopback", so the
    // mode follows the address rather than silently forcing 127.0.0.1 over the top of it.
    assert.strictEqual(node.networkMode, "lan");
    // The plan is decided above on any host; listening on the address needs it to be local.
    if (!(await canBind(LOOPBACK_ALIAS))) {
      t.skip(`${LOOPBACK_ALIAS} is not a local address on this host (macOS gives lo0 only 127.0.0.1)`);
      return;
    }
    await startNode(node);
    assert.strictEqual(node.bindHost, LOOPBACK_ALIAS);
    assert.ok(await canConnect(LOOPBACK_ALIAS, node.port), "the named address must be the listening one");
  });

  test("an explicit bindHost survives an explicit lan mode", () => {
    const dir = mkTmp("f15-bind-lan-");
    const node = new LinkNode({
      port: 0, customOmpDir: dir, terminalName: "f15-bind-lan",
      networkMode: "lan", bindHost: "127.0.0.3",
    });
    assert.strictEqual(node.networkMode, "lan");
    assert.strictEqual(node.bindHost, "127.0.0.3");
  });

  test("networkMode tailscale is honoured: the tailnet address, or a refusal, never loopback", async (t) => {
    const dir = mkTmp("f15-tailscale-");
    const node = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-ts", networkMode: "tailscale" });
    assert.strictEqual(node.networkMode, "tailscale");
    assert.strictEqual(node.loopbackOnly, false, "the plan must never read a tailscale hub as loopback");
    const info = getNetworkInfo();
    if (!info.tailscaleIp) {
      // No tailnet here. The mode must still be the one driving the decision, and it must fail
      // loudly rather than quietly falling back to a loopback hub nobody asked for.
      await assert.rejects(() => node.startHub(), /Tailscale IPv4 address not found/);
      assert.notStrictEqual(node.bindHost, LOOPBACK_BIND_HOST);
      return;
    }
    if (!NETWORK_TESTS) {
      t.skip(`a tailnet is up (${info.tailscaleIp}) and a tailscale hub would bind it; ${NETWORK_OPT_IN}`);
      return;
    }
    await startNode(node);
    assert.strictEqual(node.bindHost, info.tailscaleIp);
    assert.strictEqual(node.loopbackOnly, false);
  });

  test("link.json's network value decides the mode for a node that passes nothing", () => {
    for (const mode of NETWORK_MODES) {
      const dir = mkTmp(`f15-cfg-${mode}-`);
      fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ network: mode }));
      const node = new LinkNode({ port: 0, customOmpDir: dir, terminalName: `f15-cfg-${mode}` });
      assert.strictEqual(node.networkMode, mode, `config network=${mode} must be honoured`);
      assert.strictEqual(node.bindPlan.modeSource, "config");
      assert.strictEqual(
        node.bindHost,
        mode === "loopback" ? "127.0.0.1" : "0.0.0.0",
        `bind for config network=${mode}`,
      );
    }
  });

  test("a more explicit channel wins: option > env > flag-for-address > config", () => {
    // option beats config
    assert.strictEqual(
      resolveBindPlan({ networkMode: "loopback", config: { network: "lan" }, env: {} }).networkMode,
      "loopback",
    );
    assert.strictEqual(
      resolveBindPlan({ networkMode: "lan", config: { network: "loopback" }, env: {} }).networkMode,
      "lan",
    );
    // env beats config
    assert.strictEqual(
      resolveBindPlan({ config: { network: "loopback" }, env: { OMP_LINK_NETWORK: "lan" } }).networkMode,
      "lan",
    );
    assert.strictEqual(
      resolveBindPlan({ config: { network: "lan" }, env: { OMP_LINK_NETWORK: "loopback" } }).networkMode,
      "loopback",
    );
    // the address ladder: option > flag > env
    assert.strictEqual(
      resolveBindPlan({ bindHost: "192.0.2.1", bindFlag: "192.0.2.2", env: { OMP_LINK_BIND: "192.0.2.3" } })
        .explicitBindHost,
      "192.0.2.1",
    );
    assert.strictEqual(
      resolveBindPlan({ bindFlag: "192.0.2.2", env: { OMP_LINK_BIND: "192.0.2.3" } }).explicitBindHost,
      "192.0.2.2",
    );
    assert.strictEqual(
      resolveBindPlan({ env: { OMP_LINK_BIND: "192.0.2.3" } }).explicitBindHost,
      "192.0.2.3",
    );
    assert.strictEqual(resolveBindPlan({ env: {} }).defaulted, true);
    assert.strictEqual(resolveBindPlan({ env: { OMP_LINK_BIND: "192.0.2.3" } }).defaulted, false);
  });

  test("an unusable mode falls through to the SAFE default, never to lan", () => {
    // Pre-F15 a typo fell through to `lan`, i.e. the more exposed setting. It must not.
    const plan = resolveBindPlan({ config: { network: "wireless" }, env: {} });
    assert.strictEqual(plan.networkMode, "loopback");
    assert.strictEqual(plan.loopbackOnly, true);
    assert.ok(plan.rejected.some((r) => /config/.test(r)), `rejection must name the channel: ${plan.rejected}`);

    const bothBad = resolveBindPlan({ networkMode: 42, config: { network: "" }, env: {} });
    assert.strictEqual(bothBad.networkMode, "loopback");
    assert.strictEqual(bothBad.rejected.length, 1, "an empty string is unset, not a bad value");
  });

  test("normalizeNetworkMode accepts each mode in any case and rejects everything else", () => {
    for (const mode of NETWORK_MODES) {
      assert.strictEqual(normalizeNetworkMode(mode), mode);
      assert.strictEqual(normalizeNetworkMode(mode.toUpperCase()), mode);
      assert.strictEqual(normalizeNetworkMode(`  ${mode}  `), mode);
    }
    for (const bad of ["", "wan", "loop", "lanx", null, 5, {}, ["lan"]]) {
      assert.strictEqual(normalizeNetworkMode(bad), null, `${String(bad)} must not normalise`);
    }
    assert.strictEqual(normalizeNetworkMode("LAN"), "lan");
  });

  test("loadConfig reports an unusable network value instead of silently widening the bind", () => {
    const dir = mkTmp("f15-cfg-bad-");
    fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ network: "brd" }));
    const loaded = loadConfig(dir);
    assert.strictEqual(loaded.config.network, undefined, "an unusable mode must not survive into the config");
    assert.match(loaded.warning, /network "brd"/);
    assert.match(loaded.warning, /loopback/);
    assert.match(loaded.warning, /cannot join/);
  });
});

// ── 3. The notice, and the surfaces that print it ─────────────────────────────────────────────

describe("REGRESSION R78c: the loopback notice is one sentence, said everywhere", () => {
  test("the notice names the address, the consequence, and both opt-ins", () => {
    const text = loopbackOnlyNotice("127.0.0.1", 9900);
    assert.match(text, /Listening on 127\.0\.0\.1:9900 only/);
    assert.match(text, /other machines cannot join/);
    assert.match(text, /networkMode lan/);
    assert.match(text, /link\.json/);
    assert.match(text, /--bind/);
  });

  test("the extension's /link doctor reports the loopback default even while offline", async () => {
    const dir = mkTmp("f15-ext-");
    const previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = dir;
    setCustomAuditLogPath(path.join(dir, "audit.log"));

    const notices = [];
    const commands = new Map();
    extension({
      registerFlag() {},
      getFlag() { return undefined; },
      registerTool() {},
      registerCommand(name, spec) { commands.set(name, spec); },
      registerMessageRenderer() {},
      sendMessage() {},
      on() {},
    });
    assert.ok(commands.has("link"), "extension registered no /link command");

    try {
      await commands.get("link").handler("doctor", {
        ui: { notify: (text, level) => notices.push({ text, level }), setStatus() {}, confirm: async () => false, select: async () => null },
      });
      const text = notices.map((n) => n.text).join("\n");
      assert.match(text, /bind decided by\s+default/);
      assert.match(text, /loopback/);
      assert.match(text, /other machines cannot join/);
    } finally {
      if (previousOmpDir === undefined) delete process.env.OMP_DIR;
      else process.env.OMP_DIR = previousOmpDir;
    }
  });

  test("renderStatus and the doctor handler print the shared notice; neither hardcodes a mode", () => {
    const src = fs.readFileSync(path.join(repoRoot, "index.ts"), "utf8");

    const slice = (start, end) => {
      const from = src.indexOf(start);
      assert.ok(from >= 0, `${start} not found in index.ts`);
      const to = src.indexOf(end, from);
      assert.ok(to > from, `${end} not found after ${start}`);
      return src.slice(from, to);
    };

    assert.match(slice("function renderStatus", "function parseCapabilities"), /loopbackOnlyNotice\(/,
      "the status card must print the shared notice, not its own wording");
    assert.match(slice('case "doctor":', "default:"), /loopbackOnlyNotice\(/,
      "/link doctor must print the shared notice when hosting");
    assert.match(slice("async function hostRoom", "async function leaveRoom"), /loopbackOnlyNotice\(/,
      "/link create must say it at the moment the hub comes up");

    // No entry point may restore the old default by hand.
    assert.ok(!/networkMode\s*\|\|\s*"lan"/.test(src), "index.ts must not default networkMode to lan");
    assert.ok(!/bindHost\s*\|\|\s*"0\.0\.0\.0"/.test(src), "index.ts must not default bindHost to 0.0.0.0");
  });

  test("the CLI launcher no longer reads a missing network as lan", () => {
    const cli = fs.readFileSync(path.join(repoRoot, "bin", "omp-link.mjs"), "utf8");
    assert.ok(!/config\?\.network \|\| "lan"/.test(cli),
      "the launcher must not treat an absent network as lan");
    assert.match(cli, /DEFAULT_NETWORK_MODE = "loopback"/);
    assert.match(cli, /other machines cannot join/);
    // The launcher restates the ladder because it cannot import TypeScript; it must still rank
    // env above the config file, exactly as resolveBindPlan does.
    assert.match(cli, /AGENTLINX_NETWORK\s*\?\?\s*process\.env\.OMP_LINK_NETWORK[\s\S]*normalizeNetworkMode\(config\?\.network\)/);
  });

  test("a loopback hub is not reachable on this host's own LAN address", async (t) => {
    const lanIp = getNetworkInfo().lanIps[0];
    if (!lanIp) {
      t.skip("this host has no LAN address, so there is no off-loopback path to test");
      return;
    }
    const dir = mkTmp("f15-unreach-");
    const hub = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "f15-unreach" });
    await startNode(hub);

    assert.ok(await canConnect("127.0.0.1", hub.port), "control: loopback connects");
    assert.strictEqual(
      await canConnect(lanIp, hub.port),
      false,
      `a default hub must not answer on ${lanIp} — that is the whole of F15 option (b)`,
    );
  });
});
