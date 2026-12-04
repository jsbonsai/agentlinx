import { test, describe } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LinkNode } from "../../src/link-node.js";
import { isLoopbackBind } from "../../src/config.js";
import { FULL_PERMISSIONS, savePairedDevice } from "../../src/identity.js";
import { setCustomAuditLogPath } from "../../src/audit.js";
import { getPreferredEcdhCurve, isPostQuantumKeyExchange } from "../../src/tls.js";
import { childEnv } from "../../src/multi/room-conn.js";
import { startHttpMcpServer } from "../../src/multi/http.js";
import { startUp } from "../../src/up.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENTLINX_MCP_BIN = path.join(REPO_ROOT, "bin", "agentlinx-mcp.mjs");
const MCP_CHILD = path.join(REPO_ROOT, "bin", "omp-link-mcp.mjs");

function httpsReq(url, { method = "POST", headers = {}, body } = {}) {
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
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

describe("Post-Quantum Hybrid TLS 1.3 & Adversarial Hardening Regressions", () => {
  test("live LinkNode mutual-TLS handshake negotiates hybrid PQ X25519MLKEM768 on OpenSSL 3.5+", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-pq-"));
    const hubDir = path.join(root, "hub");
    const cliDir = path.join(root, "cli");
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    setCustomAuditLogPath(path.join(root, "audit.log"));

    const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: hubDir, terminalName: "pq-hub" });
    const cli = new LinkNode({ port: 0, customOmpDir: cliDir, terminalName: "pq-cli" });
    try {
      await hub.startHub();
      savePairedDevice(
        { deviceName: "pq-cli", principalId: cli.identity.principalId, fingerprint: cli.identity.fingerprint, certPem: cli.identity.certPem, pairedAt: Date.now(), permissions: FULL_PERMISSIONS },
        hubDir,
      );
      savePairedDevice(
        { deviceName: "pq-hub", principalId: hub.identity.principalId, fingerprint: hub.identity.fingerprint, certPem: hub.identity.certPem, pairedAt: Date.now(), permissions: FULL_PERMISSIONS },
        cliDir,
      );
      const outcome = await cli.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint);
      assert.strictEqual(outcome.state, "authenticated");
      assert.strictEqual(cli.getNegotiatedProtocol(), "TLSv1.3");

      const group = cli.getNegotiatedKeyExchange();
      const expectsPq = getPreferredEcdhCurve().includes("X25519MLKEM768");
      if (expectsPq) {
        assert.ok(isPostQuantumKeyExchange(group), `Expected hybrid PQ group (X25519MLKEM768), got ${group}`);
      } else {
        assert.ok(group !== null, "Expected a classical TLS 1.3 group on older OpenSSL");
      }
    } finally {
      await cli.stop();
      await hub.stop();
      setCustomAuditLogPath(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("isLoopbackBind rejects spoofed hostnames like 127.attacker.com and accepts [::1]", () => {
    assert.strictEqual(isLoopbackBind("127.0.0.1"), true);
    assert.strictEqual(isLoopbackBind("127.10.20.1"), true);
    assert.strictEqual(isLoopbackBind("localhost"), true);
    assert.strictEqual(isLoopbackBind("::1"), true);
    assert.strictEqual(isLoopbackBind("[::1]"), true);
    assert.strictEqual(isLoopbackBind("127.attacker.com"), false);
    assert.strictEqual(isLoopbackBind("127.999.0.1"), false);
    assert.strictEqual(isLoopbackBind("0.0.0.0"), false);
  });

  test("childEnv strict allowlist strips LD_PRELOAD, NODE_OPTIONS, cloud creds, and invite codes", () => {
    const saved = { ...process.env };
    try {
      process.env.LD_PRELOAD = "/tmp/evil.so";
      process.env.NODE_OPTIONS = "--require /tmp/evil.js";
      process.env.OPENAI_API_KEY = "sk-test";
      process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
      process.env.AGENTLINX_INVITE_CODE = "secret-invite";
      process.env.AGENTLINX_DIR = "/tmp/ambient";
      const env = childEnv();
      assert.strictEqual(env.LD_PRELOAD, undefined);
      assert.strictEqual(env.NODE_OPTIONS, undefined);
      assert.strictEqual(env.OPENAI_API_KEY, undefined);
      assert.strictEqual(env.AWS_SECRET_ACCESS_KEY, undefined);
      assert.strictEqual(env.AGENTLINX_INVITE_CODE, undefined);
      assert.strictEqual(env.AGENTLINX_DIR, undefined);
    } finally {
      for (const k of ["LD_PRELOAD", "NODE_OPTIONS", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "AGENTLINX_INVITE_CODE", "AGENTLINX_DIR"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  test("startUp rejects path traversal & shell metacharacters in room name", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-up-bad-"));
    try {
      await assert.rejects(
        () => startUp({ room: "../../.ssh", customOmpDir: root, port: 0, mcpPort: 0, childScript: MCP_CHILD }),
        /Invalid room name/,
      );
      await assert.rejects(
        () => startUp({ room: "lab;rm -rf /", customOmpDir: root, port: 0, mcpPort: 0, childScript: MCP_CHILD }),
        /Invalid room name/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("agentlinx up HTTPS MCP guests use least-privilege identity and cannot call link_exec or link_send_file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-up-sec-"));
    const upDir = path.join(root, "room");
    const roomsFile = path.join(root, "rooms.json");
    setCustomAuditLogPath(path.join(root, "audit.log"));

    const up = await startUp({
      room: "secroom",
      port: 0,
      mcpPort: 0,
      customOmpDir: upDir,
      roomsFile,
      holdEvery: 0,
      json: false,
      childScript: MCP_CHILD,
    });

    try {
      const auth = { Authorization: `Bearer ${up.httpMcp.token}`, "Content-Type": "application/json" };
      const init = await httpsReq(`${up.httpMcp.url}?as=guest-1`, {
        headers: auth,
        body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "guest", version: "1.0" } } },
      });
      assert.strictEqual(init.status, 200);
      assert.strictEqual(init.headers["content-security-policy"], "default-src 'none'");
      const sid = init.headers["mcp-session-id"];
      const sess = { ...auth, "Mcp-Session-Id": sid };

      // 1. tools/list must NOT advertise link_exec or link_send_file on the guest HTTP endpoint.
      const listRes = await httpsReq(up.httpMcp.url, {
        headers: sess,
        body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      });
      const names = (listRes.json?.result?.tools || []).map((t) => t.name);
      assert.ok(names.includes("link_send") && names.includes("link_wait") && names.includes("link_list"));
      assert.ok(!names.includes("link_exec"), "HTTP guest must not be offered link_exec");
      assert.ok(!names.includes("link_send_file"), "HTTP guest must not be offered link_send_file");

      // 2. Direct invocation of link_exec must be rejected with INVALID_PARAMS (-32602).
      const execCall = await httpsReq(up.httpMcp.url, {
        headers: sess,
        body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "link_exec", arguments: { to: "hub", action: "git_status" } } },
      });
      assert.strictEqual(execCall.json?.error?.code, -32602);

      // 3. Conflicting ?as=other with existing session must be rejected with 400.
      const mismatch = await httpsReq(`${up.httpMcp.url}?as=impostor`, {
        headers: sess,
        body: { jsonrpc: "2.0", id: 4, method: "ping" },
      });
      assert.strictEqual(mismatch.status, 400);

      // 4. DELETE /mcp tears down session cleanly (204) and subsequent use returns 404.
      const del = await httpsReq(up.httpMcp.url, { method: "DELETE", headers: sess });
      assert.strictEqual(del.status, 204);
      const afterDel = await httpsReq(up.httpMcp.url, {
        headers: sess,
        body: { jsonrpc: "2.0", id: 5, method: "ping" },
      });
      assert.strictEqual(afterDel.status, 404);
    } finally {
      await up.stop("test_done");
      setCustomAuditLogPath(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("startHttpMcpServer refuses wildcard 0.0.0.0 without allowAnyInterface and rejects lone --tls-cert", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-http-guard-"));
    try {
      await assert.rejects(
        () =>
          startHttpMcpServer({
            rooms: [{ name: "a", dir: root, terminalName: "t" }],
            childScript: MCP_CHILD,
            logDir: path.join(root, "logs"),
            host: "0.0.0.0",
            port: 0,
            tls: true,
          }),
        /Refusing wildcard bind/,
      );
      await assert.rejects(
        () =>
          startHttpMcpServer({
            rooms: [{ name: "a", dir: root, terminalName: "t" }],
            childScript: MCP_CHILD,
            logDir: path.join(root, "logs"),
            host: "127.0.0.1",
            port: 0,
            tls: true,
            tlsCertPath: "/tmp/only-cert.pem",
          }),
        /Both --tls-cert and --tls-key must be provided/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("agentlinx-mcp rejects unknown flags in --https / --rooms mode with exit 2", () => {
    const res = spawnSync(process.execPath, [AGENTLINX_MCP_BIN, "--https", "--room", "lab=/tmp/nope", "--toekn", "abc"], {
      encoding: "utf8",
    });
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /unknown option "--toekn"/);
  });
});
