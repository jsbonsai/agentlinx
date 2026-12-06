// The key exchange a connection reports is read from a real TLS 1.3 handshake, never assumed.
//
// Node 24 names the hybrid group. Node 22 with OpenSSL 3.5 negotiates it too but reports an empty
// record for it, so `getNegotiatedKeyExchange` infers it. The inference must never turn a classic
// handshake into a post-quantum claim: a server that only offers X25519 or P-256 is reported as
// exactly that, on every Node this suite runs on. Run this file under Node 22 and Node 24.

import { test, describe } from "node:test";
import assert from "node:assert";
import tls from "node:tls";

import {
  getClientTlsOptions,
  getNegotiatedKeyExchange,
  getPreferredEcdhCurve,
  getServerTlsOptions,
  HYBRID_PQ_ECDH_CURVES,
  isPostQuantumKeyExchange,
} from "../../src/tls.js";
import { createSelfSignedDeviceIdentity } from "../../src/identity.js";

const hub = createSelfSignedDeviceIdentity("ed25519");
const device = createSelfSignedDeviceIdentity("ed25519");

/** Handshake with the module's own client options against a server offering `serverCurves`. */
async function handshake(serverCurves) {
  const serverOptions = { ...getServerTlsOptions(hub), ...(serverCurves ? { ecdhCurve: serverCurves } : {}) };
  let serverSide = null;
  const server = tls.createServer(serverOptions, (s) => { serverSide = s; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const client = tls.connect({ ...getClientTlsOptions(device, { allowUnpaired: true }), host: "127.0.0.1", port });
  try {
    await new Promise((resolve, reject) => { client.once("secureConnect", resolve); client.once("error", reject); });
    await new Promise((resolve) => setImmediate(resolve));
    return {
      protocol: client.getProtocol(),
      client: getNegotiatedKeyExchange(client),
      server: getNegotiatedKeyExchange(serverSide),
    };
  } finally {
    client.destroy();
    serverSide?.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

const hybridHere = getPreferredEcdhCurve() === HYBRID_PQ_ECDH_CURVES;

describe(`key exchange reporting (node ${process.version}, OpenSSL ${process.versions.openssl})`, () => {
  test("a server that only offers X25519 is reported as X25519, never as post-quantum", async () => {
    const r = await handshake("X25519");
    assert.strictEqual(r.protocol, "TLSv1.3");
    assert.strictEqual(r.client, "X25519");
    assert.strictEqual(isPostQuantumKeyExchange(r.client), false);
  });

  test("a server that only offers P-256 is reported as P-256", async () => {
    const r = await handshake("P-256");
    assert.strictEqual(r.client, "P-256");
    assert.strictEqual(isPostQuantumKeyExchange(r.client), false);
  });

  test("two AgentLinx ends negotiate the hybrid group wherever OpenSSL has ML-KEM", async () => {
    const r = await handshake(null);
    if (hybridHere) {
      assert.strictEqual(r.client, "X25519MLKEM768");
      assert.strictEqual(isPostQuantumKeyExchange(r.client), true);
    } else {
      assert.strictEqual(r.client, "X25519", `OpenSSL ${process.versions.openssl} has no ML-KEM: classic is the honest answer`);
    }
  });

  test("the accepting side reports nothing rather than guessing", async () => {
    // Node exposes the group only on the client socket; a hub shows its own capability instead.
    const r = await handshake(null);
    assert.strictEqual(r.server, null);
  });
});
