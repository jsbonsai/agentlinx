import { test, describe } from "node:test";
import assert from "node:assert";

import { localHubProbePort, DEFAULT_PORT } from "../../src/discovery.js";

// The one place the attach probes' port is decided: a room this device hosts on loopback is
// probed at the port the room record really names (`serve`/`/link create` may hold any port),
// everything else stays at the default. Discovery is candidates, never trust (invariant 20), so
// a foreign room's endpoint must never move the probe.

const OWN = "ed25519-sha256:OWN-PRINCIPAL";
const FOREIGN = "ed25519-sha256:SOMEONE-ELSE";

describe("REGRESSION s2b: localHubProbePort picks the room's own port, nothing else", () => {
  test("this device's loopback room is probed at the endpoint's port", () => {
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "127.0.0.1:4567" }, OWN), 4567);
  });

  test("a foreign principal keeps the default port", () => {
    assert.strictEqual(localHubProbePort({ hubPrincipalId: FOREIGN, endpoint: "127.0.0.1:4567" }, OWN), DEFAULT_PORT);
  });

  // A LAN or tailnet hub also listens on 127.0.0.1 at the same port (the loopback twin in
  // LinkNode.startHub), so this device's own room is probed at its port whatever the host.
  test("this device's non-loopback room is probed at its port (loopback twin)", () => {
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "192.168.1.7:4567" }, OWN), 4567);
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "100.101.102.103:4567" }, OWN), 4567);
  });

  test("a malformed or missing port degrades to the default, never to a bogus probe", () => {
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "127.0.0.1:not-a-port" }, OWN), DEFAULT_PORT);
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "127.0.0.1:0" }, OWN), DEFAULT_PORT);
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "127.0.0.1:70000" }, OWN), DEFAULT_PORT);
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "no-port" }, OWN), DEFAULT_PORT);
  });

  test("only the endpoint's own host counts, not an unrelated loopback-looking string", () => {
    assert.strictEqual(localHubProbePort({ hubPrincipalId: OWN, endpoint: "127.0.0.2:4567" }, OWN), 4567);
  });
});