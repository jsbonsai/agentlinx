// One command per computer: `up` adds AgentLinx to the agent apps it finds, and the order a person
// does things in never leaves an agent without AgentLinx.
//
// - An agent session that starts before the first `up` (no rooms file yet) keeps its MCP server
//   and attaches on its next tool call once `up` has run, with no restart.
// - Wiring a JSON-configured app adds one `agentlinx` entry, keeps every other entry, backs the
//   file up once, changes nothing when re-run, and `uninstall` removes only what it added.
// - Nothing here can touch a real agent app: HOME is a temp dir and PATH holds no claude/codex.

import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { McpChild } from "../helpers/mcp-child.mjs";
import { getPreferredEcdhCurve, HYBRID_PQ_ECDH_CURVES } from "../../src/tls.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENTLINX_BIN = path.join(REPO_ROOT, "bin", "agentlinx.mjs");

function homeEnv(home) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    AGENTLINX_DIR: "",
    AGENTLINX_TICKET: "",
    PI_CODING_AGENT_DIR: "",
    CODEX_HOME: "",
    // node's own directory and the system bins only: no agent app binary can be found.
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
  };
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGENTLINX_BIN, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
}

const text = (r) => r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? r);

describe("one command: up", () => {
  test("an agent session opened before the first up keeps AgentLinx and attaches once up runs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-before-up-"));
    const home = path.join(root, "home");
    fs.mkdirSync(home);
    const repo = path.join(root, "web");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const env = homeEnv(home);
    let agent = null;
    try {
      // No rooms file exists yet: the server must start anyway, not exit.
      agent = new McpChild(null, ["mcp", "--rooms", "--harness", "claude"], { bin: AGENTLINX_BIN, cwd: repo, env });
      await agent.handshake();
      const before = await agent.callTool("link_list", {});
      assert.match(text(before), /agentlinx up/, "the tool says what starts the room");
      // Its tools are advertised in full although no room exists yet: clients read tools/list
      // once, so a link_send without `to` and `message` would stay that way all session.
      const listed = (await agent.request("tools/list", {})).result?.tools ?? [];
      const send = listed.find((t) => t.name === "link_send");
      assert.deepStrictEqual(send?.inputSchema?.required, ["to", "message"], JSON.stringify(send));
      assert.ok(send.inputSchema.properties.to && send.inputSchema.properties.message);

      const up = await runCli(["up", "--detach", "--no-connect", "--port", "0", "--mcp-port", "0"], env);
      assert.strictEqual(up.status, 0, up.stderr);

      // The next call attaches: no restart, and no waiting out a retry backoff.
      const after = await agent.callTool("link_list", {});
      assert.match(text(after), /claude-web \(this agent\)/, text(after));
      // The room host's own row is labelled so agents do not send it work, and nothing on the
      // host's computer is marked ephemeral (agents read that as "may not reply").
      assert.match(text(after), /-hub \(room host, not an agent/, text(after));
      const terms = after.result?.structuredContent?.terminals ?? [];
      assert.ok(terms.some((t) => t.roomHost === true), JSON.stringify(terms));
      assert.ok(terms.every((t) => !("ephemeral" in t)), JSON.stringify(terms));

      // The terminal commands a person runs next to `up` find that room by themselves (no --room,
      // no AGENTLINX_DIR) and show the agent in it, even on a port other than the default.
      const peers = await runCli(["peers", "--json"], env);
      assert.strictEqual(peers.status, 0, peers.stdout + peers.stderr);
      const peersDoc = JSON.parse(peers.stdout);
      assert.strictEqual(peersDoc.connected, true, peers.stdout);
      assert.ok(peersDoc.peers.some((t) => t.name === "claude-web"), peers.stdout);
      const status = await runCli(["status"], env);
      assert.match(status.stdout, /^AgentLinx v/m, status.stdout + status.stderr);
      assert.match(status.stdout, /Room\s+: "lab"/, status.stdout);
      assert.match(status.stdout, /- claude-web/, status.stdout);
      assert.doesNotMatch(status.stdout + status.stderr, /omp-link/, "no old product name in what a person reads");

      // The connection reports the key exchange it negotiated, read from the live socket.
      const linkStatus = await agent.callTool("link_status", {});
      const view = linkStatus.result?.structuredContent?.rooms?.[0];
      assert.ok(view && typeof view.keyExchange === "string", text(linkStatus));
      if (getPreferredEcdhCurve() === HYBRID_PQ_ECDH_CURVES) {
        assert.strictEqual(view.keyExchange, "X25519MLKEM768");
        assert.strictEqual(view.postQuantum, true);
        assert.match(text(linkStatus), /post-quantum key exchange \(X25519MLKEM768\)/);
      }
    } finally {
      await agent?.close().catch(() => {});
      await runCli(["down"], env);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the multi-room server's stand-in tool definitions match the room server's own", async () => {
    const { PASS_THROUGH_DEFINITIONS } = await import("../../src/multi/pass-through-tools.js");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-defs-"));
    let child = null;
    try {
      child = new McpChild(null, ["mcp"], { bin: AGENTLINX_BIN, cwd: home, env: homeEnv(home) });
      await child.handshake();
      const tools = (await child.request("tools/list", {})).result?.tools ?? [];
      for (const [name, def] of Object.entries(PASS_THROUGH_DEFINITIONS)) {
        const live = tools.find((t) => t.name === name);
        assert.ok(live, `${name} is a room-server tool`);
        assert.deepStrictEqual(
          { title: def.title, description: def.description, inputSchema: def.inputSchema, annotations: def.annotations },
          { title: live.title, description: live.description, inputSchema: live.inputSchema, annotations: live.annotations },
          `${name}: update src/multi/pass-through-tools.ts from the room server's tools/list`,
        );
      }
    } finally {
      await child?.close().catch(() => {});
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("wiring keeps other entries, backs up once, converges on re-run, and uninstall removes only ours", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-wire-"));
    try {
      const env = { ...process.env, ...homeEnv(home) };
      const geminiDir = path.join(home, ".gemini", "config");
      const opencodeDir = path.join(home, ".config", "opencode");
      fs.mkdirSync(geminiDir, { recursive: true });
      fs.mkdirSync(opencodeDir, { recursive: true });
      fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
      fs.mkdirSync(path.join(home, ".claude"));
      // Claude Desktop installed but never configured: AgentLinx creates its config file.
      // Where Claude Desktop keeps its config on this platform, the same rule as agentApps() in
      // bin/omp-link.mjs. Hard-coding the Linux path failed every macOS CI job.
      const desktopDir = process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Claude")
        : process.platform === "win32"
          ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude")
          : path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude");
      const desktopFile = path.join(desktopDir, "claude_desktop_config.json");
      fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
      const geminiFile = path.join(geminiDir, "mcp_config.json");
      const opencodeFile = path.join(opencodeDir, "opencode.json");
      const geminiOriginal = JSON.stringify({ mcpServers: { theirs: { command: "x" } } });
      fs.writeFileSync(geminiFile, geminiOriginal);
      fs.writeFileSync(opencodeFile, JSON.stringify({ theme: "dark", mcp: { theirs: { type: "local", command: ["y"] } } }));
      const run = (args) => JSON.parse(execFileSync(process.execPath, [AGENTLINX_BIN, ...args, "--json"], { env, encoding: "utf8" }));

      const first = run(["connect", "--apply"]);
      const byId = Object.fromEntries(first.applied.map((a) => [a.id, a]));
      assert.strictEqual(byId["claude-desktop"].status, "done");
      assert.ok(fs.existsSync(desktopFile));
      assert.strictEqual(byId.antigravity.status, "done");
      assert.strictEqual(byId.opencode.status, "done");
      assert.strictEqual(byId.omp.status, "done");
      assert.strictEqual(byId.claude.status, "manual", "no claude binary: a step left to the human is never reported as done");
      assert.strictEqual(byId.claude.ok, false);

      const gemini = JSON.parse(fs.readFileSync(geminiFile, "utf8"));
      assert.deepStrictEqual(gemini.mcpServers.theirs, { command: "x" }, "another server's entry is kept");
      // An absolute node path and an absolute launcher: never bare node or npx.
      assert.strictEqual(gemini.mcpServers.agentlinx.command, process.execPath);
      assert.ok(path.isAbsolute(gemini.mcpServers.agentlinx.args[0]));
      assert.deepStrictEqual(gemini.mcpServers.agentlinx.args.slice(-3), ["--rooms", "--harness", "antigravity"]);
      assert.strictEqual(fs.statSync(geminiFile).mode & 0o777, 0o600);
      assert.ok(fs.existsSync(`${geminiFile}.before-agentlinx`), "the original is kept once before the first edit");

      const opencode = JSON.parse(fs.readFileSync(opencodeFile, "utf8"));
      assert.strictEqual(opencode.theme, "dark");
      assert.deepStrictEqual(opencode.mcp.theirs, { type: "local", command: ["y"] });
      assert.strictEqual(opencode.mcp.agentlinx.type, "local");
      assert.strictEqual(opencode.mcp.agentlinx.command[0], process.execPath);

      for (const dir of [path.join(geminiDir, "skills"), path.join(home, ".agents", "skills"), path.join(home, ".omp", "agent", "skills")]) {
        assert.ok(fs.existsSync(path.join(dir, "agentlinx-setup", "SKILL.md")), `skills in ${dir}`);
      }

      // Re-running changes nothing that is already set.
      const geminiBefore = fs.readFileSync(geminiFile, "utf8");
      const again = run(["connect", "--apply"]);
      assert.strictEqual(again.applied.find((a) => a.id === "antigravity").status, "already");
      assert.strictEqual(fs.readFileSync(geminiFile, "utf8"), geminiBefore);

      // A config we cannot parse (comments) is left exactly as it was, with the entry to paste.
      const ompFile = path.join(home, ".omp", "agent", "mcp.json");
      fs.writeFileSync(ompFile, "{ // mine\n}");
      const broken = run(["connect", "--apply", "--harness", "omp"]);
      assert.strictEqual(broken.applied[0].status, "manual");
      assert.match(broken.applied[0].detail, /mcpServers/);
      assert.strictEqual(fs.readFileSync(ompFile, "utf8"), "{ // mine\n}");

      // A commented config that still holds our entry: the user's step, so not done.
      fs.writeFileSync(ompFile, '{ // mine\n  "mcpServers": { "agentlinx": { "command": "node" } }\n}');
      const ompJsonc = fs.readFileSync(ompFile, "utf8");
      // What agy caches for each server it starts: AgentLinx's goes on uninstall, nothing else.
      const agyMcp = path.join(home, ".gemini", "antigravity-cli", "mcp");
      for (const dir of ["agentlinx", "other-server"]) {
        fs.mkdirSync(path.join(agyMcp, dir), { recursive: true });
        fs.writeFileSync(path.join(agyMcp, dir, "instructions.md"), "x");
        fs.writeFileSync(path.join(agyMcp, dir, "link_send.json"), "{}");
      }

      const goneRun = spawnSync(process.execPath, [AGENTLINX_BIN, "uninstall", "--yes", "--json"], { env, encoding: "utf8" });
      assert.strictEqual(goneRun.status, 1, `an entry left for the user to remove is not a finished uninstall: ${goneRun.stderr}`);
      const gone = JSON.parse(goneRun.stdout);
      assert.ok(!fs.existsSync(path.join(agyMcp, "agentlinx")), "agy's cached AgentLinx tool schemas are removed");
      assert.ok(fs.existsSync(path.join(agyMcp, "other-server", "link_send.json")), "another server's cache stays");
      assert.strictEqual(gone.apps.find((a) => a.id === "antigravity").schemaCacheRemoved, true);
      // The commented omp config cannot be read, so its entry cannot be confirmed gone: that is
      // the user's step, and the run does not call itself done.
      assert.strictEqual(gone.ok, false, JSON.stringify(gone));
      assert.deepStrictEqual(gone.apps.filter((a) => a.mcp !== "done" && a.mcp !== "absent").map((a) => [a.id, a.mcp]), [["omp", "manual"]]);
      assert.strictEqual(fs.readFileSync(ompFile, "utf8"), ompJsonc, "a file it cannot read is never rewritten");
      // Nothing else changed, so the original comes back byte for byte and the backup goes.
      assert.strictEqual(fs.readFileSync(geminiFile, "utf8"), geminiOriginal, "only our entry is removed");
      assert.ok(!fs.existsSync(`${geminiFile}.before-agentlinx`), "no backup left behind once the original is restored");
      // A file AgentLinx created is deleted, and removal never writes a "before" backup that
      // would hold AgentLinx's own entry.
      assert.ok(!fs.existsSync(desktopFile), "the config AgentLinx created is gone");
      assert.ok(!fs.existsSync(`${desktopFile}.before-agentlinx`));
      assert.ok(!("agentlinx" in JSON.parse(fs.readFileSync(opencodeFile, "utf8")).mcp));
      assert.ok(!fs.existsSync(path.join(home, ".agents", "skills", "agentlinx-setup")));
      // Folders AgentLinx created are gone once empty; folders that were there before stay.
      assert.ok(!fs.existsSync(path.join(home, ".agents")), "~/.agents was created by AgentLinx and is empty again");
      assert.ok(!fs.existsSync(path.join(geminiDir, "skills")));
      assert.ok(fs.existsSync(geminiDir), "the app's own config folder stays");
      assert.ok(fs.existsSync(path.join(home, ".claude")), "a folder that existed before stays");

      // Run again with the entry still there: still not done. Once the user takes it out by
      // hand, a file it cannot parse that holds nothing of ours no longer blocks it.
      const stillThere = spawnSync(process.execPath, [AGENTLINX_BIN, "uninstall", "--yes", "--json"], { env, encoding: "utf8" });
      assert.strictEqual(stillThere.status, 1, stillThere.stdout);
      fs.writeFileSync(ompFile, "{ // mine\n}");
      const finished = spawnSync(process.execPath, [AGENTLINX_BIN, "uninstall", "--yes", "--json"], { env, encoding: "utf8" });
      assert.strictEqual(finished.status, 0, finished.stdout);
      assert.strictEqual(JSON.parse(finished.stdout).apps.find((a) => a.id === "omp").mcp, "absent");
      assert.strictEqual(fs.readFileSync(ompFile, "utf8"), "{ // mine\n}");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("with two rooms running, a room command asks which one instead of guessing", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-two-rooms-"));
    const env = homeEnv(home);
    try {
      for (const room of ["lab", "ops"]) {
        const up = await runCli(["up", "--room", room, "--detach", "--no-connect", "--port", "0", "--mcp-port", "0"], env);
        assert.strictEqual(up.status, 0, up.stdout + up.stderr);
      }
      const revoke = await runCli(["revoke", "someone"], env);
      assert.strictEqual(revoke.status, 2, revoke.stdout + revoke.stderr);
      assert.match(revoke.stderr, /Rooms running on this computer: lab, ops\. Say which one: .* revoke --room <name>/);
      const peers = await runCli(["peers", "--room", "ops", "--json"], env);
      assert.strictEqual(JSON.parse(peers.stdout).connected, true, peers.stdout + peers.stderr);
    } finally {
      for (const room of ["lab", "ops"]) await runCli(["down", "--room", room], env);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("uninstall reports a failed `claude mcp remove` as failed while the entry is still there", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-rmfail-"));
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(bin);
    // Claude Code is installed, holds our entry, and its remove command fails.
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { agentlinx: { command: "/usr/bin/node", args: ["x"] } } }));
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\necho 'remove failed' >&2\nexit 1\n", { mode: 0o755 });
    const env = homeEnv(home);
    try {
      const r = await runCli(["uninstall", "--yes", "--json"], { ...env, PATH: [bin, env.PATH].join(path.delimiter) });
      const doc = JSON.parse(r.stdout);
      const claude = doc.apps.find((a) => a.id === "claude");
      assert.strictEqual(claude.mcp, "failed", r.stdout);
      assert.strictEqual(doc.ok, false);
      assert.strictEqual(r.status, 1);
      // Control: the same failing command when the entry is not there is just "was not set".
      fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({}));
      const again = await runCli(["uninstall", "--yes", "--json"], { ...env, PATH: [bin, env.PATH].join(path.delimiter) });
      assert.strictEqual(JSON.parse(again.stdout).apps.find((a) => a.id === "claude").mcp, "absent", again.stdout);
      assert.strictEqual(again.status, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("uninstall leaves agy's cache folder alone when it holds anything but plain .json/.md files", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-agycache-"));
    try {
      fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
      const cache = path.join(home, ".gemini", "antigravity-cli", "mcp", "agentlinx");
      fs.mkdirSync(path.join(cache, "nested"), { recursive: true });
      fs.writeFileSync(path.join(cache, "link_send.json"), "{}");
      const r = await runCli(["uninstall", "--yes", "--json"], homeEnv(home));
      assert.strictEqual(JSON.parse(r.stdout).apps.find((a) => a.id === "antigravity").schemaCacheRemoved, false, r.stdout);
      assert.ok(fs.existsSync(path.join(cache, "link_send.json")), "an unexpected layout is not ours to delete");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("an app command found only in a project's node_modules/.bin is not an installed app", async () => {
    // npm and npx put the current project's node_modules/.bin on PATH; this repo depends on Pi's
    // package, so every npm-run `up` here used to "find" Pi and write ~/.pi/agent/mcp.json.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-detect-"));
    const home = path.join(root, "home");
    fs.mkdirSync(home);
    const projectBin = path.join(root, "proj", "node_modules", ".bin");
    const userBin = path.join(root, "bin");
    for (const dir of [projectBin, userBin]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(projectBin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const base = homeEnv(home);
    try {
      const local = await runCli(["connect", "--json"], { ...base, PATH: [projectBin, base.PATH].join(path.delimiter) });
      const pi = JSON.parse(local.stdout).detected.find((a) => a.id === "pi");
      assert.strictEqual(pi.found, false, `a project-local pi is not Pi installed: ${local.stdout}`);
      // Control: the same command in an ordinary PATH folder is found.
      fs.copyFileSync(path.join(projectBin, "pi"), path.join(userBin, "pi"));
      fs.chmodSync(path.join(userBin, "pi"), 0o755);
      const user = await runCli(["connect", "--json"], { ...base, PATH: [userBin, base.PATH].join(path.delimiter) });
      assert.strictEqual(JSON.parse(user.stdout).detected.find((a) => a.id === "pi").found, true, user.stdout);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("up asks before wiring and, without a terminal or --yes, changes nothing", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-consent-"));
    const env = homeEnv(home);
    try {
      fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
      const up = await runCli(["up", "--detach", "--port", "0", "--mcp-port", "0"], env);
      assert.strictEqual(up.status, 0, up.stderr);
      assert.match(up.stdout, /Found: Antigravity/);
      assert.match(up.stdout, /connect --apply/, "it says how to add it later");
      assert.ok(!fs.existsSync(path.join(home, ".gemini", "config", "mcp_config.json")), "no consent, no edit");
    } finally {
      await runCli(["down"], env);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
