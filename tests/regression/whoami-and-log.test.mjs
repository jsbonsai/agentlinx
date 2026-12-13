import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "../helpers/child.mjs";

// WO-003 items 5 and 6: `agentlinx log` filters audit.log read-only; `agentlinx whoami` says what a
// seat is from its own state dir.
const BIN = path.join(REPO_ROOT, "bin", "omp-link.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-"));
const run = (args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, OMP_DIR: dir }, encoding: "utf8" });
const now = Date.now();
const lines = [
  { type: "message_held", timestamp: now - 1000, pair: ["alpha", "beta"] },
  { type: "thread_resumed", timestamp: now - 500, pair: ["alpha", "beta"] },
  { type: "message_held", timestamp: now - 900, pair: ["alpha", "gamma"] },
  { type: "message_held", timestamp: now - 30 * 86_400_000, pair: ["alpha", "beta"] },
];
const log = path.join(dir, "audit.log");

describe("REGRESSION WO-003: log and whoami", () => {
  test("log --pair filters to the pair, --since to the window, --type to the type; the file is not touched", () => {
    fs.writeFileSync(log, lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
    const before = fs.readFileSync(log, "utf8");
    const all = JSON.parse(run(["log", "--pair", "alpha,beta", "--json"]).stdout);
    assert.strictEqual(all.count, 3);
    const recent = JSON.parse(run(["log", "--pair", "alpha,beta", "--since", "1h", "--json"]).stdout);
    assert.deepStrictEqual(recent.records.map((r) => r.type), ["message_held", "thread_resumed"]);
    const held = JSON.parse(run(["log", "--pair", "alpha,beta", "--since", "1h", "--type", "message_held", "--json"]).stdout);
    assert.strictEqual(held.count, 1);
    assert.strictEqual(JSON.parse(run(["log", "--pair", "beta,gamma", "--json"]).stdout).count, 0);
    assert.strictEqual(fs.readFileSync(log, "utf8"), before, "audit.log must be byte-identical afterwards");
    assert.strictEqual(run(["log", "--since", "yesterdayish"]).status !== 0, true);
  });

  test("whoami reports the seat from its own files, with options and their sources", () => {
    fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({
      terminalName: "seat-a", currentRoomId: "r1", options: { presence: "minimal" },
      rooms: [{ roomId: "r1", label: "team-room", endpoint: "127.0.0.1:47900", hubFingerprint: "ed25519-sha256:AA" }],
    }));
    const w = JSON.parse(run(["whoami", "--json"]).stdout);
    assert.strictEqual(w.name, "seat-a");
    assert.strictEqual(w.room.label, "team-room");
    assert.strictEqual(w.room.hub, "127.0.0.1:47900");
    assert.strictEqual(w.presence, "minimal");
    assert.ok(/^ed25519-sha256:/.test(w.principal));
    assert.deepStrictEqual(w.options.find((o) => o.name === "presence"), { name: "presence", value: "minimal", source: "config" });
  });

  test("doctor lists the options and a fix hint for an invalid setting", () => {
    const r = spawnSync(process.execPath, [BIN, "doctor", "--json"], { env: { ...process.env, OMP_DIR: dir, AGENTLINX_PRESENCE: "bogus" }, encoding: "utf8" });
    const d = JSON.parse(r.stdout);
    assert.ok(d.options.some((o) => o.name === "holdEvery"));
    const f = d.findings.find((x) => x.id === "option-invalid");
    assert.ok(f, JSON.stringify(d.findings));
    assert.match(f.fix, /AGENTLINX_PRESENCE/);
  });
});
