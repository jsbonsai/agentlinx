import { test, describe } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { applyRepoPreconfig, loadRepoPreconfig } from "../../src/multi/server.js";
import { startUp } from "../../src/up.js";
import { setCustomAuditLogPath } from "../../src/audit.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "omp-link.mjs");
const MCP_CHILD = path.join(REPO_ROOT, "bin", "omp-link-mcp.mjs");

function httpReq(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

describe("AgentLinx UX Supercharge: .agentlinx.json, up --ui Mission Control, and connect CLI", () => {
  test(".agentlinx.json preconfig narrows rooms and sets terminalName without allowing arbitrary dirs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-precfg-"));
    try {
      fs.writeFileSync(
        path.join(tmp, ".agentlinx.json"),
        JSON.stringify({ room: "work", name: "frontend-dev", dir: "/etc/passwd" }),
        "utf8",
      );
      const pre = loadRepoPreconfig(tmp);
      assert.deepStrictEqual(pre?.rooms, ["work"]);
      assert.strictEqual(pre?.name, "frontend-dev");

      const base = {
        rooms: [
          { name: "lab", dir: "/trusted/lab", terminalName: "default-mcp" },
          { name: "work", dir: "/trusted/work", terminalName: "default-mcp" },
        ],
      };
      const applied = applyRepoPreconfig(base, pre, false);
      assert.strictEqual(applied.rooms.length, 1);
      assert.strictEqual(applied.rooms[0].name, "work");
      assert.strictEqual(applied.rooms[0].dir, "/trusted/work", "repo preconfig must never override trusted dir");
      assert.strictEqual(applied.rooms[0].terminalName, "frontend-dev");

      // Explicit CLI --name wins over .agentlinx.json
      const cliWins = applyRepoPreconfig(base, pre, true);
      assert.strictEqual(cliWins.rooms[0].terminalName, "default-mcp");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("agentlinx up --ui serves Mission Control on 127.0.0.1 with live state and CSRF-protected invite minting", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-up-ui-"));
    const roomDir = path.join(tmp, "room");
    const roomsFile = path.join(tmp, "rooms.json");
    setCustomAuditLogPath(path.join(tmp, "audit.log"));

    const up = await startUp({
      room: "mission",
      port: 0,
      mcpPort: 0,
      ui: true,
      uiPort: 0,
      customOmpDir: roomDir,
      roomsFile,
      holdEvery: 0,
      quiet: true,
      childScript: MCP_CHILD,
    });

    try {
      assert.ok(up.ui?.url, "ui handle must be created when ui: true");
      const page = await httpReq(up.ui.url);
      assert.strictEqual(page.status, 200);
      assert.match(page.text, /<div id="root"><\/div>/, "the page is the built web app");
      assert.match(page.text, /<script type="module"[^>]* src="\.\/assets\//, "its code is loaded from this server");

      // The per-launch session token rides in the page only the key holder can fetch.
      const m = /<meta name="agentlinx-session" content="([a-f0-9]+)">/.exec(page.text);
      assert.ok(m, "dashboard must embed the per-launch session token");
      const csrf = m[1];

      // GET /api/state returns live peers and PQ capability (session token required)
      const state = await httpReq(`${up.ui.origin}api/state`, { headers: { "X-AgentLinx-Ui-Token": csrf } });
      assert.strictEqual(state.status, 200);
      assert.strictEqual(state.json?.ok, true);
      assert.strictEqual(state.json?.room, "mission");
      assert.ok(Array.isArray(state.json?.agents) && state.json.agents.some((a) => a.kind === "hub"));
      assert.ok(Array.isArray(state.json?.devices));

      // POST /api/invite without CSRF token is rejected (403)
      const unauthInv = await httpReq(`${up.ui.origin}api/invite`, { method: "POST", body: "{}" });
      assert.strictEqual(unauthInv.status, 403);

      // POST /api/invite with CSRF token mints a fresh joinCommand
      const okInv = await httpReq(`${up.ui.origin}api/invite`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AgentLinx-Ui-Token": csrf },
        body: "{}",
      });
      assert.strictEqual(okInv.status, 200);
      assert.strictEqual(okInv.json?.ok, true);
      assert.match(okInv.json?.joinLine || "", /^AGENTLINX_TICKET=alx1\.\S+ (npx -y )?agentlinx join --connect$/);
    } finally {
      await up.stop("test_done");
      setCustomAuditLogPath(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("agentlinx connect detects harnesses in preview mode and writes ~/.cursor/mcp.json with --apply", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-connect-home-"));
    try {
      fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true, mode: 0o700 });
      const preview = JSON.parse(
        execFileSync(process.execPath, [CLI_BIN, "connect", "--harness", "cursor", "--json"], {
          env: { ...process.env, HOME: fakeHome },
          encoding: "utf8",
        }),
      );
      assert.strictEqual(preview.ok, true);
      assert.strictEqual(preview.apply, false);
      assert.strictEqual(preview.detected[0].id, "cursor");
      assert.strictEqual(preview.detected[0].found, true);

      const applied = JSON.parse(
        execFileSync(process.execPath, [CLI_BIN, "connect", "--harness", "cursor", "--apply", "--json"], {
          env: { ...process.env, HOME: fakeHome },
          encoding: "utf8",
        }),
      );
      assert.strictEqual(applied.ok, true);
      assert.strictEqual(applied.applied[0].ok, true);

      const mcpJson = JSON.parse(fs.readFileSync(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"));
      // The launcher is this checkout under the running node (source) or `npx -y agentlinx mcp`
      // (installed); either way it ends in the same arguments and never names `agentlinx-mcp`
      // as an npm package.
      assert.deepStrictEqual(mcpJson.mcpServers.agentlinx.args.slice(-3), ["--rooms", "--harness", "cursor"]);
      assert.notDeepStrictEqual(mcpJson.mcpServers.agentlinx.args.slice(0, 2), ["-y", "agentlinx-mcp"]);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
