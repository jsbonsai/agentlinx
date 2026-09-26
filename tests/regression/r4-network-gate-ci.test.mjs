import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

import { networkTestsEnabled } from "../helpers/network-opt-in.mjs";

// Review round 4, tests/test-coverage/lan-gate-never-enabled-in-ci. 77b181e put the cases that
// listen off loopback (the `lan` hub really binding 0.0.0.0 with no loopback notice) and sweep
// the LAN (discoveryProbeMs shortening the real link_discover sweep) behind
// OMP_LINK_TEST_NETWORK=1, which no CI job or npm script sets: both were skipped on every push
// and pull request. GitHub Actions sets CI=true on its throwaway runners, so the gate opens there
// while local and sandbox runs stay loopback-only.

const regressionDir = path.dirname(new URL(import.meta.url).pathname);

describe("REGRESSION r4 G1: the off-loopback cases run in CI and nowhere else by default", () => {
  test("the gate opens on the explicit opt-in or CI=true, and only then", () => {
    assert.strictEqual(networkTestsEnabled({ CI: "true" }), true, "GitHub Actions sets CI=true");
    assert.strictEqual(networkTestsEnabled({ OMP_LINK_TEST_NETWORK: "1" }), true);
    assert.strictEqual(networkTestsEnabled({}), false, "a local or sandbox run stays on loopback");
    assert.strictEqual(networkTestsEnabled({ CI: "false" }), false);
    assert.strictEqual(networkTestsEnabled({ OMP_LINK_TEST_NETWORK: "0", CI: "" }), false);
  });

  test("both gated test files read the shared gate, not the variable alone", () => {
    for (const file of ["default-bind.test.mjs", "config.test.mjs"]) {
      const src = fs.readFileSync(path.join(regressionDir, file), "utf8");
      assert.match(src, /import \{ networkTestsEnabled \} from "\.\.\/helpers\/network-opt-in\.mjs";/, file);
      assert.doesNotMatch(src, /process\.env\.OMP_LINK_TEST_NETWORK\s*[!=]==/,
        `${file} must gate through networkTestsEnabled(), or CI loses the case again`);
    }
  });
});
