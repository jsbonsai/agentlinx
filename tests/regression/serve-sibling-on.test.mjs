import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import extension from "../../index.js";
import { setCustomAuditLogPath } from "../../src/audit.js";

// A terminal on the same machine joins the headless serve's room with plain `/link on`: the
// remembered room record names the serve's port, the attach probe asks that port, and a sibling
// terminal (same device certificate) is admitted without pairing.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 100) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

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
  return { child, info, stderr: () => state.stderr };
}

function readAudit(dir) {
  const file = path.join(dir, "audit.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * The extension under a fake host, exactly as human-flows.test.mjs builds it: `index.ts` keeps
 * every command and tool inside one closure, and the double-load guard means one harness per
 * process, so this file is its own process.
 */
function makeExtensionHarness() {
  const notices = [];
  const messages = [];
  const tools = new Map();
  const commands = new Map();

  const pi = {
    registerFlag() {},
    getFlag() {
      return undefined;
    },
    registerTool(spec) {
      tools.set(spec.name, spec);
    },
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    registerMessageRenderer() {},
    sendMessage(msg) {
      messages.push(msg);
    },
    on() {},
  };

  const ctx = {
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      setStatus() {},
      confirm: async () => false,
      select: async () => null,
    },
  };

  extension(pi);
  assert.ok(commands.has("link"), "extension registered no /link command");

  return {
    notices,
    reset() {
      notices.length = 0;
    },
    async run(args) {
      await commands.get("link").handler(args, ctx);
      return notices[notices.length - 1] || { text: "", level: "none" };
    },
    async tool(name, params = {}) {
      const res = await tools.get(name).execute("serve-sibling-on-call", params);
      return { text: res.content[0].text, details: res.details };
    },
  };
}

describe("REGRESSION s2b: a sibling terminal joins a headless serve room with /link on", () => {
  let root;
  let dir;
  let serve;
  let h;
  let previousOmpDir;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-serve-sibling-"));
    dir = path.join(root, "state");
    fs.mkdirSync(dir, { recursive: true });
    setCustomAuditLogPath(path.join(root, "audit.log"));

    serve = spawnServe(dir, ["--room", "lab", "--name", "ember"]);
    await serve.info;
    // The extension has no customOmpDir seam: set OMP_DIR before the factory runs, restore after.
    previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = dir;
    h = makeExtensionHarness();
  });

  after(async () => {
    try { await h.run(["off"]); } catch {}
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    try { serve.child.kill("SIGKILL"); } catch {}
    setCustomAuditLogPath(null);
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("/link on joins the served room and the roster names the hub", async () => {
    const notice = await h.run(["on"]);
    assert.match(notice.text, /hosted by another terminal on this machine/, `unexpected notice: ${notice.text}`);

    const list = await h.tool("link_list");
    assert.match(list.text, /Agents in room "lab"/);
    assert.match(list.text, /- ember/, `hub "ember" missing from link_list: ${list.text}`);

    assert.ok(
      await pollUntil(() => readAudit(dir).some((r) => r.type === "local_sibling_admitted"), 5_000),
      "no local_sibling_admitted audit record on the serve's machine",
    );
  });
});