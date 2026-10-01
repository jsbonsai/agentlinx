// The suite's gate for cases that listen off loopback (a `lan` hub on 0.0.0.0 with its UDP
// discovery responder, a `tailscale` hub on the tailnet address) or sweep the LAN (broadcasts
// to every subnet). Run on a developer's machine, those reach every host on the developer's
// network, so a local or sandbox run keeps them off unless OMP_LINK_TEST_NETWORK=1 is set.
//
// CI keeps the coverage: GitHub Actions sets CI=true, and its jobs run on throwaway VMs where
// a 0.0.0.0 listener or a broadcast reaches nobody. Nothing in .github/ has to set anything.

/** True when the network-reaching cases should run: an explicit opt-in, or a CI job. */
export function networkTestsEnabled(env = process.env) {
  return env.OMP_LINK_TEST_NETWORK === "1" || env.CI === "true";
}
