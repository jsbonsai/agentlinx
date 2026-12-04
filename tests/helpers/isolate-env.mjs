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
