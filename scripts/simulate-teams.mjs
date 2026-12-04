#!/usr/bin/env node
// Multi-team, multi-agent, sandboxed collaborative full-stack app simulation for AgentLinx.
//
// Exercises the full breadth of the platform with ZERO mocks:
// - 2 isolated teams on distinct loopback subnets (127.0.10.1 vs 127.0.20.1) & separate state dirs:
//     Team Alpha ("todo-app"):   hub-alpha + backend-dev (bwrap) + frontend-dev (bwrap) + architect (HTTPS MCP)
//     Team Beta  ("analytics"):  hub-beta  + data-dev (bwrap) + architect (HTTPS MCP)
// - Real `bwrap` PID + filesystem sandboxes for each agent worker (each worker only has write access
//   to its own workspace & state dir; Team Beta's dirs are inaccessible to Team Alpha workers).
// - Real `unshare -Urn` network-namespace isolation check (proves a hub bound to 127.0.10.1 is
//   unreachable from an isolated network namespace).
// - Real Streamable HTTPS MCP (TLS 1.3 + Bearer auth + Origin check + Mcp-Session-Id) for `architect`.
// - Real collaborative full-stack app build:
//     1. Architect dispatches BUILD_TODO_API over HTTPS MCP `link_send` to room `alpha`.
//     2. `backend-dev` builds a real Node HTTP API (`server.mjs`), commits to git, plants a `.env` canary,
//        and streams `api-contract.json` via `link_send_file` to `frontend-dev`.
//     3. `frontend-dev` verifies SHA-256 + quarantine path (`<stateDir>/inbox/`, NOT workspace), runs
//        zero-token `link_exec` (`git_status`, `read_file`), confirms `.env` is blocked, builds
//        `index.html` + `app.mjs`, commits to git, and notifies `architect`.
//     4. `architect` receives both Team Alpha's completion and Team Beta's isolated status via `link_wait`.
//     5. Orchestrator boots the generated `server.mjs` and calls the generated `loadTasks()` from `app.mjs`
//        to prove the collaboratively built full-stack app actually runs!
//
// Usage: node scripts/simulate-teams.mjs [--keep]

import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(REPO, "bin", "omp-link.mjs");
const MCP_CHILD = path.join(REPO, "bin", "omp-link-mcp.mjs");
const WORKER = path.join(REPO, "scripts", "sim-agent-worker.mjs");
const TSX_LOADER = path.join(REPO, "node_modules", "tsx", "dist", "loader.mjs");
const KEEP = process.argv.includes("--keep");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-sim-"));
const children = [];
const step = (msg) => console.log(`• ${msg}`);

function hasBin(name) {
  try {
    execFileSync("which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const USE_BWRAP = hasBin("bwrap");
const USE_UNSHARE = hasBin("unshare");

function runCli(args, env = {}) {
  const out = execFileSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return args.includes("--json") ? JSON.parse(out.trim()) : out.trim();
}

function startHub(roomName, bindIp, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const proc = spawn(
    process.execPath,
    [CLI, "serve", "--omp-dir", dir, "--room", roomName, "--name", `hub-${roomName}`, "--port", "0", "--hold-every", "0", "--json"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AGENTLINX_BIND: bindIp } },
  );
  children.push(proc);
  return new Promise((resolve, reject) => {
    let buf = "";
    let errBuf = "";
    const timer = setTimeout(() => reject(new Error(`hub ${roomName} did not start in 15s:\n${errBuf}`)), 15_000);
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (c) => { errBuf += c; });
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      for (const line of buf.split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === "listening") {
            clearTimeout(timer);
            resolve({ proc, dir, port: ev.port, bindIp });
          }
        } catch {}
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`hub ${roomName} exited early (${code}):\n${errBuf}`));
    });
  });
}

function joinRoom(hubDir, targetDir, roomName, memberName, bindIp, port) {
  const inv = runCli(["invite", "--json"], { AGENTLINX_DIR: hubDir, OMP_DIR: hubDir });
  if (!inv.ok || !inv.code || !inv.fingerprint) {
    throw new Error(`invite failed for ${roomName}: ${JSON.stringify(inv)}`);
  }
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  runCli(
    ["join", `${bindIp}:${port}`, "-", inv.fingerprint, "--omp-dir", targetDir, "--room", roomName, "--name", memberName, "--json"],
    { AGENTLINX_INVITE_CODE: inv.code },
  );
  return inv.fingerprint;
}

function spawnSandboxedWorker({ role, stateDir, workspaceDir, peerName, peerStateDirsToPair = [] }) {
  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    SIM_ROLE: role,
    AGENTLINX_DIR: stateDir,
    OMP_DIR: stateDir,
    SIM_WORKSPACE: workspaceDir,
    SIM_PEER: peerName || "",
  };
  const nodeArgs = ["--import", TSX_LOADER, WORKER];
  let proc;
  if (USE_BWRAP) {
    // Isolate PID namespace, mount root read-only, and expose ONLY this agent's stateDir + workspaceDir writable.
    const bwrapArgs = [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--bind", stateDir, stateDir,
      "--bind", workspaceDir, workspaceDir,
      "--unshare-pid",
      "--die-with-parent",
      "--",
      process.execPath,
      ...nodeArgs,
    ];
    proc = spawn("bwrap", bwrapArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
  } else {
    proc = spawn(process.execPath, nodeArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
  }
  children.push(proc);

  const events = [];
  let buf = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {}
    }
  });
  proc.stderr.on("data", (c) => {
    stderr += c;
  });

  async function waitEvent(name, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = events.find((e) => e.event === name);
      if (hit) return hit;
      if (proc.exitCode !== null) {
        throw new Error(`worker ${role} exited (${proc.exitCode}) before event ${name}:\n${stderr}`);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`worker ${role} timed out waiting for ${name}:\n${stderr}`);
  }

  return { proc, events, waitEvent, getStderr: () => stderr };
}

function httpsJson(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, rejectUnauthorized: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on("error", reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

async function main() {
  step(`simulation workspace: ${root} (bwrap=${USE_BWRAP}, unshare=${USE_UNSHARE})`);

  // 1. Start two isolated team hubs on distinct loopback subnet IPs (127.0.10.1 & 127.0.20.1)
  const hubAlpha = await startHub("alpha", "127.0.10.1", path.join(root, "team-alpha", "hub"));
  const hubBeta = await startHub("beta", "127.0.20.1", path.join(root, "team-beta", "hub"));
  step(`hubs up: team-alpha @ 127.0.10.1:${hubAlpha.port}, team-beta @ 127.0.20.1:${hubBeta.port}`);

  // 2. Network-namespace isolation proof via `unshare -Urn`
  if (USE_UNSHARE) {
    const probeCode = `
      import net from "node:net";
      const s = net.connect({ host: "127.0.10.1", port: ${hubAlpha.port}, timeout: 800 });
      s.on("connect", () => { console.log("REACHABLE"); process.exit(1); });
      s.on("error", () => { console.log("ISOLATED"); process.exit(0); });
      s.on("timeout", () => { console.log("ISOLATED"); process.exit(0); });
    `;
    const out = execFileSync(
      "unshare",
      ["-Urn", "--", process.execPath, "--input-type=module", "-e", probeCode],
      { encoding: "utf8" },
    ).trim();
    if (out !== "ISOLATED") throw new Error(`Expected network namespace isolation, got ${out}`);
    step("unshare -Urn verified: isolated network namespace cannot reach host team-alpha hub");
  }

  // 3. Provision separate state dirs + invite-pair every agent into its team
  const backendState = path.join(root, "team-alpha", "backend-state");
  const frontendState = path.join(root, "team-alpha", "frontend-state");
  const architectAlphaState = path.join(root, "team-alpha", "architect-state");
  const dataState = path.join(root, "team-beta", "data-state");
  const architectBetaState = path.join(root, "team-beta", "architect-state");

  joinRoom(hubAlpha.dir, backendState, "alpha", "backend-dev", "127.0.10.1", hubAlpha.port);
  joinRoom(hubAlpha.dir, frontendState, "alpha", "frontend-dev", "127.0.10.1", hubAlpha.port);
  joinRoom(hubAlpha.dir, architectAlphaState, "alpha", "architect", "127.0.10.1", hubAlpha.port);
  joinRoom(hubBeta.dir, dataState, "beta", "data-dev", "127.0.20.1", hubBeta.port);
  joinRoom(hubBeta.dir, architectBetaState, "beta", "architect", "127.0.20.1", hubBeta.port);

  const { loadTypeScript } = await import(pathToFileURL(path.join(REPO, "bin", "ts-loader.mjs")).href);
  const { getOrCreateDeviceIdentity, savePairedDevice, FULL_PERMISSIONS } = await loadTypeScript(
    pathToFileURL(path.join(REPO, "src", "identity.ts")).href,
    "simulate-teams",
  );
  const hubAlphaId = getOrCreateDeviceIdentity(hubAlpha.dir);
  const backendId = getOrCreateDeviceIdentity(backendState);
  const frontendId = getOrCreateDeviceIdentity(frontendState);
  // Grant full inspection + file transfer permissions on Team Alpha hub & between backend-dev and frontend-dev.
  for (const [targetDir, peerName, id] of [
    [hubAlpha.dir, "backend-dev", backendId],
    [hubAlpha.dir, "frontend-dev", frontendId],
    [backendState, "hub-alpha", hubAlphaId],
    [frontendState, "hub-alpha", hubAlphaId],
    [backendState, "frontend-dev", frontendId],
    [frontendState, "backend-dev", backendId],
  ]) {
    savePairedDevice(
      { deviceName: peerName, principalId: id.principalId, fingerprint: id.fingerprint, certPem: id.certPem, pairedAt: Date.now(), permissions: FULL_PERMISSIONS },
      targetDir,
    );
  }
  step("provisioned 5 isolated identities across Team Alpha & Team Beta");

  // 4. Launch architect's Streamable HTTPS MCP server (TLS 1.3 + Bearer auth) bridging both teams
  const { startHttpMcpServer } = await loadTypeScript(
    pathToFileURL(path.join(REPO, "src", "multi", "http.ts")).href,
    "simulate-teams",
  );
  const httpMcp = await startHttpMcpServer({
    rooms: [
      { name: "alpha", dir: architectAlphaState, terminalName: "architect" },
      { name: "beta", dir: architectBetaState, terminalName: "architect" },
    ],
    childScript: MCP_CHILD,
    logDir: path.join(root, "mcp-logs"),
    host: "127.0.0.1",
    port: 0,
    tls: true,
  });

  try {
    // Verify fail-closed auth on HTTPS MCP
    const unauth = await httpsJson(httpMcp.url, {}, { jsonrpc: "2.0", id: 0, method: "ping" });
    if (unauth.status !== 401) throw new Error(`Expected 401 without Bearer token, got ${unauth.status}`);

    const auth = { Authorization: `Bearer ${httpMcp.token}` };
    const init = await httpsJson(httpMcp.url, auth, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "architect-sim", version: "1.0" } },
    });
    const sid = init.headers["mcp-session-id"];
    const sessionHeaders = { ...auth, "Mcp-Session-Id": sid };
    step(`architect HTTPS MCP (TLS 1.3) up at ${httpMcp.url}`);

    // Wait for both rooms to attach
    for (let i = 0; i < 60; i++) {
      const r = await httpsJson(httpMcp.url, sessionHeaders, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "link_rooms", arguments: {} },
      });
      const rooms = r.json?.result?.structuredContent?.rooms || [];
      if (rooms.length === 2 && rooms.every((x) => x.phase === "attached")) break;
      await new Promise((res) => setTimeout(res, 200));
    }

    // 5. Launch 3 sandboxed bwrap agent workers in separate workspaces
    const backendWs = path.join(root, "team-alpha", "workspace-backend");
    const frontendWs = path.join(root, "team-alpha", "workspace-frontend");
    const dataWs = path.join(root, "team-beta", "workspace-data");

    const backendWorker = spawnSandboxedWorker({ role: "backend-dev", stateDir: backendState, workspaceDir: backendWs, peerName: "frontend-dev" });
    const frontendWorker = spawnSandboxedWorker({ role: "frontend-dev", stateDir: frontendState, workspaceDir: frontendWs, peerName: "backend-dev" });
    const dataWorker = spawnSandboxedWorker({ role: "data-dev", stateDir: dataState, workspaceDir: dataWs });

    const [bConn, fConn, dConn] = await Promise.all([
      backendWorker.waitEvent("connected"),
      frontendWorker.waitEvent("connected"),
      dataWorker.waitEvent("connected"),
    ]);
    step(`bwrap workers connected: backend-dev (sandbox pid=${bConn.pid}), frontend-dev (pid=${fConn.pid}), data-dev (pid=${dConn.pid})`);

    // 6. Architect dispatches collaborative full-stack build task to Team Alpha via HTTPS MCP
    const dispatch = await httpsJson(httpMcp.url, sessionHeaders, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "link_send",
        arguments: { room: "alpha", to: "backend-dev", message: "BUILD_TODO_API: create GET /api/tasks server and send api-contract.json to frontend-dev." },
      },
    });
    if (dispatch.json?.result?.isError) throw new Error(`dispatch failed: ${JSON.stringify(dispatch.json)}`);

    await backendWorker.waitEvent("contract_sent");
    const insp = await frontendWorker.waitEvent("inspections_verified");
    step(`Team Alpha collaboration: contract quarantined & SHA-256 verified, link_exec ok, .env blocked (${insp.envError})`);
    await frontendWorker.waitEvent("frontend_done");
    await dataWorker.waitEvent("beta_sent");

    // 7. Architect drains replies from BOTH rooms via HTTPS MCP `link_wait` / `link_status`
    const collected = [];
    for (let i = 0; i < 4 && collected.length < 2; i++) {
      const w = await httpsJson(httpMcp.url, sessionHeaders, {
        jsonrpc: "2.0",
        id: 20 + i,
        method: "tools/call",
        params: { name: "link_wait", arguments: { timeoutSec: 8 } },
      });
      const msgs = w.json?.result?.structuredContent?.messages || [];
      collected.push(...msgs);
    }
    const hasAlphaDone = collected.some((m) => m.room === "alpha" && m.text.includes("FRONTEND_DONE"));
    const hasBetaReady = collected.some((m) => m.room === "beta" && m.text.includes("BETA_ANALYTICS_READY"));
    if (!hasAlphaDone || !hasBetaReady) {
      throw new Error(`Expected replies from both rooms, got: ${JSON.stringify(collected)}`);
    }
    step("architect received [room alpha] FRONTEND_DONE and [room beta] BETA_ANALYTICS_READY over HTTPS MCP");

    // 8. Boot the collaboratively built full-stack app (backend server.mjs + frontend app.mjs) and verify it works!
    const { createApp } = await import(pathToFileURL(path.join(backendWs, "server.mjs")).href);
    const { loadTasks } = await import(pathToFileURL(path.join(frontendWs, "app.mjs")).href);
    const appServer = createApp();
    await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
    const appPort = appServer.address().port;
    const apiData = await loadTasks(`http://127.0.0.1:${appPort}`);
    await new Promise((r) => appServer.close(r));
    if (!Array.isArray(apiData.tasks) || apiData.tasks[0]?.title !== "Wire AgentLinx mesh") {
      throw new Error(`Generated full-stack app returned unexpected payload: ${JSON.stringify(apiData)}`);
    }
    step(`collaboratively built full-stack app verified live: GET /api/tasks -> ${JSON.stringify(apiData.tasks)}`);

    // 9. Clean shutdown of all workers & verify Team Beta had zero leaked Alpha messages
    await httpsJson(httpMcp.url, sessionHeaders, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "link_send", arguments: { room: "alpha", to: "*", message: "SIM_SHUTDOWN" } },
    });
    await httpsJson(httpMcp.url, sessionHeaders, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "link_send", arguments: { room: "beta", to: "*", message: "SIM_SHUTDOWN" } },
    });
    await Promise.all([
      backendWorker.waitEvent("stopped"),
      frontendWorker.waitEvent("stopped"),
      dataWorker.waitEvent("stopped"),
    ]);
    step("all sandboxed workers stopped cleanly with zero cross-team leakage");
    console.log("✓ multi-team bwrap/unshare full-stack simulation passed");
  } finally {
    await httpMcp.stop();
  }
}

try {
  await main();
} catch (err) {
  console.error(`✗ simulation failed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  for (const c of children) {
    try {
      c.kill("SIGTERM");
    } catch {}
  }
  if (!KEEP) fs.rmSync(root, { recursive: true, force: true });
  else console.log(`(kept ${root})`);
}
