import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { WebSocket } from "ws";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, DEFAULT_PERMISSIONS, loadPairedDevices, getOrCreateDeviceIdentity } from "../../src/identity.js";
import { parseWireMessage, sanitizeDisplayName, PROTOCOL_VERSION } from "../../src/protocol-schema.js";
import { readAuditLogs, setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// F7: `sanitizeDisplayName` stripped C0/C1 and ANSI CSI but not Unicode *format* characters
// (\p{Cf}): U+202A-U+202E bidi embedding/override, U+2066-U+2069 isolates, U+200B..U+200F
// zero-width/LRM/RLM, U+2060-U+2064, U+FEFF. `uniqueDisplayName` normalised them away for its
// collision test only, so the string that got stored, broadcast in the roster and printed to the
// operator was not the string that was compared: "hub" + U+202E renders as "buh", and
// "alice" + U+202E + "gnp" renders as "png‮ecila". The name is a routing key and the label a
// human reads while comparing a SAS code, so the normalisation belongs at the boundary.

const RLO = "\u202E";
const LRE = "\u202A";
const RLE = "\u202B";
const LRO = "\u202D";
const PDF = "\u202C";
const ISOLATES = "\u2066\u2067\u2068\u2069";
const ZERO_WIDTH = "\u200B\u200C\u200D\u200E\u200F\u2060\u2061\u2062\u2063\u2064\uFEFF";

const FORMAT_CHARS = [RLO, LRE, RLE, LRO, PDF, ...ISOLATES, ...ZERO_WIDTH];

const Cf = /[\p{Cf}]/u;

function assertNoFormatChars(value, label) {
  assert.ok(!Cf.test(value), `${label} still contains a Unicode format character: ${JSON.stringify(value)}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 4_000, stepMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe("REGRESSION R56: a display name renders as exactly what the collision test compared (F7)", () => {
  after(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  test("bidi overrides, isolates and zero-width characters are stripped", () => {
    assert.strictEqual(sanitizeDisplayName(`hub${RLO}`), "hub");
    assert.strictEqual(sanitizeDisplayName(`alice${RLO}gnp`), "alicegnp");
    assert.strictEqual(sanitizeDisplayName(`o${LRE}k${PDF}`), "ok");
    for (const ch of FORMAT_CHARS) {
      assert.strictEqual(sanitizeDisplayName(`peer${ch}name`), "peername", `U+${ch.codePointAt(0).toString(16).toUpperCase()} survived`);
    }
  });

  test("compatibility lookalikes are normalised, not passed through", () => {
    // Fullwidth "hub" and a compatibility ligature must not read as a different terminal.
    assert.strictEqual(sanitizeDisplayName("ｈｕｂ"), "hub");
    assert.strictEqual(sanitizeDisplayName("h\u0075\uFF42"), "hub");
  });

  test("a name made only of format characters sanitises to null (no invisible Device \"\")", () => {
    assert.strictEqual(sanitizeDisplayName(ZERO_WIDTH), null);
    assert.strictEqual(sanitizeDisplayName(`${RLO}${LRE}${ISOLATES}`), null);
    assert.strictEqual(sanitizeDisplayName("\u202E   \u200B"), null);
  });

  test("ordinary names, including non-ASCII ones, survive untouched", () => {
    assert.strictEqual(sanitizeDisplayName("alice-workstation"), "alice-workstation");
    assert.strictEqual(sanitizeDisplayName("Rémi-laptop"), "Rémi-laptop");
    assert.strictEqual(sanitizeDisplayName("日本語ターミナル"), "日本語ターミナル");
  });

  test("parseWireMessage refuses a client_hello whose name is only format characters", () => {
    const res = parseWireMessage(JSON.stringify({
      type: "client_hello",
      version: PROTOCOL_VERSION,
      clientNonce: crypto.randomBytes(16).toString("hex"),
      displayName: `${RLO}${ZERO_WIDTH}`,
      agentInstanceId: crypto.randomUUID(),
    }));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.closeCode, 4400);
    assert.match(res.error, /displayName is empty after sanitising/);
  });

  test("parseWireMessage rewrites a hostile name to its rendered form", () => {
    const res = parseWireMessage(JSON.stringify({
      type: "client_hello",
      version: PROTOCOL_VERSION,
      clientNonce: crypto.randomBytes(16).toString("hex"),
      displayName: `hub\u202E`,
      agentInstanceId: crypto.randomUUID(),
    }));
    assert.ok(res.ok, `a name with a renderable remainder must be accepted: ${res.error}`);
    assert.strictEqual(res.message.displayName, "hub");
  });

  test("a node's own name is stripped the same way the hub will strip it", () => {
    const dir = mkTmp("f7-local-");
    const clean = new LinkNode({ port: 0, customOmpDir: dir, terminalName: `desk\u202Etop` });
    assert.strictEqual(clean.terminalName, "desktop", "the local routing key must be the rendered name");
    assertNoFormatChars(clean.terminalName, "LinkNode.terminalName");
    // A name with nothing renderable is left alone rather than silently replaced: the hub's
    // wire-boundary refusal of a nameless device must still fire.
    const blank = new LinkNode({ port: 0, customOmpDir: dir, terminalName: `${RLO}   ` });
    assert.strictEqual(blank.terminalName, `${RLO}   `, "the node must not invent a name");
  });
});

describe("REGRESSION R56b: a hostile peer cannot put format characters in the roster or the pairing prompt (F7)", () => {
  let hubDir, auditFile, hub, requests;

  before(async () => {
    hubDir = mkTmp("f7-hub-");
    auditFile = path.join(hubDir, "audit.log");
    setCustomAuditLogPath(auditFile);
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "f7-hub" });
    await hub.startHub();
    requests = [];
    hub.onPairingRequested = (req) => requests.push(req);
  });

  after(async () => {
    for (const ws of openSockets) { try { ws.terminate(); } catch {} }
    openSockets.length = 0;
    try { await hub.stop(); } catch {}
    closeAuditLog();
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
  });

  const openSockets = [];

  /**
   * A raw client that speaks the wire but not the sanitiser: real device certificate, hostile
   * display name. The socket is left open so the roster can be read while the peer is live.
   */
  async function connectRaw(displayName) {
    const identity = getOrCreateDeviceIdentity(mkTmp("f7-raw-"));
    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${hub.port}`, {
        cert: identity.certPem,
        key: identity.keyPem,
        rejectUnauthorized: false,
        handshakeTimeout: 5_000,
      });
      openSockets.push(ws);
      const timer = setTimeout(() => reject(new Error("no server_hello within 6s")), 6_000);
      ws.on("error", (e) => { clearTimeout(timer); reject(e); });
      ws.on("open", () => {
        ws.send(JSON.stringify({
          type: "client_hello",
          version: PROTOCOL_VERSION,
          clientNonce: crypto.randomBytes(16).toString("hex"),
          displayName,
          agentInstanceId: crypto.randomUUID(),
        }));
      });
      ws.on("message", (raw) => {
        clearTimeout(timer);
        resolve({ ws, msg: JSON.parse(String(raw)) });
      });
    });
  }

  test("the pairing prompt the operator answers is format-character free", async () => {
    const { msg } = await connectRaw(`host\u202E`);
    assert.strictEqual(msg.type, "server_hello");
    assert.ok(await pollUntil(() => requests.length >= 1), "the hub raised no pairing request");
    const req = requests[requests.length - 1];
    assert.strictEqual(req.displayName, "host", "the prompt shows the rendered name, not the override");
    assertNoFormatChars(req.displayName, "onPairingRequested.displayName");
  });

  test("the stored device name and the live roster carry no format characters", async () => {
    const before = requests.length;
    await connectRaw(`ali\u200Bce\u2066work\u2069`);
    assert.ok(await pollUntil(() => requests.length > before));
    const req = requests[requests.length - 1];
    assert.strictEqual(req.displayName, "alicework");

    hub.approvePairing(req.id, DEFAULT_PERMISSIONS, req.sasCode);
    assert.ok(await pollUntil(() => hub.getConnectedTerminalsList().some((p) => p.name === "alicework")));
    // `loadPairedDevices` returns a Map: iterate its values, not its [key, value] tuples, or
    // `rec.deviceName` is undefined and the check passes against nothing.
    const stored = [...loadPairedDevices(hubDir).values()];
    assert.ok(
      stored.some((rec) => rec.deviceName === "alicework"),
      `the approved device must be persisted under its rendered name: ${JSON.stringify(stored.map((r) => r.deviceName))}`,
    );
    for (const rec of stored) assertNoFormatChars(rec.deviceName, "paired deviceName");
    for (const peer of hub.getConnectedTerminalsList()) assertNoFormatChars(peer.name, "roster entry");
  });

  test("a format-character name cannot smuggle a duplicate: it collides and is suffixed", async () => {
    const before = requests.length;
    // The same rendered name as the live peer above, reached only through an invisible override.
    await connectRaw(`alicework\u202E`);
    assert.ok(await pollUntil(() => requests.length > before));
    const req = requests[requests.length - 1];
    // The override is gone and the name is already taken by a live peer, so the prompt the
    // operator answers carries the suffixed, honest name rather than a lookalike.
    assert.ok(req.displayName.startsWith("alicework@"), `expected a suffixed prompt name, got ${JSON.stringify(req.displayName)}`);
    hub.approvePairing(req.id, DEFAULT_PERMISSIONS, req.sasCode);
    assert.ok(
      await pollUntil(() => hub.getConnectedTerminalsList().some((p) => p.name.startsWith("alicework@"))),
      `expected a suffixed second peer, got ${JSON.stringify(hub.getConnectedTerminalsList().map((p) => p.name))}`,
    );
    assert.ok(
      readAuditLogs(200).some((r) => r.type === "display_name_collision"),
      "a colliding name must be audited",
    );
    const names = hub.getConnectedTerminalsList().map((p) => p.name);
    assert.strictEqual(new Set(names).size, names.length, `two live connections share a name: ${JSON.stringify(names)}`);
    for (const n of names) assertNoFormatChars(n, "roster entry after collision");
  });
});
