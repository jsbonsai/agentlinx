import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Review round 2 (tests/env-leak-bind-plan). Since F15 a LinkNode resolves its bind plan
// against the live process environment, and no test cleared OMP_LINK_NETWORK or OMP_LINK_BIND.
// A developer who exported the documented opt-in — `OMP_LINK_NETWORK=tailscale` to reach a box
// over the tailnet — turned every test hub in the suite into a tailscale hub, including ones
// built with `bindHost: "127.0.0.1"`, which startHub overrides in that mode, and watched the
// loopback-default cases fail for a reason that had nothing to do with the code.
// tests/helpers/isolate-env.mjs, preloaded by every npm test script, deletes both variables
// before any test file runs; this pins that it is wired in and that it works.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const ISOLATE = "./tests/helpers/isolate-env.mjs";
const PROBE = path.join(REPO_ROOT, "tests", "fixtures", "bind-plan-probe.mjs");

/** What a developer's shell might carry: both channels, both pointing off loopback. */
const EXPORTED = { OMP_LINK_NETWORK: "lan", OMP_LINK_BIND: "0.0.0.0" };

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs the bind-plan probe in a child that inherits EXPORTED, with or without the preload. */
function probe({ isolate }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-isolation-"));
  tmpDirs.push(dir);
  const args = ["--import", "tsx"];
  if (isolate) args.push("--import", ISOLATE);
  args.push(PROBE);
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...EXPORTED, OMP_DIR: dir, OMP_LINK_PROBE_DIR: dir },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.strictEqual(res.status, 0, `probe exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim().split("\n").pop());
}

describe("REGRESSION (review round 2): the suite is isolated from an exported OMP_LINK_NETWORK / OMP_LINK_BIND", () => {
  test("this test process carries neither variable, whatever the shell exported", () => {
    assert.strictEqual(process.env.OMP_LINK_NETWORK, undefined, "OMP_LINK_NETWORK reached the test process");
    assert.strictEqual(process.env.OMP_LINK_BIND, undefined, "OMP_LINK_BIND reached the test process");
  });

  test("every npm test script preloads the isolation helper", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    for (const name of ["test", "test:integration", "test:fuzz", "test:regression"]) {
      assert.match(
        String(pkg.scripts[name]),
        /--import \.\/tests\/helpers\/isolate-env\.mjs/,
        `npm run ${name} must preload the isolation helper`,
      );
    }
  });

  test("under the preload a LinkNode ignores the export and binds loopback", () => {
    // Control first: the probe must be sensitive to the environment, or the isolated run below
    // would prove nothing.
    const exposed = probe({ isolate: false });
    assert.strictEqual(exposed.networkMode, "lan", `control: the export must reach an unisolated child: ${JSON.stringify(exposed)}`);
    assert.strictEqual(exposed.bindHost, "0.0.0.0");
    assert.strictEqual(exposed.modeSource, "env");

    const isolated = probe({ isolate: true });
    assert.strictEqual(isolated.networkMode, "loopback", `a test hub must not follow the shell's export: ${JSON.stringify(isolated)}`);
    assert.strictEqual(isolated.bindHost, "127.0.0.1");
    assert.strictEqual(isolated.modeSource, "default");
  });
});
