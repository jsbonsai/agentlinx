#!/usr/bin/env node
// End-to-end smoke test of the real CLI path, nothing pre-seeded:
//   two headless hubs (rooms alpha, beta) → invite → join from two agent state dirs →
//   one multi-room agentlinx-mcp over both → send each way → wait across rooms.
//
// Usage: npm run smoke    (or: node scripts/smoke.mjs [--keep])
// Everything lives in a temp dir that is deleted at the end unless --keep is given.
// Exit 0 = every step passed. Invite codes are passed through the environment, never printed.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "omp-link.mjs");
const MCP = path.join(ROOT, "bin", "agentlinx-mcp.mjs");
const keep = process.argv.includes("--keep");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-smoke-"));
// Everything this script starts gets a throwaway home, so a smoke run can neither read the
// developer's own room list nor write into their ~/.agentlinx or ~/.omp.
const home = path.join(tmp, "home");
fs.mkdirSync(home);
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
});
for (const name of ["AGENTLINX_DIR", "OMP_DIR"]) delete process.env[name];
const hubs = [];
let failed = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (msg) => console.log(`• ${msg}`);
function fail(msg) {
  console.error(`✗ ${msg}`);
  failed = true;
  throw new Error(msg);
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function cli(args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function startHub(label) {
  const dir = path.join(tmp, `${label}-hub`);
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const out = fs.openSync(path.join(tmp, `${label}-serve.jsonl`), "w");
  const proc = spawn(process.execPath, [CLI, "serve", "--omp-dir", dir, "--room", label, "--name", `hub-${label}`, "--port", String(port), "--json"], {
    stdio: ["ignore", out, out],
  });
  hubs.push(proc);
  for (let i = 0; i < 40; i++) {
    const text = fs.readFileSync(path.join(tmp, `${label}-serve.jsonl`), "utf8");
    if (text.includes('"event":"listening"')) return { label, dir, port, name: `hub-${label}` };
    await sleep(250);
  }
  fail(`hub ${label} never reported listening (see ${label}-serve.jsonl)`);
}

function join(hub, agentName) {
  const inv = cli(["invite", "--json"], { OMP_DIR: hub.dir });
  if (inv.code !== 0) fail(`invite for ${hub.label} exited ${inv.code}: ${inv.err}`);
  const doc = JSON.parse(inv.out);
  const dir = path.join(tmp, `${hub.label}-agent`);
  const j = cli(["join", doc.endpoint, "-", doc.fingerprint, "--omp-dir", dir, "--room", hub.label, "--name", agentName], {
    OMP_LINK_INVITE_CODE: doc.code,
  });
  if (j.code !== 0) fail(`join ${hub.label} exited ${j.code}: ${j.err}${j.out}`);
  return dir;
}

function mcpClient(args) {
  const child = spawn(process.execPath, [MCP, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, XDG_STATE_HOME: path.join(tmp, "state") },
  });
  let buf = "";
  let stderr = "";
  const pending = new Map();
  let id = 0;
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const frame = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(frame.id)?.(frame);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
  });
  return {
    rpc,
    call: async (name, args) => (await rpc("tools/call", { name, arguments: args })),
    close: () => child.stdin.end(),
    stderr: () => stderr,
  };
}

try {
  step(`temp dir ${tmp}`);
  const alpha = await startHub("alpha");
  const beta = await startHub("beta");
  step(`hubs up: alpha :${alpha.port}, beta :${beta.port}`);

  const AGENT = "smoke-agent";
  const alphaDir = join(alpha, AGENT);
  const betaDir = join(beta, AGENT);
  step("joined both rooms by invite");

  const mcp = mcpClient(["--room", `alpha=${alphaDir}`, "--room", `beta=${betaDir}`, "--name", AGENT]);
  await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  let rooms = [];
  for (let i = 0; i < 60; i++) {
    rooms = (await mcp.call("link_rooms", {})).result.structuredContent.rooms;
    if (rooms.every((r) => r.phase === "attached")) break;
    await sleep(250);
  }
  if (!rooms.every((r) => r.phase === "attached")) fail(`rooms not attached: ${JSON.stringify(rooms)}\n${mcp.stderr()}`);
  step("multi-room server attached to alpha and beta");

  const sent = await mcp.call("link_send", { room: "beta", to: beta.name, message: "hello beta" });
  if (sent.result?.isError) fail(`link_send failed: ${sent.result.content[0].text}`);
  await sleep(300);
  const journal = fs.readFileSync(path.join(beta.dir, "journal", "beta.jsonl"), "utf8");
  if (!journal.includes(AGENT)) fail("beta's journal has no thread with the agent after link_send");
  step("agent → beta hub delivered (beta journal records the thread)");

  const waiting = mcp.call("link_wait", { timeoutSec: 15 });
  await sleep(300);
  const owner = cli(["send", AGENT, "hello from alpha's owner"], { OMP_DIR: alpha.dir });
  if (owner.code !== 0) fail(`owner send exited ${owner.code}: ${owner.err}`);
  const got = (await waiting).result.structuredContent;
  if (got.timedOut || !got.messages.some((m) => m.room === "alpha" && m.text === "hello from alpha's owner")) {
    fail(`link_wait across rooms did not return alpha's message: ${JSON.stringify(got)}`);
  }
  step("alpha hub → agent arrived through link_wait with no room");

  mcp.close();
  console.log("✓ smoke passed");
} catch (err) {
  if (!failed) console.error(`✗ ${err instanceof Error ? err.stack : err}`);
  failed = true;
} finally {
  for (const h of hubs) h.kill("SIGTERM");
  await sleep(500);
  if (keep || failed) console.log(`state kept in ${tmp}`);
  else fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
