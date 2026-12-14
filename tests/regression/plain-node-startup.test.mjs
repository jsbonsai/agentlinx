import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// WO-002 item 10: the MCP launcher must start on a plain `node` with no tsx fallback and no
// NODE_OPTIONS. Node's strip-only mode refuses TypeScript that is not erasable — a parameter
// property (`constructor(readonly x: T)`) is the classic case — and the loader's only other
// tier is `tsx`, a devDependency an installed package does not have. So this test runs from a
// production-shaped copy: bin/ and src/ plus `ws`, and NO tsx. On a tree with a parameter
// property the child exits with "TypeScript parameter property is not supported in strip-only
// mode" before answering `initialize`; on a clean tree both modes answer.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const BIN = path.join(REPO, "bin", "agentlinx-mcp.mjs");

let root;
let app;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "plain-node-"));
  app = path.join(root, "app");
  fs.mkdirSync(app, { recursive: true });
  for (const entry of ["bin", "src", "package.json"]) {
    fs.cpSync(path.join(REPO, entry), path.join(app, entry), { recursive: true });
  }
  // The runtime dependency only; tsx is deliberately absent, as in an installed package.
  fs.mkdirSync(path.join(app, "node_modules"), { recursive: true });
  fs.symlinkSync(path.join(REPO, "node_modules", "ws"), path.join(app, "node_modules", "ws"));
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Spawn the launcher under plain node and answer `requests` by id. Resolves with the parsed
 * frames once every id has an answer, or rejects with stdout/stderr on exit/timeout.
 */
function runLauncher(args, requests, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, "config") };
    // Exactly what an install gets: no loader flags, no tsx escape hatch.
    delete env.NODE_OPTIONS;
    delete env.AGENTLINX_DIR;
    delete env.OMP_DIR;
    delete env.AGENTLINX_PUSH;
    const child = spawn(process.execPath, [path.join(app, "bin", "agentlinx-mcp.mjs"), ...args], {
      cwd: app,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const answers = new Map();
    const wanted = new Set(requests.map((r) => r.id));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out waiting for ${[...wanted].join(",")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    const done = () => {
      if (wanted.size > 0) return;
      clearTimeout(timer);
      child.kill("SIGTERM");
      resolve({ frames: [...answers.values()], stdout, stderr });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.id === undefined || !wanted.has(frame.id)) continue;
        wanted.delete(frame.id);
        answers.set(frame.id, frame);
      }
      done();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => {
      if (wanted.size === 0) return;
      clearTimeout(timer);
      reject(new Error(`the launcher exited (${code}) before answering ${[...wanted].join(",")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

const initialize = (id) => ({
  jsonrpc: "2.0", id, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "plain-node", version: "0" } },
});
const linkStatus = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "link_status", arguments: {} } });

describe("REGRESSION WO-002 M: the MCP launcher starts under plain node", () => {
  test("single room: initialize and link_status answer without tsx", async () => {
    const { frames, stderr } = await runLauncher(["--omp-dir", path.join(root, "state")], [initialize(1), linkStatus(2)]);
    assert.strictEqual(frames[0].result.serverInfo.name, "agentlinx", stderr);
    const text = frames[1].result.content[0].text;
    assert.match(text, /^Link is off/, `link_status must answer, got: ${text}\nstderr:\n${stderr}`);
  });

  test("--rooms: initialize and link_status answer without tsx", async () => {
    const roomsFile = path.join(root, "rooms.json");
    fs.writeFileSync(roomsFile, `${JSON.stringify({ terminalName: "plain-seat", rooms: [{ name: "lab", dir: path.join(root, "state") }] })}\n`);
    const { frames, stderr } = await runLauncher(["--rooms", roomsFile], [initialize(1), linkStatus(2)]);
    assert.strictEqual(frames[0].result.serverInfo.name, "agentlinx-mcp", stderr);
    const text = frames[1].result.content[0].text;
    assert.match(text, /^(Link is off|lab: detached)/, `link_status must answer, got: ${text}\nstderr:\n${stderr}`);
  });
});
