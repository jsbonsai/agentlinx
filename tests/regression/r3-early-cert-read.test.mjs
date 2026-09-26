import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import { getOrCreateDeviceIdentity, normalizeFingerprint } from "../../src/identity.js";
import { extractPeerCertificate } from "../../src/tls.js";

// Review round 3 follow-up. To record the certificate a changed host presents, connectToHub reads
// it in a prepended "secure" listener, before node verifies it. On node 22, calling
// getPeerX509Certificate() at that moment leaves the certificate node then passes to
// checkServerIdentity empty (no `raw`, no keys), so every pinned reconnect to a remembered host
// failed with "No server certificate presented during TLS handshake". The repo's CI runs node
// 20 and 22; node 26 does not show it. The early read must use getPeerCertificate(true) only.

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function identity() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r3-early-cert-"));
  tmpDirs.push(dir);
  return getOrCreateDeviceIdentity(dir);
}

function connectReadingEarly(cert, key, readEarly) {
  return new Promise((resolve, reject) => {
    const server = tls.createServer({ cert, key }, (s) => s.end());
    server.listen(0, "127.0.0.1", () => {
      let x509Calls = 0;
      let early = null;
      let seenByCheck = null;
      const socket = tls.connect({
        host: "127.0.0.1",
        port: server.address().port,
        ca: [cert],
        rejectUnauthorized: true,
        servername: "omp-link",
        checkServerIdentity: (_host, c) => {
          seenByCheck = c;
          return undefined;
        },
      });
      const original = socket.getPeerX509Certificate;
      socket.getPeerX509Certificate = function (...args) {
        x509Calls++;
        return original.apply(this, args);
      };
      socket.prependListener("secure", () => {
        early = readEarly(socket);
      });
      socket.once("secureConnect", () => {
        socket.destroy();
        server.close();
        resolve({ early, seenByCheck, x509Calls });
      });
      socket.once("error", (err) => {
        server.close();
        reject(err);
      });
    });
  });
}

describe("R3 an early certificate read leaves node's own verification intact", () => {
  test("the before-verification read never calls getPeerX509Certificate", async () => {
    const hub = identity();
    const { early, x509Calls } = await connectReadingEarly(hub.certPem, hub.keyPem,
      (s) => extractPeerCertificate(s, { beforeVerification: true }));
    assert.strictEqual(x509Calls, 0, "getPeerX509Certificate must not run before node verifies the chain");
    assert.ok(early, "the early read still returns the presented certificate");
    assert.strictEqual(normalizeFingerprint(early.fingerprint), normalizeFingerprint(hub.fingerprint));
  });

  test("checkServerIdentity still receives the full certificate after the early read", async () => {
    const hub = identity();
    const { seenByCheck } = await connectReadingEarly(hub.certPem, hub.keyPem,
      (s) => extractPeerCertificate(s, { beforeVerification: true }));
    assert.ok(seenByCheck && seenByCheck.raw, "node must still hand checkServerIdentity the raw certificate");
  });
});
