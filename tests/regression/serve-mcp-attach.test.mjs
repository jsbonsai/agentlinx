import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { setCustomAuditLogPath } from "../../src/audit.js";
import { McpChild } from "../helpers/mcp-child.mjs";

// The MCP server attaches to a room that `omp-link serve` is hosting headlessly, on whatever
// port the loopback room record names (not just 9900). Same identity, so the connection is a
// sibling admission, exactly the path `runAttach` takes when the room is already hosted.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

function spawnServe(ompDir, args = []) {
  const child = spawn(process.execPath, [BIN, "serve", "--json", "--port", "0", ...args], {
    env: { ...process.env, OMP_DIR: ompDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  return { child, info, stdout: () => state.stdout, stderr: () => state.stderr };
}

describe("REGRESSION s2b: the MCP server attaches to a headless serve hub", () => {
  let root;
  let dir;
  let serve;
  let info;
  let mcp;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-serve-mcp-"));
    dir = path.join(root, "serve");
    fs.mkdirSync(dir, { recursive: true });
    setCustomAuditLogPath(path.join(root, "audit.log"));

    serve = spawnServe(dir, ["--room", "lab", "--name", "ember"]);
    info = await serve.info;
    // Same state dir: the MCP child shares the serve's device identity, so it is a sibling.
    mcp = new McpChild(dir);
    const init = await mcp.handshake();
    assert.ok(init.result, `test setup: initialize failed ${JSON.stringify(init.error)}`);
  });

  after(async () => {
    await mcp?.close();
    try { serve.child.kill("SIGKILL"); } catch {}
    setCustomAuditLogPath(null);
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("link_status attaches to the served room and names the hub on the roster", async () => {
    const res = await mcp.callTool("link_status", {});
    assert.ok(res.result, JSON.stringify(res.error));
    const details = res.result.structuredContent;
    assert.strictEqual(
      details.attach.phase, "attached",
      `attach failed: ${JSON.stringify(details)} ${res.result.content[0].text}\nstderr:\n${mcp.stderrRaw}`,
    );
    assert.strictEqual(details.role, "client");
    assert.strictEqual(details.room.label, "lab");
    assert.strictEqual(details.room.roomId, info.roomId);
    assert.ok(details.peers.some((p) => p.name === "ember"), `roster lacks the hub: ${JSON.stringify(details.peers)}`);
  });

  test("link_list names the headless hub too", async () => {
    const res = await mcp.callTool("link_list", {});
    assert.notStrictEqual(res.result.isError, true, res.result.content[0].text);
    const text = res.result.content[0].text;
    assert.match(text, /Agents in room "lab"/);
    assert.match(text, /- ember/);
  });

  test("stdout carried nothing but JSON-RPC frames against the headless hub", () => {
    const raw = mcp.stdoutRaw;
    assert.ok(raw.length > 0, "the server wrote nothing to stdout");
    for (const line of raw.split("\n").filter((l) => l !== "")) {
      const frame = JSON.parse(line); // throws on a non-JSON line
      assert.ok(frame && typeof frame === "object" && !Array.isArray(frame), `stdout line is not a frame: ${line}`);
    }
    assert.ok(!serve.stdout().includes('"event":"message"'), "a routed message leaked into the serve as a message event");
  });
});