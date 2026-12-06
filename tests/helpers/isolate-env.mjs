// Loaded with `--import` by every npm test script, and so by every test-file child process the
// runner spawns with the same execArgv.
//
// Since F15 a LinkNode resolves its bind plan against the live environment: OMP_LINK_NETWORK
// and OMP_LINK_BIND outrank an unset option and link.json. A developer who exported one of
// them (the documented way to reach a hub over the tailnet or LAN) would otherwise turn every
// test hub in the suite into a tailscale or LAN hub — including ones built with an explicit
// `bindHost: "127.0.0.1"`, which startHub overrides in tailscale mode — and see the
// loopback-default cases fail for a reason that has nothing to do with the code.
//
// Tests that exercise these variables set them explicitly, either on `resolveBindPlan`'s
// `env` argument or in the environment of a child process they spawn. OMP_LINK_TEST_NETWORK,
// the suite's own opt-in for listening off loopback, is deliberately left alone.

for (const name of ["AGENTLINX_NETWORK", "AGENTLINX_BIND", "OMP_LINK_NETWORK", "OMP_LINK_BIND"]) {
  delete process.env[name];
}

// HOME as well: code under test falls back to ~/.agentlinx, ~/.omp and ~/.config when a test
// gives it no directory of its own, and the suite once wrote audit logs into the developer's real
// home that way. One throwaway home per run, shared by the runner and every test-file process it
// starts (they inherit AGENTLINX_TEST_HOME), removed by the process that made it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.AGENTLINX_TEST_HOME) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-test-home-"));
  process.env.AGENTLINX_TEST_HOME = home;
  process.on("exit", () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });
}
const testHome = process.env.AGENTLINX_TEST_HOME;
process.env.HOME = testHome;
process.env.XDG_CONFIG_HOME = path.join(testHome, ".config");
process.env.XDG_STATE_HOME = path.join(testHome, ".local", "state");
process.env.XDG_DATA_HOME = path.join(testHome, ".local", "share");
for (const name of ["AGENTLINX_DIR", "OMP_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[name];
