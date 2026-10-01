import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import extension from "../../index.js";
import { BIND_HOST_FLAG, resolveBindPlan } from "../../src/config.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";

// Review round 2: `/link doctor` said the bind was "decided by default" on a terminal launched
// with `--bind 0.0.0.0`, which is listening on every interface, and once a node existed it said
// "option" whatever the operator had set, because index.ts hands its resolved mode to LinkNode
// as an option. Two causes: resolveBindPlan() reported modeSource "default" whenever the mode
// was derived from a named address, and doctor printed the node's plan instead of the
// extension's own.

describe("REGRESSION r3 B1: resolveBindPlan names the channel an address-derived mode came from", () => {
  test("an address with no mode reports the address's channel, not default", () => {
    for (const [input, source] of [
      [{ bindFlag: "0.0.0.0", env: {} }, "flag"],
      [{ env: { OMP_LINK_BIND: "0.0.0.0" } }, "env"],
      [{ bindHost: "192.0.2.4", env: {} }, "option"],
    ]) {
      const plan = resolveBindPlan(input);
      assert.strictEqual(plan.networkMode, "lan");
      assert.strictEqual(plan.modeSource, source, JSON.stringify(input));
      assert.strictEqual(plan.defaulted, false, "a named address is never the default");
    }
  });

  test("nothing named is still the default, and a named mode keeps its own channel (control)", () => {
    const none = resolveBindPlan({ env: {} });
    assert.strictEqual(none.modeSource, "default");
    assert.strictEqual(none.defaulted, true);
    assert.strictEqual(resolveBindPlan({ bindFlag: "0.0.0.0", config: { network: "lan" }, env: {} }).modeSource, "config");
  });
});

describe("REGRESSION r3 B1: /link doctor reports where the bind was decided", () => {
  let root;
  let previousOmpDir;
  let run;
  let deadPort;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "r3-doctor-bind-"));
    fs.mkdirSync(path.join(root, "ext"));
    previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = path.join(root, "ext");
    setCustomAuditLogPath(path.join(root, "audit.log"));

    deadPort = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.on("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });

    const notices = [];
    const commands = new Map();
    extension({
      registerFlag() {},
      // Launched as `omp --bind 0.0.0.0`.
      getFlag(name) { return name === BIND_HOST_FLAG ? "0.0.0.0" : undefined; },
      registerTool() {},
      registerCommand(name, spec) { commands.set(name, spec); },
      registerMessageRenderer() {},
      sendMessage() {},
      on() {},
    });
    const ctx = {
      ui: { notify: (text, level) => notices.push({ text, level }), setStatus() {}, confirm: async () => false, select: async () => null },
    };
    run = async (args) => {
      const from = notices.length;
      await commands.get("link").handler(args, ctx);
      return notices.slice(from).map((n) => n.text).join("\n");
    };
  });

  after(async () => {
    try { await run("off"); } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("before any node exists, a --bind launch is decided by the flag", async () => {
    const text = await run("doctor");
    assert.match(text, /network\s+lan/);
    assert.match(text, /bind decided by\s+flag\b/, text);
  });

  test("once a node exists it is still the flag, not the option index.ts passed the node", async () => {
    // A failed join leaves a node behind without listening anywhere.
    await run(`join 127.0.0.1:${deadPort}`);
    const text = await run("doctor");
    assert.match(text, /bind decided by\s+flag\b/, text);
  });
});
