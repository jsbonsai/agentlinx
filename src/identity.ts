import * as crypto from "node:crypto";
import { getOption } from "./options.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendAuditLog, type AuditEventType } from "./audit.js";

export interface DevicePermissions {
  observe: boolean;
  message: boolean;
  compact: boolean;
  inspectMetadata: boolean;
  readContent: boolean;
  readDiff: boolean;
  fileInbox: boolean;
  execRequest: boolean;
  inspect?: boolean; // legacy compatibility alias
}

export const NO_PERMISSIONS: DevicePermissions = {
  observe: false,
  message: false,
  compact: false,
  inspectMetadata: false,
  readContent: false,
  readDiff: false,
  fileInbox: false,
  execRequest: false,
  inspect: false,
};

export const DEFAULT_PERMISSIONS: DevicePermissions = {
  observe: true,
  message: true,
  compact: false,
  inspectMetadata: false,
  readContent: false,
  readDiff: false,
  fileInbox: false,
  execRequest: false,
  inspect: false,
};

export const FULL_PERMISSIONS: DevicePermissions = {
  observe: true,
  message: true,
  compact: true,
  inspectMetadata: true,
  readContent: true,
  readDiff: true,
  fileInbox: true,
  execRequest: true,
  inspect: true,
};

export interface DeviceIdentity {
  certPem: string;
  keyPem: string;
  certDer: Buffer;
  spkiDer: Buffer;
  fingerprint: string;
  principalId: string;
  deviceName: string;
  keyType: string;
}

export interface PairedDevice {
  principalId: string;
  fingerprint: string;
  certPem: string;
  deviceName: string;
  permissions: DevicePermissions;
  pairedAt: number;
  lastSeen?: number;
  lastAddress?: string;
  workspaces?: string[];
}

export interface PairingInvite {
  inviteCode: string;
  secret: string;
  hubEndpoint?: string;
  hubFingerprint: string;
  hubPrincipalId: string;
  expiresAt: number;
  protocolVersion: number;
  sessionId?: string;
  used: boolean;
  /** Capabilities, beyond `message`, the host decided this invite admits a device with. */
  grant?: Partial<DevicePermissions>;
}

export const PAIRED_DEVICES_SCHEMA_VERSION = 3;

/** Bounds on the cross-process lock guarding paired-device read-modify-writes. */
const PAIRED_STORE_LOCK_WAIT_MS = 2_000;
const PAIRED_STORE_LOCK_STALE_MS = 10_000;

/** How long a process that lost the identity claim waits for the winner's certificate. */
const IDENTITY_CLAIM_WAIT_MS = 1_500;

/** Ownership evidence for the identity claim: who linked the key, recorded next to it. */
const IDENTITY_CLAIM_FILE = "device-key.claim.json";

/**
 * How long a claim with no live owner and no published certificate may sit before it counts as
 * abandoned. Only consulted when the claim record cannot prove liveness itself: written by an
 * older build, written on another host, or lost to a crash between `link()` and the claim write.
 */
const IDENTITY_CLAIM_ABANDONED_MS = 60_000;

/**
 * Shortest fingerprint prefix `resolvePairedDevice` will act on. Below this a typo matches an
 * arbitrary device: 4 bytes is short enough to type and long enough that a collision inside one
 * paired store is a deliberate act rather than an accident.
 */
export const DEVICE_PREFIX_MIN_HEX = 8;

// Wire encoding, not a display list: `encodeSasWords` maps raw bytes 0-255 to indices, so the
// length must stay exactly 256 and existing indices must never be reordered or removed. New
// entries are appended (252-255 were previously out of range and rendered `undefined`).
export const SAS_WORD_LIST: readonly string[] = Object.freeze([
  "ACORN", "ALARM", "ALPHA", "AMBER", "ANCHOR", "APEX", "APPLE", "ARROW",
  "ATLAS", "ATOM", "AVENUE", "AXIOM", "AZURE", "BADGE", "BANNER", "BARON",
  "BASIN", "BEACON", "BERYL", "BISON", "BLAZE", "BLOSSOM", "BOLT", "BONSAI",
  "BOULDER", "BRAVO", "BREEZE", "BRIDGE", "BRONZE", "BROOK", "CABIN", "CABLE",
  "CACTUS", "CANYON", "CARBON", "CASTLE", "CEDAR", "CHALK", "CHIME", "CHORUS",
  "CHROME", "CIDER", "CIRRUS", "CLIFF", "CLOAK", "CLOVER", "COBALT", "COMET",
  "COMPASS", "CONCORD", "COPPER", "CORAL", "COSMIC", "CRAG", "CRATER", "CREEK",
  "CREST", "CRYSTAL", "CYPRESS", "DAWN", "DELTA", "DUNE", "EAGLE", "ECHO",
  "EMBER", "EMERALD", "EPOCH", "FALCON", "FERN", "FINCH", "FJORD", "FLAME",
  "FLINT", "FLORA", "FORGE", "FOSSIL", "FROST", "GALAXY", "GARNET", "GEYSER",
  "GLADE", "GLACIER", "GLOW", "GRANITE", "GROVE", "HARBOR", "HAZEL", "HELMET",
  "HORIZON", "IGLOO", "INDIGO", "INLET", "IONIC", "ISLAND", "IVORY", "JADE",
  "JASPER", "JUNIPER", "KAPPA", "KELP", "KINETIC", "LAGOON", "LARCH", "LASER",
  "LAUREL", "LAVA", "LEGEND", "LEMON", "LIGHT", "LILAC", "LIME", "LINEN",
  "LIZARD", "LODGE", "LOTUS", "LUNAR", "MAGNET", "MANGO", "MANTLE", "MAPLE",
  "MARBLE", "MARINE", "MATRIX", "MEADOW", "MERCURY", "METEOR", "MINERAL", "MINT",
  "MIRAGE", "MIST", "MONARCH", "MOSS", "MYTHIC", "NEBULA", "NEPTUNE", "NICKEL",
  "NIMBUS", "NITRO", "NOVA", "OASIS", "OCEAN", "OLIVE", "OMEGA", "ONYX",
  "OPAL", "ORBIT", "ORCHID", "ORIGIN", "OSPREY", "OXYGEN", "PACIFIC", "PALM",
  "PANDA", "PANTHER", "PEBBLE", "PENGUIN", "PETAL", "PHOENIX", "PILLAR", "PINE",
  "PLANET", "PLASMA", "PLATINUM", "PLOVER", "POLAR", "POPPY", "PORTAL", "PRISM",
  "PROTON", "PULSAR", "PYRITE", "QUARTZ", "QUIVER", "RADAR", "RADIAN", "RAINBOW",
  "RAVEN", "REEF", "RELIC", "RIDGE", "RIVER", "ROBOT", "ROCKET", "RUBY",
  "RUSTIC", "SABLE", "SAHARA", "SAPPHIRE", "SATURN", "SCENIC", "SCORPIO", "SHADOW",
  "SIERRA", "SIGNAL", "SILVER", "SOLAR", "SONAR", "SPARK", "SPIRIT", "SPRING",
  "SPRUCE", "STAR", "SUMMIT", "SUNSET", "TALON", "TANDEM", "TARTAN", "TAURUS",
  "TELESCOPE", "TEMPLE", "TERRA", "THISTLE", "THUNDER", "TIDAL", "TIGER", "TIMBER",
  "TITAN", "TOPAZ", "TORCH", "TORNADO", "TOWER", "TRACK", "TRAIL", "TROPIC",
  "TUNDRA", "TURQUOISE", "ULTRA", "URANIUM", "URBAN", "VALLEY", "VALOR", "VELVET",
  "VENTURE", "VESSEL", "VIOLET", "VORTEX", "VOYAGE", "VULCAN", "WALNUT", "WAVE",
  "WILLOW", "WIND", "WINTER", "WOLF", "WONDER", "XENON", "YARROW", "YONDER",
  "ZENITH", "ZEPHYR", "ZINC", "ZODIAC",
  "BUNKER", "DIESEL", "FABRIC", "KETTLE",
]);

export function getOmpDir(): string {
  if (process.env.AGENTLINX_DIR) return process.env.AGENTLINX_DIR;
  if (process.env.OMP_DIR) return process.env.OMP_DIR;
  const home = os.homedir();
  const agentlinxDir = path.join(home, ".agentlinx");
  if (fs.existsSync(agentlinxDir)) return agentlinxDir;
  const ompDir = path.join(home, ".omp");
  if (fs.existsSync(ompDir)) return ompDir;
  const piDir = path.join(home, ".pi");
  if (fs.existsSync(piDir)) return piDir;
  return agentlinxDir;
}

export function atomicWriteSecureFile(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600, flag: "wx" });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, filePath);
}

export function fingerprintDer(der: Buffer): string {
  return crypto
    .createHash("sha256")
    .update(der)
    .digest("hex")
    .toUpperCase()
    .match(/.{2}/g)!
    .join(":");
}

export function canonicalSpkiDer(certPemOrDer: string | Buffer): Buffer {
  const cert = new crypto.X509Certificate(certPemOrDer);
  return cert.publicKey.export({ format: "der", type: "spki" }) as Buffer;
}

export function fingerprintPublicKey(spkiDer: Buffer): string {
  if (spkiDer.length > 512) {
    throw new Error("Public key too large");
  }
  return fingerprintDer(spkiDer);
}

export function normalizeFingerprint(fp: string): string {
  const cleaned = fp.replace(/[^a-fA-F0-9]/g, "").toUpperCase();
  if (cleaned.length !== 64) {
    throw new Error(`Invalid SHA-256 fingerprint length: expected 64 hex characters, got ${cleaned.length}`);
  }
  return cleaned.match(/.{2}/g)!.join(":");
}

/**
 * Recognise a principal id of the form `<keytype>-sha256:<32 octets of colon hex>` and return
 * it in canonical form, or null when `value` is not one.
 *
 * The key type is matched as a class rather than as a literal because `identityFromCertificate`
 * accepts ed25519 AND ec, and `generateDeviceCertificate()` falls back to ec when ed25519 key
 * generation fails (and older builds did so whenever their openssl binary could not make an
 * ed25519 key) — so `ec-sha256:…` is an ordinary principal in the field, and any
 * check that special-cases one key type silently breaks principal-addressed routing for the
 * other. Never throws: a non-principal is an ordinary answer here.
 */
export function canonicalPrincipalId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // The separator is optional so a pasted `ec-sha256<64 hex>` is recognised too; what makes it
  // a principal is the shape plus a real 32-octet fingerprint, which `normalizeFingerprint`
  // insists on.
  const m = /^([a-z0-9]+)-sha256[:-]?(.+)$/.exec(value);
  if (!m) return null;
  try {
    return `${m[1]}-sha256:${normalizeFingerprint(m[2])}`;
  } catch {
    return null;
  }
}

export interface CertificateIdentity {
  cert: crypto.X509Certificate;
  certDer: Buffer;
  spkiDer: Buffer;
  keyType: string;
  fingerprint: string;
  principalId: string;
}

export function identityFromCertificate(certPemOrDer: string | Buffer): CertificateIdentity {
  const cert = new crypto.X509Certificate(certPemOrDer);
  const keyType = cert.publicKey.asymmetricKeyType;

  if (keyType !== "ed25519" && keyType !== "ec") {
    throw new Error(`Unsupported identity key type: ${keyType}`);
  }

  const spkiDer = cert.publicKey.export({
    format: "der",
    type: "spki",
  }) as Buffer;

  const spkiFingerprint = fingerprintDer(spkiDer);

  return {
    cert,
    certDer: cert.raw,
    spkiDer,
    keyType,
    fingerprint: spkiFingerprint,
    principalId: `${keyType}-sha256:${spkiFingerprint}`,
  };
}

/**
 * Block this thread without spawning anything. Used only on cold paths (lock contention, waiting
 * for another process to publish an identity) where the alternative would be a subprocess per
 * poll and a hard dependency on `sleep` being on PATH.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Liveness of another process; the only honest evidence that a claim or lock is abandoned. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // EPERM means the process exists but is owned by another user: alive.
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    return code === "EPERM";
  }
}

/** Error text for a message an operator will read, from a `catch` binding of unknown shape. */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface IdentityClaim {
  pid: number;
  host: string;
  at: number;
}

function identityClaimPath(keyPath: string): string {
  return path.join(path.dirname(keyPath), IDENTITY_CLAIM_FILE);
}

/** Record who owns the claim, so a later starter can ask whether that process is still running. */
function writeIdentityClaim(keyPath: string): void {
  try {
    atomicWriteSecureFile(
      identityClaimPath(keyPath),
      JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }),
    );
  } catch {}
}

function readIdentityClaim(keyPath: string): IdentityClaim | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(identityClaimPath(keyPath), "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("pid" in parsed)) return null;
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
    const host = "host" in parsed ? parsed.host : undefined;
    const at = "at" in parsed ? parsed.at : undefined;
    return {
      pid,
      host: typeof host === "string" ? host : "",
      at: typeof at === "number" ? at : 0,
    };
  } catch {
    return null;
  }
}

/**
 * May this process take over a claim that has published no certificate?
 *
 * A missing certificate proves the claimant is slow, not dead: stealing on a timeout is exactly
 * how a directory ends up holding this process's key beside the winner's certificate, a pair
 * that fails inside `tls.createSecureContext` on every later start. So the claim is broken only
 * on evidence that its owner is gone — never on patience alone.
 *
 * The evidence is the claim record, written immediately after `link()` and before the
 * certificate. A live claimant on this build therefore always has one by the time a loser has
 * waited out a full claim window, which is what makes its absence conclusive: no record means a
 * process that died inside the two-step window (C9) or a pre-3.4 leftover, and in both cases a
 * key nobody holds a certificate for is unusable and must not wedge the directory for ever. A
 * record written on another host says nothing about local pids — a shared or synced home — so
 * that case falls back to age.
 */
function identityClaimIsAbandoned(keyPath: string): boolean {
  const claim = readIdentityClaim(keyPath);
  if (!claim) return true;
  if (claim.host !== os.hostname()) return Date.now() - claim.at > IDENTITY_CLAIM_ABANDONED_MS;
  return !isProcessAlive(claim.pid);
}

/** Take the identity claim atomically. Returns false when another process already holds it. */
function claimIdentityKey(stageKey: string, keyPath: string): boolean {
  try {
    fs.linkSync(stageKey, keyPath);
    return true;
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    if (code === "EEXIST") return false;
    throw err;
  }
}

// ── The device certificate, encoded with node:crypto alone ──────────────────────────────────
//
// Identity creation used to shell out to `openssl req -x509 -newkey ed25519 …`. Stock macOS
// ships LibreSSL, which cannot make an ed25519 key, and a bare host (or omp's embedded Bun with
// no openssl on PATH) has no binary at all. node:crypto — and Bun's — generates and signs with
// both key types; the only missing piece is the X.509 encoding, and for one fixed self-signed
// shape that is a few dozen lines of DER. The certificate reproduces what `openssl req -x509`
// (OpenSSL 3, default config, `v3_ca`) wrote: version 3, a positive random serial of up to 159
// bits, issuer = subject = CN=omp-link-device as a UTF8String, valid from now for 3650 days,
// a subjectKeyIdentifier (SHA-1 of the public key bits), an authorityKeyIdentifier holding the
// same key id, and a critical basicConstraints CA:TRUE. The key file is PKCS#8 PEM, as openssl
// wrote it. Pins are SPKI fingerprints, and the SPKI is the key's own encoding either way, so
// nothing a peer has stored changes and existing identities load exactly as before.

const DEVICE_CERT_COMMON_NAME = "omp-link-device";
const DEVICE_CERT_VALIDITY_DAYS = 3650;

/** Complete DER encodings (tag, length, value) of the object identifiers the certificate uses. */
const DER_OID = {
  ed25519: Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]), // 1.3.101.112
  ecdsaWithSha256: Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]), // 1.2.840.10045.4.3.2
  commonName: Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), // 2.5.4.3
  subjectKeyIdentifier: Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x0e]), // 2.5.29.14
  authorityKeyIdentifier: Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x23]), // 2.5.29.35
  basicConstraints: Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]), // 2.5.29.19
} as const;

const DER_TRUE = Buffer.from([0x01, 0x01, 0xff]);

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const octets: number[] = [];
  for (let v = length; v > 0; v = Math.floor(v / 256)) octets.unshift(v & 0xff);
  return Buffer.from([0x80 | octets.length, ...octets]);
}

function derTlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const derSequence = (...parts: Buffer[]): Buffer => derTlv(0x30, ...parts);
const derOctetString = (value: Buffer): Buffer => derTlv(0x04, value);

/** A non-negative INTEGER from its big-endian magnitude, minimally encoded. */
function derUnsignedInteger(magnitude: Buffer): Buffer {
  let start = 0;
  while (start < magnitude.length - 1 && magnitude[start] === 0) start++;
  const trimmed = magnitude.length === 0 ? Buffer.from([0]) : magnitude.subarray(start);
  return derTlv(0x02, (trimmed[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
}

/** RFC 5280 §4.1.2.5: UTCTime through 2049, GeneralizedTime from 2050, whole seconds, Zulu. */
function derTime(date: Date): Buffer {
  const digits = date.toISOString().slice(0, 19).replace(/[-:T]/g, ""); // YYYYMMDDHHMMSS
  const year = date.getUTCFullYear();
  if (year >= 1950 && year < 2050) return derTlv(0x17, Buffer.from(`${digits.slice(2)}Z`, "latin1"));
  return derTlv(0x18, Buffer.from(`${digits}Z`, "latin1"));
}

/** One DER element at `offset`: its tag and the bounds of its contents. */
function derElementAt(buf: Buffer, offset: number): { tag: number; start: number; end: number } {
  if (offset + 2 > buf.length) throw new Error("truncated DER element");
  const tag = buf[offset];
  const first = buf[offset + 1];
  let start = offset + 2;
  let length = first;
  if (first & 0x80) {
    const count = first & 0x7f;
    if (count === 0 || count > 4 || start + count > buf.length) throw new Error("bad DER length");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + buf[start + i];
    start += count;
  }
  const end = start + length;
  if (end > buf.length) throw new Error("truncated DER element");
  return { tag, start, end };
}

/**
 * The subjectPublicKey bits of a DER SubjectPublicKeyInfo — what RFC 5280 §4.2.1.2 method (1),
 * and openssl's `subjectKeyIdentifier=hash`, take the SHA-1 of.
 */
function spkiPublicKeyBits(spkiDer: Buffer): Buffer {
  const spki = derElementAt(spkiDer, 0);
  const algorithm = derElementAt(spkiDer, spki.start);
  const bits = derElementAt(spkiDer, algorithm.end);
  if (spki.tag !== 0x30 || algorithm.tag !== 0x30 || bits.tag !== 0x03 || spkiDer[bits.start] !== 0) {
    throw new Error("unexpected SubjectPublicKeyInfo shape");
  }
  return spkiDer.subarray(bits.start + 1, bits.end);
}

function toPem(label: string, der: Buffer): string {
  const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export type DeviceKeyType = "ed25519" | "ec";

/**
 * The key type a NEW identity gets; an identity already on disk is never touched.
 *
 * ed25519, except where this runtime's TLS cannot use it. BoringSSL, which Bun links (and so omp,
 * whose embedded Bun runs this extension), neither offers nor accepts Ed25519 signatures in a TLS
 * handshake: verified on Bun 1.4.2 (omp 18.3.5), an Ed25519 certificate fails with
 * handshake_failure as server, as client and as mTLS peer, against node too, and the `sigalgs`
 * option does not enable it. There a new identity is P-256 — the same `ec` identity older builds
 * made wherever openssl could not make Ed25519. `OMP_LINK_KEY_TYPE=ed25519|ec` overrides, for a
 * mixed fleet that must agree on one type; anything else is refused rather than guessed at.
 */
export function preferredDeviceKeyType(env: NodeJS.ProcessEnv = process.env): DeviceKeyType {
  const rawForced = env.AGENTLINX_KEY_TYPE ?? env.OMP_LINK_KEY_TYPE;
  const forced = rawForced?.trim().toLowerCase();
  if (forced) {
    if (forced === "ed25519" || forced === "ec") return forced;
    const varName = env.AGENTLINX_KEY_TYPE !== undefined ? "AGENTLINX_KEY_TYPE" : "OMP_LINK_KEY_TYPE";
    throw new Error(`${varName} must be "ed25519" or "ec", not ${JSON.stringify(rawForced)}.`);
  }
  return process.versions.boringssl !== undefined ? "ec" : "ed25519";
}

/**
 * Mint a fresh keypair and its self-signed device certificate, in memory, with node:crypto alone.
 * `ec` is P-256 with ecdsa-with-SHA256, the fallback `generateDeviceCertificate()` uses when the
 * runtime cannot make an ed25519 key. `now` exists for tests; the serial is always random.
 */
export function createSelfSignedDeviceIdentity(
  keyType: DeviceKeyType,
  now: Date = new Date(),
): { keyType: DeviceKeyType; keyPem: string; certPem: string } {
  const { privateKey, publicKey } = keyType === "ed25519"
    ? crypto.generateKeyPairSync("ed25519")
    : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const keyId = crypto.createHash("sha1").update(spkiPublicKeyBits(spkiDer)).digest();

  const signatureAlgorithm = derSequence(keyType === "ed25519" ? DER_OID.ed25519 : DER_OID.ecdsaWithSha256);
  const name = derSequence(
    derTlv(0x31, derSequence(DER_OID.commonName, derTlv(0x0c, Buffer.from(DEVICE_CERT_COMMON_NAME, "utf8")))),
  );
  const serial = crypto.randomBytes(20);
  serial[0] &= 0x7f; // positive, at most 159 bits: the shape of OpenSSL's random serials
  const notBefore = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const notAfter = new Date(notBefore.getTime() + DEVICE_CERT_VALIDITY_DAYS * 86_400_000);

  const tbs = derSequence(
    derTlv(0xa0, derUnsignedInteger(Buffer.from([2]))), // [0] EXPLICIT version: v3
    derUnsignedInteger(serial),
    signatureAlgorithm,
    name, // issuer
    derSequence(derTime(notBefore), derTime(notAfter)),
    name, // subject
    spkiDer,
    derTlv(0xa3, derSequence( // [3] EXPLICIT extensions, in openssl's order
      derSequence(DER_OID.subjectKeyIdentifier, derOctetString(derOctetString(keyId))),
      derSequence(DER_OID.authorityKeyIdentifier, derOctetString(derSequence(derTlv(0x80, keyId)))),
      derSequence(DER_OID.basicConstraints, DER_TRUE, derOctetString(derSequence(DER_TRUE))),
    )),
  );
  const signature = keyType === "ed25519"
    ? crypto.sign(null, tbs, privateKey)
    : crypto.sign("sha256", tbs, privateKey); // DER-encoded ECDSA-Sig-Value, node's default
  const certDer = derSequence(tbs, signatureAlgorithm, derTlv(0x03, Buffer.from([0]), signature));

  // Read it back with the runtime's own X.509 parser before anything touches the disk: an
  // encoding mistake fails here, at creation, instead of in a peer's handshake later.
  const parsed = new crypto.X509Certificate(certDer);
  const parsedSpki = parsed.publicKey.export({ format: "der", type: "spki" }) as Buffer;
  if (!parsedSpki.equals(spkiDer) || !parsed.verify(publicKey)) {
    throw new Error(`the generated ${keyType} device certificate does not verify against its own key`);
  }

  return {
    keyType,
    keyPem: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    certPem: toPem("CERTIFICATE", certDer),
  };
}

/**
 * Generate the device keypair into a private staging directory and claim it atomically.
 *
 * Two terminals starting for the first time at the same moment each mint a keypair; without an
 * exclusive claim the later `rename` wins and the two processes end up disagreeing about their
 * own device principal, which breaks pinning for every peer that already paired with the loser.
 * `link()` is atomic and fails with EEXIST, so exactly one process installs its pair and the
 * others discard theirs and adopt the winner's.
 *
 * Nothing is spawned: the pair is minted in-process by `createSelfSignedDeviceIdentity()` with the
 * key type `preferredDeviceKeyType()` names, and an ed25519 attempt the runtime refuses falls back
 * to P-256, so no openssl binary is needed.
 *
 * Returns the key type of the identity now on disk, and whether this process created it.
 */
export function generateDeviceCertificate(
  keyPath: string,
  certPath: string,
): { keyType: string; created: boolean } {
  const stageDir = fs.mkdtempSync(path.join(path.dirname(keyPath), ".genid-"));
  const stageKey = path.join(stageDir, "key.pem");
  const stageCert = path.join(stageDir, "cert.pem");

  try {
    const preferred = preferredDeviceKeyType();
    let minted: ReturnType<typeof createSelfSignedDeviceIdentity>;
    try {
      minted = createSelfSignedDeviceIdentity(preferred);
    } catch (err: unknown) {
      if (preferred !== "ed25519") throw err;
      minted = createSelfSignedDeviceIdentity("ec");
    }
    const keyType: string = minted.keyType;
    fs.writeFileSync(stageKey, minted.keyPem, { mode: 0o600, flag: "wx" });
    fs.writeFileSync(stageCert, minted.certPem, { mode: 0o600, flag: "wx" });

    try {
      fs.chmodSync(stageKey, 0o600);
      fs.chmodSync(stageCert, 0o600);
    } catch {}

    // The key is the exclusive claim: whoever links it first owns the identity.
    if (!claimIdentityKey(stageKey, keyPath)) {
      // Two rounds. Losing the reclaim means another process took the claim in the same
      // microsecond and is about to publish a certificate, so waiting again is the honest
      // response; only a second failure is a real dead end.
      for (let attempt = 0; attempt < 2; attempt++) {
        const deadline = Date.now() + IDENTITY_CLAIM_WAIT_MS;
        while (Date.now() < deadline) {
          try {
            const certPem = fs.readFileSync(certPath, "utf8");
            if (certPem.includes("BEGIN CERTIFICATE")) {
              return { keyType: identityFromCertificate(certPem).keyType, created: false };
            }
          } catch {}
          sleepSync(20);
        }
        if (fs.existsSync(certPath)) continue;
        // Running out of patience is not evidence that the claimant died; the claim record is.
        if (!identityClaimIsAbandoned(keyPath)) continue;
        try { fs.unlinkSync(keyPath); } catch {}
        if (claimIdentityKey(stageKey, keyPath)) {
          writeIdentityClaim(keyPath);
          fs.renameSync(stageCert, certPath);
          appendAuditLog({
            type: "identity_claim_reclaimed",
            timestamp: Date.now(),
            keyPath,
            reason: "previous claimant is not running and published no certificate",
          });
          return { keyType, created: true };
        }
      }
      const holder = readIdentityClaim(keyPath);
      throw new Error(
        `Another process${holder ? ` (pid ${holder.pid} on ${holder.host || "this host"})` : ""} holds the `
        + `device identity claim at ${keyPath} but has published no certificate. Stop that process, or `
        + `delete ${keyPath} if it is gone, and start again.`,
      );
    }
    // Claim won. Record the owner before publishing the matching certificate; overwriting is safe
    // because only the winner reaches this line.
    writeIdentityClaim(keyPath);
    fs.renameSync(stageCert, certPath);
    return { keyType, created: true };
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

type IdentityPairLoad =
  | { status: "ok"; certPem: string; keyPem: string; info: CertificateIdentity }
  | { status: "absent" }
  | { status: "invalid"; reason: string };

/**
 * Load the on-disk pair and prove the private key belongs to the certificate.
 *
 * Existence is not validity: a broken claim, a half-restored backup or a hand-copied file can
 * leave one process's key beside another's certificate. Nothing downstream notices —
 * `identityFromCertificate` parses the certificate alone — so the first symptom is
 * `error:0B080074:...:key values mismatch` out of `tls.createSecureContext`, verbatim, on every
 * start for ever. Deriving the SPKI from the key and comparing it is the one cheap place to
 * catch that while it is still recoverable.
 */
function readIdentityPair(keyPath: string, certPath: string): IdentityPairLoad {
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) return { status: "absent" };

  let certPem: string;
  let keyPem: string;
  try {
    certPem = fs.readFileSync(certPath, "utf8");
    keyPem = fs.readFileSync(keyPath, "utf8");
  } catch (err: unknown) {
    return { status: "invalid", reason: `identity files are unreadable: ${describeError(err)}` };
  }

  let info: CertificateIdentity;
  try {
    info = identityFromCertificate(certPem);
  } catch (err: unknown) {
    return { status: "invalid", reason: `certificate is unusable: ${describeError(err)}` };
  }

  let keySpkiDer: Buffer;
  try {
    keySpkiDer = crypto.createPublicKey(keyPem).export({ format: "der", type: "spki" }) as Buffer;
  } catch (err: unknown) {
    return { status: "invalid", reason: `private key is unusable: ${describeError(err)}` };
  }

  if (!keySpkiDer.equals(info.spkiDer)) {
    return { status: "invalid", reason: "private key does not match the certificate" };
  }

  return { status: "ok", certPem, keyPem, info };
}

/**
 * Move an unusable pair aside so generation can start clean. A mismatched or unparseable pair
 * cannot serve TLS and cannot have been pinned by any peer, so keeping it only wedges every
 * future start; it is archived rather than deleted because it is evidence of what went wrong.
 */
function archiveBrokenIdentity(identityDir: string, keyPath: string, certPath: string, reason: string): void {
  const archiveDir = path.join(identityDir, `broken-${Date.now()}`);
  try {
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    for (const file of [keyPath, certPath, identityClaimPath(keyPath)]) {
      if (!fs.existsSync(file)) continue;
      fs.renameSync(file, path.join(archiveDir, path.basename(file)));
    }
  } catch (err: unknown) {
    throw new Error(
      `The device identity in ${identityDir} is unusable (${reason}) and could not be archived: `
      + `${describeError(err)}. Move ${identityDir} aside and start again.`,
    );
  }
  appendAuditLog({
    type: "identity_pair_archived",
    timestamp: Date.now(),
    reason,
    archivedTo: archiveDir,
  });
}

interface PrivateDirectoryCheck {
  /** What the directory holds, for operator-facing refusal messages. */
  purpose: string;
  /** One sentence on the consequence of a foreign owner, appended to the refusal. */
  exposure: string;
  foreignOwnerType: AuditEventType;
  tightenedType: AuditEventType;
  /** False on the audit open path, whose own append would recurse into the open. */
  emitAudit?: boolean;
}

/**
 * Ownership/mode rule for every private directory the node trusts. `OMP_DIR` is honoured
 * unconditionally and the runbook tells people to point it at a scratch path, so a directory
 * owned by another local user is reachable by accident — and whoever owns it can pre-plant a
 * keypair this device would serve TLS under, a paired-devices store, or an audit log whose
 * appends are then the attacker's choice of record. Ownership is the check that matters; a
 * mode looser than 0700 is tightened, and refused when it cannot be. Nothing is written into
 * a foreign-owned directory.
 */
function ensurePrivateDirectory(dir: string, check: PrivateDirectoryCheck): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const getuid = process.getuid;
  if (typeof getuid !== "function") return; // No uid model (Windows): nothing to compare against.
  const uid = getuid.call(process);

  let stat = fs.statSync(dir);
  if (stat.uid !== uid) {
    if (check.emitAudit !== false) {
      appendAuditLog({
        type: check.foreignOwnerType,
        timestamp: Date.now(),
        path: dir,
        ownerUid: stat.uid,
        expectedUid: uid,
      });
    }
    throw new Error(
      `Refusing to use ${check.purpose} in ${dir}: it is owned by uid ${stat.uid}, not `
      + `uid ${uid}. ${check.exposure} Point OMP_DIR at a directory you own.`,
    );
  }

  if ((stat.mode & 0o077) !== 0) {
    const previousMode = (stat.mode & 0o777).toString(8);
    try { fs.chmodSync(dir, 0o700); } catch {}
    stat = fs.statSync(dir);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing to use ${check.purpose} in ${dir}: mode 0${(stat.mode & 0o777).toString(8)} `
        + `leaves it reachable by other local users and it could not be tightened to 0700.`,
      );
    }
    if (check.emitAudit !== false) {
      appendAuditLog({
        type: check.tightenedType,
        timestamp: Date.now(),
        path: dir,
        previousMode: `0${previousMode}`,
      });
    }
  }
}

function ensureIdentityDirIsPrivate(identityDir: string): void {
  ensurePrivateDirectory(identityDir, {
    purpose: "the device identity",
    exposure: "Another local user could plant the private key this device would serve TLS under.",
    foreignOwnerType: "identity_dir_foreign_owner",
    tightenedType: "identity_dir_permissions_tightened",
  });
}

/** The state root checked like the identity directory, before anything is written into it. */
export function ensurePrivateStateDirectory(stateDir: string): void {
  ensurePrivateDirectory(stateDir, {
    purpose: "the state directory",
    exposure: "Another local user could plant the device key, paired-device records or the audit "
      + "log this hub would then trust.",
    foreignOwnerType: "private_dir_foreign_owner",
    tightenedType: "private_dir_permissions_tightened",
  });
}

/**
 * Audit-log and journal directories, checked when their append descriptor first opens: a log a
 * foreign user can write is a redirect, not a record (L5). `emitAudit` is off only for the
 * audit log's own open path, where appending an audit line would recurse into the open it is
 * still performing; the refusal still throws, and the caller's status surfaces it.
 */
export function ensurePrivateLogDirectory(logDir: string, purpose: string, emitAudit = true): void {
  ensurePrivateDirectory(logDir, {
    purpose,
    exposure: "Another local user could read every decision this log records, or redirect its writes.",
    foreignOwnerType: "private_dir_foreign_owner",
    tightenedType: "private_dir_permissions_tightened",
    emitAudit,
  });
}

export function getOrCreateDeviceIdentity(customOmpDir?: string): DeviceIdentity {
  const baseDir = customOmpDir || getOmpDir();
  // The root first: a foreign owner could pre-plant the identity files, the paired store or
  // the audit log this device would then trust (L5).
  ensurePrivateStateDirectory(baseDir);
  const identityDir = path.join(baseDir, "identity");
  const certPath = path.join(identityDir, "device-cert.pem");
  const keyPath = path.join(identityDir, "device-key.pem");
  const metaPath = path.join(identityDir, "metadata.json");

  ensureIdentityDirIsPrivate(identityDir);

  let loaded = readIdentityPair(keyPath, certPath);
  if (loaded.status === "invalid") {
    // Self-heal: an unusable pair is archived and replaced rather than surfacing as an OpenSSL
    // error on every start that only hand-deleting the directory can clear.
    archiveBrokenIdentity(identityDir, keyPath, certPath, loaded.reason);
    loaded = { status: "absent" };
  }
  if (loaded.status === "absent") {
    generateDeviceCertificate(keyPath, certPath);
    loaded = readIdentityPair(keyPath, certPath);
    if (loaded.status !== "ok") {
      const reason = loaded.status === "invalid" ? loaded.reason : "the files are missing";
      throw new Error(
        `The device identity in ${identityDir} is still unusable after generating a new pair `
        + `(${reason}). Move ${identityDir} aside and start again.`,
      );
    }
  }

  const { certPem, keyPem, info } = loaded;
  let deviceName = os.hostname() || "omp-node";
  type StoredIdentityMeta = {
    deviceName?: unknown;
    createdAt?: unknown;
    principalId?: unknown;
    fingerprint?: unknown;
  };
  let existingMeta: StoredIdentityMeta | null = null;

  if (fs.existsSync(metaPath)) {
    try {
      const meta: unknown = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (typeof meta === "object" && meta !== null) {
        existingMeta = meta as StoredIdentityMeta;
        const stored = existingMeta.deviceName;
        if (typeof stored === "string" && stored) deviceName = stored;
      }
    } catch {}
  }

  // Write only when there is something to record. This function runs on every node start and on
  // every `/link doctor` and `/link status --verbose`, and rewriting the file each time meant
  // `createdAt` never meant "when this device identity was created" — it meant "when something
  // last asked" — while churning a tmp + chmod + rename through the directory that holds the
  // private key.
  const storedCreatedAt = existingMeta && typeof existingMeta.createdAt === "number"
    ? existingMeta.createdAt
    : null;
  const metaMatches = existingMeta !== null
    && existingMeta.deviceName === deviceName
    && existingMeta.principalId === info.principalId
    && existingMeta.fingerprint === info.fingerprint
    && storedCreatedAt !== null;

  if (!metaMatches) {
    atomicWriteSecureFile(
      metaPath,
      JSON.stringify(
        {
          deviceName,
          // Preserve the original timestamp across a rewrite (a renamed device, a repaired file);
          // only a first write gets a new one.
          createdAt: storedCreatedAt ?? Date.now(),
          principalId: info.principalId,
          fingerprint: info.fingerprint,
        },
        null,
        2,
      ),
    );
  }

  return {
    certPem,
    keyPem,
    certDer: info.certDer,
    spkiDer: info.spkiDer,
    fingerprint: info.fingerprint,
    principalId: info.principalId,
    deviceName,
    keyType: info.keyType,
  };
}

let pairedStoreWasReset = false;

export function wasPairedStoreReset(): boolean {
  return pairedStoreWasReset;
}

export function loadPairedDevices(customOmpDir?: string): Map<string, PairedDevice> {
  const baseDir = customOmpDir || getOmpDir();
  const file = path.join(baseDir, "paired-devices.json");
  const map = new Map<string, PairedDevice>();
  if (!fs.existsSync(file)) return map;

  try {
    const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    let version = 1;
    let rawItems: unknown[] = [];

    if (Array.isArray(data)) {
      rawItems = data;
    } else if (typeof data === "object" && data !== null) {
      const declaredVersion = "version" in data ? data.version : undefined;
      const declaredDevices = "devices" in data ? data.devices : undefined;
      if (typeof declaredVersion === "number" && Array.isArray(declaredDevices)) {
        version = declaredVersion;
        rawItems = declaredDevices;
      } else {
        rawItems = Object.values(data);
      }
    }

    // There is no migration path: older stores were written by a build whose pairing could be
    // spoofed (unbound SAS) and whose permission records are not trustworthy today. Archive the
    // old file for forensics, start empty, and let the user re-pair.
    if (version < PAIRED_DEVICES_SCHEMA_VERSION) {
      const backupFile = path.join(baseDir, `paired-devices.v${version}.bak.json`);
      try {
        fs.renameSync(file, backupFile);
      } catch {}
      pairedStoreWasReset = true;
      appendAuditLog({
        type: "paired_store_reset",
        timestamp: Date.now(),
        fromVersion: version,
        toVersion: PAIRED_DEVICES_SCHEMA_VERSION,
        discardedDevices: rawItems.length,
        backupFile,
      });
      return map;
    }

    for (const item of rawItems) {
      if (typeof item !== "object" || item === null) continue;
      const certPem = "certPem" in item ? item.certPem : undefined;
      const storedFingerprint = "fingerprint" in item ? item.fingerprint : undefined;
      if (!certPem || typeof storedFingerprint !== "string" || !storedFingerprint) continue;
      const canonicalFp = normalizeFingerprint(storedFingerprint);
      const storedPermissions = "permissions" in item ? item.permissions : undefined;
      // Fields beyond the two validated here are carried through unchanged: this store is
      // written by this module, and everything security-relevant is re-derived on use (the
      // permissions below, the certificate at pin time).
      const record = item as PairedDevice;
      map.set(canonicalFp, {
        ...record,
        fingerprint: canonicalFp,
        permissions: {
          ...DEFAULT_PERMISSIONS,
          ...(typeof storedPermissions === "object" && storedPermissions !== null ? storedPermissions : {}),
        },
      });
    }
  } catch {}

  return map;
}

interface PairedStoreLockOwner {
  pid: number;
  token: string;
}

function parsePairedStoreLock(raw: string): PairedStoreLockOwner | null {
  const separator = raw.indexOf(":");
  if (separator <= 0) return null;
  const pid = Number(raw.slice(0, separator));
  const token = raw.slice(separator + 1).trim();
  if (!Number.isSafeInteger(pid) || pid <= 0 || !token) return null;
  return { pid, token };
}

function readPairedStoreLock(lockPath: string): string | null {
  try {
    return fs.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Break a lock only with evidence that its owner is gone: the recorded pid is dead, or the file
 * carries no usable owner at all (an older build, a truncated write) and has aged past the stale
 * window. Age alone is not evidence — a slow holder is still a holder.
 */
function breakStalePairedStoreLock(lockPath: string): void {
  const raw = readPairedStoreLock(lockPath);
  if (raw === null) return;
  let ageMs: number;
  try {
    ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return;
  }

  const owner = parsePairedStoreLock(raw);
  if (owner ? isProcessAlive(owner.pid) : ageMs <= PAIRED_STORE_LOCK_STALE_MS) return;
  // Re-read before unlinking: if the contents moved, another writer already broke and retook it.
  if (readPairedStoreLock(lockPath) !== raw) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    return;
  }
  appendAuditLog({
    type: "paired_store_lock_broken",
    timestamp: Date.now(),
    lockPath,
    ownerPid: owner ? owner.pid : null,
    ageMs,
  });
}

/**
 * Serialise a read-modify-write of the paired-device store across processes.
 *
 * `atomicWriteSecureFile` makes each write atomic but does nothing about two terminals reading
 * the same snapshot and writing back different supersets: the later write silently drops the
 * other's device. Sibling terminals share one store, so this is reachable whenever two of them
 * pair at the same moment.
 *
 * The lock file carries its owner (`${pid}:${token}`) because a local `held` flag does not
 * survive being stolen: a holder whose lock was broken would unlink the *thief's* lock on the
 * way out and admit a third writer. So the file is only broken with proof its owner is gone, and
 * only removed by the process whose token is still in it. A caller that cannot take the lock
 * before the deadline still performs its update — losing the lock must never lose a device — and
 * audits that the write was not serialised so `doctor` can show it.
 *
 * Exported because invariant 24 applies to every paired-store mutator, including ones written
 * later, and because the regression suite drives the steal-and-release rules through it.
 */
export function withPairedStoreLock<T>(baseDir: string, mutate: () => T): T {
  if (!fs.existsSync(baseDir)) {
    try { fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 }); } catch {}
  }
  const lockPath = path.join(baseDir, "paired-devices.lock");
  const token = `${process.pid}:${crypto.randomBytes(12).toString("hex")}`;
  const deadline = Date.now() + PAIRED_STORE_LOCK_WAIT_MS;
  let held = false;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      held = true;
      break;
    } catch {
      breakStalePairedStoreLock(lockPath);
      sleepSync(10);
    }
  }

  if (!held) {
    const owner = parsePairedStoreLock(readPairedStoreLock(lockPath) || "");
    appendAuditLog({
      type: "paired_store_lock_timeout",
      timestamp: Date.now(),
      lockPath,
      waitedMs: PAIRED_STORE_LOCK_WAIT_MS,
      holderPid: owner ? owner.pid : null,
    });
  }

  try {
    return mutate();
  } finally {
    // Only remove a lock that is still ours. If it was broken and retaken, the file belongs to
    // another writer now and unlinking it would let a third in behind their back.
    if (held && readPairedStoreLock(lockPath) === token) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

export function savePairedDevice(device: PairedDevice, customOmpDir?: string): void {
  const baseDir = customOmpDir || getOmpDir();
  const file = path.join(baseDir, "paired-devices.json");
  withPairedStoreLock(baseDir, () => {
    // Re-read INSIDE the lock: a snapshot taken before it was held may already be stale.
    const devices = loadPairedDevices(customOmpDir);
    const canonicalFp = normalizeFingerprint(device.fingerprint);
    devices.set(canonicalFp, { ...device, fingerprint: canonicalFp });
    atomicWriteSecureFile(
      file,
      JSON.stringify({ version: PAIRED_DEVICES_SCHEMA_VERSION, devices: Array.from(devices.values()) }, null, 2) + "\n",
    );
  });
}

/**
 * How an operator's argument resolves to exactly one paired device.
 *
 * `/link revoke <name>` used to take the first record whose fingerprint started with the input —
 * no length floor, no ambiguity check — so a one-character argument unpaired an arbitrary device
 * and reported success. The contract is now, in order, first tier that matches anything wins:
 *
 *   1. an exact `principalId`;
 *   2. a full 64-hex-digit fingerprint in any separator style;
 *   3. an exact `deviceName`;
 *   4. a fingerprint prefix of at least `DEVICE_PREFIX_MIN_HEX` hex digits.
 *
 * A tier matching more than one record is `ambiguous` and resolves to nothing: two devices
 * sharing a name, or a prefix shared by two fingerprints, is for the operator to disambiguate,
 * never for this code to guess.
 */
export type DeviceLookupReason = "matched" | "not-found" | "ambiguous" | "prefix-too-short";

export interface DeviceLookup {
  /** Set only when exactly one record matched. */
  device?: PairedDevice;
  /** Every record the input matched; more than one means the lookup refused. */
  matches: PairedDevice[];
  reason: DeviceLookupReason;
}

export interface PairedDeviceRemoval extends DeviceLookup {
  removed: boolean;
}

function decideLookup(matches: PairedDevice[]): DeviceLookup {
  if (matches.length === 0) return { matches, reason: "not-found" };
  if (matches.length > 1) return { matches, reason: "ambiguous" };
  return { device: matches[0], matches, reason: "matched" };
}

function resolveFromStore(input: string, devices: Map<string, PairedDevice>): DeviceLookup {
  const query = input.trim();
  if (!query) return { matches: [], reason: "not-found" };
  const all = Array.from(devices.values());

  const byPrincipal = all.filter((dev) => dev.principalId === query);
  if (byPrincipal.length > 0) return decideLookup(byPrincipal);

  let canonical: string | null = null;
  try {
    canonical = normalizeFingerprint(query);
  } catch {}
  if (canonical) return decideLookup(all.filter((dev) => dev.fingerprint === canonical));

  const byName = all.filter((dev) => dev.deviceName === query);
  if (byName.length > 0) return decideLookup(byName);

  // Only an all-hex argument (colons, spaces and dashes allowed as separators) is read as a
  // fingerprint prefix; a device name that happens to contain hex letters is not one.
  if (!/^[0-9a-fA-F][0-9a-fA-F:\s-]*$/.test(query)) return { matches: [], reason: "not-found" };
  const hex = query.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (hex.length < DEVICE_PREFIX_MIN_HEX) return { matches: [], reason: "prefix-too-short" };
  return decideLookup(all.filter((dev) => dev.fingerprint.replace(/:/g, "").startsWith(hex)));
}

export function resolvePairedDevice(fingerprintOrPrincipal: string, customOmpDir?: string): DeviceLookup {
  return resolveFromStore(fingerprintOrPrincipal, loadPairedDevices(customOmpDir));
}

/**
 * Remove one paired device. Refuses — removing nothing — when the argument matches more than one
 * record or is too short to identify one; `reason` says which, and the refusal is audited.
 */
export function removePairedDeviceResult(
  fingerprintOrPrincipal: string,
  customOmpDir?: string,
): PairedDeviceRemoval {
  const baseDir = customOmpDir || getOmpDir();
  const file = path.join(baseDir, "paired-devices.json");
  return withPairedStoreLock(baseDir, () => {
    const devices = loadPairedDevices(customOmpDir);
    const found = resolveFromStore(fingerprintOrPrincipal, devices);

    if (!found.device) {
      if (found.reason !== "not-found") {
        appendAuditLog({
          type: "device_removal_refused",
          timestamp: Date.now(),
          reason: found.reason,
          query: fingerprintOrPrincipal,
          matched: found.matches.map((dev) => dev.principalId),
        });
      }
      return { ...found, removed: false };
    }

    devices.delete(found.device.fingerprint);
    atomicWriteSecureFile(
      file,
      JSON.stringify({ version: PAIRED_DEVICES_SCHEMA_VERSION, devices: Array.from(devices.values()) }, null, 2) + "\n",
    );
    return { ...found, removed: true };
  });
}

/**
 * Boolean form, for the call sites that only branch on success. A caller that needs to tell "no
 * such device" from "that argument could mean two devices" must use `removePairedDeviceResult`.
 */
export function removePairedDevice(fingerprintOrPrincipal: string, customOmpDir?: string): boolean {
  return removePairedDeviceResult(fingerprintOrPrincipal, customOmpDir).removed;
}

export function getPairedDevice(fingerprintOrPrincipal: string, customOmpDir?: string): PairedDevice | undefined {
  return resolveFromStore(fingerprintOrPrincipal, loadPairedDevices(customOmpDir)).device;
}

export function encodeSasWords(hash: Buffer): string {
  const w1 = SAS_WORD_LIST[hash[0]];
  const w2 = SAS_WORD_LIST[hash[1]];
  const w3 = SAS_WORD_LIST[hash[2]];
  const w4 = SAS_WORD_LIST[hash[3]];
  return `${w1}-${w2}-${w3}-${w4}`;
}

export interface TlsExporterSocket {
  exportKeyingMaterial?: (length: number, label: string, context: Buffer) => Buffer;
}

// The SAS must be bound to the TLS channel, so there is deliberately no fallback: any key an
// offline path could derive would come only from public handshake values (SPKIs and nonces),
// which a MITM terminating two TLS sessions also knows — it could then make both displayed codes
// agree. A runtime without RFC 5705 keying-material export cannot pair; it must fail closed.
export function deriveLocalSas(
  socket: TlsExporterSocket | null | undefined,
  hubSpki: Buffer,
  clientSpki: Buffer,
  hubNonce: Buffer,
  clientNonce: Buffer,
): string {
  if (!socket || typeof socket.exportKeyingMaterial !== "function") {
    throw new Error("PAIRING_UNSUPPORTED_RUNTIME");
  }

  const context = crypto
    .createHash("sha256")
    .update("omp-link/pairing/v5\0")
    .update(hubSpki)
    .update(clientSpki)
    .update(hubNonce)
    .update(clientNonce)
    .digest();

  const key = socket.exportKeyingMaterial(
    32,
    "EXPORTER-omp-link-pairing-v5",
    context,
  );

  const value = crypto
    .createHmac("sha256", key)
    .update(context)
    .digest();

  return encodeSasWords(value);
}

const activeInvites = new Map<string, PairingInvite>();

/**
 * The capabilities an invite may hand out on top of `message`. An invite admits a device with no
 * confirmation on the host's side, so the ceiling is deliberate: read access to what the host
 * shares, and the file inbox. `execRequest` and `compact` are never grantable this way; they stay
 * decisions an owner takes about a device that is already known.
 */
export const INVITE_GRANTABLE: readonly (keyof DevicePermissions)[] = [
  "observe",
  "inspectMetadata",
  "readContent",
  "readDiff",
  "fileInbox",
];

/** Keep only grantable, true-valued capabilities. Anything else in the input is dropped. */
export function sanitizeInviteGrant(grant: unknown): Partial<DevicePermissions> {
  const out: Partial<DevicePermissions> = {};
  if (typeof grant !== "object" || grant === null) return out;
  for (const key of INVITE_GRANTABLE) {
    if ((grant as Record<string, unknown>)[key] === true) out[key] = true;
  }
  return out;
}

/**
 * What a device that joins by invite may do before anyone raises it, from the `inviteDefaultGrants`
 * option (default `message` only). Only the safe, invite-grantable set plus `observe` is honored.
 */
export function inviteDefaultPermissions(): Partial<DevicePermissions> {
  const out: Partial<DevicePermissions> = {};
  let listed: string[] = [];
  try {
    listed = getOption<string[]>("inviteDefaultGrants");
  } catch {}
  for (const key of INVITE_GRANTABLE) if (listed.includes(key)) out[key] = true;
  return out;
}

export function createInvite(
  hubIdentity: DeviceIdentity,
  options: { expiresInMs?: number; endpoint?: string; sessionId?: string; grant?: Partial<DevicePermissions> } = {},
): PairingInvite {
  const expiresInMs = options.expiresInMs || 300_000;
  const secret = crypto.randomBytes(32).toString("hex");
  const inviteCode = `omp-${crypto.randomBytes(4).toString("hex")}-${secret.slice(0, 8)}`;
  const invite: PairingInvite = {
    inviteCode,
    secret,
    hubEndpoint: options.endpoint,
    hubFingerprint: hubIdentity.fingerprint,
    hubPrincipalId: hubIdentity.principalId,
    expiresAt: Date.now() + expiresInMs,
    protocolVersion: 5,
    sessionId: options.sessionId,
    used: false,
    grant: sanitizeInviteGrant(options.grant),
  };
  activeInvites.set(secret, invite);
  return invite;
}

export function verifyAndConsumeInvite(secret: string): { valid: boolean; reason?: string; invite?: PairingInvite } {
  const invite = activeInvites.get(secret);
  if (!invite) {
    return { valid: false, reason: "Invitation not found" };
  }
  if (invite.used) {
    return { valid: false, reason: "Invitation already consumed" };
  }
  if (Date.now() > invite.expiresAt) {
    activeInvites.delete(secret);
    return { valid: false, reason: "Invitation expired" };
  }
  invite.used = true;
  activeInvites.delete(secret);
  return { valid: true, invite };
}

export function getActiveInvite(secret: string): PairingInvite | undefined {
  const inv = activeInvites.get(secret);
  if (inv && Date.now() > inv.expiresAt) {
    activeInvites.delete(secret);
    return undefined;
  }
  return inv;
}

export function clearActiveInvites(): void {
  activeInvites.clear();
}
