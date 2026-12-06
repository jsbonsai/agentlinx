import { test, describe } from "node:test";
import assert from "node:assert";

import { getNetworkInfo } from "../../src/discovery.js";

// `--network lan` binds the first private IPv4 address it finds. The check counted every 172.x
// address as private, but only 172.16.0.0/12 (172.16 to 172.31) is (RFC 1918): 172.217.x, for
// one, is a public block. A host with such an address on an interface would have had its "LAN"
// room bound to a public address. Found reviewing the VM lab's bind check, 2026-12-06.

const v4 = (address, netmask = "255.255.255.0") => ({ family: "IPv4", internal: false, address, netmask });

describe("REGRESSION: only RFC 1918 addresses count as LAN", () => {
  test("172.x outside 172.16-172.31 is not a LAN address; the private blocks are", () => {
    const info = getNetworkInfo({
      pub1: [v4("172.217.3.4")],
      pub2: [v4("172.15.255.1")],
      pub3: [v4("172.32.0.1")],
      pub4: [v4("8.8.8.8")],
      lo: [{ family: "IPv4", internal: true, address: "127.0.0.1", netmask: "255.0.0.0" }],
      a: [v4("172.16.0.5")],
      b: [v4("172.31.255.7")],
      c: [v4("10.1.2.3", "255.0.0.0")],
      d: [v4("192.168.1.20")],
    });
    assert.deepStrictEqual(info.lanIps, ["172.16.0.5", "172.31.255.7", "10.1.2.3", "192.168.1.20"]);
    assert.deepStrictEqual(info.broadcastIps, ["172.16.0.255", "172.31.255.255", "10.255.255.255", "192.168.1.255"]);
  });
});
