import * as crypto from "node:crypto";
import * as tls from "node:tls";
import type { PeerCertificate, TLSSocket } from "node:tls";
import type { Socket } from "node:net";
import type { ServerOptions as HttpsServerOptions } from "node:https";
import type { ClientOptions as WsClientOptions } from "ws";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  type DeviceIdentity,
  fingerprintPublicKey,
  normalizeFingerprint,
  canonicalSpkiDer,
} from "./identity.js";

export interface PeerCertificateInfo {
  certDer: Buffer;
  certPem: string;
  fingerprint: string;
  spkiDer: Buffer;
  principalId: string;
  keyType: string;
}

/**
 * Hybrid post-quantum key exchange preference list for TLS 1.3.
 * OpenSSL 3.5+ negotiates `X25519MLKEM768` (NIST FIPS 203 ML-KEM-768 + X25519 hybrid), protecting
 * mesh traffic against Harvest-Now-Decrypt-Later quantum attacks, and falls back to `X25519` /
 * `P-256` with an older OpenSSL or Bun/BoringSSL peers. Official Node builds bundle OpenSSL 3.5
 * from 22.20.0 and 24.5.0 on (nodejs.org/dist/index.json); Node 20, and distro builds linked to an
 * older system OpenSSL, do not. The runtime probe below is the truth, not the Node major.
 */
export const HYBRID_PQ_ECDH_CURVES = "X25519MLKEM768:X25519:P-256";
export const CLASSICAL_ECDH_CURVES = "X25519:P-256";

let cachedEcdhCurve: string | null = null;

/** Probe once via `tls.createSecureContext` whether this runtime actually supports `X25519MLKEM768`. */
export function getPreferredEcdhCurve(): string {
  if (cachedEcdhCurve !== null) return cachedEcdhCurve;
  try {
    tls.createSecureContext({ ecdhCurve: HYBRID_PQ_ECDH_CURVES, minVersion: "TLSv1.3" });
    cachedEcdhCurve = HYBRID_PQ_ECDH_CURVES;
  } catch {
    cachedEcdhCurve = CLASSICAL_ECDH_CURVES;
  }
  return cachedEcdhCurve;
}

export interface TailscaleCertInfo {
  dnsName: string;
  certPath: string;
  keyPath: string;
}

const SAFE_TS_DNS = /^[a-z0-9][a-z0-9.-]{2,250}\.ts\.net$/i;

/**
 * Best-effort Tailscale Let's Encrypt certificate provisioning for zero-warning HTTPS MCP.
 * Calls `tailscale status --json` to read `Self.DNSName` and `tailscale cert` to write
 * cert+key into `<stateDir>/tailscale-tls/` (0700/0600). Returns null if Tailscale HTTPS
 * certs are unavailable or not enabled on the tailnet; never throws.
 */
export function tryTailscaleCert(stateDir: string): TailscaleCertInfo | null {
  try {
    const raw = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(raw) as { Self?: { DNSName?: unknown } };
    const rawDns = typeof parsed?.Self?.DNSName === "string" ? parsed.Self.DNSName.replace(/\.$/, "").trim() : "";
    if (!rawDns || !SAFE_TS_DNS.test(rawDns)) return null;

    const tlsDir = path.join(stateDir, "tailscale-tls");
    fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
    const certPath = path.join(tlsDir, `${rawDns}.crt`);
    const keyPath = path.join(tlsDir, `${rawDns}.key`);
    execFileSync("tailscale", ["cert", "--cert-file", certPath, "--key-file", keyPath, rawDns], {
      timeout: 15_000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    try { fs.chmodSync(keyPath, 0o600); } catch {}
    try { fs.chmodSync(certPath, 0o600); } catch {}
    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      return { dnsName: rawDns, certPath, keyPath };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Report the negotiated TLS key-exchange group (e.g. `X25519MLKEM768` or `X25519`) of a client
 * socket.
 *
 * Node 24 names the hybrid group. Node 22 with OpenSSL 3.5 negotiates it too but reports an empty
 * object for any group that is not plain ECDH, while still naming `X25519` or `P-256` when one of
 * those was chosen. Every group this module offers is ECDH except `X25519MLKEM768`, so on a TLS 1.3
 * socket that offered the hybrid list, "ephemeral but not ECDH" can only be `X25519MLKEM768`.
 */
export function getNegotiatedKeyExchange(socket: TLSSocket | null | undefined): string | null {
  try {
    const info = socket?.getEphemeralKeyInfo?.() as { type?: string; name?: string } | null | undefined;
    if (info && typeof info.name === "string" && info.name.length > 0) {
      // OpenSSL's names for the NIST curves; show the names people know.
      return ({ prime256v1: "P-256", secp384r1: "P-384", secp521r1: "P-521" } as Record<string, string>)[info.name] ?? info.name;
    }
    if (
      info && typeof info === "object" && Object.keys(info).length === 0
      && socket?.getProtocol?.() === "TLSv1.3"
      && getPreferredEcdhCurve() === HYBRID_PQ_ECDH_CURVES
    ) {
      return "X25519MLKEM768";
    }
    return null;
  } catch {
    return null;
  }
}

export function isPostQuantumKeyExchange(group: string | null | undefined): boolean {
  return typeof group === "string" && /MLKEM|KYBER/i.test(group);
}

export function getServerTlsOptions(identity: DeviceIdentity): HttpsServerOptions {
  return {
    key: identity.keyPem,
    cert: identity.certPem,
    minVersion: "TLSv1.3",
    ecdhCurve: getPreferredEcdhCurve(),
    requestCert: true,
    rejectUnauthorized: false,
  };
}
export function getClientTlsOptions(
  identity: DeviceIdentity,
  options: {
    pinnedFingerprint?: string;
    caCertPem?: string;
    allowUnpaired?: boolean;
    onServerCertificate?: (certInfo: PeerCertificateInfo) => void;
  } = {},
): WsClientOptions {
  // IMPORTANT: node invokes `checkServerIdentity` only while it is actually verifying the chain.
  // With `rejectUnauthorized: false` the callback is never called at all — verified empirically
  // on node 26: `tls.connect({ rejectUnauthorized:false, checkServerIdentity })` completes the
  // handshake against a foreign certificate with the callback untouched. So the SPKI pin below
  // is live exactly when `isPairedPinned` is true, which needs BOTH a pin and a certificate to
  // anchor trust on. A pin supplied without `caCertPem` — the first join with a typed
  // fingerprint — enforces nothing here. Callers must test that with
  // `willVerifyServerIdentity()` and enforce the pin themselves after the handshake.
  const isPairedPinned = Boolean(options.pinnedFingerprint && options.caCertPem && !options.allowUnpaired);

  // node treats **any** truthy return from `checkServerIdentity` as a verification failure, so
  // the accepting path returns undefined. @types/ws re-declares the callback as
  // `(servername, cert: CertMeta) => boolean`, which describes neither argument nor result:
  // type it against node:tls and cast this one field.
  const checkServerIdentity = (_host: string, cert: PeerCertificate): Error | undefined => {
    let rawDer: Buffer | null = null;
    if (cert.raw && Buffer.isBuffer(cert.raw)) {
      rawDer = cert.raw;
    } else if (cert.raw) {
      rawDer = Buffer.from(cert.raw);
    }

    if (!rawDer) {
      throw new Error("No server certificate presented during TLS handshake");
    }

    const spkiDer = canonicalSpkiDer(rawDer);
    const serverFp = fingerprintPublicKey(spkiDer);
    const x509 = new crypto.X509Certificate(rawDer);
    const certPem = x509.toString();
    const keyType = x509.publicKey.asymmetricKeyType || "unknown";
    const principalId = `${keyType}-sha256:${serverFp}`;

    const certInfo: PeerCertificateInfo = {
      certDer: rawDer,
      certPem,
      fingerprint: serverFp,
      spkiDer,
      principalId,
      keyType,
    };

    if (options.onServerCertificate) {
      options.onServerCertificate(certInfo);
    }

    if (options.pinnedFingerprint) {
      const canonicalPinned = normalizeFingerprint(options.pinnedFingerprint);
      const serverBuf = Buffer.from(serverFp, "utf8");
      const pinnedBuf = Buffer.from(canonicalPinned, "utf8");
      if (
        serverBuf.length !== pinnedBuf.length ||
        !crypto.timingSafeEqual(serverBuf, pinnedBuf)
      ) {
        throw new Error(
          `Server certificate pinning mismatch! Expected ${canonicalPinned}, received ${serverFp}`,
        );
      }
      return undefined;
    }

    if (!options.allowUnpaired) {
      throw new Error(
        `Unpinned hub certificate rejected (${serverFp}). Initial pairing requires explicit trust confirmation.`,
      );
    }

    return undefined;
  };

  const opts: WsClientOptions = {
    key: identity.keyPem,
    cert: identity.certPem,
    minVersion: "TLSv1.3",
    ecdhCurve: getPreferredEcdhCurve(),
    rejectUnauthorized: isPairedPinned,
    checkServerIdentity: checkServerIdentity as unknown as WsClientOptions["checkServerIdentity"],
  };
  if (options.caCertPem) {
    opts.ca = [options.caCertPem];
  }

  return opts;
}

/**
 * Will the SPKI pin inside `checkServerIdentity` actually run for these options?
 *
 * `rejectUnauthorized: false` makes node skip certificate verification entirely, and with it
 * `checkServerIdentity`. A caller that needs a hard pin must ask this and, when the answer is
 * false, verify the peer's SPKI itself after the handshake — or refuse the connection.
 *
 * Exported because `getClientTlsOptions()` returns an opaque options bag whose shape does not
 * tell the caller whether the pin is wired into the handshake.
 */
export function willVerifyServerIdentity(options: {
  pinnedFingerprint?: string;
  caCertPem?: string;
  allowUnpaired?: boolean;
} = {}): boolean {
  return Boolean(options.pinnedFingerprint && options.caCertPem && !options.allowUnpaired);
}

/**
 * OpenSSL's verdicts for "this certificate does not chain to a trusted anchor". When the only
 * anchor installed is the certificate stored for a paired host (`willVerifyServerIdentity()` is
 * true), each of them means that host presented something other than that certificate: node
 * verifies the chain first and never reaches `checkServerIdentity`, so this is how a changed key
 * on a remembered host actually surfaces. The validity-period codes (`CERT_HAS_EXPIRED`,
 * `CERT_NOT_YET_VALID`) are deliberately absent: the same certificate past its date is not a
 * different host.
 */
const CHAIN_TRUST_FAILURE_CODES: ReadonlySet<string> = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_SIGNATURE_FAILURE",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
]);

/** The TLS error code when `err` is a chain-trust failure (see above), otherwise null. */
export function chainTrustFailureCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && CHAIN_TRUST_FAILURE_CODES.has(code) ? code : null;
}

/**
 * Is a failed handshake with a remembered, TLS-anchored host a pin mismatch? Returns the code to
 * record (the TLS code, or `SPKI_MISMATCH` when there is none), or null when it is not.
 *
 * When the certificate the host presented could be read, its key decides, whatever the TLS code:
 * node lets OpenSSL continue past the first verification error, so the code is the LAST one
 * found, and an impostor presenting a different key in an expired (or not-yet-valid) certificate
 * ends on `CERT_HAS_EXPIRED`, which the chain-code rule deliberately leaves out. That impostor was
 * refused but read as an ordinary connection failure: no `hub_pin_mismatch`, no Blocked state.
 * The pinned key past its date is still not a different host. Only when nothing could be read
 * does the chain-code rule decide.
 */
export function anchoredPinFailureCode(
  err: unknown,
  presentedFingerprint: string | null | undefined,
  expectedFingerprint: string | null | undefined,
): string | null {
  if (presentedFingerprint && expectedFingerprint) {
    let differs: boolean;
    try {
      differs = normalizeFingerprint(presentedFingerprint) !== normalizeFingerprint(expectedFingerprint);
    } catch {
      differs = true;
    }
    if (!differs) return null;
    const code = (err as { code?: unknown } | null | undefined)?.code;
    return typeof code === "string" && code ? code : "SPKI_MISMATCH";
  }
  return chainTrustFailureCode(err);
}

/**
 * The post-handshake pin check, for sessions where `willVerifyServerIdentity()` is false and the
 * TLS layer therefore enforced nothing.
 *
 * It fails **closed**. The previous inline guard was
 * `if (effectiveFingerprint && (peerCert || tlsSocket))`, so when both accessors were
 * unavailable — a `ws` internal-field change, a proxy layer — the pin was silently skipped and
 * the connection proceeded as authenticated. No certificate plus a pin is a mismatch.
 *
 * Constant-time, because this is the check that actually carries the pin, and compare on the
 * canonical form so two spellings of one fingerprint cannot disagree.
 *
 * Never throws: it is called from the `ws` "open" callback, where an uncaught exception (for
 * example from `verifyPeerSpki`) takes the host process down.
 */
export function verifyPinnedSpkiAfterHandshake(
  peerCert: PeerCertificateInfo | null | undefined,
  socket: TlsCapableSocket | null | undefined,
  expectedFingerprint: string,
): { verified: boolean; actual?: string; error?: string } {
  let want: Buffer;
  try {
    want = Buffer.from(normalizeFingerprint(expectedFingerprint), "utf8");
  } catch (err: unknown) {
    return { verified: false, error: `Unparsable pinned fingerprint: ${err instanceof Error ? err.message : String(err)}` };
  }

  try {
    if (peerCert) {
      const actual = Buffer.from(normalizeFingerprint(peerCert.fingerprint), "utf8");
      if (actual.length !== want.length || !crypto.timingSafeEqual(actual, want)) {
        return { verified: false, actual: peerCert.fingerprint };
      }
      return { verified: true, actual: peerCert.fingerprint };
    }

    if (socket) {
      const peer = verifyPeerSpki(socket, expectedFingerprint);
      return { verified: true, actual: peer.fingerprint };
    }

    return { verified: false, error: "No peer certificate available to check the pin against" };
  } catch (err: unknown) {
    return { verified: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A socket that may or may not be a TLS socket: `req.socket` on an upgrade request and `ws._socket`
 * are both typed as plain sockets, so the TLS accessors are probed at runtime, never assumed.
 */
export type TlsCapableSocket = Socket | TLSSocket;

export function extractPeerCertificate(
  socket: TlsCapableSocket | null | undefined,
  options: {
    /**
     * The caller reads the certificate before node has verified it (a prepended "secure"
     * listener). On node 22, `getPeerX509Certificate()` at that moment leaves the certificate node
     * then hands `checkServerIdentity` empty (no `raw`), which fails every pinned connect with "No
     * server certificate presented". `getPeerCertificate(true)` has no such side effect, so it is
     * the only accessor used here.
     */
    beforeVerification?: boolean;
  } = {},
): PeerCertificateInfo | null {
  if (!socket) return null;
  // One cast, because a plain Socket carries neither accessor; both call sites below re-check
  // with `typeof` before invoking, so nothing is taken on the type's word.
  const tlsSocket = socket as TLSSocket;

  if (!options.beforeVerification && typeof tlsSocket.getPeerX509Certificate === "function") {
    try {
      const x509 = tlsSocket.getPeerX509Certificate();
      if (x509) {
        const certDer = x509.raw;
        const certPem = x509.toString();
        const spkiDer = x509.publicKey.export({ format: "der", type: "spki" }) as Buffer;
        const fingerprint = fingerprintPublicKey(spkiDer);
        const keyType = x509.publicKey.asymmetricKeyType || "unknown";
        const principalId = `${keyType}-sha256:${fingerprint}`;
        return {
          certDer,
          certPem,
          fingerprint,
          spkiDer,
          principalId,
          keyType,
        };
      }
    } catch {}
  }

  if (typeof tlsSocket.getPeerCertificate === "function") {
    try {
      const cert = tlsSocket.getPeerCertificate(true);
      if (cert && cert.raw) {
        const certDer = Buffer.isBuffer(cert.raw) ? cert.raw : Buffer.from(cert.raw);
        const x509 = new crypto.X509Certificate(certDer);
        const certPem = x509.toString();
        const spkiDer = x509.publicKey.export({ format: "der", type: "spki" }) as Buffer;
        const fingerprint = fingerprintPublicKey(spkiDer);
        const keyType = x509.publicKey.asymmetricKeyType || "unknown";
        const principalId = `${keyType}-sha256:${fingerprint}`;
        return {
          certDer,
          certPem,
          fingerprint,
          spkiDer,
          principalId,
          keyType,
        };
      }
    } catch {}
  }

  return null;
}

export function verifyPeerSpki(socket: TlsCapableSocket | null | undefined, expected: string): PeerCertificateInfo {
  const peer = extractPeerCertificate(socket);
  if (!peer) {
    throw new Error("Peer did not present a certificate");
  }

  const actual = fingerprintPublicKey(peer.spkiDer);
  const actualBytes = Buffer.from(normalizeFingerprint(actual));
  const expectedBytes = Buffer.from(normalizeFingerprint(expected));

  if (
    actualBytes.length !== expectedBytes.length ||
    !crypto.timingSafeEqual(actualBytes, expectedBytes)
  ) {
    throw new Error(`SPKI mismatch: expected ${expected}, received ${actual}`);
  }

  return { ...peer, fingerprint: actual };
}
