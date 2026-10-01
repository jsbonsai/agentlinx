import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import extension from "../../index.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";
import { findCommand } from "../../src/command-registry.mjs";

// Review round 1 (security-core/f1-refusal-message-false-invite-secret-leak, join half):
// `/link join <ip:port> <invite-secret>` without the fingerprint connected anyway. The invite
// secret rides in the first frame (client_hello), which is sent before anything proves who
// answered, and /link invite calls that secret "the credential": anyone answering on the
// address received it and could replay it to the real hub within its window. /link invite
// always prints the fingerprint on the same line, so the join now refuses a secret without one
// before it opens a socket.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SECRET = "ab".repeat(32);
const FINGERPRINT = new Array(32).fill("CD").join(":");

describe("REGRESSION r2-cli: /link join never sends an invite secret to an unpinned host", () => {
  let root;
  let previousOmpDir;
  let listener;
  let port;
  let connections = 0;
  let run;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "r2-cli-join-"));
    fs.mkdirSync(path.join(root, "ext"));
    previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = path.join(root, "ext");
    setCustomAuditLogPath(path.join(root, "audit.log"));

    // Stands in for whoever answers on the address: it only counts who dials it.
    listener = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = listener.address().port;

    const notices = [];
    const commands = new Map();
    const tools = new Map();
    const pi = {
      registerFlag() {},
      getFlag() { return undefined; },
      registerTool(spec) { tools.set(spec.name, spec); },
      registerCommand(name, spec) { commands.set(name, spec); },
      registerMessageRenderer() {},
      sendMessage() {},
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
    run = async (args) => {
      const start = notices.length;
      await commands.get("link").handler(args, ctx);
      return notices.slice(start);
    };
  });

  after(async () => {
    try { await run("off"); } catch {}
    await new Promise((resolve) => listener.close(resolve));
    closeAuditLog();
    setCustomAuditLogPath(null);
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a secret without the fingerprint is refused before anything connects", async () => {
    const notices = await run(`join 127.0.0.1:${port} ${SECRET}`);
    await sleep(300);
    assert.strictEqual(connections, 0, "nothing may dial the address when the host is not pinned");
    assert.strictEqual(notices.length, 1, `one refusal, nothing else: ${JSON.stringify(notices)}`);
    const [refusal] = notices;
    assert.strictEqual(refusal.level, "warning");
    assert.match(refusal.text, /Nothing was sent/);
    assert.match(refusal.text, /fingerprint/);
    assert.match(refusal.text, /\/link invite/, "the refusal names where the full line comes from");
    assert.ok(!refusal.text.includes(SECRET), "the refusal must not reprint the credential");
  });

  test("with the fingerprint the join goes ahead and dials the host", async () => {
    await run(`join 127.0.0.1:${port} ${SECRET} ${FINGERPRINT}`);
    assert.ok(connections >= 1, "a pinned join must still be attempted");
    await run("off");
  });

  test("the help for join says a secret needs the fingerprint", () => {
    const details = findCommand("join").details.join(" ");
    assert.match(details, /<invite-secret> <fingerprint>/);
    assert.match(details, /refused/);
  });
});
