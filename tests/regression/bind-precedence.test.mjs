import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { resolveBindPlan } from "../../src/config.js";

// Review follow-up to F15. The documented order is
//   LinkNode option > --bind / OMP_LINK_BIND > OMP_LINK_NETWORK > link.json > default,
// but the mode and the address were resolved on separate ladders, so a stored
// "network": "loopback" silently beat an address typed at launch. And the CLI restatement of
// the ladder ignored OMP_LINK_BIND, so `omp-link doctor` reported "loopback" for a hub that
// was listening on every interface.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function doctorJson(env, linkJson) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bind-precedence-"));
  tmpDirs.push(dir);
  if (linkJson) fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify(linkJson));
  const cleanEnv = { ...process.env, OMP_DIR: dir };
  delete cleanEnv.OMP_LINK_BIND;
  delete cleanEnv.OMP_LINK_NETWORK;
  const res = spawnSync(process.execPath, [BIN, "doctor", "--json"], {
    env: { ...cleanEnv, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.strictEqual(res.error, undefined, String(res.error));
  const start = res.stdout.indexOf("{");
  assert.ok(start >= 0, `doctor --json printed no JSON: ${res.stdout}${res.stderr}`);
  return JSON.parse(res.stdout.slice(start));
}

describe("R79 an explicit bind address outranks a weaker loopback mode", () => {
  test("--bind beats network: loopback in link.json", () => {
    const plan = resolveBindPlan({ bindFlag: "192.0.2.2", config: { network: "loopback" }, env: {} });
    assert.strictEqual(plan.networkMode, "lan");
    assert.strictEqual(plan.bindHost, "192.0.2.2");
    assert.strictEqual(plan.modeSource, "flag");
    assert.strictEqual(plan.loopbackOnly, false);
  });

  test("OMP_LINK_BIND beats OMP_LINK_NETWORK=loopback", () => {
    const plan = resolveBindPlan({ env: { OMP_LINK_BIND: "192.0.2.3", OMP_LINK_NETWORK: "loopback" } });
    assert.strictEqual(plan.networkMode, "lan");
    assert.strictEqual(plan.bindHost, "192.0.2.3");
    assert.strictEqual(plan.modeSource, "env");
  });

  test("a mode from a STRONGER channel still wins over a weaker address", () => {
    // The programmatic option outranks the environment.
    const plan = resolveBindPlan({ networkMode: "loopback", env: { OMP_LINK_BIND: "192.0.2.3" } });
    assert.strictEqual(plan.networkMode, "loopback");
    assert.strictEqual(plan.bindHost, "127.0.0.1");
    assert.strictEqual(plan.loopbackOnly, true);
  });

  test("a loopback address never widens the mode", () => {
    const plan = resolveBindPlan({ bindFlag: "127.0.0.2", config: { network: "loopback" }, env: {} });
    assert.strictEqual(plan.networkMode, "loopback");
    assert.strictEqual(plan.loopbackOnly, true);
  });

  test("tailscale keeps choosing its own address", () => {
    const plan = resolveBindPlan({ bindFlag: "192.0.2.2", config: { network: "tailscale" }, env: {} });
    assert.strictEqual(plan.networkMode, "tailscale");
  });
});

describe("R80 omp-link doctor reports the bind that is actually in force", () => {
  test("OMP_LINK_BIND=0.0.0.0 with no link.json is reported as reachable, not loopback", () => {
    const report = doctorJson({ OMP_LINK_BIND: "0.0.0.0" });
    assert.strictEqual(report.networkMode, "lan");
    assert.strictEqual(report.networkModeSource, "env");
  });

  test("OMP_LINK_NETWORK=lan is reported as lan", () => {
    const report = doctorJson({ OMP_LINK_NETWORK: "lan" });
    assert.strictEqual(report.networkMode, "lan");
    assert.strictEqual(report.networkModeSource, "env");
  });

  test("link.json loopback plus OMP_LINK_BIND to a LAN address is reported as lan", () => {
    const report = doctorJson({ OMP_LINK_BIND: "192.0.2.9" }, { network: "loopback" });
    assert.strictEqual(report.networkMode, "lan");
  });

  test("nothing set is still the loopback default", () => {
    const report = doctorJson({});
    assert.strictEqual(report.networkMode, "loopback");
    assert.strictEqual(report.networkModeSource, "default");
  });
});
