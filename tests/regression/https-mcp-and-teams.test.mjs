import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS, savePairedDevice } from "../../src/identity.js";
import { saveConfig } from "../../src/config.js";
import { setCustomAuditLogPath } from "../../src/audit.js";
import { startHttpMcpServer } from "../../src/multi/http.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "omp-link.mjs");
const MCP_CHILD = path.join(REPO_ROOT, "bin", "omp-link-mcp.mjs");

function httpsRequest(url, { method = "POST", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method, headers, rejectUnauthorized: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function pollUntil(fn, timeoutMs = 15_000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

describe("AgentLinx HTTPS Streamable MCP + Multi-Team Isolation + Rooms CLI", () => {
  let root;
  let teamAHub;
  let teamBHub;
  let teamAAgentDir;
  let teamBAgentDir;
  let httpMcp;
  let sessionId;
  const receivedOnA = [];
  const receivedOnB = [];

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-https-teams-"));
    setCustomAuditLogPath(path.join(root, "audit.log"));

    const hubADir = path.join(root, "team-a-hub");
    const hubBDir = path.join(root, "team-b-hub");
    teamAAgentDir = path.join(root, "team-a-agent");
    teamBAgentDir = path.join(root, "team-b-agent");
    for (const d of [hubADir, hubBDir, teamAAgentDir, teamBAgentDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    // Spin up two isolated team hubs on separate ephemeral ports & state dirs.
    teamAHub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubADir, terminalName: "lead-alpha" });
    teamBHub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubBDir, terminalName: "lead-beta" });
    teamAHub.onMessage = (msg) => receivedOnA.push(msg);
    teamBHub.onMessage = (msg) => receivedOnB.push(msg);
    await teamAHub.startHub();
    await teamBHub.startHub();

    // Provision separate agent identities for each team dir and pair each ONLY with its own team hub.
    const agentANode = new LinkNode({ port: 0, customOmpDir: teamAAgentDir, terminalName: "worker-shared" });
    const agentBNode = new LinkNode({ port: 0, customOmpDir: teamBAgentDir, terminalName: "worker-shared" });

    for (const [hub, agent, agentDir, label] of [
      [teamAHub, agentANode, teamAAgentDir, "team-alpha"],
      [teamBHub, agentBNode, teamBAgentDir, "team-beta"],
    ]) {
      savePairedDevice(
        {
          deviceName: "worker-shared",
          principalId: agent.identity.principalId,
          fingerprint: agent.identity.fingerprint,
          certPem: agent.identity.certPem,
          pairedAt: Date.now(),
          permissions: FULL_PERMISSIONS,
        },
        hub === teamAHub ? hubADir : hubBDir,
      );
      savePairedDevice(
        {
          deviceName: hub.terminalName,
          principalId: hub.identity.principalId,
          fingerprint: hub.identity.fingerprint,
          certPem: hub.identity.certPem,
          pairedAt: Date.now(),
          permissions: FULL_PERMISSIONS,
        },
        agentDir,
      );
      saveConfig(
        {
          currentRoomId: hub.roomId,
          rooms: [
            {
              roomId: hub.roomId,
              label,
              hubPrincipalId: hub.identity.principalId,
              hubFingerprint: hub.identity.fingerprint,
              endpoint: `127.0.0.1:${hub.port}`,
              lastJoinedAt: Date.now(),
            },
          ],
        },
        agentDir,
      );
    }

    httpMcp = await startHttpMcpServer({
      rooms: [
        { name: "alpha", dir: teamAAgentDir, terminalName: "worker-shared" },
        { name: "beta", dir: teamBAgentDir, terminalName: "worker-shared" },
      ],
      childScript: MCP_CHILD,
      logDir: path.join(root, "logs"),
      host: "127.0.0.1",
      port: 0,
      tls: true,
    });
  });

  after(async () => {
    await httpMcp?.stop();
    await teamAHub?.stop();
    await teamBHub?.stop();
    setCustomAuditLogPath(null);
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  test("refuses plain HTTP on non-loopback host (fail-closed)", async () => {
    await assert.rejects(
      () =>
        startHttpMcpServer({
          rooms: [{ name: "alpha", dir: teamAAgentDir, terminalName: "worker-shared" }],
          childScript: MCP_CHILD,
          logDir: path.join(root, "logs"),
          host: "0.0.0.0",
          port: 0,
          tls: false,
        }),
      /Refusing plain HTTP on non-loopback host/,
    );
  });

  test("enforces Bearer auth and Origin validation on /mcp, exposes minimal /health", async () => {
    const health = await httpsRequest(`https://127.0.0.1:${httpMcp.port}/health`, { method: "GET" });
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.json?.ok, true);
    assert.strictEqual(health.json?.service, "agentlinx-mcp");

    const noAuth = await httpsRequest(httpMcp.url, {
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    assert.strictEqual(noAuth.status, 401);

    const badAuth = await httpsRequest(httpMcp.url, {
      headers: { Authorization: "Bearer wrong-token" },
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    assert.strictEqual(badAuth.status, 401);

    const badOrigin = await httpsRequest(httpMcp.url, {
      headers: { Authorization: `Bearer ${httpMcp.token}`, Origin: "https://evil.example" },
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    assert.strictEqual(badOrigin.status, 403);
  });

  test("initializes MCP session over HTTPS TLS 1.3 and routes isolated messages to both teams", async () => {
    const authHeaders = {
      Authorization: `Bearer ${httpMcp.token}`,
      "Content-Type": "application/json",
    };

    const init = await httpsRequest(httpMcp.url, {
      headers: authHeaders,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      },
    });
    assert.strictEqual(init.status, 200);
    assert.strictEqual(init.json?.result?.serverInfo?.name, "agentlinx-mcp");
    sessionId = init.headers["mcp-session-id"];
    assert.ok(sessionId, "initialize must issue an Mcp-Session-Id header");

    const sessionHeaders = { ...authHeaders, "Mcp-Session-Id": sessionId };

    // Wait until both isolated rooms are attached.
    const ready = await pollUntil(async () => {
      const res = await httpsRequest(httpMcp.url, {
        headers: sessionHeaders,
        body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "link_rooms", arguments: {} } },
      });
      const rooms = res.json?.result?.structuredContent?.rooms || [];
      return rooms.length === 2 && rooms.every((r) => r.phase === "attached");
    });
    assert.ok(ready, "both isolated team rooms should attach");

    // Verify link_rooms no longer duplicates "attached as <name>" in detail.
    const roomsRes = await httpsRequest(httpMcp.url, {
      headers: sessionHeaders,
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "link_rooms", arguments: {} } },
    });
    const roomsText = roomsRes.json?.result?.content?.[0]?.text || "";
    assert.ok(!roomsText.includes("— attached as"), `link_rooms should not duplicate detail: ${roomsText}`);

    // Send to team alpha -> must reach ONLY teamAHub, never teamBHub, and strip child's "0 messages waiting".
    const sendA = await httpsRequest(httpMcp.url, {
      headers: sessionHeaders,
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "link_send", arguments: { room: "alpha", to: "lead-alpha", message: "alpha-secret-task" } },
      },
    });
    assert.ok(await pollUntil(() => receivedOnA.some((m) => String(m.text || "").includes("alpha-secret-task")), 5_000));
    assert.strictEqual(receivedOnB.length, 0, "team-beta hub must never receive team-alpha traffic");
    const sendText = sendA.json?.result?.content?.[0]?.text || "";
    assert.ok(!/messages? waiting/i.test(sendText), `pass-through link_send should not show stale child waiting suffix: ${sendText}`);

    assert.ok(await pollUntil(() => receivedOnA.some((m) => m.text.includes("alpha-secret-task")), 5_000));
    assert.strictEqual(receivedOnB.length, 0, "team-beta hub must never receive team-alpha traffic");

    // Hub beta sends back -> received via link_wait with no room filter, tagged [room beta].
    const waitPromise = httpsRequest(httpMcp.url, {
      headers: sessionHeaders,
      body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "link_wait", arguments: { timeoutSec: 10 } } },
    });
    await new Promise((r) => setTimeout(r, 150));
    await teamBHub.sendMessage("worker-shared", "beta-reply-42");
    const waitRes = await waitPromise;
    assert.strictEqual(waitRes.status, 200);
    assert.match(waitRes.json?.result?.content?.[0]?.text || "", /\[room beta\].*beta-reply-42/);
  });

  test("agentlinx rooms CLI manages rooms.json (add, list, remove)", () => {
    const roomsFile = path.join(root, "rooms.json");
    const run = (args) =>
      JSON.parse(
        execFileSync(process.execPath, [CLI_BIN, ...args, "--file", roomsFile, "--json"], {
          encoding: "utf8",
        }),
      );

    const addedA = run(["rooms", "add", "alpha", teamAAgentDir, "--name", "worker-a"]);
    assert.strictEqual(addedA.ok, true);
    assert.strictEqual(addedA.rooms.length, 1);

    const addedB = run(["rooms", "add", "beta", teamBAgentDir]);
    assert.strictEqual(addedB.rooms.length, 2);

    const listed = run(["rooms", "list"]);
    assert.deepStrictEqual(
      listed.rooms.map((r) => r.name),
      ["alpha", "beta"],
    );

    const removed = run(["rooms", "remove", "alpha"]);
    assert.strictEqual(removed.ok, true);
    assert.deepStrictEqual(
      removed.rooms.map((r) => r.name),
      ["beta"],
    );
  });

  test("multi-client HTTPS MCP (?as=<name>) gives each remote agent its own identity and inbox, and `agentlinx up --json` boots end-to-end", async () => {
    const upDir = path.join(root, "up-room");
    const upRoomsFile = path.join(root, "up-rooms.json");
    fs.mkdirSync(upDir, { recursive: true, mode: 0o700 });

    const { startUp } = await import("../../src/up.js");
    const up = await startUp({
      room: "demo",
      port: 0,
      mcpPort: 0,
      customOmpDir: upDir,
      roomsFile: upRoomsFile,
      holdEvery: 0,
      json: false,
      childScript: MCP_CHILD,
    });

    try {
      const auth = { Authorization: `Bearer ${up.httpMcp.token}`, "Content-Type": "application/json" };

      // Two distinct remote HTTPS MCP clients connect to the SAME server with ?as=alice and ?as=bob.
      const initAlice = await httpsRequest(`${up.httpMcp.url}?as=alice`, {
        headers: auth,
        body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "alice", version: "1.0" } } },
      });
      const initBob = await httpsRequest(`${up.httpMcp.url}?as=bob`, {
        headers: auth,
        body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bob", version: "1.0" } } },
      });
      assert.strictEqual(initAlice.status, 200);
      assert.strictEqual(initBob.status, 200);
      const aliceHeaders = { ...auth, "Mcp-Session-Id": initAlice.headers["mcp-session-id"] };
      const bobHeaders = { ...auth, "Mcp-Session-Id": initBob.headers["mcp-session-id"] };

      // Wait for both alice and bob to attach and see each other in the room roster.
      const bothReady = await pollUntil(async () => {
        const rA = await httpsRequest(up.httpMcp.url, {
          headers: aliceHeaders,
          body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "link_rooms", arguments: {} } },
        });
        const rB = await httpsRequest(up.httpMcp.url, {
          headers: bobHeaders,
          body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "link_rooms", arguments: {} } },
        });
        const roomA = rA.json?.result?.structuredContent?.rooms?.[0];
        const roomB = rB.json?.result?.structuredContent?.rooms?.[0];
        return roomA?.phase === "attached" && roomB?.phase === "attached" && roomA.peers.includes("bob") && roomB.peers.includes("alice");
      }, 15_000, 150);
      assert.ok(bothReady, "alice and bob should both attach to `agentlinx up` with distinct identities");

      // Alice sends a direct message to Bob -> Bob receives it on Bob's own isolated link_wait!
      const bobWait = httpsRequest(up.httpMcp.url, {
        headers: bobHeaders,
        body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "link_wait", arguments: { timeoutSec: 10 } } },
      });
      await new Promise((r) => setTimeout(r, 150));
      const aliceSend = await httpsRequest(up.httpMcp.url, {
        headers: aliceHeaders,
        body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "link_send", arguments: { to: "bob", message: "hello-from-alice-over-https" } } },
      });
      assert.strictEqual(aliceSend.status, 200);
      assert.notStrictEqual(aliceSend.json?.result?.isError, true);

      const bobReply = await bobWait;
      assert.strictEqual(bobReply.status, 200);
      assert.match(bobReply.json?.result?.content?.[0]?.text || "", /hello-from-alice-over-https/);

      // Verify rooms.json was auto-registered by `agentlinx up`.
      const roomsDoc = JSON.parse(fs.readFileSync(upRoomsFile, "utf8"));
      assert.ok(roomsDoc.rooms.some((r) => r.name === "demo" && r.dir === path.resolve(upDir)));
    } finally {
      await up.stop("test_done");
    }
  });
});
