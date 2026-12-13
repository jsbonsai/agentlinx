#!/usr/bin/env node

// omp-link CLI launcher.
//
// With no recognized command it launches OMP/Pi with the omp-link extension
// loaded and forwards every argument untouched. With a recognized command it
// runs that command locally. The command set, help text, arity rules and exit
// codes all come from src/command-registry.mjs — this file never invents a
// verb or a help line of its own.

import { accessSync, chmodSync, closeSync, constants as fsConstants, cpSync, existsSync, lstatSync, openSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, hostname, networkInterfaces, userInfo } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { execFileSync, execSync, spawn } from "node:child_process";
import { randomBytes, createHash, X509Certificate } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import * as https from "node:https";
import * as dgram from "node:dgram";

import {
  COMMANDS,
  EXIT,
  GLOBAL_FLAGS,
  REMOVED_COMMANDS,
  findCommand,
  getVersion,
  parseInvocation,
  renderHelp,
  setProgramName,
} from "../src/command-registry.mjs";

// `bin/agentlinx.mjs` names the program before it imports this file; the legacy bins do not.
if (typeof globalThis.__agentlinx_program === "string") setProgramName(globalThis.__agentlinx_program);

const REPO_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const VERSION = getVersion();

const HUB_PORT = 47900;
const UDP_DISCOVERY_PORT = 47901;
const LOOPBACK_PROBE_TIMEOUT_MS = 800;
const REMOTE_PROBE_TIMEOUT_MS = 1200;
const UDP_SCAN_WINDOW_MS = 900;
/** Upper bound on a local snapshot RPC: the default rpcTimeoutMs (30 s) is for inspection over a slow link. */
const SNAPSHOT_RPC_TIMEOUT_MS = 10_000;
const TAILSCALE_STATUS_TIMEOUT_MS = 3000;
/** Mirrors ABSOLUTE_TIMEOUT_MS in src/transfer-receiver.ts: a staging dir idle past it cannot be live. */
const ORPHAN_STAGING_IDLE_MS = 120_000;
const MAX_STATUS_BODY_BYTES = 64 * 1024;

// ── Environment resolution ───────────────────────────────────────────────────

function resolveAgentBin() {
  if (process.env.OMP_BIN && existsSync(process.env.OMP_BIN)) return process.env.OMP_BIN;
  if (process.env.PI_BIN && existsSync(process.env.PI_BIN)) return process.env.PI_BIN;

  const candidates = [
    "omp",
    "pi",
    join(homedir(), ".local", "bin", "omp"),
    join(homedir(), ".local", "bin", "pi"),
    "/usr/local/bin/omp",
    "/opt/homebrew/bin/omp",
    "/usr/local/bin/pi",
    "/opt/homebrew/bin/pi",
    join(homedir(), ".bun", "bin", "omp"),
    join(homedir(), ".bun", "bin", "pi"),
  ];

  for (const c of candidates) {
    try {
      execSync(`command -v "${c}"`, { stdio: "ignore" });
      return c;
    } catch {}
  }
  return null;
}

/** Same rule as getOmpDir() in src/identity.ts, reimplemented because this file must run under bare node. */
function resolveOmpDir() {
  if (process.env.AGENTLINX_DIR) return process.env.AGENTLINX_DIR;
  if (process.env.OMP_DIR) return process.env.OMP_DIR;
  const agentlinxDir = join(homedir(), ".agentlinx");
  if (existsSync(agentlinxDir)) return agentlinxDir;
  const ompDir = join(homedir(), ".omp");
  if (existsSync(ompDir)) return ompDir;
  const piDir = join(homedir(), ".pi");
  if (existsSync(piDir)) return piDir;
  return agentlinxDir;
}

/**
 * Mirrors `normalizeNetworkMode()` / `resolveBindPlan()` in `src/config.ts`. This launcher runs
 * under bare `node` and cannot import TypeScript, so the ladder is restated here — and it must
 * agree. F15 made the default `loopback`; a reader that assumed `lan` would tell an operator a
 * hub is reachable off the machine when it is not.
 */
const NETWORK_MODES = ["loopback", "lan", "tailscale"];
const DEFAULT_NETWORK_MODE = "loopback";

function normalizeNetworkMode(value) {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  return NETWORK_MODES.includes(lowered) ? lowered : null;
}

function readLinkConfig() {
  try {
    const file = join(resolveOmpDir(), "link.json");
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

function isLoopbackHost(host) {
  const value = String(host || "").trim().toLowerCase();
  if (value === "localhost" || value === "::1" || value === "[::1]") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  return Boolean(m && Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255);
}

/**
 * Same ladder as `resolveBindPlan`, for the channels this process can see: `OMP_LINK_BIND`,
 * then `OMP_LINK_NETWORK`, then `link.json`, then the default. (`--bind` is a flag of the agent
 * process, not of this CLI, so it cannot be seen here.) An address in `OMP_LINK_BIND` with no
 * stronger mode is the opt-in to `lan`, and it outranks a `loopback` from the weaker channels.
 */
function effectiveNetwork(config) {
  const bindRaw = process.env.AGENTLINX_BIND ?? process.env.OMP_LINK_BIND;
  const bindEnv = typeof bindRaw === "string" ? bindRaw.trim() : "";
  const bindSourceName = process.env.AGENTLINX_BIND !== undefined ? "AGENTLINX_BIND" : "OMP_LINK_BIND";
  const netRaw = process.env.AGENTLINX_NETWORK ?? process.env.OMP_LINK_NETWORK;
  const envMode = normalizeNetworkMode(netRaw);
  const netSourceName = process.env.AGENTLINX_NETWORK !== undefined ? "AGENTLINX_NETWORK" : "OMP_LINK_NETWORK";
  const configMode = normalizeNetworkMode(config?.network);
  let mode = envMode || configMode;
  let source = envMode ? netSourceName : (configMode ? "link.json" : "default");
  if (bindEnv && (!mode || (mode === "loopback" && !isLoopbackHost(bindEnv)))) {
    mode = isLoopbackHost(bindEnv) ? "loopback" : "lan";
    source = bindSourceName;
  }
  return { mode: mode || DEFAULT_NETWORK_MODE, source, bindHost: bindEnv || null };
}

function describeNetwork(effective) {
  const where = effective.source === "default"
    ? `default: "network" is unset or not one of ${NETWORK_MODES.join(", ")}`
    : `from ${effective.source}${effective.bindHost && (effective.source === "AGENTLINX_BIND" || effective.source === "OMP_LINK_BIND") ? ` ${effective.bindHost}` : ""}`;
  return effective.mode === "loopback"
    ? `loopback (this machine only: other machines cannot join; ${where})`
    : `${effective.mode} (reachable from other machines; ${where})`;
}

function resolveTailscaleBin() {
  const candidates = [
    "tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
  ];
  for (const c of candidates) {
    try {
      execSync(`"${c}" version`, { stdio: "ignore" });
      return c;
    } catch {}
  }
  return null;
}

function getTailnetPeers() {
  const bin = resolveTailscaleBin();
  if (!bin) return [];
  try {
    const stdout = execFileSync(bin, ["status", "--json"], {
      encoding: "utf-8",
      timeout: TAILSCALE_STATUS_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const status = JSON.parse(stdout);
    const peers = [];
    const selfIp = status.Self?.TailscaleIPs?.find((ip) => ip.startsWith("100."));
    if (selfIp) peers.push({ host: status.Self.HostName || "localhost", ip: selfIp, isSelf: true });
    for (const p of Object.values(status.Peer || {})) {
      if (!p?.Online) continue;
      const ipv4 = p.TailscaleIPs?.find((ip) => ip.startsWith("100."));
      if (ipv4) peers.push({ host: p.HostName, ip: ipv4, isSelf: false });
    }
    return peers;
  } catch {
    return [];
  }
}

// ── Hub probing (HTTPS; the v5 hub speaks TLS only) ──────────────────────────

/**
 * `/status` is unauthenticated, and everything in it gets printed to a terminal. Keep only
 * bounded printable ASCII so a hostile listener cannot smuggle newlines or ANSI escapes and
 * forge output that looks like it came from this tool. Mirrors src/discovery.ts.
 */
function sanitizeStatusPayload(data) {
  const printable = (value, maxLength) => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > maxLength) return undefined;
    return /^[\x20-\x7E]+$/.test(trimmed) ? trimmed : undefined;
  };
  const fingerprint = (value) => {
    if (typeof value !== "string") return undefined;
    const upper = value.trim().toUpperCase();
    return /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(upper) ? upper : undefined;
  };
  return {
    service: "omp-link",
    protocolVersion: Number(data.protocolVersion) || null,
    roomId: printable(data.roomId, 64),
    principalId: printable(data.principalId, 128),
    spkiFingerprint: fingerprint(data.spkiFingerprint || data.certificateFingerprint),
    transport: printable(data.transport, 16),
  };
}

/**
 * GET /status over HTTPS. The hub presents a self-signed device certificate,
 * so the chain is deliberately not verified here and the result is reported as
 * UNVERIFIED. Discovery is not trust: pinning happens during pairing inside the
 * agent, never in this CLI. NODE_TLS_REJECT_UNAUTHORIZED is never touched.
 */
function probeHubStatus(host, port = HUB_PORT, timeoutMs = REMOTE_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = https.request(
      {
        host,
        port,
        path: "/status",
        method: "GET",
        agent: false,
        rejectUnauthorized: false,
        servername: undefined,
        timeout: timeoutMs,
      },
      (res) => {
        let tlsFingerprint = null;
        let tlsVersion = null;
        try {
          tlsFingerprint = res.socket?.getPeerCertificate?.()?.fingerprint256 || null;
          tlsVersion = res.socket?.getProtocol?.() || null;
        } catch {}

        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk) => {
          if (body.length < MAX_STATUS_BODY_BYTES) body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            done({ reachable: false, error: `HTTP ${res.statusCode}` });
            return;
          }
          let data;
          try {
            data = JSON.parse(body);
          } catch {
            done({ reachable: false, error: "malformed /status payload" });
            return;
          }
          if (data?.service !== "omp-link") {
            done({ reachable: false, error: "listener is not an omp-link hub" });
            return;
          }
          done({
            reachable: true,
            host,
            port,
            status: sanitizeStatusPayload(data),
            tlsFingerprint,
            tlsVersion,
            error: null,
          });
        });
        res.on("error", (err) => done({ reachable: false, error: err.message }));
      },
    );

    req.on("timeout", () => {
      req.destroy();
      done({ reachable: false, error: "timeout" });
    });
    req.on("error", (err) => done({ reachable: false, error: err.code || err.message }));
    req.end();
  });
}

/** The broadcast address of every non-internal IPv4 interface with a private address. */
function subnetBroadcasts() {
  const out = [];
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const net of list || []) {
        if (net.family !== "IPv4" || net.internal || !net.netmask) continue;
        if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(net.address)) continue; // RFC 1918 only
        const ip = net.address.split(".").map(Number);
        const mask = net.netmask.split(".").map(Number);
        out.push(ip.map((b, i) => (b | (~mask[i] & 255)) >>> 0).join("."));
      }
    }
  } catch {}
  return out;
}

/** LAN UDP sweep, same wire strings as src/discovery.ts. */
function udpScan(timeoutMs = UDP_SCAN_WINDOW_MS) {
  return new Promise((resolve) => {
    const found = new Map();
    let socket;
    try {
      socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }

    const finish = () => {
      try {
        socket.close();
      } catch {}
      resolve([...found.values()]);
    };

    socket.on("error", finish);
    socket.on("message", (msg, rinfo) => {
      const text = msg.toString().trim();
      if (!text.startsWith("OMP_LINK_HUB_V5:")) return;
      const port = Number(text.slice("OMP_LINK_HUB_V5:".length)) || HUB_PORT;
      found.set(`${rinfo.address}:${port}`, { host: rinfo.address, port });
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {}
      const payload = Buffer.from("OMP_LINK_DISCOVER");
      // The limited broadcast leaves by one interface only; each attached subnet's own
      // broadcast address reaches the others (same targets as src/discovery.ts).
      for (const target of new Set(["255.255.255.255", ...subnetBroadcasts()])) {
        try {
          socket.send(payload, UDP_DISCOVERY_PORT, target);
        } catch {}
      }
      setTimeout(finish, timeoutMs);
    });
  });
}

// ── Local ownership evidence ─────────────────────────────────────────────────

/**
 * Can this process bind the port right now? A cheap, dependency-free answer to "is anything
 * listening", used when `lsof` is unavailable. Binds loopback only and closes immediately.
 */
function isPortBindable(port) {
  try {
    execFileSync(process.execPath, [
      "-e",
      `const n=require("node:net");const s=n.createServer();`
      + `s.once("error",()=>process.exit(1));`
      + `s.listen(${port},"127.0.0.1",()=>s.close(()=>process.exit(0)));`,
    ], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Who is listening on a TCP port, and can we prove it belongs to this user?
 * Returns a result object; `provable: false` always means "do not touch it".
 */
function inspectPortOwner(port) {
  let out;
  try {
    out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (err) {
    if (err?.code === "ENOENT") {
      // No lsof (common on minimal Linux installs). We cannot attribute the socket to a user,
      // so nothing becomes stoppable — but "is anything there at all" is answerable by trying
      // to bind it ourselves, which is more useful than reporting unknown.
      return {
        listening: isPortBindable(port) ? false : null,
        provable: false,
        pids: [],
        reason: "lsof is not installed, so no process could be attributed to this port",
      };
    }
    return { listening: false, provable: true, pids: [], reason: null };
  }

  const pids = out.split(/\s+/).filter(Boolean).map(Number).filter((p) => Number.isInteger(p) && p > 0);
  if (pids.length === 0) return { listening: false, provable: true, pids: [], reason: null };

  const me = userInfo().username;
  const owners = [];
  for (const pid of pids) {
    let user = null;
    let command = null;
    try {
      const psOut = execFileSync("ps", ["-o", "user=,comm=", "-p", String(pid)], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const match = psOut.match(/^(\S+)\s+(.*)$/);
      if (match) {
        user = match[1];
        command = match[2];
      }
    } catch {}
    owners.push({ pid, user, command, mine: user !== null && user === me });
  }

  const unknown = owners.filter((o) => o.user === null);
  if (unknown.length > 0) {
    return {
      listening: true,
      provable: false,
      pids,
      owners,
      reason: `cannot read the owner of PID ${unknown.map((o) => o.pid).join(", ")}`,
    };
  }
  const foreign = owners.filter((o) => !o.mine);
  if (foreign.length > 0) {
    return {
      listening: true,
      provable: false,
      pids,
      owners,
      reason: `PID ${foreign.map((o) => `${o.pid} (user ${o.user})`).join(", ")} is not owned by ${me}`,
    };
  }
  return { listening: true, provable: true, pids, owners, reason: null };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** `<ompDir>/serve.pid` as written by `omp-link serve`: `<pid>\n`. No file or a non-integer is none. */
function readServePid(ompDir) {
  const pidFile = join(ompDir, "serve.pid");
  let pid = null;
  try {
    const contents = readFileSync(pidFile, "utf8").trim();
    if (contents !== "") {
      const n = Number(contents);
      if (Number.isInteger(n) && n > 0) pid = n;
    }
  } catch {}
  return { pidFile, pid, alive: pid !== null && pidAlive(pid) };
}

// ── Output helpers ───────────────────────────────────────────────────────────

let jsonMode = false;

function emit(text) {
  if (!jsonMode) console.log(text);
}

function emitJson(payload) {
  console.log(JSON.stringify(payload, null, 2));
}

async function confirm(question, flags) {
  if (flags.yes === true) return true;
  if (flags.noInput === true) return false;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function runStatus(flags) {
  const ompDir = resolveOmpDir();
  const configPath = join(ompDir, "link.json");
  let config = null;
  try {
    if (existsSync(configPath)) config = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch {}

  // The live snapshot (S5a): a sibling ask to the hub that answered the probe. Best-effort —
  // when the hub is gone or refuses, the card and the JSON still report what is true locally.
  // The probe here is room-aware (the remembered room's port, else 9900), so a `serve --port 0`
  // hub is still found, exactly as `/link on` finds it.
  const snapshot = await requestLocalHubSnapshot("snapshot_status");
  const probe = snapshot.probe || { reachable: false, error: snapshot.error || "no local hub" };
  const local = probe.reachable
    ? { reachable: true, ...probe.status, tlsFingerprint: probe.tlsFingerprint, tlsVersion: probe.tlsVersion, verified: false }
    : { reachable: false, error: probe.error };
  const hub = snapshot.ok ? snapshot.result : null;
  const peers = hub ? snapshotPeers(hub.peers, snapshot.ownAgentInstanceId) : [];
  const threads = hub ? hub.threads : null;
  const heldCount = hub ? hub.heldCount : null;

  if (flags.json === true) {
    readRpcJson(snapshot, SNAPSHOT_SCHEMAS.status, {
      version: VERSION,
      ompDir,
      config,
      localHub: local,
      serve: readServePid(ompDir),
      hub: hub
        ? {
            role: hub.role,
            roomId: hub.roomId,
            terminalName: hub.terminalName,
            principalId: hub.principalId,
            fingerprint: hub.fingerprint,
            holdEvery: hub.holdEvery,
            listen: Array.isArray(hub.listen) ? hub.listen : null,
            discovery: hub.discovery && typeof hub.discovery === "object" ? hub.discovery : null,
          }
        : null,
      peersCount: hub ? peers.length : null,
      threads,
      heldCount,
      journal: hub ? (hub.journal ?? null) : null,
      audit: hub ? (hub.audit ?? null) : null,
    });
    return readRpcCode(snapshot);
  }

  const rooms = Array.isArray(config?.rooms) ? config.rooms : [];
  const current = rooms.find((r) => r && r.roomId === config?.currentRoomId) || null;

  let upInfo = null;
  try { upInfo = JSON.parse(readFileSync(join(ompDir, "up.json"), "utf8")); } catch {}
  emit(`AgentLinx v${VERSION}`);
  emit(`  State dir : ${ompDir}${existsSync(ompDir) ? "" : "  (missing)"}`);
  emit(`  Room      : ${current ? `"${current.label}" at ${current.endpoint}` : "(none remembered)"}${upInfo?.room ? `, started by \`up\`${upInfo.hub?.loopbackOnly ? " (this computer only)" : ""}` : ""}`);
  emit(`  Known     : ${rooms.length} remembered room(s)`);
  const serve = readServePid(ompDir);
  emit(`  Serve     : ${serve.pid === null ? "none" : serve.alive ? `pid ${serve.pid} (running)` : `pid ${serve.pid} (stale pid file)`}`);
  if (local.reachable) {
    emit(`  Local hub : listening on 127.0.0.1:${snapshot.port ?? HUB_PORT}`);
    emit(`    room            ${local.roomId || "(unnamed)"}`);
    emit(`    protocol        v${local.protocolVersion}`);
    emit(`    TLS             ${local.tlsVersion || "unknown"}`);
    emit(`    SPKI            ${local.spkiFingerprint || "(absent)"} (unverified)`);
  } else {
    emit(`  Local hub : none (${local.error})`);
  }
  if (hub) {
    emit(`  Live      : role ${plainLine(String(hub.role), 24)}, room ${plainLine(String(hub.roomId), 16)}, ${peers.length} peer(s), ${heldCount} held`);
    if (Array.isArray(hub.listen) && hub.listen.length > 0) {
      emit(`  Listen    : ${hub.listen.map((a) => plainLine(String(a), 64)).join(", ")} (port ${snapshot.port ?? HUB_PORT})`);
    }
    emit(`  Agents    : ${peers.length === 0 ? "none connected yet (open an agent app in any repo)" : peers.length}`);
    for (const t of peers) emit(`    - ${plainLine(String(t.name), 48)}${t.workspaceLabel ? ` [${plainLine(String(t.workspaceLabel), 40)}]` : ""}`);
    for (const t of threads || []) {
      const paused = t.held > 0 ? ", 1 held" : t.stopped !== null ? ", stopped" : "";
      emit(`    ${plainLine(String(t.pair?.[0]), 40)} ↔ ${plainLine(String(t.pair?.[1]), 40)}: ${t.count} message(s), ${t.sinceOwner} since owner spoke${paused}`);
    }
  }
  if (flags.verbose === true) {
    emit("");
    emit("  [verbose]");
    emit(`    config file     ${configPath}${existsSync(configPath) ? "" : " (absent)"}`);
    emit(`    terminal name   ${config?.terminalName || "(hostname)"}`);
    emit(`    network mode    ${describeNetwork(effectiveNetwork(config))}`);
    for (const room of rooms) {
      if (!room || typeof room !== "object") continue;
      emit(`    room ${String(room.roomId).slice(0, 8)}…  "${room.label}" at ${room.endpoint}`);
      emit(`      host pin      ${room.hubFingerprint || "(none)"}`);
    }
  }
  emit("");
  if (upInfo?.ui?.url) emit(`Dashboard: ${upInfo.ui.url}`);
  emit(`More: ${cliPrefix()} peers · ${cliPrefix()} held · ${cliPrefix()} devices · stop the room: ${cliPrefix()} down`);
  return readRpcCode(snapshot);
}

async function runScan(flags) {
  if (!jsonMode) emit("Probing loopback, LAN broadcast and Tailnet for omp-link hubs...\n");

  const candidates = new Map();
  candidates.set(`127.0.0.1:${HUB_PORT}`, { host: "127.0.0.1", port: HUB_PORT, source: "loopback" });

  for (const peer of getTailnetPeers()) {
    const key = `${peer.ip}:${HUB_PORT}`;
    if (!candidates.has(key)) {
      candidates.set(key, { host: peer.ip, port: HUB_PORT, source: peer.isSelf ? "tailscale (self)" : "tailscale", name: peer.host });
    }
  }
  for (const hub of await udpScan()) {
    const key = `${hub.host}:${hub.port}`;
    if (!candidates.has(key)) candidates.set(key, { host: hub.host, port: hub.port, source: "lan-udp" });
  }

  const probes = await Promise.all(
    [...candidates.values()].map(async (candidate) => {
      const timeout = candidate.source === "loopback" ? LOOPBACK_PROBE_TIMEOUT_MS : REMOTE_PROBE_TIMEOUT_MS;
      const result = await probeHubStatus(candidate.host, candidate.port, timeout);
      return { candidate, result };
    }),
  );
  const hubs = probes.filter(({ result }) => result.reachable);

  if (flags.json === true) {
    emitJson({
      version: VERSION,
      probed: probes.length,
      verified: false,
      hubs: hubs.map(({ candidate, result }) => ({
        host: candidate.host,
        port: candidate.port,
        source: candidate.source,
        peerName: candidate.name ?? null,
        roomId: result.status.roomId ?? null,
        protocolVersion: result.status.protocolVersion ?? null,
        spkiFingerprint: result.status.spkiFingerprint ?? null,
        tlsFingerprint: result.tlsFingerprint,
        tlsVersion: result.tlsVersion,
      })),
    });
    return EXIT.OK;
  }

  if (hubs.length === 0) {
    emit(`No omp-link hub answered /status (${probes.length} endpoint(s) probed).`);
    emit("Start one from inside the agent: /link create <name>");
    return EXIT.OK;
  }

  emit(`${hubs.length} reachable hub(s) — UNVERIFIED, discovery is not trust:\n`);
  for (const { candidate, result } of hubs) {
    emit(`  ${candidate.host}:${candidate.port}  [${candidate.source}${candidate.name ? `: ${candidate.name}` : ""}]`);
    emit(`    room              ${result.status.roomId || "(unnamed)"}`);
    emit(`    protocol          v${result.status.protocolVersion}`);
    emit(`    TLS               ${result.tlsVersion || "unknown"} (certificate chain NOT validated)`);
    emit(`    SPKI (unverified) ${result.status.spkiFingerprint || "(absent)"}`);
    emit(`    join inside agent /link join ${candidate.host}:${candidate.port}`);
    emit("");
  }
  emit("These fingerprints are claims by an unauthenticated endpoint. Compare them out of band");
  emit("during pairing (/link accept <id> <code>); nothing here establishes trust.");
  return EXIT.OK;
}

function runShared(flags) {
  const ompDir = resolveOmpDir();
  const auditPath = join(ompDir, "audit.log");
  const limit = Math.max(1, Math.min(500, Number.parseInt(String(flags.limit ?? "20"), 10) || 20));

  const SHARE_TYPES = new Set([
    "pairing_approved",
    "pairing_denied",
    "pairing_rejected_invalid_sas",
    "pairing_rejected_missing_sas",
    "pairing_rate_limited",
    "hub_claimed_known_identity_unverified",
    "grant_created",
    "grant_used",
    "grant_revoked",
    "grant_expired",
    "exec_executed",
    "exec_blocked",
    "file_transfer_received",
    "permissions_updated",
    "device_revoked",
    "authorization_denied",
  ]);

  if (!existsSync(auditPath)) {
    if (flags.json === true) {
      emitJson({ auditLog: auditPath, exists: false, entries: [] });
      return EXIT.OK;
    }
    emit(`No audit log at ${auditPath}. Nothing has been shared from this machine yet.`);
    return EXIT.OK;
  }

  const records = [];
  for (const line of readFileSync(auditPath, "utf-8").split("\n")) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (SHARE_TYPES.has(record.type)) records.push(record);
    } catch {}
  }
  const entries = records.slice(-limit);

  if (flags.json === true) {
    emitJson({ auditLog: auditPath, exists: true, total: records.length, shown: entries.length, entries });
    return EXIT.OK;
  }

  emit(`Sharing receipt — ${entries.length} of ${records.length} security event(s) from ${auditPath}\n`);
  if (entries.length === 0) {
    emit("  (no sharing or authorization decisions recorded)");
    return EXIT.OK;
  }
  for (const record of entries) {
    const when = new Date(record.timestamp || 0).toISOString().replace("T", " ").slice(0, 19);
    // permissions_updated / device_revoked key the device as `target`, not `principalId`;
    // hub_claimed_known_identity_unverified names the hub, pairing_rate_limited only an address.
    const who = plainLine(
      record.principalId || record.peerPrincipalId || record.from || record.device || record.target
        || record.hubPrincipalId || record.remoteAddress || "(unknown peer)",
      128,
    );
    // A grant with no digest authorises any command. Older builds wrote no `unbound` field, and
    // every grant they recorded without a digest was unbound too.
    const unbound = record.type === "grant_created" && (record.unbound === true || !record.commandDigest);
    const what = [
      unbound && "UNBOUND: any command",
      record.workspaceId && `workspace=${plainLine(record.workspaceId, 64)}`,
      record.action && `action=${plainLine(record.action, 64)}`,
      // Every field below is peer-authored. A record written by an older build may already hold
      // raw escape sequences, so the renderer strips them too rather than trusting the log.
      record.command && `command=${plainLine(record.command, 60)}`,
      record.filename && `file=${plainLine(record.filename, 128)}`,
      record.reason && `reason=${plainLine(record.reason, 200)}`,
    ]
      .filter(Boolean)
      .join(" ");
    emit(`  ${when}  ${record.type}`);
    emit(`    peer ${who}${what ? `\n    ${what}` : ""}`);
  }
  emit("");
  emit("Revoke a device and all of its grants from inside the agent: /link revoke <device>");
  return EXIT.OK;
}

function identityFingerprintOf(certPem) {
  try {
    const cert = new X509Certificate(certPem);
    const spki = cert.publicKey.export({ format: "der", type: "spki" });
    const digest = createHash("sha256").update(spki).digest("hex").toUpperCase();
    return digest.match(/.{2}/g).join(":");
  } catch {
    return null;
  }
}

async function runDoctor(flags) {
  const ompDir = resolveOmpDir();
  const identityDir = join(ompDir, "identity");
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  const agentBin = resolveAgentBin();
  const tailscaleBin = resolveTailscaleBin();
  const local = await probeHubStatus("127.0.0.1", HUB_PORT, LOOPBACK_PROBE_TIMEOUT_MS);
  const tcpOwner = inspectPortOwner(HUB_PORT);

  const identityFiles = ["device-cert.pem", "device-key.pem"].map((name) => {
    const file = join(identityDir, name);
    let mode = null;
    try {
      mode = existsSync(file) ? (statSync(file).mode & 0o777).toString(8) : null;
    } catch {}
    return { name, path: file, exists: mode !== null, mode };
  });

  // The identity the local CLI presents as a sibling (L7): the same device certificate every
  // terminal on this machine shares. Its fingerprint is the constant to compare against a serve
  // started with a different --omp-dir — a mismatch shows up here before deploy.
  const identityCert = join(identityDir, "device-cert.pem");
  let identityFingerprint = null;
  try {
    if (existsSync(identityCert)) identityFingerprint = identityFingerprintOf(readFileSync(identityCert, "utf8"));
  } catch {}
  const identity = {
    exists: existsSync(identityCert),
    fingerprint: identityFingerprint,
    certPath: identityCert,
  };

  const symlinks = [
    join(homedir(), ".local", "bin", "omp-link"),
    join(homedir(), ".local", "bin", "pi-link"),
    join(homedir(), ".omp", "agent", "extensions", "omp-link"),
    join(homedir(), ".pi", "agent", "extensions", "omp-link"),
  ].map((path) => {
    let state = "absent";
    let target = null;
    try {
      if (lstatSync(path).isSymbolicLink()) {
        target = readlinkSafe(path);
        state = target && existsSync(path) ? "ok" : "dangling";
      } else {
        state = "not-a-symlink";
      }
    } catch {}
    return { path, state, target };
  });

  const linkConfig = readLinkConfig();
  const network = effectiveNetwork(linkConfig);
  const networkMode = network.mode;

  const report = {
    version: VERSION,
    repoDir: REPO_DIR,
    node: process.versions.node,
    nodeSupported: nodeMajor >= 18,
    platform: `${process.platform} ${process.arch}`,
    ompDir,
    ompDirExists: existsSync(ompDir),
    agentBin,
    tailscaleBin,
    // F15: the default is loopback. Reported from the same ladder the hub used to decide, so
    // `doctor` cannot describe a bind that is not in force.
    networkMode,
    defaultNetworkMode: DEFAULT_NETWORK_MODE,
    networkModeSource: network.source === "default" ? "default" : (network.source === "link.json" ? "config" : "env"),
    identityFiles,
    identity,
    symlinks,
    localHub: local.reachable
      ? {
          reachable: true,
          roomId: local.status.roomId ?? null,
          protocolVersion: local.status.protocolVersion ?? null,
          tlsVersion: local.tlsVersion,
          spkiFingerprint: local.status.spkiFingerprint ?? null,
          certificateChainValidated: false,
        }
      : { reachable: false, error: local.error },
    tcpPort: { port: HUB_PORT, ...tcpOwner },
    serve: readServePid(ompDir),
  };

  // Behavior options: what is in force, where it came from, and a fix hint for anything off.
  try {
    const { loadTypeScript } = await import("./ts-loader.mjs");
    const optionsMod = await loadTypeScript(new URL("../src/options.ts", import.meta.url).href, "omp-link");
    const fromFile = optionsMod.loadConfigOptions(ompDir);
    const known = new Set(optionsMod.OPTIONS.map((o) => o.name));
    const findings = [];
    for (const key of Object.keys(fromFile)) {
      if (!known.has(key)) findings.push({ id: "option-unknown", severity: "warn", message: `link.json options.${key} is not an option this version knows`, fix: "Remove it, or run `agentlinx config show --effective` for the names." });
    }
    const effective = optionsMod.effectiveOptions();
    for (const o of effective) {
      if (o.ignored) findings.push({ id: "option-invalid", severity: "warn", message: `${o.name}: ${o.ignored}; ${o.source === "default" ? "the default is in force" : `the ${o.source} value is in force`}`, fix: `Set ${o.env} (or options.${o.name} in link.json) to a valid value; see docs/options.md.` });
    }
    const by = Object.fromEntries(effective.map((o) => [o.name, o]));
    if (by.fileSenders.value.length > 0 && by.inboxDir.value === "") {
      findings.push({ id: "files-inbox-default", severity: "info", message: `this seat accepts files from ${by.fileSenders.value.length} named sender(s) and they land in the state dir's inbox`, fix: "Set inboxDir to where this seat's agent should look, e.g. options.inboxDir." });
    }
    if (by.presence.value === "off") {
      findings.push({ id: "presence-off", severity: "info", message: "presence is off: peers and the owner see this seat as unknown", fix: "Set presence to minimal or full to be visible." });
    }
    if (by.offlineQueueMax.value > 0 && by.offlineQueueMax.source === "default") {
      findings.push({ id: "queue-default", severity: "info", message: "offlineQueueMax is set but only by default", fix: "None needed." });
    }
    // Paired devices whose names overlap: a peer is then reached by a name nobody typed.
    try {
      const identityMod = await loadTypeScript(new URL("../src/identity.ts", import.meta.url).href, "omp-link");
      const devs = [...identityMod.loadPairedDevices(ompDir).values()];
      const norm = (x) => String(x).normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
      for (let i = 0; i < devs.length; i++) {
        for (let j = i + 1; j < devs.length; j++) {
          const a = norm(devs[i].deviceName), b = norm(devs[j].deviceName);
          if (a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`)) {
            findings.push({ id: "name-collision", severity: "warn", message: `paired devices "${plainLine(devs[i].deviceName, 64)}" and "${plainLine(devs[j].deviceName, 64)}" have overlapping names; one of them is reached by a different name than people type`, fix: "agentlinx devices rename <device> <new-name>" });
          }
        }
      }
    } catch {}
    // A running hub also knows which connected agents had to be suffixed with @<fingerprint>.
    try {
      const snap = await requestLocalHubRpc("snapshot_presence", {});
      if (snap.ok && Array.isArray(snap.result.collisions)) {
        for (const c of snap.result.collisions) if (c.kind === "suffixed") findings.push({ id: "name-collision", severity: "warn", message: plainLine(String(c.detail), 240), fix: "agentlinx devices rename <device> <new-name>" });
      }
    } catch {}
    report.options = effective.map((o) => ({ name: o.name, value: o.value, source: o.source, env: o.env }));
    report.findings = findings;
  } catch (err) {
    report.options = [];
    report.findings = [{ id: "options-unreadable", severity: "warn", message: `could not read the options table: ${err?.message || String(err)}`, fix: "Reinstall AgentLinx." }];
  }

  if (flags.json === true) {
    emitJson(report);
    return report.nodeSupported ? EXIT.OK : EXIT.UNAVAILABLE;
  }

  emit(`omp-link doctor — measured values only\n`);
  emit(`  version           ${report.version}`);
  emit(`  repo              ${report.repoDir}`);
  emit(`  node              ${report.node}${report.nodeSupported ? "" : "  (UNSUPPORTED: needs >= 18)"}`);
  emit(`  platform          ${report.platform}`);
  emit(`  state dir         ${report.ompDir}${report.ompDirExists ? "" : "  (missing)"}`);
  emit(`  agent binary      ${report.agentBin || "(not found: install omp or set OMP_BIN)"}`);
  emit(`  tailscale         ${report.tailscaleBin || "(not found)"}`);
  emit(`  network mode      ${describeNetwork(network)}`);
  if (networkMode === "loopback") {
    emit("                      To allow LAN peers set networkMode lan (\"network\": \"lan\" in link.json)");
    emit("                      or pass --bind <addr> when launching the terminal.");
  }
  emit("");
  emit("  identity:");
  for (const file of identityFiles) {
    emit(`    ${file.name}${" ".repeat(Math.max(1, 18 - file.name.length))}${file.exists ? `mode ${file.mode}` : "absent (created on first use)"}`);
  }
  emit(`    sibling fp     ${report.identity.fingerprint ?? "absent (created on first CLI use)"}`);
  emit("");
  emit("  install links:");
  for (const link of symlinks) emit(`    ${link.state.padEnd(13)} ${link.path}${link.target ? ` -> ${link.target}` : ""}`);
  emit("");
  emit(`  tcp ${HUB_PORT}:`);
  if (report.tcpPort.listening === false) {
    emit("    nothing listening");
  } else if (report.tcpPort.listening === null) {
    emit(`    unknown (${report.tcpPort.reason})`);
  } else {
    for (const owner of report.tcpPort.owners || []) {
      emit(`    pid ${owner.pid} user ${owner.user || "?"} cmd ${owner.command || "?"}${owner.mine ? " (this user)" : ""}`);
    }
    if (!report.tcpPort.provable) emit(`    ownership NOT proven: ${report.tcpPort.reason}`);
  }
  if (local.reachable) {
    emit(`    /status answered: room ${local.status.roomId || "(unnamed)"}, protocol v${local.status.protocolVersion}, ${local.tlsVersion || "TLS?"}`);
    emit(`    certificate chain NOT validated by this probe (self-signed by design)`);
  } else {
    emit(`    /status did not answer (${local.error})`);
  }
  emit("");
  emit(`  serve:`);
  if (report.serve.pid === null) {
    emit("    none");
  } else {
    emit(`    pid ${report.serve.pid} (${report.serve.alive ? "running" : "stale pid file"})`);
  }
  emit(`    pid file ${report.serve.pidFile}`);
  emit("");
  emit("");
  emit("  options:");
  for (const o of report.options) emit(`    ${o.name.padEnd(20)} ${String(o.value === "" ? "(unset)" : o.value).padEnd(10)} ${o.source}`);
  for (const f of report.findings) {
    emit(`  ${f.severity === "warn" ? "!" : "-"} ${f.message}`);
    emit(`      fix: ${f.fix}`);
  }
  emit("");
  emit("  Note: the hub terminates TLS and routes every message. There is no client-to-client");
  emit("  end-to-end encryption; see SECURITY.md section 1.");
  return report.nodeSupported ? EXIT.OK : EXIT.UNAVAILABLE;
}

function readlinkSafe(path) {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** Collect the link-owned leftovers this CLI is allowed to touch. */
function collectCleanupTargets() {
  const targets = [];
  const ompDir = resolveOmpDir();

  for (const configPath of [join(ompDir, "link.json"), join(homedir(), ".omp", "link.json"), join(homedir(), ".pi", "link.json")]) {
    if (targets.some((t) => t.path === configPath)) continue;
    try {
      if (!existsSync(configPath)) continue;
      const config = JSON.parse(readFileSync(configPath, "utf-8"));
      if (typeof config.hub === "string" && config.hub) {
        targets.push({
          kind: "cached-hub",
          path: configPath,
          detail: `cached hub "${config.hub}"`,
          needsProbe: config.hub,
        });
      }
    } catch {}
  }

  const inboxRoot = join(ompDir, "inbox");
  if (existsSync(inboxRoot)) {
    const now = Date.now();
    const walk = (dir, depth) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = join(dir, entry.name);
        const owner = /^rx-(\d+)-/.exec(entry.name);
        if (!owner) {
          if (depth < 2) walk(full, depth + 1);
          continue;
        }
        const pid = Number(owner[1]);
        if (pidAlive(pid)) continue;
        let idleMs = 0;
        try {
          idleMs = now - statSync(full).mtimeMs;
        } catch {
          continue;
        }
        if (idleMs <= ORPHAN_STAGING_IDLE_MS) continue;
        targets.push({
          kind: "orphan-staging",
          path: full,
          detail: `owner pid ${pid} is gone, idle ${Math.round(idleMs / 1000)}s`,
        });
      }
    };
    walk(inboxRoot, 0);
  }

  const ownedLinks = [
    join(homedir(), ".local", "bin", "omp-link"),
    join(homedir(), ".local", "bin", "pi-link"),
    join(homedir(), ".omp", "agent", "extensions", "omp-link"),
    join(homedir(), ".omp", "extensions", "omp-link"),
    join(homedir(), ".pi", "agent", "extensions", "omp-link"),
    join(homedir(), ".pi", "extensions", "omp-link"),
    join(homedir(), ".omp", "agent", "skills", "omp-link"),
    join(homedir(), ".pi", "agent", "skills", "omp-link"),
    join(homedir(), ".omp", "agent", "extensions", "pi-link"),
    join(homedir(), ".pi", "agent", "extensions", "pi-link"),
    join(homedir(), ".omp", "extensions", "pi-link"),
    join(homedir(), ".pi", "extensions", "pi-link"),
  ];
  for (const path of ownedLinks) {
    try {
      if (!lstatSync(path).isSymbolicLink()) continue;
      if (existsSync(path)) continue;
      targets.push({ kind: "dead-symlink", path, detail: "symlink target no longer exists" });
    } catch {}
  }

  return targets;
}

async function runCleanup(flags) {
  const apply = flags.apply === true;
  const targets = collectCleanupTargets();

  // A cached hub entry is only stale when nothing answers at that endpoint.
  for (const target of targets) {
    if (target.kind !== "cached-hub") continue;
    const endpoint = String(target.needsProbe).replace(/^wss?:\/\//, "");
    const [host, port] = endpoint.split(":");
    const probe = await probeHubStatus(host || "127.0.0.1", Number(port) || HUB_PORT, REMOTE_PROBE_TIMEOUT_MS);
    target.stale = !probe.reachable;
    target.detail = probe.reachable
      ? `cached hub "${target.needsProbe}" is live — kept`
      : `cached hub "${target.needsProbe}" does not answer (${probe.error})`;
  }
  const actionable = targets.filter((t) => t.kind !== "cached-hub" || t.stale === true);

  const owner = inspectPortOwner(HUB_PORT);
  const hubProbe = owner.listening ? await probeHubStatus("127.0.0.1", HUB_PORT, LOOPBACK_PROBE_TIMEOUT_MS) : { reachable: false };
  const portTarget = {
    port: HUB_PORT,
    listening: owner.listening,
    isOmpLinkHub: hubProbe.reachable === true,
    ownershipProven: owner.provable === true && owner.listening === true,
    pids: owner.pids || [],
    reason:
      owner.listening === false
        ? "nothing is listening"
        : owner.provable !== true
          ? owner.reason
          : hubProbe.reachable !== true
            ? "the listener did not answer /status as an omp-link hub"
            : null,
  };
  const stoppable = portTarget.listening === true && portTarget.isOmpLinkHub && portTarget.ownershipProven;

  if (flags.json === true) {
    const performed = apply ? await applyCleanup(actionable) : [];
    emitJson({
      mode: apply ? "apply" : "preview",
      targets: actionable.map((t) => ({ kind: t.kind, path: t.path, detail: t.detail })),
      skipped: targets.filter((t) => !actionable.includes(t)).map((t) => ({ kind: t.kind, path: t.path, detail: t.detail })),
      port: { ...portTarget, stoppable },
      performed,
    });
    return EXIT.OK;
  }

  emit(apply ? "omp-link cleanup — applying\n" : "omp-link cleanup — preview only, nothing will be changed\n");

  if (actionable.length === 0) {
    emit("  No link-owned leftovers found.");
  } else {
    for (const target of actionable) {
      const verb = target.kind === "cached-hub" ? "clear" : "remove";
      emit(`  [${target.kind}] ${verb} ${target.path}`);
      emit(`      ${target.detail}`);
    }
  }
  for (const kept of targets.filter((t) => !actionable.includes(t))) {
    emit(`  [keep] ${kept.path}`);
    emit(`      ${kept.detail}`);
  }

  emit("");
  emit(`  tcp ${HUB_PORT}:`);
  if (portTarget.listening === false) {
    emit("      nothing listening — nothing to reclaim");
  } else if (!stoppable) {
    emit(`      REFUSING to stop it: ${portTarget.reason}`);
    emit("      This CLI never signals a process it cannot prove is an omp-link hub owned by you.");
  } else {
    emit(`      omp-link hub on pid ${portTarget.pids.join(", ")} (owned by ${userInfo().username})`);
    emit(`      room "${hubProbe.status?.roomId || "(unnamed)"}", protocol v${hubProbe.status?.protocolVersion}`);
    emit("      Stopping it drops every peer joined to this machine.");
    if (!apply) emit("      Re-run with --apply --yes to stop it.");
  }

  if (!apply) {
    emit("");
    emit("  Nothing was changed. Re-run with --apply to act on the items above.");
    return EXIT.OK;
  }

  const performed = await applyCleanup(actionable);
  for (const entry of performed) {
    emit(`  ${entry.ok ? "done" : "failed"}: ${entry.kind} ${entry.path}${entry.error ? ` (${entry.error})` : ""}`);
  }

  if (stoppable) {
    const agreed = await confirm(`  Stop the omp-link hub on pid ${portTarget.pids.join(", ")}?`, flags);
    if (!agreed) {
      emit(
        flags.noInput === true
          ? "  Skipped stopping the hub: --no-input was given and --yes was not."
          : "  Skipped stopping the hub.",
      );
      return EXIT.REFUSED;
    }
    for (const pid of portTarget.pids) {
      try {
        process.kill(pid, "SIGTERM");
        emit(`  done: sent SIGTERM to pid ${pid}`);
      } catch (err) {
        emit(`  failed: could not signal pid ${pid} (${err.message})`);
      }
    }
  }

  return EXIT.OK;
}

/**
 * Invariant 17's `atomicWriteSecureFile`, re-implemented because this file must run under bare
 * `node` and cannot import the TypeScript helper. `link.json` has a second writer — `saveConfig`
 * inside a live terminal — so a plain `writeFileSync` here is observable truncated by a reader
 * and either write can silently drop the other's content.
 */
function atomicWriteSecureFileSync(filePath, content) {
  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {}
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

async function applyCleanup(targets) {
  const performed = [];
  for (const target of targets) {
    try {
      if (target.kind === "cached-hub") {
        const config = JSON.parse(readFileSync(target.path, "utf-8"));
        delete config.hub;
        atomicWriteSecureFileSync(target.path, `${JSON.stringify(config, null, 2)}\n`);
      } else if (target.kind === "orphan-staging") {
        rmSync(target.path, { recursive: true, force: true });
      } else if (target.kind === "dead-symlink") {
        rmSync(target.path, { force: true });
      }
      performed.push({ kind: target.kind, path: target.path, ok: true, error: null });
    } catch (err) {
      performed.push({ kind: target.kind, path: target.path, ok: false, error: err.message });
    }
  }
  return performed;
}

/**
 * `update` runs three steps that execute code: `git pull` (hooks, filters), `npm install` (every
 * dependency's lifecycle scripts) and `setup.sh`. None of them inherit the ambient environment.
 * Mirrors `safeGitExecFile` in src/inspection.ts (invariant 16), re-implemented because this file
 * runs under bare `node` and cannot import the TypeScript helper.
 *
 * Two deliberate differences from `safeGitExecFile`: the directory of the running `node` is kept
 * on PATH (an nvm/volta install has no npm anywhere else, and dropping it would break update on
 * a normal machine), and the user's own git config is left alone — `GIT_CONFIG_GLOBAL=/dev/null`
 * is right for read-only inspection but would strip the credential helper this pull may need.
 * What is dropped is what another process can inject into this one.
 */
const SAFE_ENV = (() => {
  const env = { ...process.env };
  const injected = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_EXEC_PATH",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
  ];
  for (const key of Object.keys(env)) {
    if (injected.includes(key) || key.startsWith("GIT_CONFIG")) delete env[key];
  }
  env.PATH = [
    ...new Set([dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
  ].join(":");
  return env;
})();

/** Remote-controlled text — a remote URL, a commit subject — printed to a terminal. */
function plainLine(value, maxLength = 160) {
  const stripped = String(value).replace(/[^\x20-\x7E]/g, "");
  return stripped.length > maxLength ? `${stripped.slice(0, maxLength - 3)}...` : stripped;
}

/** A git query whose output this command reads. Returns null when git refuses. */
function gitCapture(args) {
  try {
    return execFileSync("git", args, {
      cwd: REPO_DIR,
      encoding: "utf-8",
      env: SAFE_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

async function runUpdate(flags) {
  if (!existsSync(join(REPO_DIR, ".git"))) {
    emit(`No git checkout at ${REPO_DIR}. Extract the new version and run ./setup.sh.`);
    return EXIT.UNAVAILABLE;
  }
  if (flags.json === true) {
    emitJson({ error: "update streams subprocess output and does not support --json" });
    return EXIT.USAGE;
  }

  // Say where the code is about to come from before fetching any of it. An update is the one
  // command here that runs whatever the remote hands back, so the remote is part of the prompt.
  const remoteUrl = gitCapture(["remote", "get-url", "origin"]);
  if (!remoteUrl) {
    console.error(`${REPO_DIR} has no 'origin' remote. Add one, or update by hand.`);
    return EXIT.UNAVAILABLE;
  }
  const branch = gitCapture(["rev-parse", "--abbrev-ref", "HEAD"]) || "HEAD";
  emit(`Updating omp-link in ${REPO_DIR}`);
  emit(`  remote origin: ${plainLine(remoteUrl)}`);
  emit(`  current HEAD:  ${plainLine(gitCapture(["rev-parse", "--short", "HEAD"]) || "unknown")} (${plainLine(branch, 64)})`);
  emit("");

  // `git pull --rebase --autostash` rewrites the working tree. On a dirty checkout it can stop
  // mid-rebase and leave the local work in a stash, so it is never done without consent.
  let dirty = "";
  try {
    dirty = execFileSync("git", ["status", "--porcelain"], {
      cwd: REPO_DIR,
      encoding: "utf-8",
      env: SAFE_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    console.error(`Cannot read the git status of ${REPO_DIR}: ${err.message}`);
    return EXIT.ERROR;
  }
  if (dirty) {
    const changed = dirty.split("\n");
    emit(`${REPO_DIR} has ${changed.length} uncommitted change(s):`);
    for (const line of changed.slice(0, 10)) emit(`  ${plainLine(line.trim())}`);
    if (changed.length > 10) emit(`  ... and ${changed.length - 10} more`);
    emit("");
    emit("  Updating runs `git pull --rebase --autostash`, which rebases these changes and can");
    emit("  stop mid-conflict with your work in a stash.");
    const agreed = await confirm("  Update anyway?", flags);
    if (!agreed) {
      emit(
        flags.noInput === true
          ? "  Refused: the checkout is dirty, --no-input was given and --yes was not."
          : "  Nothing was changed. Commit or stash your work first, then re-run.",
      );
      return EXIT.REFUSED;
    }
    emit("");
  }

  // Fetch first: the pull is then a local fast-forward of commits already shown below.
  emit("Fetching origin...");
  try {
    execFileSync("git", ["fetch", "--quiet", "origin"], { cwd: REPO_DIR, stdio: "inherit", env: SAFE_ENV });
  } catch (err) {
    console.error(`Fetch failed: ${err.message}`);
    return EXIT.ERROR;
  }

  const upstream =
    gitCapture(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]) ||
    (gitCapture(["rev-parse", "--verify", "--quiet", `origin/${branch}`]) ? `origin/${branch}` : null);
  const incoming = upstream ? gitCapture(["log", "--oneline", "--no-decorate", "--no-color", `HEAD..${upstream}`]) : null;

  if (!upstream || incoming === null) {
    emit(`  Cannot list what would be pulled: no upstream branch resolves for '${plainLine(branch, 64)}'.`);
    const agreed = await confirm("  Pull anyway, without seeing the incoming commits?", flags);
    if (!agreed) {
      emit("  Nothing was changed.");
      return EXIT.REFUSED;
    }
  } else if (incoming === "") {
    emit(`  Already up to date with ${plainLine(upstream, 64)}. Re-running the installer.`);
  } else {
    const commits = incoming.split("\n");
    emit(`  Incoming: HEAD..${plainLine(upstream, 64)} — ${commits.length} commit(s)`);
    for (const line of commits.slice(0, 20)) emit(`    ${plainLine(line)}`);
    if (commits.length > 20) emit(`    ... and ${commits.length - 20} more`);
    emit("");
    emit("  Applying them runs their code: git hooks, every dependency lifecycle script that");
    emit("  `npm install` triggers, and setup.sh.");
    const agreed = await confirm("  Apply?", flags);
    if (!agreed) {
      emit(
        flags.noInput === true
          ? "  Refused: there are incoming commits, --no-input was given and --yes was not."
          : "  Nothing was changed.",
      );
      return EXIT.REFUSED;
    }
  }

  emit("");
  try {
    execFileSync("git", ["pull", "--rebase", "--autostash"], { cwd: REPO_DIR, stdio: "inherit", env: SAFE_ENV });
    execFileSync("npm", ["install", "--silent"], { cwd: REPO_DIR, stdio: "inherit", env: SAFE_ENV });
    const setupScript = join(REPO_DIR, "setup.sh");
    if (existsSync(setupScript)) execFileSync("bash", [setupScript], { stdio: "inherit", env: SAFE_ENV });
    // getVersion() caches at first call, so it still holds the pre-update number here.
    let installed = "unknown";
    try {
      installed = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf-8")).version || "unknown";
    } catch {}
    emit(`omp-link updated (now v${installed}).`);
    return EXIT.OK;
  } catch (err) {
    console.error(`Update failed: ${err.message}`);
    return EXIT.ERROR;
  }
}

// ── Serve (headless hub) ──────────────────────────────────────────────────────

/** `--port` / `--hold-every` as an integer in range, or null with a sentence printed. */
function integerFlag(value, min, max, name, accepted) {
  if (value === undefined || value === null || value === "") return { ok: true, value: undefined };
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { ok: false, error: `${name} accepts ${accepted}.` };
  }
  return { ok: true, value: n };
}

async function runServe(flags) {
  // Validation before any TypeScript is loaded: `omp-link status` and a typo'd flag alike
  // must not pay for the loader, and exit 2 must come back in milliseconds.
  const rawNetwork = typeof flags.network === "string" ? flags.network : undefined;
  const networkMode = rawNetwork === undefined ? undefined : normalizeNetworkMode(rawNetwork);
  if (rawNetwork !== undefined && networkMode === null) {
    console.error(`--network accepts one of: ${NETWORK_MODES.join(", ")}.`);
    return EXIT.USAGE;
  }
  // 0 is "never hold, never stop" (LinkNode's holdEvery 0, the S3 behaviour); 1..49 hold.
  const hold = integerFlag(flags.holdEvery ?? (await optionFallback("holdEvery")), 0, 49, "--hold-every", "an integer from 0 (never hold) to 49");
  if (!hold.ok) {
    console.error(hold.error);
    return EXIT.USAGE;
  }
  const port = integerFlag(flags.port, 0, 65535, "--port", "an integer from 0 to 65535");
  if (!port.ok) {
    console.error(port.error);
    return EXIT.USAGE;
  }

  const { loadTypeScript } = await import("./ts-loader.mjs");
  const { startServe } = await loadTypeScript(new URL("../src/serve.ts", import.meta.url).href, "omp-link");
  let handle;
  try {
    handle = await startServe({
      networkMode,
      room: typeof flags.room === "string" ? flags.room : undefined,
      terminalName: typeof flags.name === "string" ? flags.name : undefined,
      holdEvery: hold.value,
      port: port.value,
      allowAnyInterface: flags.allowAnyInterface === true,
      bindHost: typeof flags.bind === "string" && flags.bind.trim() ? flags.bind.trim() : undefined,
      json: flags.json === true,
      // --omp-dir wins over OMP_DIR (L7): a serve that forgets the dedicated state dir would
      // mint a second identity under ~/.omp, and every sibling verb would then be a stranger.
      customOmpDir: typeof flags.ompDir === "string" && flags.ompDir.trim()
        ? flags.ompDir.trim()
        : undefined,
    });
  } catch (err) {
    const code = err && typeof err.exitCode === "number"
      && (err.exitCode === EXIT.UNAVAILABLE || err.exitCode === EXIT.REFUSED)
      ? err.exitCode
      : EXIT.ERROR;
    console.error(err && err.message ? err.message : String(err));
    return code;
  }
  return await handle.done;
}

// ── Local hub snapshots (read API, S5a) ──────────────────────────────────────

/**
 * Snapshot schema names. A schemaVersion is bumped only when an existing field changes
 * meaning or disappears; adding fields keeps the same version.
 */
const SNAPSHOT_SCHEMAS = Object.freeze({
  status: Object.freeze({ schema: "omp-link.status", schemaVersion: 1 }),
  peers: Object.freeze({ schema: "omp-link.peers", schemaVersion: 1 }),
  held: Object.freeze({ schema: "omp-link.held", schemaVersion: 1 }),
  presence: Object.freeze({ schema: "agentlinx.presence", schemaVersion: 1 }),
  receipt: Object.freeze({ schema: "agentlinx.receipt", schemaVersion: 1 }),
  devices: Object.freeze({ schema: "omp-link.devices", schemaVersion: 1 }),
  pairing: Object.freeze({ schema: "omp-link.pairing", schemaVersion: 1 }),
  write: Object.freeze({ schema: "omp-link.write", schemaVersion: 1 }),
});

/**
 * A read that no hub answered is not "an empty room": callers must not mistake an absent hub for
 * zero peers or holds. `connected` says whether ANY hub answered; `ok` is the RPC verdict.
 */
function readRpcCode(snap) {
  if (snap.ok) return EXIT.OK;
  return snap.connected ? EXIT.REFUSED : EXIT.UNAVAILABLE;
}

/** Read-snapshot JSON envelope; `reason` is the stable no-hub marker, null otherwise. */
function readRpcJson(snap, schema, fields) {
  const doc = {
    schema: schema.schema,
    schemaVersion: schema.schemaVersion,
    ts: Date.now(),
    connected: snap.connected,
    ok: snap.ok === true,
    error: snap.ok ? null : snap.error,
    reason: snap.connected ? null : "no-hub",
  };
  emitJson({ ...doc, ...fields });
}

/**
 * The hub's own descriptor (`isSelf`), the snapshot's own transient connection and verified
 * local-sibling connections (`ephemeral`, marked on the hub) are not peers; the list a caller
 * sees is the room minus those three.
 */
function snapshotPeers(list, ownAgentInstanceId) {
  return (Array.isArray(list) ? list : []).filter(
    (t) => t && t.isSelf !== true && t.ephemeral !== true && t.agentInstanceId !== ownAgentInstanceId,
  );
}

/**
 * Ask the local hub for one snapshot over the sibling RPC path. The CLI runs under this
 * machine's own identity, so the hub admits it without pairing (invariant 10) and the
 * `snapshot_*` owner gate (S5a) serves it; any other caller is refused there and audited.
 * Never throws: every failure is a `{connected, ok, error}` result.
 */
async function requestLocalHubSnapshot(action) {
  return requestLocalHubRpc(action, {});
}

/**
 * One sibling ask to the local hub over RPC, for read snapshots and S5b's owner write
 * actions alike. The hub answers only a terminal of its own device (the owner gate); every
 * other caller is refused there and the refusal is audited, exactly like the `thread_*`
 * actions. Never throws: every failure is a `{connected, ok, error}` result.
 */
async function requestLocalHubRpc(action, params) {
  let mod;
  let discoveryMod;
  try {
    const { loadTypeScript } = await import("./ts-loader.mjs");
    mod = await loadTypeScript(new URL("../src/link-node.ts", import.meta.url).href, "omp-link");
    discoveryMod = await loadTypeScript(new URL("../src/discovery.ts", import.meta.url).href, "omp-link");
  } catch (err) {
    return { connected: false, ok: false, error: `cannot load omp-link sources: ${err?.message || String(err)}` };
  }
  const ompDir = resolveOmpDir();
  let node;
  try {
    // `terminalName` must not collide with a live sibling's name; the pid guarantees a new one.
    node = new mod.LinkNode({ port: 0, customOmpDir: ompDir, terminalName: `omp-link-cli-${process.pid}` });
  } catch (err) {
    return { connected: false, ok: false, error: `cannot create a link node: ${err?.message || String(err)}` };
  }

  const ownAgentInstanceId = node.agentInstanceId;
  let probeInfo = null;
  try {
    const config = readLinkConfig();
    const current = Array.isArray(config?.rooms)
      ? (config.rooms.find((r) => r && r.roomId === config.currentRoomId) || null)
      : null;
    const safeRoom = current && current.hubPrincipalId && current.endpoint
      ? current
      : { hubPrincipalId: "", endpoint: "" };
    const port = discoveryMod.localHubProbePort(safeRoom, node.identity.principalId);
    let probeHost = "127.0.0.1";
    if (safeRoom.hubPrincipalId === node.identity.principalId && typeof safeRoom.endpoint === "string") {
      const hostPart = safeRoom.endpoint.replace(/^(wss?|https?):\/\//i, "").replace(/:\d+$/, "");
      if (isLoopbackHost(hostPart)) probeHost = hostPart;
    }
    const probe = await probeHubStatus(probeHost, port, LOOPBACK_PROBE_TIMEOUT_MS);
    if (!probe.reachable) {
      return {
        connected: false,
        ok: false,
        error: `no local hub answered /status on ${probeHost}:${port} (${probe.error}); start one with "agentlinx serve" or in the agent`,
        port,
        probe: { reachable: false, error: probe.error },
      };
    }
    probeInfo = {
      reachable: true,
      status: probe.status,
      tlsFingerprint: probe.tlsFingerprint,
      tlsVersion: probe.tlsVersion,
    };
    const outcome = await node.connectToHub(`wss://${probeHost}:${port}`, node.identity.fingerprint);
    if (outcome.state !== "authenticated") {
      return { connected: true, ok: false, error: "the local hub did not admit this terminal as a sibling", port, probe: probeInfo };
    }
    // Address the hub itself, by the principal it published: for a sibling terminal that is
    // this device's own principal, and for any other authenticated device it is the hub's — so
    // a refusal comes back from the hub's owner gate (audited there) instead of routing the
    // request back to the caller's own connection.
    const to = probe.status?.principalId || node.identity.principalId;
    const res = await withTimeout(
      node.executeRemoteRpc(to, action, params || {}),
      SNAPSHOT_RPC_TIMEOUT_MS,
      `${action} timed out after ${SNAPSHOT_RPC_TIMEOUT_MS / 1000}s`,
    );
    return {
      connected: true,
      ok: res.ok === true,
      result: res.ok ? (res.result ?? null) : null,
      error: res.ok ? null : (res.error || `${action} was refused`),
      ownAgentInstanceId,
      port,
      probe: probeInfo,
    };
  } catch (err) {
    return { connected: true, ok: false, error: `snapshot failed: ${err?.message || String(err)}`, probe: probeInfo };
  } finally {
    try { await node.stop(); } catch {}
  }
}

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref?.()),
  ]);
}

/** `status <name>` / `status --all`: what each agent last said about itself, from the hub's records. */
async function runPresence(flags, positionals) {
  const snap = await requestLocalHubRpc("snapshot_presence", {});
  const all = snap.ok && Array.isArray(snap.result.presence) ? snap.result.presence : [];
  const want = positionals[0];
  const rows = want ? all.filter((r) => r.name === want) : all;
  const collisions = snap.ok && Array.isArray(snap.result.collisions) ? snap.result.collisions : [];
  if (flags.json === true) {
    readRpcJson(snap, SNAPSHOT_SCHEMAS.presence, { presence: rows, collisions });
    return want && snap.ok && rows.length === 0 ? EXIT.ERROR : readRpcCode(snap);
  }
  if (!snap.ok) {
    emit(`No local hub snapshot: ${snap.error}`);
    return readRpcCode(snap);
  }
  if (rows.length === 0) {
    emit(want ? `No agent named "${plainLine(want, 64)}" is in the room.` : "No agent is in the room.");
    return want ? EXIT.ERROR : EXIT.OK;
  }
  for (const r of rows) {
    if (r.state === "unknown" && typeof r.note === "string") {
      emit(`  ${[plainLine(String(r.name), 64), plainLine(r.note, 80), r.client_version ? `client ${plainLine(String(r.client_version), 32)}` : null, "connected"].filter(Boolean).join(" · ")}`);
      continue;
    }
    const age = typeof r.updated_at === "number" ? `${Math.max(0, Math.round((Date.now() - r.updated_at) / 1000))}s ago` : "never";
    const bits = [
      plainLine(String(r.name), 64),
      String(r.state),
      r.model ? plainLine(String(r.model), 64) : null,
      typeof r.context_used_pct === "number" ? `ctx ${r.context_used_pct}%` : null,
      `updated ${age}`,
      r.connected ? "connected" : "not connected",
      r.stale ? "STALE" : null,
      r.client_version ? `client ${plainLine(String(r.client_version), 32)}` : null,
    ].filter(Boolean);
    emit(`  ${bits.join(" · ")}`);
  }
  for (const c of collisions) emit(`  WARNING name collision: ${plainLine(String(c.detail), 240)}`);
  return EXIT.OK;
}

/**
 * This seat's own record of a message it sent (`receipts.json` in its state directory): the
 * accepted send plus every hub receipt it saw. Read here, in the CLI process, because a sender
 * on another machine has no hub to ask and answering must not wake anyone.
 */
function readOwnReceipt(dir, id) {
  try {
    const doc = JSON.parse(readFileSync(join(dir, "receipts.json"), "utf-8"));
    const entries = Array.isArray(doc?.entries) ? doc.entries : [];
    const entry = entries.find((e) => e && e.id === id);
    return entry && Array.isArray(entry.events) ? entry : null;
  } catch {
    return null;
  }
}

/** The last state in the sender's own record, with the same precedence the hub uses. */
function ownReceiptStatus(entry) {
  const states = new Set(entry.events.map((e) => e && e.state));
  if (states.has("rejected")) return "rejected";
  if (states.has("expired")) return "expired";
  if (states.has("read")) return "read";
  if (states.has("held") && !states.has("delivered")) return "held";
  const last = entry.events[entry.events.length - 1];
  return last ? String(last.state) : "accepted";
}

/** `receipts <id>`: the states one message has reached. Never its text. */
async function runReceipts(flags, positionals) {
  const id = positionals[0];
  const own = readOwnReceipt(resolveOmpDir(), id);
  const snap = await requestLocalHubRpc("snapshot_receipt", { id });
  // The hub's record is the fuller one when it is this machine's; otherwise the sender's own
  // file is the whole answer and no connection is needed.
  if (!snap.ok && own) {
    const status = ownReceiptStatus(own);
    if (flags.json === true) {
      emitJson({ receipt: { id: own.id, to: own.to, status, sent_at: own.sentAt, events: own.events } });
      return EXIT.OK;
    }
    emit(`${plainLine(String(own.id), 64)}: to ${plainLine(String(own.to), 64)}: ${status}`);
    for (const e of own.events) {
      const why = e.reason ? ` (${plainLine(String(e.reason), 80)})` : "";
      const rel = e.releases ? `; released when ${plainLine(String(e.releases), 120)}` : "";
      emit(`  ${new Date(e.at).toISOString()}  ${e.state}${why}${rel}`);
    }
    return EXIT.OK;
  }
  if (flags.json === true) {
    readRpcJson(snap, SNAPSHOT_SCHEMAS.receipt, { receipt: snap.ok ? snap.result : null });
    return snap.ok ? EXIT.OK : (snap.connected ? EXIT.ERROR : readRpcCode(snap));
  }
  if (!snap.ok) {
    emit(snap.connected ? `No such message: ${snap.error}` : `No local hub snapshot: ${snap.error}`);
    return snap.connected ? EXIT.ERROR : readRpcCode(snap);
  }
  const r = snap.result;
  emit(`${plainLine(String(r.id), 64)}: ${plainLine(String(r.from), 64)} → ${plainLine(String(r.to), 64)}: ${r.status}`);
  for (const e of r.events) {
    const why = e.reason ? ` (${plainLine(String(e.reason), 80)})` : "";
    const rel = e.releases ? `; released when ${plainLine(String(e.releases), 120)}` : "";
    emit(`  ${new Date(e.at).toISOString()}  ${e.state}${why}${rel}`);
  }
  return EXIT.OK;
}

/** The directories a Claude Code hook should write into: the named one, or every room on this machine. */
function presenceHookDirs() {
  if (process.env.AGENTLINX_DIR) return [process.env.AGENTLINX_DIR];
  if (process.env.OMP_DIR) return [process.env.OMP_DIR];
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  try {
    const doc = JSON.parse(readFileSync(join(xdg, "agentlinx", "rooms.json"), "utf-8"));
    const dirs = (Array.isArray(doc.rooms) ? doc.rooms : [])
      .map((r) => (typeof r?.dir === "string" ? r.dir.replace(/^~(?=$|\/)/, homedir()) : null))
      .filter(Boolean);
    if (dirs.length > 0) return dirs;
  } catch {}
  return [resolveOmpDir()];
}

/** What the Claude Code hooks run. Silent and never failing: a presence hook must not break a prompt. */
async function runPresenceHook() {
  try {
    let text = "";
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > 1_000_000) break;
    }
    const { loadTypeScript } = await import("./ts-loader.mjs");
    const mod = await loadTypeScript(new URL("../src/presence-hook.ts", import.meta.url).href, "omp-link");
    const record = mod.claudeHookToPresence(JSON.parse(text), process.env);
    if (record) for (const dir of presenceHookDirs()) { try { mod.writeHookFile(dir, record); } catch {} }
  } catch {}
  return EXIT.OK;
}

function runPresenceSnippet() {
  const hook = { type: "command", command: "agentlinx presence hook" };
  const entry = [{ hooks: [hook] }];
  const settings = {
    hooks: {
      SessionStart: entry,
      UserPromptSubmit: entry,
      Stop: entry,
      Notification: entry,
      PreCompact: entry,
      SessionEnd: entry,
    },
  };
  emit("Add this to ~/.claude/settings.json (merge into an existing \"hooks\" block):");
  emit(JSON.stringify(settings, null, 2));
  emit("");
  emit("A privacy-lane seat sets AGENTLINX_PRESENCE=minimal (state only) or =off in its environment.");
  return EXIT.OK;
}

async function runPeers(flags) {
  const snap = await requestLocalHubSnapshot("snapshot_peers");
  const peers = snap.ok ? snapshotPeers(snap.result.peers, snap.ownAgentInstanceId) : [];

  if (flags.json === true) {
    readRpcJson(snap, SNAPSHOT_SCHEMAS.peers, { peers });
    return readRpcCode(snap);
  }

  if (!snap.ok) {
    emit(`No local hub snapshot: ${snap.error}`);
    return readRpcCode(snap);
  }
  if (peers.length === 0) {
    emit("No other terminal is connected to the local hub.");
    return EXIT.OK;
  }
  emit(`Connected terminals (${peers.length}):`);
  for (const t of peers) {
    const name = plainLine(typeof t.name === "string" ? t.name : "(unnamed)", 64);
    const workspace = plainLine(typeof t.workspaceLabel === "string" && t.workspaceLabel ? t.workspaceLabel : "-", 64);
    const principal = plainLine(typeof t.principalId === "string" ? t.principalId : "unknown", 128);
    emit(`  ${name} · ${workspace} · ${t.isSelf ? "the hub" : `${principal.slice(0, 24)}…`}`);
  }
  return EXIT.OK;
}

async function runPairing(flags) {
  const snap = await requestLocalHubSnapshot("snapshot_pairing");
  const requests = snap.ok ? (Array.isArray(snap.result.requests) ? snap.result.requests : []) : [];

  if (flags.json === true) {
    readRpcJson(snap, SNAPSHOT_SCHEMAS.pairing, { requests });
    return readRpcCode(snap);
  }

  if (!snap.ok) {
    emit(`No local hub snapshot: ${snap.error}`);
    return readRpcCode(snap);
  }
  if (requests.length === 0) {
    emit("No pending pairing requests right now.");
    return EXIT.OK;
  }
  emit(`Pending pairing requests (${requests.length}); approve with omp-link accept <id> <code>:`);
  for (const r of requests) {
    const name = plainLine(String(r.deviceName || "(unnamed)"), 64);
    const sas = plainLine(String(r.sas || "?"), 128);
    const expires = r.expiresAt ? new Date(r.expiresAt).toISOString() : "never";
    emit(`#${r.id} ${name} · ${sas} · expires ${expires}`);
  }
  return EXIT.OK;
}

async function runHeld(flags) {
  const snap = await requestLocalHubSnapshot("snapshot_held");
  const held = snap.ok ? (Array.isArray(snap.result.held) ? snap.result.held : []) : [];

  if (flags.json === true) {
    readRpcJson(snap, SNAPSHOT_SCHEMAS.held, { held });
    return readRpcCode(snap);
  }

  if (!snap.ok) {
    emit(`No local hub snapshot: ${snap.error}`);
    return readRpcCode(snap);
  }
  if (held.length === 0) {
    emit("No message is being held for the owner right now.");
    return EXIT.OK;
  }
  emit(`Messages held for the owner (${held.length}); the release/deny/resume verbs come in a later stage:`);
  for (const h of held) {
    const from = plainLine(String(h.from || "?"), 64);
    const to = plainLine(String(h.to || "?"), 64);
    const when = new Date(h.heldAt || 0).toISOString();
    emit(`  [${h.id}] ${from} → ${to}, ${Number(h.chars) || 0} chars, held at ${when}`);
  }
  return EXIT.OK;
}

/** One device matches a `show` target exactly like `resolveFromStore` in src/identity.ts. */
function matchSnapshotDevice(device, target) {
  const query = String(target || "").trim();
  if (!query) return false;
  if (device.deviceName === query || device.principalId === query || device.fingerprint === query) return true;
  if (!/^[0-9a-fA-F][0-9a-fA-F:\s-]*$/.test(query)) return false;
  const hex = query.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (hex.length < 8) return false;
  return String(device.fingerprint).replace(/:/g, "").startsWith(hex);
}

function permissionSummary(permissions) {
  if (!permissions || typeof permissions !== "object") return "none";
  const keys = ["observe", "message", "compact", "inspectMetadata", "readContent", "readDiff", "fileInbox", "execRequest"];
  const granted = keys.filter((k) => permissions[k] === true);
  return granted.length ? granted.join(", ") : "none";
}

/**
 * `devices allow|deny <device> <caps>` from a terminal.
 *
 * Where a hub runs on this machine the change goes through its owner gate (`device_permissions`),
 * so the store, every live connection of that device and the audit log change together. Where no
 * hub runs here (a machine that joined someone else's room) there is nothing to ask: this
 * machine's own trust store is edited directly, under the store's lock, and running agents pick
 * the change up on their next request.
 */
async function runDevicesGrant(flags, action, target, caps) {
  if (!target || !caps) {
    console.error(`Usage: omp-link devices ${action} <device> <capability,capability>   (read = metadata,content,diff; files)`);
    return EXIT.USAGE;
  }
  const parsed = parseCapabilityList(caps);
  if (parsed.error) {
    console.error(`${parsed.error} Nothing was changed.`);
    return EXIT.USAGE;
  }
  const params = { device: String(target), [action]: parsed.fields };
  let snap = await requestLocalHubRpc("device_permissions", params);
  let via = "hub";
  if (!snap.ok && snap.connected === false && snap.probe && snap.probe.reachable === false) {
    via = "store";
    snap = await editTrustStoreDirectly(String(target), parsed.fields, action === "allow");
  }
  const result = snap.ok ? snap.result : null;
  if (flags.json === true) {
    writeRpcJson(snap, {
      device: result?.deviceName ?? null,
      principalId: result?.principalId ?? null,
      permissions: result?.permissions ?? null,
      via,
    });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  emit(`"${plainLine(String(result.deviceName || target), 64)}" can now: ${permissionSummary(result.permissions)}`);
  if (via === "store") emit("  (no hub runs on this machine; its trust store was updated directly)");
  return EXIT.OK;
}

/**
 * The value an option has from the environment or the config file, or undefined when only its
 * default applies. A command-line flag has already been tried by the caller.
 */
async function optionFallback(name) {
  const { loadTypeScript } = await import("./ts-loader.mjs");
  const options = await loadTypeScript(new URL("../src/options.ts", import.meta.url).href, "omp-link");
  options.loadConfigOptions(resolveOmpDir());
  const r = options.resolveOption(name);
  return r.source === "env" || r.source === "config" ? r.value : undefined;
}

/** `whoami`: what this state directory is, from its own files. Reads no other process. */
async function runWhoami(flags) {
  const dir = resolveOmpDir();
  const { loadTypeScript } = await import("./ts-loader.mjs");
  const options = await loadTypeScript(new URL("../src/options.ts", import.meta.url).href, "omp-link");
  options.loadConfigOptions(dir);
  let link = {};
  try { link = JSON.parse(readFileSync(join(dir, "link.json"), "utf8")); } catch {}
  const room = (link.rooms || []).find((r) => r.roomId === link.currentRoomId) || null;
  const identity = await loadTypeScript(new URL("../src/identity.ts", import.meta.url).href, "omp-link");
  let principal = null;
  try { principal = identity.getOrCreateDeviceIdentity(dir).principalId; } catch {}
  const out = {
    schema: "agentlinx.whoami", schemaVersion: 1, ok: true, version: VERSION, stateDir: dir,
    name: typeof link.terminalName === "string" ? link.terminalName : null,
    principal,
    room: room ? { label: room.label ?? null, roomId: room.roomId, hub: room.endpoint ?? null, hubFingerprint: room.hubFingerprint ?? null } : null,
    wakeBudget: Number(process.env.AGENTLINX_WAKE_BUDGET ?? process.env.OMP_LINK_WAKE_BUDGET) || 20,
    presence: options.resolveOption("presence").value,
    options: options.effectiveOptions().map((o) => ({ name: o.name, value: o.value, source: o.source })),
  };
  if (flags.json === true) { emitJson(out); return EXIT.OK; }
  emit(`name       ${out.name ?? "(set when it joins)"}`);
  emit(`principal  ${out.principal ?? "(none yet)"}`);
  emit(`room       ${out.room ? `${out.room.label ?? out.room.roomId} at ${out.room.hub}` : "(none)"}`);
  emit(`presence   ${out.presence}   wake budget ${out.wakeBudget}/hour   version ${out.version}`);
  return EXIT.OK;
}

/** `log`: filter audit.log. Read-only by construction: it opens the file for reading and nothing else. */
async function runLog(flags) {
  const file = join(resolveOmpDir(), "audit.log");
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch {
    if (flags.json === true) emitJson({ schema: "agentlinx.log", schemaVersion: 1, ok: true, records: [] });
    else emit("No audit.log here yet.");
    return EXIT.OK;
  }
  let since = 0;
  if (typeof flags.since === "string") {
    const m = /^(\d+)([smhd])$/.exec(flags.since);
    since = m ? Date.now() - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]] : Date.parse(flags.since);
    if (!Number.isFinite(since)) { console.error(`--since "${plainLine(flags.since, 40)}" is neither an ISO time nor an age like 2h`); return EXIT.USAGE; }
  }
  const names = typeof flags.pair === "string" ? flags.pair.split(",").map((s) => s.trim()).filter(Boolean) : null;
  if (names && names.length !== 2) { console.error('--pair takes two names: --pair "A,B"'); return EXIT.USAGE; }
  const wanted = typeof flags.id === "string" ? flags.id.trim() : "";
  if (wanted && (wanted.length < 8 || wanted.length > 128)) {
    console.error(`--id "${plainLine(wanted, 40)}" is not a message id`);
    return EXIT.USAGE;
  }
  // Auditing a room must not become a way to dump an unbounded file.
  const limit = Math.min(2_000, Math.max(1, Number(flags.limit) || 200));
  const hits = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (typeof r.timestamp === "number" && r.timestamp < since) continue;
    if (typeof flags.type === "string" && r.type !== flags.type) continue;
    if (names) {
      const hay = JSON.stringify([r.pair, r.peer, r.to, r.from, r.requested, r.assigned]);
      if (!names.every((n) => hay.includes(JSON.stringify(n).slice(1, -1)))) continue;
    }
    hits.push(r);
  }
  let records = hits;
  if (wanted) {
    // One message's path. A released hold is re-minted: `message_released` names both ids, so
    // follow the pair in either direction until nothing new matches.
    const ids = new Set([wanted]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of hits) {
        const a = typeof r.messageId === "string" ? r.messageId : null;
        const b = typeof r.heldId === "string" ? r.heldId : null;
        if (a && ids.has(a) && b && !ids.has(b)) { ids.add(b); grew = true; }
        if (b && ids.has(b) && a && !ids.has(a)) { ids.add(a); grew = true; }
      }
    }
    records = hits.filter((r) => (typeof r.messageId === "string" && ids.has(r.messageId))
      || (typeof r.heldId === "string" && ids.has(r.heldId))
      || (typeof r.id === "string" && ids.has(r.id)));
  }
  const kept = records.slice(-limit);
  if (flags.json === true) {
    emitJson({ schema: "agentlinx.log", schemaVersion: 1, ok: true, count: kept.length, ...(wanted ? { id: wanted } : {}), records: kept });
    return EXIT.OK;
  }
  if (wanted && kept.length === 0) { emit(`No audit record names ${plainLine(wanted, 64)}.`); return EXIT.OK; }
  for (const r of kept) emit(`${new Date(r.timestamp ?? 0).toISOString()}  ${plainLine(String(r.type), 32)}  ${plainLine(JSON.stringify(r), 160)}`);
  return EXIT.OK;
}

/** `config show [--effective]`: every behavior option, its value and the source that set it. */
async function runConfig(flags, positionals) {
  if (positionals[0] !== "show") {
    console.error("Usage: omp-link config show [--effective]");
    return EXIT.USAGE;
  }
  const { loadTypeScript } = await import("./ts-loader.mjs");
  const options = await loadTypeScript(new URL("../src/options.ts", import.meta.url).href, "omp-link");
  options.loadConfigOptions(resolveOmpDir());
  const rows = options.effectiveOptions();
  if (flags.json === true) {
    emitJson({ schema: "agentlinx.config", schemaVersion: 1, ok: true, options: rows });
    return EXIT.OK;
  }
  for (const r of rows) {
    emit(`${plainLine(r.name, 24).padEnd(18)} ${String(r.value === "" ? "(unset)" : r.value).padEnd(10)} ${r.source.padEnd(8)} env ${r.env}${r.flag ? `  flag --${r.flag}` : ""}`);
    if (r.ignored) emit(`  ignored: ${plainLine(r.ignored, 120)}`);
  }
  return EXIT.OK;
}

/**
 * `devices rename <device> <new-name>`: the owner moves a paired device (and every agent it runs)
 * to another name. Goes through the hub's owner gate so the store, the live connections, the
 * roster and the audit log change together; there is no no-hub fallback, because a name only
 * means something inside a running room.
 */
async function runDevicesRename(flags, target, to) {
  if (!target || !to) {
    console.error("Usage: omp-link devices rename <device> <new-name>");
    return EXIT.USAGE;
  }
  const snap = await requestLocalHubRpc("device_rename", { device: String(target), to: String(to) });
  if (flags.json === true) {
    writeRpcJson(snap, { from: snap.result?.from ?? null, to: snap.result?.to ?? null });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  emit(`Renamed "${plainLine(String(snap.result.from), 64)}" to "${plainLine(String(snap.result.to), 64)}". Its counters and history stay with the device, not the name.`);
  return EXIT.OK;
}

/** The no-hub half of `devices allow|deny`: one locked edit of this state dir's paired store. */
async function editTrustStoreDirectly(target, fields, value) {
  try {
    const { loadTypeScript } = await import("./ts-loader.mjs");
    const identity = await loadTypeScript(new URL("../src/identity.ts", import.meta.url).href, "omp-link");
    const authz = await loadTypeScript(new URL("../src/authorization.ts", import.meta.url).href, "omp-link");
    const audit = await loadTypeScript(new URL("../src/audit.ts", import.meta.url).href, "omp-link");
    const dir = resolveOmpDir();
    if (!existsSync(join(dir, "identity"))) {
      return { connected: false, ok: false, error: `No AgentLinx identity in ${dir}. Name the room with --room <label>.` };
    }
    const device = identity.getPairedDevice(target, dir);
    if (!device) return { connected: true, ok: false, error: `Device "${plainLine(target, 80)}" not found in ${dir}.` };
    const updates = {};
    for (const f of fields) updates[f] = value;
    if (!authz.updateDevicePermissions(device.fingerprint, updates, dir)) {
      return { connected: true, ok: false, error: `Could not update "${plainLine(device.deviceName, 64)}".` };
    }
    audit.appendAuditLog({ type: "permissions_updated", timestamp: Date.now(), target: device.principalId, updates });
    const after = identity.getPairedDevice(device.principalId, dir);
    return { connected: true, ok: true, result: { deviceName: device.deviceName, principalId: device.principalId, permissions: after?.permissions ?? null } };
  } catch (err) {
    return { connected: false, ok: false, error: `cannot edit the trust store: ${err?.message || String(err)}` };
  }
}

async function runDevices(flags, positionals) {
  const action = String(positionals[0] || "list").toLowerCase();
  if (action === "allow" || action === "deny") return await runDevicesGrant(flags, action, positionals[1], positionals[2]);
  if (action === "rename") return await runDevicesRename(flags, positionals[1], positionals[2]);
  if (["workspace", "remove"].includes(action)) {
    // S5b owns the write verbs; this build's terminal surface stays read-only.
    console.error(`"omp-link devices ${action}" is a write verb and is not available from the terminal yet.`);
    console.error(`Run it inside the agent: /link devices ${action}${positionals.slice(1).join(" ") ? ` ${positionals.slice(1).join(" ")}` : ""}`);
    return EXIT.REFUSED;
  }
  if (action !== "list" && action !== "show") {
    console.error(`"${action}" is not a devices subcommand. Use one of: list, show.`);
    return EXIT.USAGE;
  }
  const target = action === "show" ? positionals[1] : null;
  if (action === "show" && !target) {
    console.error("Usage: omp-link devices show <device>");
    return EXIT.USAGE;
  }

  const snap = await requestLocalHubSnapshot("snapshot_devices");
  let devices = snap.ok ? (Array.isArray(snap.result.devices) ? snap.result.devices : []) : [];
  let notFound = null;
  if (action === "show" && snap.ok) {
    const matched = devices.filter((d) => matchSnapshotDevice(d, target));
    if (matched.length === 0) {
      notFound = `Device "${target}" not found.`;
      devices = [];
    } else if (matched.length === 1) {
      devices = matched;
    } else {
      // Same "too short to identify one" refusal as the agent's devices show.
      console.error(`"${target}" matches ${matched.length} devices; it is too short to identify one.`);
      return EXIT.REFUSED;
    }
  }

  if (flags.json === true) {
    readRpcJson(snap, SNAPSHOT_SCHEMAS.devices, {
      devices,
      ...(notFound ? { error: notFound } : {}),
    });
    if (notFound) {
      console.error(notFound);
      return EXIT.USAGE;
    }
    return readRpcCode(snap);
  }

  if (notFound) {
    emit(notFound);
    return EXIT.USAGE;
  }
  if (!snap.ok) {
    emit(`No local hub snapshot: ${snap.error}`);
    return readRpcCode(snap);
  }
  if (devices.length === 0) {
    emit("No paired devices yet.");
    return EXIT.OK;
  }
  emit(`Paired devices (${devices.length}):`);
  for (const d of devices) {
    const name = plainLine(String(d.deviceName || "(unnamed)"), 64);
    emit(`  ${name}`);
    emit(`    can:     ${permissionSummary(d.permissions)}`);
    emit(`    paired:  ${new Date(d.pairedAt || 0).toISOString()}`);
    if (action === "show" && d.workspaces && d.workspaces.length) emit(`    scoped:  ${d.workspaces.join(", ")}`);
  }
  return EXIT.OK;
}

// ── S5b write verbs ──────────────────────────────────────────────────────────

/**
 * A failed write is not a report: the CLI exits 3 when no local hub answered (nothing could
 * even be attempted), 4 when the hub or the store refused, 0 only when the write happened.
 */
function writeRpcCode(snap) {
  if (snap.ok) return EXIT.OK;
  return snap.connected ? EXIT.REFUSED : EXIT.UNAVAILABLE;
}

function writeRpcJson(snap, fields) {
  const doc = {
    schema: SNAPSHOT_SCHEMAS.write.schema,
    schemaVersion: SNAPSHOT_SCHEMAS.write.schemaVersion,
    ts: Date.now(),
    connected: snap.connected,
    ok: snap.ok === true,
    error: snap.ok ? null : snap.error,
  };
  emitJson({ ...doc, ...fields });
}

/**
 * Parse `read,files` / `metadata,content` into permission field names. `read` is the three
 * read capabilities together; `files` is the file inbox. With `inviteOnly`, anything an invite
 * may not hand out (exec, compact) is an error, not a silent drop.
 */
const INVITE_GRANTABLE = ["observe", "inspectMetadata", "readContent", "readDiff", "fileInbox"];
function parseCapabilityList(text, { inviteOnly = false } = {}) {
  const fields = [];
  for (const raw of String(text).split(",")) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    const mapped = name === "read"
      ? ["inspectMetadata", "readContent", "readDiff"]
      : name === "files"
        ? ["fileInbox"]
        : ACCEPT_CAPABILITIES.has(name) ? [ACCEPT_CAPABILITIES.get(name)] : null;
    if (!mapped) {
      return { error: `Unknown capability "${plainLine(raw.trim(), 40)}". One of: read, files, ${[...ACCEPT_CAPABILITIES.keys()].join(", ")}.` };
    }
    for (const f of mapped) {
      if (inviteOnly && !INVITE_GRANTABLE.includes(f)) {
        return { error: `"${plainLine(raw.trim(), 40)}" cannot be granted by an invite. An invite may grant: read, files, observe.` };
      }
      if (!fields.includes(f)) fields.push(f);
    }
  }
  if (fields.length === 0) return { error: "Name at least one capability (read, files, ...)." };
  return { fields };
}

/** `accept --allow` and nothing else; a name that matches nothing is a caller error. */
const ACCEPT_CAPABILITIES = new Map([
  ["message", "message"],
  ["compact", "compact"],
  ["observe", "observe"],
  ["metadata", "inspectMetadata"],
  ["inspectmetadata", "inspectMetadata"],
  ["content", "readContent"],
  ["readcontent", "readContent"],
  ["diff", "readDiff"],
  ["readdiff", "readDiff"],
  ["file", "fileInbox"],
  ["fileinbox", "fileInbox"],
  ["exec", "execRequest"],
  ["execrequest", "execRequest"],
  ["inspect", "inspect"],
]);

async function runRelease(flags, positionals) {
  const id = positionals[0];
  if (!id) {
    console.error("Usage: omp-link release <held-id>");
    return EXIT.USAGE;
  }
  const snap = await requestLocalHubRpc("thread_release", { id });
  if (flags.json === true) {
    writeRpcJson(snap, { id });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  emit(`Released held message ${plainLine(id, 64)} to its recipient.`);
  return EXIT.OK;
}

async function runDeny(flags, positionals) {
  const id = String(positionals[0] || "").trim();
  if (!id) {
    console.error("Usage: omp-link deny <pairing-id | held-message-id>");
    return EXIT.USAGE;
  }
  // Pairing request ids are integers; held-message ids are uuids. One verb, two targets, both
  // owner-gated and audited on the hub.
  const pairing = /^\d+$/.test(id);
  const snap = pairing
    ? await requestLocalHubRpc("pairing_deny", { id: Number(id) })
    : await requestLocalHubRpc("thread_deny", { id });
  if (flags.json === true) {
    writeRpcJson(snap, { id, kind: pairing ? "pairing" : "thread" });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  if (pairing) {
    emit(`Denied pairing request #${plainLine(id, 32)}. The device was told and disconnected.`);
  } else {
    emit(`Denied held message ${plainLine(id, 64)}: the pair is stopped until resumed.`);
  }
  return EXIT.OK;
}

async function runResume(flags, positionals) {
  const a = positionals[0];
  const b = positionals[1];
  if (!a || !b) {
    console.error("Usage: omp-link resume <pairA> <pairB>");
    return EXIT.USAGE;
  }
  const snap = await requestLocalHubRpc("thread_resume", { pair: [a, b] });
  if (flags.json === true) {
    writeRpcJson(snap, { pair: [a, b] });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  emit(`Resumed thread ${plainLine(a, 64)} ↔ ${plainLine(b, 64)}.`);
  return EXIT.OK;
}

async function runInvite(flags) {
  let grant = null;
  if (typeof flags.grant === "string") {
    const parsed = parseCapabilityList(flags.grant, { inviteOnly: true });
    if (parsed.error) {
      console.error(`${parsed.error} No invite was minted.`);
      return EXIT.USAGE;
    }
    grant = Object.fromEntries(parsed.fields.map((f) => [f, true]));
  }
  const snap = await requestLocalHubRpc("invite_create", grant ? { grant } : {});
  if (!snap.ok) {
    if (flags.json === true) writeRpcJson(snap, {});
    else console.error(snap.error);
    return writeRpcCode(snap);
  }
  const invite = snap.result || {};
  const joinCommand = buildJoinCommand(invite);
  // The invite contract: a join code and its expiry. The SAS words never leave the
  // local terminal, and the secret is a credential, so it appears in no audit line either.
  // `expires_at` is kept as a backward-compatible alias alongside `expiresAt`. The rest is what
  // the other machine needs: where to dial, which key to pin, and the line that does both.
  if (flags.json === true) {
    writeRpcJson(snap, {
      code: invite.code,
      expiresAt: invite.expiresAt,
      expires_at: invite.expiresAt,
      endpoint: typeof invite.endpoint === "string" && SAFE_ENDPOINT.test(invite.endpoint) ? invite.endpoint : null,
      fingerprint: typeof invite.fingerprint === "string" && FINGERPRINT_RE.test(invite.fingerprint) ? invite.fingerprint : null,
      principalId: typeof invite.principalId === "string" ? plainLine(invite.principalId, 160) : null,
      room: typeof invite.room === "string" && SAFE_NAME.test(invite.room) ? invite.room : null,
      joinCommand,
    });
    return EXIT.OK;
  }
  emit(`One-time invite, expires in 5 minutes. Single use.\n`);
  emit(`  WARNING: the code below IS the credential. Anyone who reads it before it is used `);
  emit(`  can join this room message-only, with no confirmation on your side.\n`);
  emit(`  On the other machine run:\n`);
  if (joinCommand) {
    emit(`  ${joinCommand}`);
  } else {
    const endpoint = plainLine(String(invite.endpoint || ""), 128);
    emit(`  ${joinCli()} join ${endpoint} ${plainLine(String(invite.code || ""), 200)} ${plainLine(String(invite.fingerprint || ""), 96)}`);
  }
  // The same invite as one line: it joins, registers the room and (with --connect) wires the
  // other machine's harnesses. Offered only when every part of a ticket is known and well formed.
  const ticketRoom = typeof invite.room === "string" && SAFE_NAME.test(invite.room) ? invite.room : "";
  if (ticketRoom && typeof invite.endpoint === "string" && typeof invite.fingerprint === "string" && /^[0-9a-f]{16,128}$/.test(String(invite.code || ""))) {
    try {
      const { loadTypeScript } = await import("./ts-loader.mjs");
      const mod = await loadTypeScript(new URL("../src/ticket.ts", import.meta.url).href, "agentlinx");
      const ticket = mod.encodeJoinTicket({ endpoint: invite.endpoint, fingerprint: invite.fingerprint, code: invite.code, room: ticketRoom });
      if (mod.decodeJoinTicket(ticket)) {
        emit(`\n  Or the same invite as one line (also registers the room and wires that machine's agents):\n`);
        emit(`  AGENTLINX_TICKET=${ticket} ${joinCli()} join --connect${grant ? ` --grant ${flags.grant.trim()}` : ""}`);
        if (grant) {
          emit(`\n  This invite admits the joiner with: message, ${Object.keys(grant).join(", ")}.`);
          emit(`  The --grant on the line above is that machine offering your agents the same; it may remove it.`);
        }
      }
    } catch {}
  }
  return EXIT.OK;
}

/** A host:port the hub advertises: IPv4, a hostname, or a bracketed IPv6, then a port. */
const SAFE_ENDPOINT = /^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\]):\d{1,5}$/;
const FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
/** Names and room labels on argv: never a leading `-` (it would read as a flag), no `@`. */
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

/**
 * How the other machine runs AgentLinx: `npx -y agentlinx` works on a machine with nothing
 * installed; a git checkout is a developer's, whose `agentlinx` is on PATH.
 */
function joinCli() {
  return existsSync(join(REPO_DIR, ".git")) ? "agentlinx" : "npx -y agentlinx";
}

/**
 * The one line the other machine pastes. The secret rides in the environment of that one
 * command (`join` reads `-` from AGENTLINX_INVITE_CODE), never in its argv, where `ps` shows it.
 * It is the ticket line's long form: same directory, and --connect registers the room and wires
 * that machine's agents, so the line is complete on a machine with nothing installed.
 * Every piece is checked against a strict shape first, because this string is meant to be run
 * by a shell: anything that does not fit gives no command at all rather than a quoted guess.
 */
function buildJoinCommand(invite) {
  const code = typeof invite.code === "string" && /^[0-9a-f]{64}$/.test(invite.code) ? invite.code : null;
  const endpoint = typeof invite.endpoint === "string" && SAFE_ENDPOINT.test(invite.endpoint) ? invite.endpoint : null;
  const fingerprint = typeof invite.fingerprint === "string" && FINGERPRINT_RE.test(invite.fingerprint) ? invite.fingerprint : null;
  if (!code || !endpoint || !fingerprint) return null;
  const room = typeof invite.room === "string" && SAFE_NAME.test(invite.room) ? invite.room : null;
  // A fresh directory per room: join refuses one that already holds an identity.
  const dirLabel = room || `hub-${fingerprint.replace(/:/g, "").slice(0, 12).toLowerCase()}`;
  const parts = [
    `AGENTLINX_INVITE_CODE=${code}`,
    joinCli(), "join", endpoint, "-", fingerprint,
    "--omp-dir", `~/.agentlinx/rooms/${dirLabel}`,
  ];
  if (room) parts.push("--room", room);
  parts.push("--connect");
  return parts.join(" ");
}

async function runAccept(flags, positionals) {
  const id = String(positionals[0] || "").trim();
  const code = positionals[1];
  if (!/^\d+$/.test(id) || !code) {
    console.error("Usage: omp-link accept <request-id> <4-word-code> [--allow caps]");
    console.error("The code is required: it proves you compared the words on both screens.");
    return EXIT.USAGE;
  }
  const params = { id: Number(id), code };
  if (typeof flags.allow === "string" && flags.allow.trim()) {
    // Same intent as the agent's `accept --allow`: observe stays granted, the named capabilities
    // are added on top. No `--allow` means the hub's DEFAULT_PERMISSIONS (observe + message).
    const perms = { observe: true };
    for (const raw of flags.allow.split(",")) {
      const field = ACCEPT_CAPABILITIES.get(raw.trim().toLowerCase());
      if (!field) {
        console.error(`Unknown capability \"${raw.trim()}\". One of: ${[...ACCEPT_CAPABILITIES.keys()].join(", ")}. Nothing was approved.`);
        return EXIT.USAGE;
      }
      perms[field] = true;
    }
    params.perms = perms;
  }
  const snap = await requestLocalHubRpc("pairing_accept", params);
  const result = snap.ok ? snap.result : null;
  if (flags.json === true) {
    writeRpcJson(snap, {
      id: Number(id),
      deviceName: result?.deviceName ?? null,
      principalId: result?.principalId ?? null,
      permissions: result?.permissions ?? null,
    });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  // The SAS never appears here either; the JSON above stops at the device's name and rights.
  emit(`Approved \"${plainLine(String(result.deviceName || "?"), 64)}\".`);
  emit(`  They can: ${permissionSummary(result.permissions)}`);
  return EXIT.OK;
}

async function runRevoke(flags, positionals) {
  const principal = String(positionals[0] || "").trim();
  if (!principal) {
    console.error("Usage: omp-link revoke <device-name | fingerprint | principal>");
    return EXIT.USAGE;
  }
  const snap = await requestLocalHubRpc("device_revoke", { principal });
  if (flags.json === true) {
    writeRpcJson(snap, { principal, revoked: snap.ok === true });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  emit(`Revoked ${plainLine(principal, 128)}: grants dropped, device must re-pair.`);
  return EXIT.OK;
}

/** Send a message frame from the hub's own identity; the frame itself is an ordinary one. */
async function runSend(flags, positionals) {
  const to = String(positionals[0] || "").trim();
  const text = positionals.slice(1).join(" ").trim();
  if (!to || !text) {
    console.error("Usage: omp-link send <to|*> <text...>");
    return EXIT.USAGE;
  }
  // The hub re-checks against MAX_PEER_MESSAGE_LENGTH and refuses there; fail fast here too
  // so the caller sees its own typo, not the hub's truncation.
  if (text.length > 8000) {
    console.error(`Message is ${text.length} characters; the limit is 8000.`);
    return EXIT.USAGE;
  }
  const snap = await requestLocalHubRpc("message_send", { to, text });
  if (flags.json === true) {
    writeRpcJson(snap, { to, delivered: snap.ok === true && snap.result?.delivered === true });
    return writeRpcCode(snap);
  }
  if (!snap.ok) {
    console.error(snap.error);
    return writeRpcCode(snap);
  }
  emit(`Sent to ${plainLine(to, 64)} as the owner: \"${plainLine(text, 120)}\"`);
  return EXIT.OK;
}

/**
 * `omp-link join <endpoint> <secret> <fingerprint> --omp-dir DIR`: pair a FRESH identity in
 * DIR by invite, remember the room in that directory's link.json, exit. This is the one write
 * verb that is not a sibling ask — it connects as the future member, exactly like `/link join`.
 */
async function runJoin(flags, positionals) {
  let endpoint = String(positionals[0] || "").trim();
  let secret = String(positionals[1] || "").trim();
  let fingerprint = String(positionals[2] || "").trim();
  let ticketRoom = "";
  // The one-line form: `AGENTLINX_TICKET=... agentlinx join`. The ticket carries the endpoint, the
  // host's fingerprint, the single-use code and the room name, in the environment like the code
  // always was, so nothing secret reaches argv.
  const viaTicket = positionals.length === 0;
  if (viaTicket) {
    const raw = String(process.env.AGENTLINX_TICKET || "").trim();
    if (!raw) {
      console.error("Paste the whole line `agentlinx up` printed: it sets AGENTLINX_TICKET for this one command.");
      console.error("Or: agentlinx join <endpoint> <invite-secret|-> <fingerprint> [--omp-dir DIR] [--name NAME] [--room LABEL]");
      return EXIT.USAGE;
    }
    let ticket = null;
    try {
      const { loadTypeScript } = await import("./ts-loader.mjs");
      const mod = await loadTypeScript(new URL("../src/ticket.ts", import.meta.url).href, "agentlinx");
      ticket = mod.decodeJoinTicket(raw);
    } catch {}
    if (!ticket) {
      console.error("AGENTLINX_TICKET is not a valid ticket. Copy the whole line again; a ticket starts with \"alx1.\".");
      return EXIT.USAGE;
    }
    endpoint = ticket.endpoint;
    secret = ticket.code;
    fingerprint = ticket.fingerprint;
    ticketRoom = ticket.room;
  }
  let joinGrant = null;
  if (typeof flags.grant === "string") {
    const parsed = parseCapabilityList(flags.grant, { inviteOnly: true });
    if (parsed.error) {
      console.error(`${parsed.error} Nothing was joined.`);
      return EXIT.USAGE;
    }
    joinGrant = parsed.fields;
  }
  const roomFlag = typeof flags.room === "string" ? flags.room.trim() : "";
  // join always pairs a FRESH identity in its own directory (a job's, never this machine's own
  // key). The directory defaults to the room's, ~/.agentlinx/rooms/<room>, the one a ticket
  // uses; with no room named, to one per host (hub-<first 12 hex of its fingerprint>). A
  // directory that already holds an identity is refused either way.
  const explicitDir = typeof flags.ompDir === "string" && flags.ompDir.trim()
    ? flags.ompDir.trim()
    : (typeof flags.dir === "string" && flags.dir.trim() ? flags.dir.trim() : "");
  const defaultLabel = roomFlag || ticketRoom
    || (/^([0-9A-Fa-f]{2}[:-]?){31}[0-9A-Fa-f]{2}$/.test(fingerprint) ? `hub-${fingerprint.replace(/[:-]/g, "").slice(0, 12).toLowerCase()}` : "");
  const ompDir = explicitDir || (SAFE_NAME.test(defaultLabel) ? join(homedir(), ".agentlinx", "rooms", defaultLabel) : "");
  if (!endpoint || !secret || !fingerprint || !ompDir) {
    console.error("Usage: agentlinx join <endpoint> <invite-secret|-> <fingerprint> [--omp-dir DIR] [--name NAME] [--room LABEL]");
    return EXIT.USAGE;
  }
  // `-` keeps the credential off argv: the invite's paste line sets it for this one command.
  if (secret === "-") {
    secret = String(process.env.AGENTLINX_INVITE_CODE || process.env.OMP_LINK_INVITE_CODE || "").trim();
    if (!secret) {
      console.error("The invite secret is \"-\" but AGENTLINX_INVITE_CODE / OMP_LINK_INVITE_CODE is not set; paste the whole line agentlinx invite printed.");
      return EXIT.USAGE;
    }
  }
  // The name the host stores for this device and routes it by from now on: the hub keeps the
  // name it stored at join over any later hello, so this is the moment to choose it.
  const requestedName = typeof flags.name === "string" ? flags.name.trim() : "";
  if (requestedName && !SAFE_NAME.test(requestedName)) {
    console.error(`--name "${plainLine(requestedName, 80)}" must be 1-64 characters of letters, digits, ".", "_" or "-", not starting with "-".`);
    return EXIT.USAGE;
  }
  const roomLabel = roomFlag || ticketRoom;
  if (roomLabel && !SAFE_NAME.test(roomLabel)) {
    console.error(`--room "${plainLine(roomLabel, 80)}" must be 1-64 characters of letters, digits, ".", "_" or "-", not starting with "-".`);
    return EXIT.USAGE;
  }
  if (!/^([0-9A-Fa-f]{2}[:-]?){31}[0-9A-Fa-f]{2}$/.test(fingerprint)) {
    console.error(`"${fingerprint}" is not an SPKI fingerprint. The third argument is the host's 32-byte `);
    console.error("SHA-256 fingerprint in colon hex, as printed by agentlinx invite.");
    return EXIT.USAGE;
  }
  const target = endpoint.replace(/^wss?:\/\//, "");
  if (!/^[\x21-\x7E]+$/.test(target)) {
    console.error("The endpoint must be a plain host:port.");
    return EXIT.USAGE;
  }
  if (existsSync(join(ompDir, "identity"))) {
    if (viaTicket && !explicitDir) {
      // The common way to get here: pasting the join line on the machine that hosts the room, or
      // on one that already joined. Neither needs a join.
      console.error(`This machine is already in room "${plainLine(roomLabel, 80)}" (${ompDir}).`);
      console.error(`Its agents only need wiring: ${cliPrefix()} connect --apply`);
      console.error("To join again from scratch, move that directory aside first.");
      return EXIT.REFUSED;
    }
    console.error(`${ompDir} already holds an identity; join pairs a fresh one. Use an empty --omp-dir.`);
    return EXIT.USAGE;
  }

  let linkMod;
  let configMod;
  try {
    const { loadTypeScript } = await import("./ts-loader.mjs");
    linkMod = await loadTypeScript(new URL("../src/link-node.ts", import.meta.url).href, "omp-link");
    configMod = await loadTypeScript(new URL("../src/config.ts", import.meta.url).href, "omp-link");
  } catch (err) {
    console.error(`cannot load omp-link sources: ${err?.message || String(err)}`);
    return EXIT.ERROR;
  }

  let node;
  try {
    node = new linkMod.LinkNode({ port: 0, customOmpDir: ompDir, terminalName: requestedName || defaultJoinName() });
  } catch (err) {
    console.error(`cannot create a link node in ${ompDir}: ${err?.message || String(err)}`);
    return EXIT.ERROR;
  }

  try {
    // The secret is sent only to the pinned key the caller named, never to whoever answers.
    const outcome = await node.connectToHub(`wss://${target}`, fingerprint, secret);
    if (outcome.state !== "authenticated") {
      console.error(
        `The host at ${plainLine(target, 128)} did not admit a fresh identity by this invite `
        + `(outcome: ${outcome.state}). The secret is single-use and expires 5 minutes after `
        + `it was minted; ask for a new one and re-run.`,
      );
      return EXIT.REFUSED;
    }
    const cert = node.getHubIdentity();
    if (!cert) {
      console.error("Joined but the hub's identity is not readable; nothing was recorded.");
      return EXIT.ERROR;
    }
    // What this connection actually negotiated, read from the live TLS socket.
    const keyExchange = typeof node.getNegotiatedKeyExchange === "function" ? node.getNegotiatedKeyExchange() : null;
    const postQuantum = typeof keyExchange === "string" && /MLKEM|KYBER/i.test(keyExchange);
    // Remember the room the way /link create and serve do, so a later /link on or the MCP
    // attach resumes it from DIR.
    const loaded = configMod.loadConfig(ompDir);
    const rooms = (loaded.config.rooms || []).filter((r) => r.roomId !== node.roomId);
    rooms.push({
      roomId: node.roomId,
      label: roomLabel || "link",
      hubPrincipalId: cert.principalId,
      hubFingerprint: cert.fingerprint,
      endpoint: target,
      lastJoinedAt: Date.now(),
    });
    configMod.saveConfig({ rooms, currentRoomId: node.roomId }, ompDir);
    // What the host actually stored: a taken name comes back suffixed (`name@abc123`), and that
    // is the name every later connection of this device is routed by.
    // The roster that lists this device arrives just after the admission; wait for it briefly.
    const nameDeadline = Date.now() + 1_500;
    while (!node.getHubAssignedName() && Date.now() < nameDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const storedName = node.getHubAssignedName() || node.terminalName;
    // --grant: this machine's owner lets the host's agents read here (or use the file inbox).
    // It is this side's decision about this side's files, recorded in this side's own store.
    let granted = null;
    if (joinGrant) {
      try {
        const { loadTypeScript } = await import("./ts-loader.mjs");
        const authz = await loadTypeScript(new URL("../src/authorization.ts", import.meta.url).href, "omp-link");
        const updates = Object.fromEntries(joinGrant.map((f) => [f, true]));
        if (authz.updateDevicePermissions(cert.fingerprint, updates, ompDir)) granted = joinGrant;
      } catch {}
      if (!granted) console.error("Joined, but could not record --grant; run: agentlinx devices allow hub " + flags.grant.trim() + " --room " + (roomLabel || "link"));
    }
    const label = roomLabel || "link";
    // The one-line path finishes the job: the room is registered for `mcp --rooms`, and with
    // --connect the harnesses on this machine are wired. The explicit form keeps printing the
    // commands instead, because a script that passed --omp-dir decides those steps itself.
    const finish = viaTicket || flags.connect === true;
    let registered = null;
    let wiring = null;
    if (finish) {
      const roomsFile = typeof flags.file === "string" && flags.file.trim() ? flags.file.trim() : defaultRoomsFilePath();
      try {
        registerRoom(roomsFile, label, ompDir);
        registered = roomsFile;
      } catch (err) {
        console.error(`Joined, but could not register the room in ${roomsFile}: ${err?.message || String(err)}`);
      }
      if (flags.connect === true) wiring = connectHarnesses({ apply: true, only: null });
    }
    if (flags.json === true) {
      emitJson({
        ok: true, roomId: node.roomId, endpoint: target, ompDir, name: storedName, room: label, keyExchange, postQuantum,
        ...(finish ? { roomsFile: registered, connect: wiring, granted: granted ?? [] } : {}),
      });
    } else {
      emit(`Joined ${plainLine(target, 128)} as "${plainLine(storedName, 80)}". State and pinned host recorded in ${ompDir}.`);
      if (keyExchange) {
        emit(postQuantum
          ? `Connection: TLS 1.3, mutual authentication, post-quantum key exchange (${keyExchange}).`
          : `Connection: TLS 1.3, mutual authentication, classic key exchange (${keyExchange}). Post-quantum needs OpenSSL 3.5 on both computers: official Node 22.20+ or 24.5+ builds.`);
      }
      if (!finish) {
        emit(`  Add to multi-room MCP: agentlinx rooms add ${label} ${ompDir}`);
        emit(`  Or run directly      : agentlinx mcp --room ${label}=${ompDir} --name ${plainLine(storedName, 80)}`);
      } else {
        if (registered) emit(`Room "${label}" registered in ${registered}.`);
        // Say what an invite grants, so the first refused link_exec is not a surprise.
        if (granted) {
          emit(`The host's agents may here: message, ${granted.join(", ")}  (undo: agentlinx devices deny hub ${flags.grant.trim()} --room ${label}).`);
        } else {
          emit("The host's agents can message this machine but not read its repos. To allow that:");
          emit(`  agentlinx devices allow hub read --room ${label}`);
        }
        emit("What this machine may do in the room is the host's decision (agentlinx devices allow <this device> read, there).");
        if (wiring) {
          for (const line of renderConnect(wiring)) emit(line);
        } else {
          emit("Wire this machine's agents (Claude Code, Codex, Cursor): agentlinx connect --apply");
        }
      }
    }
    return EXIT.OK;
  } catch (err) {
    console.error(`Join failed: ${err?.message || String(err)}`);
    return EXIT.ERROR;
  } finally {
    try { await node.stop(); } catch {}
  }
}

/** This machine's short hostname as a device name, or the old per-process fallback. */
function defaultJoinName() {
  let host = "";
  try {
    host = String(hostname() || "").split(".")[0].replace(/[^A-Za-z0-9._-]/g, "").replace(/^[^A-Za-z0-9_]+/, "").slice(0, 40);
  } catch {}
  return host || `omp-link-join-${process.pid}`;
}

// ── Multi-room config (`agentlinx rooms`) ────────────────────────────────────

function defaultRoomsFilePath() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentlinx", "rooms.json");
}

/** Add or replace one room in the rooms file, atomically and 0600. Throws on an unreadable file. */
function registerRoom(roomsFile, name, dir) {
  let doc = { rooms: [] };
  if (existsSync(roomsFile)) {
    const parsed = JSON.parse(readFileSync(roomsFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.rooms)) {
      throw new Error(`expected {"rooms": [...]}`);
    }
    doc = parsed;
  }
  const entry = { name, dir: resolve(dir) };
  doc.rooms = doc.rooms.filter((r) => r.name !== name);
  doc.rooms.push(entry);
  mkdirSync(dirname(roomsFile), { recursive: true, mode: 0o700 });
  const tmp = `${roomsFile}.tmp.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, roomsFile);
  return entry;
}

function runRooms(flags, positionals) {
  const sub = String(positionals[0] || "list").trim().toLowerCase();
  const roomsFile = typeof flags.file === "string" && flags.file.trim()
    ? flags.file.trim()
    : defaultRoomsFilePath();
  let doc = { rooms: [] };
  if (existsSync(roomsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(roomsFile, "utf8"));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.rooms)) {
        doc = parsed;
      } else {
        console.error(`${roomsFile}: expected {"rooms": [...]}`);
        return EXIT.ERROR;
      }
    } catch (err) {
      console.error(`Cannot read ${roomsFile}: ${err?.message || String(err)}`);
      return EXIT.ERROR;
    }
  }

  if (sub === "list") {
    if (flags.json === true) {
      emitJson({ ok: true, file: roomsFile, rooms: doc.rooms });
    } else if (doc.rooms.length === 0) {
      emit(`No rooms configured in ${roomsFile}.`);
      emit("Add one with: agentlinx rooms add <name> <state-dir>");
    } else {
      emit(`Rooms in ${roomsFile}:`);
      for (const r of doc.rooms) {
        const who = r.terminalName ? ` (as ${plainLine(r.terminalName, 64)})` : "";
        emit(`  ${plainLine(r.name, 64)}  ${plainLine(r.dir, 256)}${who}`);
      }
    }
    return EXIT.OK;
  }

  if (sub === "add") {
    const name = String(positionals[1] || "").trim();
    const dir = String(positionals[2] || "").trim();
    if (!name || !dir) {
      console.error("Usage: agentlinx rooms add <name> <state-dir> [--name <terminal>]");
      return EXIT.USAGE;
    }
    if (!SAFE_NAME.test(name)) {
      console.error(`Room name "${plainLine(name, 80)}" must match ^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$.`);
      return EXIT.USAGE;
    }
    const termName = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : undefined;
    if (termName && !SAFE_NAME.test(termName)) {
      console.error(`--name "${plainLine(termName, 80)}" must match ^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$.`);
      return EXIT.USAGE;
    }
    const expandedDir = dir === "~" ? homedir() : (dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir);
    const resolvedDir = resolve(expandedDir);
    const entry = termName ? { name, dir: resolvedDir, terminalName: termName } : { name, dir: resolvedDir };
    doc.rooms = doc.rooms.filter((r) => r.name !== name);
    doc.rooms.push(entry);
    mkdirSync(dirname(roomsFile), { recursive: true, mode: 0o700 });
    const tmpAdd = `${roomsFile}.tmp.${randomBytes(6).toString("hex")}`;
    writeFileSync(tmpAdd, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try { chmodSync(tmpAdd, 0o600); } catch {}
    renameSync(tmpAdd, roomsFile);
    if (flags.json === true) emitJson({ ok: true, file: roomsFile, added: entry, rooms: doc.rooms });
    else emit(`Saved room "${name}" -> ${resolvedDir} in ${roomsFile}.`);
    return EXIT.OK;
  }

  if (sub === "remove" || sub === "rm") {
    const name = String(positionals[1] || "").trim();
    if (!name) {
      console.error("Usage: agentlinx rooms remove <name>");
      return EXIT.USAGE;
    }
    const before = doc.rooms.length;
    doc.rooms = doc.rooms.filter((r) => r.name !== name);
    if (doc.rooms.length === before) {
      if (flags.json === true) emitJson({ ok: false, file: roomsFile, error: `Room "${name}" not found` });
      else console.error(`Room "${name}" not found in ${roomsFile}.`);
      return EXIT.REFUSED;
    }
    mkdirSync(dirname(roomsFile), { recursive: true, mode: 0o700 });
    const tmpRm = `${roomsFile}.tmp.${randomBytes(6).toString("hex")}`;
    writeFileSync(tmpRm, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try { chmodSync(tmpRm, 0o600); } catch {}
    renameSync(tmpRm, roomsFile);
    if (flags.json === true) emitJson({ ok: true, file: roomsFile, removed: name, rooms: doc.rooms });
    else emit(`Removed room "${name}" from ${roomsFile}.`);
    return EXIT.OK;
  }

  console.error(`Unknown rooms subcommand "${sub}". Use list, add, or remove.`);
  return EXIT.USAGE;
}

async function runUp(flags) {
  const roomName = flags.room === undefined ? undefined : String(flags.room).trim();
  if (roomName !== undefined && !SAFE_NAME.test(roomName)) {
    console.error(`--room "${plainLine(roomName, 80)}" must match ^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$.`);
    return EXIT.USAGE;
  }
  const networkMode = flags.network === undefined ? undefined : String(flags.network).trim().toLowerCase();
  if (networkMode !== undefined && !NETWORK_MODES.includes(networkMode)) {
    console.error(`--network must be one of ${NETWORK_MODES.join(", ")}, got "${flags.network}"`);
    return EXIT.USAGE;
  }
  let port;
  if (flags.port !== undefined) {
    port = Number(flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(`--port must be an integer 0-65535, got "${flags.port}"`);
      return EXIT.USAGE;
    }
  }
  let mcpPort;
  if (flags.mcpPort !== undefined) {
    mcpPort = Number(flags.mcpPort);
    if (!Number.isInteger(mcpPort) || mcpPort < 0 || mcpPort > 65535) {
      console.error(`--mcp-port must be an integer 0-65535, got "${flags.mcpPort}"`);
      return EXIT.USAGE;
    }
  }
  let holdEvery;
  if (flags.holdEvery === undefined) flags.holdEvery = await optionFallback("holdEvery");
  if (flags.holdEvery !== undefined) {
    holdEvery = Number(flags.holdEvery);
    if (!Number.isInteger(holdEvery) || holdEvery < 0 || holdEvery > 49) {
      console.error(`--hold-every must be an integer 0-49, got "${flags.holdEvery}"`);
      return EXIT.USAGE;
    }
  }
  const customOmpDir = typeof flags.dir === "string" && flags.dir.trim()
    ? flags.dir.trim()
    : (typeof flags.ompDir === "string" && flags.ompDir.trim() ? flags.ompDir.trim() : undefined);

  const roomsFile = typeof flags.file === "string" && flags.file.trim() ? flags.file.trim() : undefined;
  let inviteGrant;
  if (typeof flags.grant === "string") {
    const parsed = parseCapabilityList(flags.grant, { inviteOnly: true });
    if (parsed.error) {
      console.error(`--grant: ${parsed.error}`);
      return EXIT.USAGE;
    }
    inviteGrant = { fields: parsed.fields, text: flags.grant.trim() };
  }
  const room = roomName || "lab";
  const stateDir = customOmpDir ? resolve(customOmpDir) : join(homedir(), ".agentlinx", "rooms", room);

  // Wiring first, also when the room is already running: re-running `up` is how a human picks up
  // an agent app installed since. Quiet when every app already has AgentLinx.
  if (process.env.AGENTLINX_UP_CHILD !== "1" && flags.json !== true && flags.noConnect !== true) {
    await offerWiring(flags);
  }
  if (process.env.AGENTLINX_UP_CHILD !== "1") {
    const running = runningHub(stateDir);
    if (running.pid && !running.notHub) {
      return reportAlreadyRunning({ room, stateDir, pid: running.pid, json: flags.json === true, networkMode, grant: flags.grant });
    }
  }

  const { loadTypeScript } = await import("./ts-loader.mjs");
  const upMod = await loadTypeScript(new URL("../src/up.ts", import.meta.url).href, "agentlinx up");

  if (flags.detach === true) return await runUpDetached({ room, stateDir, json: flags.json === true, renderUpText: upMod.renderUpText });

  const { ServeStartError } = await loadTypeScript(new URL("../src/serve.ts", import.meta.url).href, "agentlinx up");
  // Launched by `up --detach`: the parent is waiting on the IPC channel for the room's details
  // (or for this process to exit). Nothing is printed here; the parent renders.
  const detachedChild = process.env.AGENTLINX_UP_CHILD === "1" && typeof process.send === "function";
  let handle;
  try {
    handle = await upMod.startUp({
      room: typeof flags.room === "string" ? flags.room : undefined,
      networkMode,
      port,
      mcpPort,
      name: typeof flags.name === "string" ? flags.name : undefined,
      holdEvery,
      allowAnyInterface: flags.allowAnyInterface === true,
      customOmpDir,
      roomsFile,
      inviteGrant,
      token: typeof flags.token === "string" ? flags.token : process.env.AGENTLINX_MCP_TOKEN,
      ui: flags.ui === true,
      uiPort: flags.uiPort !== undefined ? Number(flags.uiPort) : undefined,
      json: flags.json === true,
      quiet: detachedChild,
      childScript: fileURLToPath(new URL("./omp-link-mcp.mjs", import.meta.url)),
    });
  } catch (err) {
    if (err instanceof ServeStartError) {
      console.error(`agentlinx up: ${err.message}`);
      return err.exitCode;
    }
    console.error(`agentlinx up: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.ERROR;
  }
  if (detachedChild) {
    try {
      process.send(handle.info, () => {
        try { process.disconnect(); } catch {}
      });
    } catch {}
  }
  return await handle.done;
}

/**
 * `up --detach`: the same `up`, as a background process that outlives this terminal.
 *
 * Not a daemon and not a service: one detached child, its output in `<stateDir>/up.log`, its pid
 * in the `serve.pid` every hub already writes, stopped by `down`. The parent learns the room is
 * ready from one IPC message, or that it failed from the child's exit; it never polls for either.
 */
async function runUpDetached({ room, stateDir, json, renderUpText }) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const logFile = join(stateDir, "up.log");
  let logFd;
  try {
    logFd = openSync(logFile, "a", 0o600);
  } catch (err) {
    console.error(`agentlinx up: cannot open ${logFile}: ${err?.message || String(err)}`);
    return EXIT.ERROR;
  }
  const args = process.argv.slice(2).filter((a) => a !== "--detach" && a !== "--json");
  const child = spawn(process.execPath, [process.argv[1], ...args], {
    detached: true,
    stdio: ["ignore", logFd, logFd, "ipc"],
    env: { ...process.env, AGENTLINX_UP_CHILD: "1" },
  });
  try { closeSync(logFd); } catch {}

  const outcome = await new Promise((resolveOutcome) => {
    child.once("message", (info) => resolveOutcome({ info }));
    child.once("exit", (code) => resolveOutcome({ code: code ?? EXIT.ERROR }));
    child.once("error", (err) => resolveOutcome({ code: EXIT.ERROR, error: err }));
  });
  if (!outcome.info) {
    let tail = "";
    try {
      tail = readFileSync(logFile, "utf8").trimEnd().split("\n").slice(-6).join("\n");
    } catch {}
    console.error(tail || `agentlinx up: the background process exited (code ${outcome.code}). See ${logFile}.`);
    return outcome.code || EXIT.ERROR;
  }
  try { child.disconnect(); } catch {}
  child.unref();
  const info = outcome.info;
  if (json) {
    emitJson({ ...info, detached: true, logFile });
  } else {
    emit(renderUpText(info));
    emit(`Running in the background (pid ${info.pid}). Log: ${logFile}`);
    emit(`Stop it with: ${cliPrefix()} down${room === "lab" ? "" : ` --room ${room}`}`);
  }
  return EXIT.OK;
}

/**
 * The pid of the hub serving `stateDir`, or 0. A pid file can outlive its process and the number
 * can be reused, so where the platform lets us look, only a process that is recognisably a hub
 * counts. `notHub` reports a live pid that is something else, so `down` can refuse to signal it.
 */
/** Commands that act on one room's state directory and follow `--room` / the running room. */
const ROOM_VERBS = ["status", "peers", "held", "pairing", "devices", "release", "deny", "resume", "invite", "accept", "revoke", "send", "shared", "doctor"];

/** Rooms with a live `up`/`serve` hub on this computer: [{ room, dir, pid }]. */
function runningUpRooms() {
  const base = join(homedir(), ".agentlinx", "rooms");
  let names = [];
  try { names = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
  return names
    .map((room) => ({ room, dir: join(base, room), ...runningHub(join(base, room)) }))
    .filter((r) => r.pid > 0 && !r.notHub)
    .map(({ room, dir, pid }) => ({ room, dir, pid }))
    .sort((a, b) => a.room.localeCompare(b.room));
}

function runningHub(stateDir) {
  const pidFile = join(stateDir, "serve.pid");
  let pid = 0;
  try {
    pid = Number(readFileSync(pidFile, "utf8").trim());
  } catch {}
  if (!Number.isInteger(pid) || pid <= 1 || !pidAlive(pid)) return { pid: 0, pidFile, notHub: false };
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    if (!/\0(up|serve)(\0|$)/.test(cmdline)) return { pid, pidFile, notHub: true };
  } catch {}
  return { pid, pidFile, notHub: false };
}

/**
 * `up` on a room that is already running: say so and show how to reach it, instead of failing on
 * a port in use. The running hub left `up.json` (0600, its own state dir) with what it printed at
 * start, minus the single-use join line, which a later `up` cannot honestly repeat.
 */
function reportAlreadyRunning({ room, stateDir, pid, json, networkMode, grant }) {
  let saved = null;
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, "up.json"), "utf8"));
    if (parsed && parsed.pid === pid) saved = parsed;
  } catch {}
  const cli = cliPrefix();
  const roomFlag = room === "lab" ? "" : ` --room ${room}`;
  const runningMode = saved?.hub?.networkMode ?? null;
  const wantsOther = networkMode !== undefined && runningMode !== null && networkMode !== runningMode;
  if (json) {
    emitJson({ ok: true, event: "up", alreadyRunning: true, room, pid, stateDir, hub: saved?.hub ?? null, ui: saved?.ui ?? null, version: saved?.version ?? null, networkMismatch: wantsOther ? { running: runningMode, requested: networkMode } : null });
    return EXIT.OK;
  }
  emit(`Room "${room}" is already running on this computer (pid ${pid}). Nothing was restarted.`);
  if (saved?.hub) {
    const reach = saved.hub.loopbackOnly ? "this computer only" : `${saved.hub.networkMode} (${(saved.hub.listen || []).join(", ")})`;
    emit(`  hub    ${saved.hub.endpoint}   reach: ${reach}`);
  }
  if (saved?.ui?.url) emit(`  ui     ${saved.ui.url}`);
  if (wantsOther) {
    emit("");
    emit(`It is running with --network ${runningMode}. To switch to ${networkMode}, stop it and start it again:`);
    // Carry --grant into the restart line: dropping it would restart the room message-only.
    const grantFlag = typeof grant === "string" && grant.trim() ? ` --grant ${plainLine(grant.trim(), 64)}` : "";
    emit(`  ${cli} down${roomFlag} && ${cli} up${roomFlag} --network ${networkMode}${grantFlag}`);
    emit("Agents that are already open reconnect by themselves on their next link tool call.");
  }
  emit("");
  emit(`Stop it with: ${cli} down${roomFlag}`);
  return EXIT.OK;
}

/** How printed commands name this CLI: `agentlinx` in a source checkout, else `npx -y agentlinx`. */
function cliPrefix() {
  return existsSync(join(REPO_DIR, ".git")) ? "agentlinx" : "npx -y agentlinx";
}

async function runDown(flags) {
  const roomName = flags.room === undefined ? "lab" : String(flags.room).trim();
  if (!SAFE_NAME.test(roomName)) {
    console.error(`--room "${plainLine(roomName, 80)}" must match ^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$.`);
    return EXIT.USAGE;
  }
  const custom = typeof flags.dir === "string" && flags.dir.trim()
    ? flags.dir.trim()
    : (typeof flags.ompDir === "string" && flags.ompDir.trim() ? flags.ompDir.trim() : "");
  const stateDir = custom ? resolve(custom) : join(homedir(), ".agentlinx", "rooms", roomName);
  const { pid, pidFile, notHub } = runningHub(stateDir);
  if (!pid) {
    if (flags.json === true) emitJson({ ok: false, room: roomName, error: "not running", reason: "no-hub" });
    else console.error(`Room "${roomName}" is not running on this machine (${pidFile}).`);
    return EXIT.UNAVAILABLE;
  }
  if (notHub) {
    console.error(`${pidFile} names pid ${pid}, which is not an AgentLinx hub. Nothing was signalled; remove the stale pid file.`);
    return EXIT.REFUSED;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    console.error(`Could not signal pid ${pid}: ${err?.message || String(err)}`);
    return EXIT.ERROR;
  }
  const deadline = Date.now() + 10_000;
  while (pidAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const stopped = !pidAlive(pid);
  if (flags.json === true) emitJson({ ok: stopped, room: roomName, pid });
  else if (stopped) emit(`Room "${roomName}" stopped (pid ${pid}).`);
  else console.error(`pid ${pid} did not exit within 10 s after SIGTERM.`);
  return stopped ? EXIT.OK : EXIT.ERROR;
}

// ── Auto-detect & wire local harnesses (`agentlinx connect`) ─────────────────

function commandExists(bin) {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Is an agent app's own command installed for this user? npm and npx put the current project's
 * `node_modules/.bin` on PATH, so a project that merely depends on an app's package (this repo
 * depends on Pi's) would otherwise "find" that app and get its config written.
 */
function appCommandExists(bin) {
  for (const dir of String(process.env.PATH || "").split(delimiter)) {
    if (!dir || dir.split(sep).includes("node_modules")) continue;
    try {
      accessSync(join(dir, bin), fsConstants.X_OK);
      if (statSync(join(dir, bin)).isFile()) return true;
    } catch {}
  }
  return false;
}

/** Where `up` keeps the copy of AgentLinx that agent apps start (see `ensureStableInstall`). */
const APP_HOME = join(homedir(), ".agentlinx", "app");
const MCP_ENTRY = "agentlinx";
/** Suffix of the one-time copy of an app's config, taken before AgentLinx first edits it. */
const BACKUP_SUFFIX = ".before-agentlinx";

/** True when this CLI runs from a source checkout, which agent apps then use in place. */
function isCheckout() {
  return existsSync(join(REPO_DIR, ".git"));
}

/** The directory of an installed package `name`, found from this package (no exports-map reliance). */
function packageDir(name) {
  const req = createRequire(join(REPO_DIR, "package.json"));
  let dir = dirname(req.resolve(name));
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg && pkg.name === name) return dir;
    } catch {}
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`cannot locate the installed "${name}" package`);
}

/**
 * The AgentLinx copy agent apps run. From a source checkout that is the checkout. From npm or npx
 * it is `~/.agentlinx/app/current`, a link to `~/.agentlinx/app/<version>`: this package plus its
 * one dependency (ws), copied outside any npm cache. Agent apps then start AgentLinx by absolute
 * path, so no session start depends on npx, on a cache that `npm cache clean` empties, or on a
 * PATH that desktop apps often lack. With `create` false nothing is written (a preview).
 */
function ensureStableInstall({ create }) {
  if (isCheckout()) return REPO_DIR;
  const current = join(APP_HOME, "current");
  if (!create) return current;
  const target = join(APP_HOME, VERSION);
  if (!existsSync(join(target, "bin", "agentlinx-mcp.mjs"))) {
    mkdirSync(APP_HOME, { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp-${randomBytes(4).toString("hex")}`;
    const ownModules = join(REPO_DIR, "node_modules");
    cpSync(REPO_DIR, tmp, { recursive: true, filter: (src) => src !== ownModules && !src.startsWith(`${ownModules}/`) });
    cpSync(packageDir("ws"), join(tmp, "node_modules", "ws"), { recursive: true });
    try {
      renameSync(tmp, target);
    } catch (err) {
      // Another `up` finished the same copy first: theirs is as good as ours.
      rmSync(tmp, { recursive: true, force: true });
      if (!existsSync(join(target, "bin", "agentlinx-mcp.mjs"))) throw err;
    }
  }
  const link = `${current}.tmp-${randomBytes(4).toString("hex")}`;
  symlinkSync(VERSION, link);
  renameSync(link, current);
  return current;
}

/**
 * The command an agent app runs to start this agent's MCP server: the absolute path of the node
 * running now and the stable copy's launcher. Never bare `node` or `npx`: desktop apps and
 * editors often start servers without the user's shell PATH.
 */
function mcpLauncher(harnessId, root) {
  return { command: process.execPath, args: [join(root, "bin", "agentlinx-mcp.mjs"), "--rooms", "--harness", harnessId] };
}

const SKILL_NAMES = ["agentlinx-coordination", "agentlinx-setup"];

/** Folders AgentLinx created in agent apps' config trees, so `uninstall` can take them back. */
const CREATED_FILE = join(homedir(), ".agentlinx", "created.json");

/** Create `dir` (recursively), recording every folder that did not exist before. */
function mkdirTracked(dir, mode) {
  const missing = [];
  for (let d = resolve(dir); d !== dirname(d) && !existsSync(d); d = dirname(d)) missing.push(d);
  mkdirSync(dir, { recursive: true, ...(mode ? { mode } : {}) });
  if (missing.length === 0) return;
  let known = [];
  try { known = JSON.parse(readFileSync(CREATED_FILE, "utf8")).dirs ?? []; } catch {}
  const dirs = [...new Set([...known, ...missing])];
  try {
    mkdirSync(dirname(CREATED_FILE), { recursive: true, mode: 0o700 });
    writeFileSync(CREATED_FILE, `${JSON.stringify({ dirs }, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

/** Remove the recorded folders that are empty now, deepest first. A folder with anything in it stays. */
function removeCreatedDirs() {
  let dirs = [];
  try { dirs = JSON.parse(readFileSync(CREATED_FILE, "utf8")).dirs ?? []; } catch { return []; }
  const removed = [];
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try { rmdirSync(d); removed.push(d); } catch {}
  }
  rmSync(CREATED_FILE, { force: true });
  return removed;
}

/** Copy the AgentLinx skills from `root` into a skills directory. Returns the names installed. */
function installSkills(skillsDir, root) {
  const installed = [];
  for (const name of SKILL_NAMES) {
    const src = join(root, "skills", name);
    if (!existsSync(join(src, "SKILL.md"))) continue;
    const dst = join(skillsDir, name);
    try {
      // A symlink there is a developer's own link to a checkout (setup.sh): leave it alone.
      if (lstatSync(dst).isSymbolicLink()) {
        installed.push(name);
        continue;
      }
    } catch {}
    mkdirTracked(skillsDir);
    cpSync(src, dst, { recursive: true, force: true });
    installed.push(name);
  }
  return installed;
}

/** Remove the AgentLinx skills from a skills directory (copies only; a developer's symlink stays). */
/**
 * Remove an app's cached copy of AgentLinx's tool schemas: only a real folder of plain .json and
 * .md files, so a symlink or anything else at that path is left alone. Returns whether it did.
 */
function removeSchemaCache(dir) {
  try {
    if (!dir || !lstatSync(dir).isDirectory()) return false;
    const entries = readdirSync(dir, { withFileTypes: true });
    if (!entries.every((e) => e.isFile() && /\.(json|md)$/.test(e.name))) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function removeSkills(skillsDir) {
  const removed = [];
  for (const name of SKILL_NAMES) {
    const dst = join(skillsDir, name);
    try {
      if (lstatSync(dst).isSymbolicLink()) continue;
      if (!existsSync(join(dst, "SKILL.md"))) continue;
      rmSync(dst, { recursive: true, force: true });
      removed.push(name);
    } catch {}
  }
  return removed;
}

/**
 * Every agent app AgentLinx knows how to wire, with where it reads MCP servers and skills and how
 * a session that was already open picks up a new server. Paths are each app's documented user
 * scope (checked 2026-12-05). `kind` says how the MCP entry is written:
 *   cli       the app's own `mcp add` command (Claude Code, Codex)
 *   json      `mcpServers.agentlinx = {command, args}` in a JSON file
 *   opencode  OpenCode's `mcp` block (`type: "local"`, `command` as one array)
 */
function agentApps() {
  const home = homedir();
  const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  const desktopDir = process.platform === "darwin"
    ? join(home, "Library", "Application Support", "Claude")
    : process.platform === "win32"
      ? join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Claude")
      : join(xdg, "Claude");
  const piDir = process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
  const agentsSkills = join(home, ".agents", "skills");
  return [
    {
      id: "claude", label: "Claude Code", kind: "cli",
      found: appCommandExists("claude") || existsSync(join(home, ".claude")),
      skills: [join(home, ".claude", "skills")],
      reload: "start a new session",
    },
    {
      // Codex reads both $CODEX_HOME/skills and ~/.agents/skills; one copy, in the shared folder,
      // so a skill never appears twice.
      id: "codex", label: "Codex", kind: "cli",
      found: appCommandExists("codex") || existsSync(join(home, ".codex")),
      skills: [agentsSkills],
      legacySkills: [join(process.env.CODEX_HOME || join(home, ".codex"), "skills")],
      reload: "start a new session (desktop app: restart it)",
    },
    {
      id: "antigravity", label: "Antigravity", kind: "json",
      found: appCommandExists("agy") || existsSync(join(home, ".gemini", "config")) || existsSync(join(home, ".gemini", "antigravity")),
      file: join(home, ".gemini", "config", "mcp_config.json"),
      skills: [join(home, ".gemini", "config", "skills")],
      // agy writes each server's tool schemas here when it starts and leaves them after the entry
      // is gone (checked with agy 1.5.25); it rebuilds the folder while the entry exists.
      schemaCache: join(home, ".gemini", "antigravity-cli", "mcp", MCP_ENTRY),
      reload: "agy: /mcp · app or IDE: MCP servers, Refresh",
    },
    {
      id: "opencode", label: "OpenCode", kind: "opencode",
      found: appCommandExists("opencode") || existsSync(join(xdg, "opencode")),
      file: join(xdg, "opencode", "opencode.json"),
      skills: [agentsSkills],
      reload: "restart OpenCode",
    },
    {
      id: "pi", label: "Pi", kind: "json",
      found: appCommandExists("pi") || existsSync(piDir),
      file: join(piDir, "mcp.json"),
      native: [join(home, ".pi", "agent", "extensions", "omp-link"), join(home, ".pi", "extensions", "omp-link")],
      skills: [agentsSkills],
      reload: "/reload",
    },
    {
      id: "omp", label: "omp", kind: "json",
      found: commandExists("omp") || existsSync(join(home, ".omp")),
      file: join(home, ".omp", "agent", "mcp.json"),
      native: [join(home, ".omp", "agent", "extensions", "omp-link"), join(home, ".omp", "extensions", "omp-link")],
      skills: [join(home, ".omp", "agent", "skills")],
      reload: "/mcp reload",
    },
    {
      id: "claude-desktop", label: "Claude Desktop", kind: "json",
      found: existsSync(desktopDir),
      file: join(desktopDir, "claude_desktop_config.json"),
      skills: [],
      reload: "quit Claude Desktop fully and reopen it",
      note: "skills: upload each skill folder as a ZIP in Claude Desktop (Customize > Skills)",
    },
    {
      id: "cursor", label: "Grok Build (Cursor)", kind: "json",
      found: commandExists("cursor") || existsSync(join(home, ".cursor")),
      file: join(home, ".cursor", "mcp.json"),
      skills: [agentsSkills],
      reload: "restart it",
    },
  ];
}

/** The ids `connect --harness` and `uninstall --harness` accept. */
const APP_IDS = ["claude", "codex", "antigravity", "opencode", "pi", "omp", "claude-desktop", "cursor"];

/** Parse a config file as a JSON object, or say why it cannot be edited safely. */
function readJsonObject(file) {
  if (!existsSync(file)) return { doc: {} };
  const text = readFileSync(file, "utf8");
  if (text.trim() === "") return { doc: {} };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Comments or trailing commas (JSONC) are the user's file in a form we cannot rewrite
    // without losing them: hand them the entry instead.
    return { error: `${file} is not plain JSON (comments?); left untouched` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: `${file} is not a JSON object; left untouched` };
  return { doc: parsed };
}

/** Write a JSON config atomically (0600), keeping a one-time copy of the original beside it. */
function writeJsonConfig(file, doc) {
  mkdirTracked(dirname(file), 0o700);
  if (existsSync(file) && !existsSync(`${file}${BACKUP_SUFFIX}`)) {
    try { cpSync(file, `${file}${BACKUP_SUFFIX}`); } catch {}
  }
  writeJsonFile(file, doc);
}

const isEmptyServerTable = (v) => !!v && typeof v === "object" && !Array.isArray(v)
  && Object.keys(v).every((k) => k === "servers" && isEmptyServerTable(v.servers));

/**
 * Write a config after taking our entry out. Never makes a backup: one taken now would keep
 * AgentLinx's own entry under the `.before-agentlinx` name. If what is left is what the file
 * held before AgentLinx's first edit, the original is put back byte for byte; if AgentLinx
 * created the file and nothing else is in it, the file is deleted.
 */
function writeJsonAfterRemoval(file, doc) {
  const backup = `${file}${BACKUP_SUFFIX}`;
  if (existsSync(backup)) {
    let original = null;
    try {
      const raw = readFileSync(backup, "utf8");
      original = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch {}
    if (original && typeof original === "object") {
      // The server table our first edit added to a file that had none.
      for (const k of ["mcpServers", "mcp"]) if (!(k in original) && isEmptyServerTable(doc[k])) delete doc[k];
      if (JSON.stringify(original) === JSON.stringify(doc)) {
        renameSync(backup, file);
        return;
      }
    }
  } else if (Object.entries(doc).every(([k, v]) => k === "$schema" || ((k === "mcpServers" || k === "mcp") && isEmptyServerTable(v)))) {
    rmSync(file, { force: true });
    return;
  }
  writeJsonFile(file, doc);
}

function writeJsonFile(file, doc) {
  const dir = dirname(file);
  mkdirTracked(dir, 0o700);
  const tmp = `${file}.tmp.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, file);
}

const sameLauncher = (a, b) => !!a && a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args);

/** Set (or with `remove`, delete) the AgentLinx entry in a JSON-configured app. Returns "done" | "already" | "absent". */
function editJsonApp(app, launcher, { remove = false } = {}) {
  const { doc, error } = readJsonObject(app.file);
  if (error) {
    // A file we cannot parse is never rewritten. On removal, one that does not even contain the
    // entry's quoted name holds nothing of ours, so there is nothing left for the user to do.
    if (remove && !readFileSync(app.file, "utf8").includes(`"${MCP_ENTRY}"`)) return "absent";
    throw new Error(error);
  }
  if (app.kind === "opencode") {
    // OpenCode 2 nests servers under `mcp.servers`; version 1 keyed them directly under `mcp`,
    // which version 2 still reads. Use whichever shape the file already has.
    const mcp = doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp) ? doc.mcp : {};
    const nested = mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers);
    const table = nested ? mcp.servers : mcp;
    if (remove) {
      if (!(MCP_ENTRY in table)) return "absent";
      delete table[MCP_ENTRY];
      doc.mcp = mcp;
      writeJsonAfterRemoval(app.file, doc);
      return "done";
    }
    const entry = nested
      ? { type: "local", command: [launcher.command, ...launcher.args] }
      : { type: "local", command: [launcher.command, ...launcher.args], enabled: true };
    const have = table[MCP_ENTRY];
    if (have && JSON.stringify(have.command) === JSON.stringify(entry.command) && have.type === "local" && have.enabled !== false && have.disabled !== true) return "already";
    table[MCP_ENTRY] = entry;
    doc.mcp = mcp;
    if (!doc.$schema && !existsSync(app.file)) doc.$schema = "https://opencode.ai/config.json";
    writeJsonConfig(app.file, doc);
    return "done";
  }
  const servers = doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers) ? doc.mcpServers : {};
  if (remove) {
    if (!(MCP_ENTRY in servers)) return "absent";
    delete servers[MCP_ENTRY];
    doc.mcpServers = servers;
    writeJsonAfterRemoval(app.file, doc);
    return "done";
  }
  if (sameLauncher(servers[MCP_ENTRY], launcher)) return "already";
  servers[MCP_ENTRY] = { command: launcher.command, args: launcher.args };
  doc.mcpServers = servers;
  writeJsonConfig(app.file, doc);
  return "done";
}

/** The entry Claude Code or Codex has for AgentLinx now, read from its own config (best effort). */
function cliAppEntry(id) {
  try {
    if (id === "claude") {
      const doc = JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8"));
      return doc?.mcpServers?.[MCP_ENTRY] ?? null;
    }
    const toml = readFileSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8");
    const block = toml.split(/^\[/m).find((part) => /^mcp_servers\.agentlinx\]/.test(part));
    if (!block) return null;
    const command = /^command\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(block)?.[1];
    const argsText = /^args\s*=\s*(\[.*\])/m.exec(block)?.[1];
    return { command: command ? JSON.parse(`"${command}"`) : undefined, args: argsText ? JSON.parse(argsText) : undefined };
  } catch {
    return null;
  }
}

/** Set (or remove) the AgentLinx entry through the app's own CLI. Returns "done" | "already" | "absent" | "manual". */
function editCliApp(app, launcher, { remove = false } = {}) {
  const scope = app.id === "claude" ? ["--scope", "user"] : [];
  if (!appCommandExists(app.id)) return remove && cliAppEntry(app.id) === null ? "absent" : "manual";
  if (remove) {
    try {
      execFileSync(app.id, ["mcp", "remove", ...scope, MCP_ENTRY], { stdio: "ignore", timeout: 30_000 });
      return "done";
    } catch (err) {
      // "Not there" is fine; a remove that failed while the entry is still there is a failure.
      if (cliAppEntry(app.id) === null) return "absent";
      throw Object.assign(new Error(`\`${app.id} mcp remove ${MCP_ENTRY}\` failed: ${err?.message || err}`), { removeFailed: true });
    }
  }
  if (sameLauncher(cliAppEntry(app.id), launcher)) return "already";
  // Replace our own earlier entry so re-running converges instead of failing on "already exists".
  try { execFileSync(app.id, ["mcp", "remove", ...scope, MCP_ENTRY], { stdio: "ignore", timeout: 30_000 }); } catch {}
  execFileSync(app.id, ["mcp", "add", ...scope, MCP_ENTRY, "--", launcher.command, ...launcher.args], { stdio: "ignore", timeout: 30_000 });
  return "done";
}

/** What a human pastes when AgentLinx cannot edit an app's config itself. */
function manualEntry(app, launcher) {
  if (app.kind === "cli") {
    const scope = app.id === "claude" ? " --scope user" : "";
    return `${app.id} mcp add${scope} ${MCP_ENTRY} -- ${[launcher.command, ...launcher.args].join(" ")}`;
  }
  if (app.kind === "opencode") {
    return `add to ${app.file}: ${JSON.stringify({ mcp: { [MCP_ENTRY]: { type: "local", command: [launcher.command, ...launcher.args], enabled: true } } })}`;
  }
  return `add to ${app.file}: ${JSON.stringify({ mcpServers: { [MCP_ENTRY]: { command: launcher.command, args: launcher.args } } })}`;
}

/**
 * Detect agent apps and, with `apply`, add AgentLinx to each one found: the MCP server by absolute
 * path and the two skills where the app reads skills. Re-running converges: an app that already
 * has the same entry is left alone. Every result carries a `status`: "done" (changed now),
 * "already" (nothing to change), "manual" (the human must; `detail` says what), "native" (the
 * omp/pi extension already provides the link tools), "failed".
 */
/** Is `pairedRoomsFallback` on? Environment, then the default state dir's link.json, then the default (on). */
function pairedRoomsFallbackOn() {
  const env = process.env.AGENTLINX_PAIRED_ROOMS_FALLBACK;
  if (env !== undefined && env !== "") return !/^(0|false|no|off)$/i.test(env.trim());
  try {
    const dir = process.env.AGENTLINX_DIR || process.env.OMP_DIR || join(homedir(), ".agentlinx");
    const v = JSON.parse(readFileSync(join(dir, "link.json"), "utf8"))?.options?.pairedRoomsFallback;
    if (typeof v === "boolean") return v;
  } catch {}
  return true;
}

/** The rooms this device is paired in, found on disk (mirror of discoverPairedRooms in src/multi/server.ts). */
function discoverPairedRoomsSync() {
  const found = [];
  const paired = (dir) => existsSync(join(dir, "paired-devices.json")) || existsSync(join(dir, "link.json"));
  const root = join(homedir(), ".agentlinx", "rooms");
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && SAFE_NAME.test(e.name) && paired(join(root, e.name))) found.push({ name: e.name, dir: join(root, e.name) });
    }
  } catch {}
  for (const [name, dir] of [["default", join(homedir(), ".agentlinx")], ["omp", join(homedir(), ".omp")]]) {
    if (paired(dir) && !found.some((f) => f.dir === dir)) found.push({ name, dir });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * With no rooms file, wire the rooms this device is already paired in, so a new agent app joins
 * the room the device is in and not an empty "lab". Never overwrites an existing rooms file.
 */
function wirePairedRooms() {
  const file = defaultRoomsFilePath();
  if (existsSync(file) || !pairedRoomsFallbackOn()) return { file, rooms: [], skipped: existsSync(file) ? "rooms file exists" : "pairedRoomsFallback is off" };
  const rooms = discoverPairedRoomsSync();
  for (const r of rooms) registerRoom(file, r.name, r.dir);
  return { file, rooms: rooms.map((r) => r.name), skipped: rooms.length === 0 ? "this device is paired in no room yet" : null };
}

function connectHarnesses({ apply, only }) {
  const apps = agentApps().filter((a) => !only || a.id === only);
  const root = ensureStableInstall({ create: apply && apps.some((a) => a.found) });
  const detected = apps.map((a) => ({
    id: a.id, label: a.label, found: a.found, file: a.file ?? null, reload: a.reload,
    action: a.kind === "cli" ? manualEntry(a, mcpLauncher(a.id, root)) : `write ${a.file}`,
  }));
  const applied = [];
  if (apply) {
    for (const app of apps) {
      if (!app.found) continue;
      const launcher = mcpLauncher(app.id, root);
      const result = { id: app.id, status: "done", ok: true, detail: "", skills: [], reload: app.reload, note: app.note ?? null };
      try {
        const nativeAt = (app.native || []).find((p) => existsSync(p));
        if (nativeAt) {
          result.status = "native";
          result.detail = `the AgentLinx extension is already loaded (${nativeAt}); no MCP entry added, so the link tools are not doubled`;
        } else if (app.kind === "cli") {
          const outcome = editCliApp(app, launcher);
          result.status = outcome;
          result.detail = outcome === "manual"
            ? `the ${app.id} command is not on PATH; once it is, run: ${manualEntry(app, launcher)}`
            : outcome === "already" ? "already set" : app.id === "claude" ? "registered for every directory (user scope)" : "registered";
        } else {
          const outcome = editJsonApp(app, launcher);
          result.status = outcome;
          result.detail = outcome === "already" ? `already set in ${app.file}` : `updated ${app.file}`;
        }
      } catch (err) {
        result.status = "manual";
        result.detail = `${err?.message || String(err)}. Add it by hand: ${manualEntry(app, launcher)}`;
      }
      if (result.status !== "failed") {
        for (const dir of app.skills) {
          try {
            result.skills.push(...installSkills(dir, root).map((n) => `${n} → ${dir}`));
          } catch (err) {
            result.skillsError = err?.message || String(err);
          }
        }
        // An older AgentLinx put Codex's copy in ~/.codex/skills; with the shared copy in place,
        // that one would show every skill twice.
        if (result.skills.length > 0) for (const dir of app.legacySkills || []) removeSkills(dir);
      }
      result.ok = result.status === "done" || result.status === "already" || result.status === "native";
      applied.push(result);
    }
  }
  let rooms = null;
  if (apply && applied.some((a) => a.ok)) {
    try { rooms = wirePairedRooms(); } catch (err) { rooms = { file: defaultRoomsFilePath(), rooms: [], skipped: `could not write: ${err?.message || String(err)}` }; }
  }
  return { ok: true, apply, root, detected, applied, ...(rooms ? { rooms } : {}) };
}

function renderConnect(report) {
  const lines = [];
  if (!report.apply) {
    lines.push("AgentLinx can add itself to these agent apps (preview; add --apply to do it):");
    for (const h of report.detected) {
      lines.push(`  ${h.found ? "found  " : "absent "} ${h.label.padEnd(20)} ${h.found ? h.action : ""}`.trimEnd());
    }
    return lines;
  }
  if (report.applied.length === 0) {
    lines.push(`No agent app was found on this computer (${agentApps().map((a) => a.label).join(", ")}).`);
    lines.push("Any other MCP host: add this stdio server to its settings:");
    lines.push(`  ${[mcpLauncher("agent", report.root).command, ...mcpLauncher("agent", report.root).args].join(" ")}`);
    return lines;
  }
  const mark = { done: "added  ", already: "ok     ", native: "native ", manual: "manual ", failed: "FAILED " };
  const home = homedir();
  const tilde = (text) => String(text).split(home + "/").join("~/");
  for (const a of report.applied) {
    const label = report.detected.find((h) => h.id === a.id)?.label ?? a.id;
    lines.push(`  ${mark[a.status] ?? a.status} ${label.padEnd(20)} ${tilde(a.detail)}`);
    if (a.skills && a.skills.length > 0 && a.status === "done") {
      // "name → dir" entries, one line per folder: "skills → ~/.claude/skills (agentlinx-setup, …)".
      const byDir = new Map();
      for (const entry of a.skills) {
        const [name, dir] = String(entry).split(" → ");
        byDir.set(dir, [...(byDir.get(dir) ?? []), name]);
      }
      for (const [dir, names] of byDir) lines.push(`         ${"".padEnd(20)} skills → ${tilde(dir)} (${names.sort().join(", ")})`);
    }
    if (a.note) lines.push(`         ${"".padEnd(20)} ${a.note}`);
    if (a.skillsError) lines.push(`         ${"".padEnd(20)} skills not installed: ${a.skillsError}`);
  }
  if (report.rooms && report.rooms.rooms.length > 0) {
    lines.push(`  rooms   wired to the room${report.rooms.rooms.length === 1 ? "" : "s"} this device is paired in: ${report.rooms.rooms.join(", ")} (${report.rooms.file.split(homedir() + "/").join("~/")})`);
  }
  const changed = report.applied.filter((a) => a.status === "done");
  if (changed.length > 0) {
    lines.push("");
    lines.push("New sessions in any repo join the room by themselves, named <app>-<repo>.");
    lines.push("Sessions that were already open need one restart:");
    for (const a of changed) {
      const label = report.detected.find((h) => h.id === a.id)?.label ?? a.id;
      lines.push(`  ${label.padEnd(20)} ${a.reload}`);
    }
  }
  return lines;
}

function runConnect(flags) {
  const only = typeof flags.harness === "string" ? flags.harness.trim().toLowerCase() : null;
  if (only && !APP_IDS.includes(only)) {
    console.error(`--harness must be one of ${APP_IDS.join(", ")}, got "${only}"`);
    return EXIT.USAGE;
  }
  const report = connectHarnesses({ apply: flags.apply === true, only });
  if (flags.json === true) {
    emitJson(report);
  } else {
    for (const line of renderConnect(report)) emit(line);
  }
  return report.applied.some((a) => a.status === "failed") ? EXIT.ERROR : EXIT.OK;
}

/** Is AgentLinx already set in this app, with this launcher? Read-only. */
function appIsWired(app, launcher) {
  try {
    if ((app.native || []).some((p) => existsSync(p))) return true;
    if (app.kind === "cli") return sameLauncher(cliAppEntry(app.id), launcher);
    const { doc } = readJsonObject(app.file);
    if (!doc) return false;
    if (app.kind === "opencode") {
      const mcp = doc.mcp && typeof doc.mcp === "object" ? doc.mcp : {};
      const table = mcp.servers && typeof mcp.servers === "object" ? mcp.servers : mcp;
      return JSON.stringify(table[MCP_ENTRY]?.command) === JSON.stringify([launcher.command, ...launcher.args]);
    }
    return sameLauncher(doc.mcpServers?.[MCP_ENTRY], launcher);
  } catch {
    return false;
  }
}

/** A yes/no question whose default is yes. Never waits on a missing terminal: that is a no. */
async function confirmYes(question, flags) {
  if (flags.yes === true) return true;
  if (flags.noInput === true || !process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [Y/n] `)).trim();
    return answer === "" || /^y(es)?$/i.test(answer);
  } finally {
    rl.close();
  }
}

/**
 * The first half of `up`: add AgentLinx to the agent apps on this computer, asking once. Apps that
 * already have it are not asked about again, so re-running `up` is quiet. Without a terminal and
 * without --yes nothing is changed: an agent that runs `up` cannot consent for the human.
 */
async function offerWiring(flags) {
  const root = ensureStableInstall({ create: false });
  const apps = agentApps().filter((a) => a.found);
  if (apps.length === 0) {
    emit("No agent app found on this computer (Claude Code, Codex, Antigravity, OpenCode, Pi, omp, Claude Desktop, Grok Build).");
    emit(`Any other MCP host can start AgentLinx with: ${cliPrefix()} mcp --rooms`);
    emit("");
    return;
  }
  const unwired = apps.filter((a) => !appIsWired(a, mcpLauncher(a.id, root)));
  // Claude Code and Codex are wired through their own command; without it on PATH there is
  // nothing to consent to, only an entry to paste.
  const pending = unwired.filter((a) => a.kind !== "cli" || appCommandExists(a.id));
  const manualOnly = unwired.filter((x) => !pending.includes(x));
  // The command printed here must start something that exists: put the stable copy in place first.
  const manualRoot = manualOnly.length ? ensureStableInstall({ create: true }) : root;
  for (const a of manualOnly) {
    emit(`${a.label}: found its settings but not the \`${a.id}\` command. To add AgentLinx, run: ${manualEntry(a, mcpLauncher(a.id, manualRoot))}`);
  }
  if (pending.length === 0) {
    if (unwired.length > 0) emit("");
    return;
  }
  const names = pending.map((a) => a.label).join(", ");
  emit(`Found: ${names}.`);
  const yes = await confirmYes("Add AgentLinx to them? (one MCP server entry each, plus two agent skills)", flags);
  if (!yes) {
    emit(`Not changed. To add it later: ${cliPrefix()} connect --apply`);
    emit("");
    return;
  }
  const report = connectHarnesses({ apply: true, only: null });
  for (const line of renderConnect(report)) emit(line);
  emit("");
}

/**
 * `agentlinx uninstall`: take AgentLinx out of every agent app (MCP entry and skill copies), stop
 * the rooms this computer hosts, and delete the copy agent apps ran. Device keys, pinned peers and
 * room transcripts in ~/.agentlinx/rooms stay unless --purge, because deleting a device key is the
 * one step here that cannot be undone.
 */
async function runUninstall(flags) {
  const apps = agentApps();
  const wired = apps.filter((a) => a.found);
  const purge = flags.purge === true;
  const agentlinxHome = join(homedir(), ".agentlinx");
  emit(`This removes AgentLinx from: ${wired.map((a) => a.label).join(", ") || "no agent app found"}.`);
  emit(purge
    ? `--purge: it also deletes ${agentlinxHome} (device keys, pinned computers, room transcripts), ${join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentlinx")} and ${join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agentlinx")} (logs).`
    : `AgentLinx's own data stays: device keys and room transcripts in ${agentlinxHome}, the room list in ${join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentlinx")}, logs in ${join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agentlinx")} (add --purge to delete them too).`);
  const ok = await confirm("Uninstall?", flags);
  if (!ok) {
    emit(flags.noInput === true || !process.stdin.isTTY ? "Nothing was changed (no terminal to confirm; pass --yes)." : "Nothing was changed.");
    return EXIT.REFUSED;
  }
  const results = [];
  for (const app of wired) {
    const result = { id: app.id, label: app.label, mcp: "absent", skills: [] };
    try {
      result.mcp = app.kind === "cli" ? editCliApp(app, null, { remove: true }) : editJsonApp(app, null, { remove: true });
    } catch (err) {
      // A config we cannot parse is the user's file in a form we will not rewrite: their step.
      result.mcp = err?.removeFailed ? "failed" : "manual";
      result.error = err?.message || String(err);
    }
    for (const dir of [...app.skills, ...(app.legacySkills || [])]) result.skills.push(...removeSkills(dir).map((n) => `${n} (${dir})`));
    if (result.mcp === "done" || result.mcp === "absent") result.schemaCacheRemoved = removeSchemaCache(app.schemaCache);
    results.push(result);
  }
  // Stop every room this computer hosts.
  const stopped = [];
  const roomsRoot = join(agentlinxHome, "rooms");
  let roomDirs = [];
  try { roomDirs = readdirSync(roomsRoot).map((d) => join(roomsRoot, d)); } catch {}
  for (const dir of roomDirs) {
    const { pid, notHub } = runningHub(dir);
    if (!pid || notHub) continue;
    try {
      process.kill(pid, "SIGTERM");
      const deadline = Date.now() + 10_000;
      while (pidAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      stopped.push(dir);
    } catch {}
  }
  const removedDirs = removeCreatedDirs();
  rmSync(APP_HOME, { recursive: true, force: true });
  if (purge) {
    rmSync(agentlinxHome, { recursive: true, force: true });
    rmSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentlinx"), { recursive: true, force: true });
    rmSync(join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agentlinx"), { recursive: true, force: true });
  }
  // Done only when every entry is gone: one left for the user to remove by hand is not done.
  const notDone = results.filter((r) => r.mcp === "failed" || r.mcp === "manual");
  if (flags.json === true) {
    emitJson({ ok: notDone.length === 0, apps: results, stoppedRooms: stopped, removedDirs, purged: purge });
  } else {
    for (const r of results) {
      const what = { done: "removed", absent: "was not set", manual: `remove it by hand (${r.error ?? "its command is not on PATH"})`, failed: `FAILED: ${r.error}` }[r.mcp] ?? r.mcp;
      emit(`  ${r.label.padEnd(20)} MCP entry ${what}${r.skills.length ? `; skills removed: ${r.skills.length}` : ""}`);
    }
    if (stopped.length) emit(`Stopped ${stopped.length} room(s).`);
    emit(`Deleted ${APP_HOME}.${purge ? ` Deleted ${agentlinxHome}, the room list and the logs.` : ""}`);
    emit("Open agent sessions keep the old server until they restart.");
    if (notDone.length) emit(`Not finished: the agentlinx entry is still in ${notDone.map((r) => r.label).join(", ")}. Remove it as shown above, then run uninstall again.`);
  }
  return notDone.length ? EXIT.ERROR : EXIT.OK;
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
// `omp-link --json status` is a command, not a launcher invocation: find the first token that
// is not a flag (or a flag spelling of one of our verbs, like `--version`).
const head = argv.find((token) => !token.startsWith("-") || findCommand(token) !== null);
const known = head === undefined ? null : findCommand(head);
const removed = head !== undefined && Object.prototype.hasOwnProperty.call(REMOVED_COMMANDS, head.trim().toLowerCase());

if (head === "mcp" && argv[0] === "mcp") {
  // `agentlinx mcp ...` is the MCP server. Hand over before anything can touch stdout.
  process.argv = [process.argv[0], fileURLToPath(new URL("./agentlinx-mcp.mjs", import.meta.url)), ...argv.slice(1)];
  await import("./agentlinx-mcp.mjs");
} else if (!known && !removed) {
  // Not one of our verbs: this is a launcher invocation. Forward everything.
  const agentBin = resolveAgentBin();
  if (!agentBin) {
    console.error("Neither 'omp' nor 'pi' was found on PATH.");
    console.error("Install Oh My Pi (curl -fsSL https://omp.sh/install | sh) or set OMP_BIN.");
    process.exit(EXIT.UNAVAILABLE);
  }
  const child = spawn(agentBin, argv, { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? EXIT.OK));
} else {
  const invocation = parseInvocation(argv, { surface: "cli" });
  jsonMode = invocation.flags.json === true;

  if (invocation.error) {
    console.error(invocation.error);
    process.exit(EXIT.USAGE);
  }

  const { command, positionals, flags } = invocation;
  let code = EXIT.OK;

  // `--room <label>` points a command at that room's state directory. The verbs that create or
  // name a room (`up`, `down`, `join`, `serve`) read --room themselves.
  if (typeof flags.room === "string" && !["up", "down", "join", "serve", "rooms", "help", "version"].includes(command)) {
    const label = flags.room.trim();
    const dir = join(homedir(), ".agentlinx", "rooms", label);
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(label) || !existsSync(dir)) {
      console.error(`--room "${label.slice(0, 80).replace(/[^\x20-\x7E]/g, "?")}": no such room on this machine (${dir}). See: agentlinx rooms list`);
      process.exit(EXIT.USAGE);
    }
    process.env.AGENTLINX_DIR = dir;
    delete process.env.OMP_DIR;
  }

  // Without --room, the room verbs mean the room `up` is running on this computer: its state
  // (device key, pins, serve.pid) lives in ~/.agentlinx/rooms/<room>, not in the legacy root.
  // With two or more running, nothing is guessed: `revoke` or `deny` on the wrong room is worse
  // than one more word to type.
  if (typeof flags.room !== "string" && !process.env.AGENTLINX_DIR && !process.env.OMP_DIR && ROOM_VERBS.includes(command)) {
    const running = runningUpRooms();
    if (running.length === 1) {
      process.env.AGENTLINX_DIR = running[0].dir;
    } else if (running.length > 1) {
      console.error(`Rooms running on this computer: ${running.map((r) => r.room).join(", ")}. Say which one: ${cliPrefix()} ${command} --room <name>`);
      process.exit(EXIT.USAGE);
    }
  }

  switch (command) {
    case "help":
      if (flags.json === true) {
        const only = positionals[0] ? findCommand(positionals[0]) : null;
        emitJson({
          version: VERSION,
          globalFlags: GLOBAL_FLAGS,
          commands: only ? [only] : COMMANDS,
          removed: REMOVED_COMMANDS,
        });
      } else {
        console.log(renderHelp(positionals[0]));
      }
      break;
    case "version":
      if (flags.json === true) emitJson({ version: VERSION });
      else console.log(VERSION);
      break;
    case "status":
      code = flags.all === true || positionals[0] ? await runPresence(flags, positionals) : await runStatus(flags);
      break;
    case "config":
      code = await runConfig(flags, positionals);
      break;
    case "whoami":
      code = await runWhoami(flags);
      break;
    case "log":
      code = await runLog(flags);
      break;
    case "receipts":
      code = await runReceipts(flags, positionals);
      break;
    case "presence":
      if (positionals[0] === "hook") code = await runPresenceHook();
      else if (positionals[0] === "snippet") code = runPresenceSnippet();
      else {
        console.error("usage: agentlinx presence <hook | snippet>");
        code = EXIT.USAGE;
      }
      break;
    case "peers":
      code = await runPeers(flags);
      break;
    case "held":
      code = await runHeld(flags);
      break;
    case "pairing":
      code = await runPairing(flags);
      break;
    case "devices":
      code = await runDevices(flags, positionals);
      break;
    case "release":
      code = await runRelease(flags, positionals);
      break;
    case "deny":
      code = await runDeny(flags, positionals);
      break;
    case "resume":
      code = await runResume(flags, positionals);
      break;
    case "invite":
      code = await runInvite(flags);
      break;
    case "accept":
      code = await runAccept(flags, positionals);
      break;
    case "revoke":
      code = await runRevoke(flags, positionals);
      break;
    case "send":
      code = await runSend(flags, positionals);
      break;
    case "join":
      code = await runJoin(flags, positionals);
      break;
    case "scan":
      code = await runScan(flags);
      break;
    case "shared":
      code = runShared(flags);
      break;
    case "doctor":
      code = await runDoctor(flags);
      break;
    case "cleanup":
      code = await runCleanup(flags);
      break;
    case "serve":
      code = await runServe(flags);
      break;
    case "connect":
      code = runConnect(flags);
      break;
    case "uninstall":
      code = await runUninstall(flags);
      break;
    case "rooms":
      code = runRooms(flags, positionals);
      break;
    case "up":
      code = await runUp(flags);
      break;
    case "down":
      code = await runDown(flags);
      break;
    case "update":
      code = await runUpdate(flags);
      break;
    default:
      console.error(`"${command}" is registered but not implemented in the CLI. This is a bug.`);
      code = EXIT.ERROR;
  }

  process.exit(code);
}
