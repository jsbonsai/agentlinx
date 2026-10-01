import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import extension from "../../index.js";
import { LinkNode } from "../../src/link-node.js";
import { CONFIG_SCHEMA_VERSION } from "../../src/config.js";
import { DEFAULT_PORT } from "../../src/discovery.js";
import { DEFAULT_PERMISSIONS, getOrCreateDeviceIdentity, savePairedDevice } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// Review round 4, correctness/blocked-sticky. Since a3f15d6 a remembered room whose host key
// changed (`/link on`, the `--link` startup path) puts the terminal in the Blocked state, and
// only a successful join cleared it. `/link off`, which the Blocked card itself offers as "stand
// down", printed "Left the room" and left the terminal Blocked; `/link create` hosted a room and
// every link tool still refused with "Link is blocked: <the old endpoint> no longer matches".
// The mismatch belongs to that room: standing down or choosing another room ends it.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 25) {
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

const started = [];
async function startHub(options) {
  const hub = new LinkNode({ bindHost: "127.0.0.1", ...options });
  started.push(hub);
  await hub.startHub();
  return hub;
}

function record(identity, deviceName) {
  return {
    principalId: identity.principalId,
    fingerprint: identity.fingerprint,
    certPem: identity.certPem,
    deviceName,
    permissions: DEFAULT_PERMISSIONS,
    pairedAt: Date.now(),
  };
}

after(async () => {
  for (const node of started) { try { await node.stop(); } catch {} }
  closeAuditLog();
  setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("REGRESSION r4 B1: Blocked ends when the user stands down or picks another room", () => {
  test("/link off, /link join <address> and /link create each clear a pin-mismatch block", async () => {
    const root = mkTmp("r4-blocked-");
    const extDir = path.join(root, "ext");
    fs.mkdirSync(extDir);
    const previousOmpDir = process.env.OMP_DIR;
    process.env.OMP_DIR = extDir;
    setCustomAuditLogPath(path.join(root, "audit.log"));

    // `/link create` hosts on the default port, which concurrency.test.mjs's succession stampede
    // owns while it runs; any free port proves the same thing here.
    const originalStartHub = LinkNode.prototype.startHub;
    LinkNode.prototype.startHub = function (...args) {
      if (this.port === DEFAULT_PORT) this.port = 0;
      return originalStartHub.apply(this, args);
    };

    try {
      // Paired both ways and the room remembered, as a successful join leaves them.
      const extIdentity = getOrCreateDeviceIdentity(extDir);
      const hubADir = mkTmp("r4-blocked-hub-a-");
      savePairedDevice(record(extIdentity, "r4-ext"), hubADir);
      const hubA = await startHub({ port: 0, customOmpDir: hubADir, terminalName: "r4-hub" });
      const port = hubA.port;
      const endpoint = `127.0.0.1:${port}`;
      savePairedDevice(record(hubA.identity, "r4-hub"), extDir);
      const room = {
        roomId: hubA.roomId,
        label: "r4-room",
        hubPrincipalId: hubA.identity.principalId,
        hubFingerprint: hubA.identity.fingerprint,
        endpoint,
        lastJoinedAt: Date.now(),
      };
      fs.writeFileSync(
        path.join(extDir, "link.json"),
        `${JSON.stringify({ configVersion: CONFIG_SCHEMA_VERSION, terminalName: "r4-ext", currentRoomId: room.roomId, rooms: [room] }, null, 2)}\n`,
      );

      const notices = [];
      const commands = new Map();
      const tools = new Map();
      extension({
        registerFlag() {},
        getFlag() { return undefined; },
        registerTool(spec) { tools.set(spec.name, spec); },
        registerCommand(name, spec) { commands.set(name, spec); },
        registerMessageRenderer() {},
        sendMessage() {},
        on() {},
      });
      const ctx = {
        ui: { notify: (text, level) => notices.push({ text, level }), setStatus() {}, confirm: async () => false, select: async () => null },
      };
      const run = async (args) => {
        const from = notices.length;
        await commands.get("link").handler(args, ctx);
        return notices.slice(from).map((n) => n.text);
      };
      const status = async () => (await tools.get("link_status").execute("r4", {})).details;
      const sendText = async () => {
        const res = await tools.get("link_send").execute("r4", { to: "nobody", message: "hi" });
        return String(res.content?.[0]?.text ?? JSON.stringify(res));
      };

      try {
        await run("on");
        assert.ok(await pollUntil(async () => (await status()).state === "connected"), "test setup: /link on never connected");
        await run("off");
        await hubA.stop();
        // Same address, a different key: the remembered room now blocks.
        await startHub({ port, customOmpDir: mkTmp("r4-blocked-hub-b-"), terminalName: "r4-hub" });
        const block = async (why) => {
          const out = await run("on");
          assert.strictEqual((await status()).state, "blocked", `${why}: test setup: /link on must block: ${JSON.stringify(out)}`);
          assert.match(await sendText(), /Link is blocked/, `${why}: test setup: tools refuse while blocked`);
        };

        // 1. Stand down.
        await block("off");
        const off = await run("off");
        assert.match(off.join("\n"), /Left the room/);
        let details = await status();
        assert.strictEqual(details.state, "off", `/link off must end the block, got ${details.state}`);
        assert.doesNotMatch(await sendText(), /blocked/i, "after /link off a tool says the link is off, not blocked");
        assert.doesNotMatch((await run("status")).join("\n"), /Blocked/);

        // 2. Join another room by address.
        await block("join");
        const hubC = await startHub({ port: 0, customOmpDir: mkTmp("r4-blocked-hub-c-"), terminalName: "r4-hub-c" });
        const joinOut = await run(`join 127.0.0.1:${hubC.port}`);
        details = await status();
        assert.notStrictEqual(details.state, "blocked", `/link join <address> must end the old room's block: ${JSON.stringify(joinOut)}`);
        assert.doesNotMatch(await sendText(), /Link is blocked/);
        await run("off");

        // 3. Host a room.
        await block("create");
        const created = await run("create r4-own-room");
        assert.match(created.join("\n"), /Hosting room "r4-own-room"/, JSON.stringify(created));
        details = await status();
        assert.strictEqual(details.state, "hosting", `/link create must end the block, got ${details.state}`);
        assert.strictEqual(details.usable, true);
        assert.doesNotMatch(await sendText(), /Link is blocked/);
      } finally {
        try { await run("off"); } catch {}
      }
    } finally {
      LinkNode.prototype.startHub = originalStartHub;
      if (previousOmpDir === undefined) delete process.env.OMP_DIR;
      else process.env.OMP_DIR = previousOmpDir;
    }
  });
});
