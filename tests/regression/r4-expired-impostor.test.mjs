import { test, describe, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";

import { LinkNode } from "../../src/link-node.js";
import {
  FULL_PERMISSIONS,
  fingerprintPublicKey,
  getOrCreateDeviceIdentity,
  normalizeFingerprint,
  savePairedDevice,
} from "../../src/identity.js";
import * as tlsModule from "../../src/tls.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 4, security/F2. A remembered, paired host is pinned by installing its stored
// certificate as the only CA, and a3f15d6 classified a failed handshake as a pin mismatch by the
// OpenSSL code alone. Node lets verification continue past the first error, so the code is the
// last one found: an impostor at the remembered address presenting a DIFFERENT key in an expired
// (or not-yet-valid) certificate ended on CERT_HAS_EXPIRED, which the chain-code rule leaves out.
// The connection was refused, but with no hub_pin_mismatch on the receipt and an error the hosts
// show as an unreachable room to retry instead of Blocked. The presented key must decide.

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// ── A self-signed ed25519 certificate with chosen validity dates, built in DER directly ──────
// `openssl req -not_before/-not_after` exists only in OpenSSL 3.4+ (not the CI runners' 3.0,
// not macOS's LibreSSL), so the fixture is encoded here: nothing but node:crypto is needed.
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const utcTime = (date) => tlv(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));

function selfSignedCertificate(privateKey, publicKey, notBefore, notAfter) {
  const ed25519 = seq(tlv(0x06, Buffer.from([0x2b, 0x65, 0x70])));
  const name = seq(tlv(0x31, seq(tlv(0x06, Buffer.from([0x55, 0x04, 0x03])), tlv(0x0c, Buffer.from("omp-link-device")))));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    tlv(0x02, crypto.randomBytes(8).fill(0x11, 0, 1)),
    ed25519,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = crypto.sign(null, tbs, privateKey);
  const der = seq(tbs, ed25519, tlv(0x03, Buffer.from([0x00]), signature));
  const b64 = der.toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

const servers = [];
async function startTlsHost(keyPem, certPem) {
  const server = https.createServer({ key: keyPem, cert: certPem, minVersion: "TLSv1.3" });
  const wss = new WebSocketServer({ server });
  const hellos = [];
  wss.on("connection", (ws) => {
    ws.on("error", () => {});
    ws.on("message", (raw) => hellos.push(String(raw)));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  servers.push({ server, wss });
  return { url: `wss://127.0.0.1:${server.address().port}`, hellos };
}

after(async () => {
  for (const { server, wss } of servers) {
    try { wss.close(); } catch {}
    try { server.closeAllConnections?.(); server.close(); } catch {}
  }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("REGRESSION r4 F2: a remembered host presenting another key is a pin mismatch, whatever its dates", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const expired = [new Date("2020-01-01T00:00:00Z"), new Date("2020-01-02T00:00:00Z")];
  const notYetValid = [new Date(Date.now() + 365 * DAY), new Date(Date.now() + 730 * DAY)];

  // The genuine host, as the joining side remembers it: its certificate stored with its pin.
  const hostA = getOrCreateDeviceIdentity(mkTmp("r4-f2-host-a-"));
  const clientDir = mkTmp("r4-f2-client-");
  savePairedDevice({
    principalId: hostA.principalId,
    fingerprint: hostA.fingerprint,
    certPem: hostA.certPem,
    deviceName: "r4-f2-host",
    permissions: FULL_PERMISSIONS,
    pairedAt: Date.now(),
  }, clientDir);
  setCustomAuditLogPath(path.join(mkTmp("r4-f2-log-"), "audit.log"));

  const mismatchesFor = (url) => readAuditLogs(500).filter((r) => r.type === "hub_pin_mismatch" && r.endpoint === url);

  for (const [label, [notBefore, notAfter]] of [["an expired", expired], ["a not-yet-valid", notYetValid]]) {
    test(`an impostor key in ${label} certificate is refused as a pin mismatch and audited`, async () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      const impostorFp = normalizeFingerprint(fingerprintPublicKey(publicKey.export({ type: "spki", format: "der" })));
      const { url, hellos } = await startTlsHost(
        privateKey.export({ type: "pkcs8", format: "pem" }),
        selfSignedCertificate(privateKey, publicKey, notBefore, notAfter),
      );

      const client = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "r4-f2-client" });
      try {
        await assert.rejects(
          client.connectToHub(url, hostA.fingerprint),
          /fingerprint mismatch/i,
          "a different key at a remembered address must read as a pin mismatch, not as an expired certificate",
        );
      } finally {
        await client.stop();
      }
      assert.strictEqual(client.isAuthenticated, false);
      assert.deepStrictEqual(hellos, [], "nothing may be sent to the impostor");
      const audited = mismatchesFor(url);
      assert.strictEqual(audited.length, 1, `exactly one hub_pin_mismatch: ${JSON.stringify(audited)}`);
      assert.strictEqual(normalizeFingerprint(audited[0].expectedFingerprint), normalizeFingerprint(hostA.fingerprint));
      assert.strictEqual(audited[0].actualFingerprint, impostorFp, "the key actually presented is named");
    });
  }

  test("the pinned key itself in an expired certificate is not a different host (control)", async () => {
    const privateKey = crypto.createPrivateKey(hostA.keyPem);
    const publicKey = crypto.createPublicKey(privateKey);
    const { url } = await startTlsHost(hostA.keyPem, selfSignedCertificate(privateKey, publicKey, ...expired));
    const client = new LinkNode({ port: 0, customOmpDir: clientDir, terminalName: "r4-f2-client" });
    let message = "";
    try {
      await client.connectToHub(url, hostA.fingerprint);
    } catch (err) {
      message = err.message;
    } finally {
      await client.stop();
    }
    assert.ok(message, "the expired certificate must still be refused");
    assert.doesNotMatch(message, /fingerprint mismatch/i, message);
    assert.strictEqual(mismatchesFor(url).length, 0);
  });

  test("the presented key decides when it was read; the chain code only when it was not", () => {
    const pin = hostA.fingerprint;
    const other = "AB:".repeat(31) + "AB";
    const err = (code) => Object.assign(new Error("x"), { code });
    const { anchoredPinFailureCode } = tlsModule;
    assert.strictEqual(anchoredPinFailureCode(err("CERT_HAS_EXPIRED"), other, pin), "CERT_HAS_EXPIRED");
    assert.strictEqual(anchoredPinFailureCode(err("CERT_NOT_YET_VALID"), other, pin), "CERT_NOT_YET_VALID");
    assert.strictEqual(anchoredPinFailureCode(err(undefined), other, pin), "SPKI_MISMATCH");
    assert.strictEqual(anchoredPinFailureCode(err("DEPTH_ZERO_SELF_SIGNED_CERT"), other, pin), "DEPTH_ZERO_SELF_SIGNED_CERT");
    // The pinned key, in any spelling, is the pinned host.
    assert.strictEqual(anchoredPinFailureCode(err("CERT_HAS_EXPIRED"), pin.toLowerCase(), pin), null);
    // Nothing read: the chain-trust codes still decide, and a validity date alone never does.
    assert.strictEqual(anchoredPinFailureCode(err("DEPTH_ZERO_SELF_SIGNED_CERT"), null, pin), "DEPTH_ZERO_SELF_SIGNED_CERT");
    assert.strictEqual(anchoredPinFailureCode(err("CERT_HAS_EXPIRED"), null, pin), null);
    assert.strictEqual(anchoredPinFailureCode(err("ECONNREFUSED"), undefined, pin), null);
  });
});
