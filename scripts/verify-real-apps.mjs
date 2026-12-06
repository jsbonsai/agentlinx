#!/usr/bin/env node
// Real-app verification for AgentLinx: does each installed agent app actually load AgentLinx, and
// can agents in different apps really message each other?
//
// The rule this script exists for: nobody's "it works" counts, including the agent's narrative and
// the person running this. A check passes only on evidence a model cannot talk its way past:
//   L0 config    the app's own config (read through the app's CLI where it has one) names an
//                absolute node and launcher that exist, and the skills on disk are byte-identical
//                to the installed copy.
//   L1 protocol  the exact command from that config, started with a GUI-like minimal PATH (no node
//                on it), answers MCP initialize and tools/list, and link_status reports it attached
//                to the room under <app>-<repo> with the expected key exchange. Every stdout line
//                must be a JSON-RPC frame.
//   L2 load      the real app, headless, reports the server connected (Claude Code's init event)
//                or calls link_status and gets its own name back (trace event, not prose).
//   L3 behavior  for every ordered pair of apps, a fresh nonce: the sender sends PING-<nonce>, the
//                receiver replies PONG-<nonce>. Pass needs all four: both journal lines on the hub
//                (routing) and both link_wait results in the receivers' traces (consumption).
// Statuses are PASS, FAIL and BLOCKED (cannot run: missing login, binary). Only PASS is a pass.
// Every stderr line and every trace error that is not explained in KNOWN_NOISE below is an
// anomaly, and any anomaly makes the overall verdict FAIL.
//
// Usage: node scripts/verify-real-apps.mjs [--apps claude,codex,omp,antigravity] [--trials 2]
//          [--parallel 2] [--out DIR] [--layers 0,1,2,3]   (add 4 to test uninstall: destructive)
//          [--lifecycle path/to/agentlinx-x.y.z.tgz]   from a computer without AgentLinx: install in a
//          real terminal, run every layer, uninstall, and require every touched path back as it was
// Needs: a running room (`agentlinx up`), the apps wired (`agentlinx connect --apply`), the app
// binaries on PATH. Costs model usage: L2 runs one short session per app, L3 two per trial.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- setup

const argv = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
  return acc;
}, []));
const HOME = os.homedir();
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APPS = String(argv.apps || "claude,codex,omp,antigravity").split(",");
const TRIALS = Number(argv.trials || 2);
const PARALLEL = Number(argv.parallel || 2);
const LAYERS = new Set(String(argv.layers || "0,1,2,3").split(",").map(Number));
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = path.resolve(String(argv.out || path.join(os.tmpdir(), `agentlinx-verify-${STAMP}`)));
const ROOM_DIR = path.join(HOME, ".agentlinx", "rooms", "lab");
const APP_HOME = path.join(HOME, ".agentlinx", "app");
const EXPECTED_TOOLS = ["link_discover", "link_exec", "link_list", "link_rooms", "link_send", "link_send_file", "link_status", "link_wait"];
const SKILLS = ["agentlinx-setup", "agentlinx-coordination"];
fs.mkdirSync(path.join(OUT, "evidence"), { recursive: true });
fs.mkdirSync(path.join(OUT, "repos"), { recursive: true });

/** Stderr lines that are explained, with the explanation. Anything else is an anomaly. */
const KNOWN_NOISE = [
  { app: "codex", re: /^Reading additional input from stdin\.\.\.$/, cause: "codex exec prints this whenever stdin is not a TTY; stdin is /dev/null, so it reads EOF at once" },
  { app: "*", re: /^\[agentlinx-mcp\] serving \d+ room\(s\): [a-z0-9-]+$/, cause: "AgentLinx MCP server's startup line; it logs to stderr because stdout carries only JSON-RPC" },
];

const receipts = [];
const anomalies = [];
function record(r) {
  receipts.push(r);
  const mark = r.status === "PASS" ? "PASS   " : r.status === "BLOCKED" ? "BLOCKED" : "FAIL   ";
  process.stdout.write(`${mark} L${r.layer} ${r.app.padEnd(12)} ${r.check}${r.status === "PASS" ? "" : `: ${r.reason}`}\n`);
  return r.status === "PASS";
}
const evidence = (name, content) => {
  const file = path.join(OUT, "evidence", name);
  fs.writeFileSync(file, content);
  return path.relative(OUT, file);
};
const short = (s, n = 160) => String(s ?? "").replace(/\s+/g, " ").slice(0, n);

/** Run a command to completion; stdin is /dev/null. Saves stdout/stderr as evidence. */
function run(name, cmd, args, { cwd = OUT, env = process.env, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: String(err), ms: 0, timedOut: false, files: [] });
      return;
    }
    const timer = setTimeout(() => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 3000); }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { stderr += `\n[spawn error] ${err.message}`; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const files = [evidence(`${name}.stdout`, stdout), evidence(`${name}.stderr`, stderr)];
      resolve({ code, signal, stdout, stderr, ms: Date.now() - started, timedOut: signal === "SIGTERM" || signal === "SIGKILL", files });
    });
  });
}

function scanStderr(app, source, stderr) {
  for (const line of String(stderr).split("\n").map((l) => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim()).filter(Boolean)) {
    const known = KNOWN_NOISE.find((k) => (k.app === app || k.app === "*") && k.re.test(line));
    if (!known) anomalies.push({ app, source, line: short(line, 300) });
  }
}

function freshRepo(name) {
  const dir = path.join(OUT, "repos", name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  return dir;
}

const which = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).stdout.trim() || null;
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const jsonLines = (text) => String(text).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

// ---------------------------------------------------------------- apps

const APP_DEFS = {
  claude: {
    bin: "claude",
    skillDirs: [path.join(HOME, ".claude", "skills")],
    entry: () => readJson(path.join(HOME, ".claude.json")).mcpServers?.agentlinx ?? null,
    headless: (prompt, { allowSend }) => ["claude", ["-p", "--model", "sonnet", "--output-format", "stream-json", "--verbose",
      // `--allowedTools` takes several values: without `--` it swallows the prompt as a tool name.
      ...(allowSend ? ["--allowedTools", "mcp__agentlinx"] : ["--max-turns", "3"]), "--", prompt]],
  },
  codex: {
    bin: "codex",
    skillDirs: [path.join(HOME, ".agents", "skills")],
    mustNotHaveSkills: [path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "skills")],
    entry: () => {
      const r = spawnSync("codex", ["mcp", "get", "agentlinx", "--json"], { encoding: "utf8", timeout: 30_000 });
      if (r.status !== 0) return null;
      const j = JSON.parse(r.stdout);
      return j.enabled ? { command: j.transport?.command, args: j.transport?.args } : null;
    },
    // Headless `codex exec` runs with approval policy "never", which refuses every MCP tool not
    // annotated read-only. The override is what a person does by choosing "always allow".
    headless: (prompt, { allowSend }) => ["codex", ["exec", "--json", "--skip-git-repo-check",
      ...(allowSend ? ["-c", 'mcp_servers.agentlinx.default_tools_approval_mode="approve"'] : []), prompt]],
  },
  omp: {
    bin: "omp",
    skillDirs: [path.join(HOME, ".omp", "agent", "skills")],
    entry: () => readJson(path.join(HOME, ".omp", "agent", "mcp.json")).mcpServers?.agentlinx ?? null,
    headless: (prompt) => ["omp", ["-p", "--mode", "json", "--no-session", prompt]],
  },
  antigravity: {
    bin: "agy",
    skillDirs: [path.join(HOME, ".gemini", "config", "skills")],
    entry: () => readJson(path.join(HOME, ".gemini", "config", "mcp_config.json")).mcpServers?.agentlinx ?? null,
    headless: (prompt) => ["agy", ["--dangerously-skip-permissions", "--output-format", "stream-json", "--print", prompt]],
    blockedBy: (out) => /Authentication required|not logged into Antigravity/i.test(out) ? "Antigravity is not signed in on this computer: run `agy` once and log in" : null,
  },
};

/** Normalised tool results from a headless trace: [{ tool, text, isError }]. */
function toolResults(app, stdout) {
  const ev = jsonLines(stdout);
  const out = [];
  if (app === "claude") {
    const names = new Map();
    for (const e of ev) {
      for (const c of e.message?.content ?? []) {
        if (c.type === "tool_use") names.set(c.id, c.name);
        if (c.type === "tool_result") {
          const text = typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n");
          out.push({ tool: names.get(c.tool_use_id) ?? "?", text, isError: c.is_error === true });
        }
      }
    }
  } else if (app === "codex") {
    for (const e of ev) {
      const it = e.item;
      if (e.type === "item.completed" && it?.type === "mcp_tool_call") {
        const text = (it.result?.content ?? []).map((x) => x.text ?? "").join("\n") + (it.result?.structured_content ? `\n${JSON.stringify(it.result.structured_content)}` : "");
        out.push({ tool: `${it.server}/${it.tool}`, text, isError: it.status !== "completed" || it.error != null, error: it.error });
      }
    }
  } else if (app === "omp") {
    // omp exposes MCP tools as commands inside its bash tool (`mcp__agentlinx_link_status ...`);
    // the arguments are on tool_execution_start only, so join start and end by toolCallId.
    const argsById = new Map();
    for (const e of ev) {
      if (e.type === "tool_execution_start") argsById.set(e.toolCallId, e.args);
      if (e.type === "tool_execution_end") {
        const text = (e.result?.content ?? []).map((x) => x.text ?? "").join("\n");
        const a = e.args ?? argsById.get(e.toolCallId) ?? {};
        const tool = e.toolName === "bash" ? String(a.command ?? "") : `${e.toolName} ${JSON.stringify(a)}`;
        out.push({ tool, text, isError: e.isError === true || e.result?.isError === true });
      }
    }
  } else {
    for (const e of ev) {
      const s = JSON.stringify(e);
      if (/tool/i.test(e.type ?? "") && /result|end|completed/i.test(s)) out.push({ tool: e.name ?? e.tool ?? e.toolName ?? "?", text: s, isError: /"is_?error"\s*:\s*true/i.test(s) });
    }
  }
  return out.map((r) => ({ ...r, link: (String(r.tool).match(/link_[a-z_]+/) ?? [null])[0] }));
}

/** Trace-level failures that are not tool results: model errors, non-success endings. */
function traceErrors(app, stdout) {
  const errs = [];
  for (const e of jsonLines(stdout)) {
    if (app === "claude" && e.type === "result" && (e.is_error || e.subtype !== "success")) errs.push(`result ${e.subtype}${e.is_error ? " (is_error)" : ""}: ${short(e.result, 200)}`);
    if (app === "omp" && e.type === "agent_end") {
      const last = e.messages?.at?.(-1);
      if (last?.stopReason === "error") errs.push(`stopReason error: ${short(last.errorMessage, 200)}`);
    }
    if (app === "codex" && (e.type === "error" || e.type === "turn.failed")) errs.push(short(JSON.stringify(e), 300));
  }
  return errs;
}

// ---------------------------------------------------------------- MCP client (for L1 and the observer)

function mcpClient(name, command, args, { cwd, env }) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let stderr = "";
  const badStdout = [];
  const waiting = new Map();
  let nextId = 1;
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { badStdout.push(line); continue; }
      if (msg?.jsonrpc !== "2.0") { badStdout.push(line); continue; }
      if (msg.id != null && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    }
  });
  const request = (method, params, timeoutMs = 20_000) => new Promise((resolve) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); resolve({ error: { message: `timeout after ${timeoutMs}ms` } }); }, timeoutMs);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  return {
    async init() {
      const r = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agentlinx-verify", version: "1" } });
      notify("notifications/initialized", {});
      return r;
    },
    request,
    call: (tool, a = {}, t) => request("tools/call", { name: tool, arguments: a }, t),
    get stderr() { return stderr; },
    badStdout,
    close() {
      return new Promise((resolve) => {
        child.once("close", () => { evidence(`${name}.stderr`, stderr); resolve(); });
        child.stdin.end();
        setTimeout(() => child.kill("SIGTERM"), 2000);
      });
    },
  };
}
const toolText = (r) => (r?.result?.content ?? []).map((c) => c.text ?? "").join("\n");

// ---------------------------------------------------------------- layers

// GUI apps often start MCP servers without the user's shell PATH. An empty folder as PATH proves
// the entry needs nothing from PATH (/usr/bin holds a node on some computers).
const EMPTY_BIN = path.join(OUT, "empty-bin");
fs.mkdirSync(EMPTY_BIN, { recursive: true });
const minimalEnv = { HOME, PATH: EMPTY_BIN, LANG: process.env.LANG || "C.UTF-8" };

async function layer0(app) {
  const def = APP_DEFS[app];
  if (!which(def.bin)) return record({ layer: 0, app, check: "app installed", status: "BLOCKED", reason: `${def.bin} is not on PATH`, attempted: `command -v ${def.bin}`, observed: "not found", evidence: [] });
  const version = spawnSync(def.bin, ["--version"], { encoding: "utf8", timeout: 20_000 }).stdout.trim().split("\n")[0];
  record({ layer: 0, app, check: `app installed (${short(version, 60)})`, status: "PASS", attempted: `${def.bin} --version`, observed: version, evidence: [] });
  let entry = null;
  try { entry = def.entry(); } catch (err) { entry = null; def.entryError = err.message; }
  def.resolved = entry;
  const ev = [evidence(`L0-${app}-entry.json`, JSON.stringify(entry, null, 2) ?? "null")];
  if (!entry) return record({ layer: 0, app, check: "MCP entry present", status: "FAIL", reason: def.entryError || "no `agentlinx` entry in the app's config", attempted: "read the app's config", observed: "absent", evidence: ev });
  const problems = [];
  if (!path.isAbsolute(entry.command ?? "")) problems.push(`command is not absolute: ${entry.command}`);
  else { try { fs.accessSync(entry.command, fs.constants.X_OK); } catch { problems.push(`command not executable: ${entry.command}`); } }
  const launcher = entry.args?.[0];
  if (!launcher || !path.isAbsolute(launcher) || !fs.existsSync(launcher)) problems.push(`launcher missing: ${launcher}`);
  else if (!fs.realpathSync(launcher).startsWith(fs.realpathSync(APP_HOME) + path.sep) && !fs.realpathSync(launcher).startsWith(REPO_ROOT + path.sep)) problems.push(`launcher outside ~/.agentlinx/app: ${fs.realpathSync(launcher)}`);
  if (JSON.stringify(entry.args?.slice(-3)) !== JSON.stringify(["--rooms", "--harness", app])) problems.push(`args end ${JSON.stringify(entry.args?.slice(-3))}`);
  record({ layer: 0, app, check: "MCP entry: absolute node + launcher that exist", status: problems.length ? "FAIL" : "PASS", reason: problems.join("; "), attempted: "inspect command and args", observed: `${entry.command} ${entry.args?.join(" ")}`, evidence: ev });

  const root = path.dirname(path.dirname(fs.existsSync(launcher ?? "") ? fs.realpathSync(launcher) : path.join(APP_HOME, "current", "bin", "x")));
  const skillProblems = [];
  for (const dir of def.skillDirs) {
    for (const s of SKILLS) {
      const got = path.join(dir, s, "SKILL.md");
      const want = path.join(root, "skills", s, "SKILL.md");
      if (!fs.existsSync(got)) skillProblems.push(`missing ${got}`);
      else if (fs.existsSync(want) && sha(got) !== sha(want)) skillProblems.push(`${got} differs from ${want}`);
    }
  }
  for (const dir of def.mustNotHaveSkills ?? []) for (const s of SKILLS) if (fs.existsSync(path.join(dir, s))) skillProblems.push(`duplicate copy at ${path.join(dir, s)} (the app would list it twice)`);
  return record({ layer: 0, app, check: "skills installed, byte-identical, not duplicated", status: skillProblems.length ? "FAIL" : "PASS", reason: skillProblems.join("; "), attempted: `sha256 of SKILL.md in ${def.skillDirs.join(", ")}`, observed: skillProblems.length ? skillProblems.join("; ") : "match", evidence: [] });
}

async function claudeHealth() {
  // Claude Code health-checks servers only in a folder it trusts. Use one it trusts; fail if none.
  const trusted = Object.entries(readJson(path.join(HOME, ".claude.json")).projects ?? {})
    .filter(([p, v]) => v?.hasTrustDialogAccepted && fs.existsSync(p) && !fs.existsSync(path.join(p, ".mcp.json")))
    .map(([p]) => p);
  if (!trusted.length) return record({ layer: 0, app: "claude", check: "`claude mcp get agentlinx` reports Connected", status: "BLOCKED", reason: "no trusted folder without its own .mcp.json; open `claude` in a project once and accept the trust prompt", attempted: "find a trusted folder in ~/.claude.json", observed: "none", evidence: [] });
  const r = await run("L0-claude-mcp-get", "claude", ["mcp", "get", "agentlinx"], { cwd: trusted[0], timeoutMs: 90_000 });
  scanStderr("claude", r.files[1], r.stderr);
  const ok = /Scope: User config/.test(r.stdout) && /Status: ✔ Connected/.test(r.stdout);
  return record({ layer: 0, app: "claude", check: "`claude mcp get agentlinx` reports Connected (user scope)", status: ok ? "PASS" : "FAIL", reason: short(r.stdout.match(/Status:.*$/m)?.[0] ?? r.stdout), attempted: `claude mcp get agentlinx (cwd ${trusted[0]})`, observed: short(r.stdout.match(/Status:.*$/m)?.[0]), evidence: r.files });
}

async function layer1(app) {
  const entry = APP_DEFS[app].resolved;
  if (!entry) return record({ layer: 1, app, check: "MCP handshake from the exact entry", status: "BLOCKED", reason: "no entry (L0)", attempted: "", observed: "", evidence: [] });
  const cwd = path.join(OUT, "repos", app, "probe");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  const expectName = `${app}-probe`;
  const c = mcpClient(`L1-${app}-server`, entry.command, entry.args, { cwd, env: minimalEnv });
  const init = await c.init();
  const list = await c.request("tools/list", {});
  const tools = (list.result?.tools ?? []).map((t) => t.name).sort();
  const missing = EXPECTED_TOOLS.filter((t) => !tools.includes(t));
  let status = null;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    status = await c.call("link_status", {});
    if (status.result?.structuredContent?.rooms?.[0]?.phase === "attached") break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const room = status?.result?.structuredContent?.rooms?.[0];
  await c.close();
  scanStderr(app, `L1-${app}-server.stderr`, c.stderr);
  const ev = [evidence(`L1-${app}.json`, JSON.stringify({ init, tools, status }, null, 2)), `evidence/L1-${app}-server.stderr`];
  record({ layer: 1, app, check: "initialize + tools/list with an empty PATH", status: init.result?.serverInfo && !missing.length ? "PASS" : "FAIL", reason: init.error ? short(init.error.message) : `missing tools: ${missing.join(", ")}`, attempted: `${entry.command} ${entry.args.join(" ")} (PATH=<empty folder>)`, observed: `${tools.length} tools: ${tools.join(" ")}`, evidence: ev });
  record({ layer: 1, app, check: "stdout carries only JSON-RPC frames", status: c.badStdout.length ? "FAIL" : "PASS", reason: `non-JSON-RPC stdout: ${short(c.badStdout[0])}`, attempted: "parse every stdout line", observed: `${c.badStdout.length} bad lines`, evidence: ev });
  const problems = [];
  if (room?.phase !== "attached") problems.push(`phase ${room?.phase ?? "none"}: ${short(room?.detail ?? toolText(status))}`);
  if (room?.terminalName !== expectName) problems.push(`name ${room?.terminalName} (expected ${expectName})`);
  if (room?.keyExchange !== "X25519MLKEM768") problems.push(`key exchange ${room?.keyExchange}`);
  return record({ layer: 1, app, check: `attached to room as ${expectName}, post-quantum`, status: problems.length ? "FAIL" : "PASS", reason: problems.join("; "), attempted: "link_status until attached (20s)", observed: short(toolText(status)), evidence: ev });
}

async function layer2(app) {
  const def = APP_DEFS[app];
  if (!which(def.bin)) return record({ layer: 2, app, check: "app loads AgentLinx headless", status: "BLOCKED", reason: `${def.bin} not on PATH`, attempted: "", observed: "", evidence: [] });
  const cwd = path.join(OUT, "repos", app, "load");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  const expectName = `${app}-load`;
  const prompt = app === "claude" ? "Reply with the word OK." : "Call the agentlinx link_status tool exactly once, then reply DONE.";
  const [cmd, args] = def.headless(prompt, { allowSend: false });
  const r = await run(`L2-${app}`, cmd, args, { cwd, timeoutMs: 180_000 });
  scanStderr(app, r.files[1], r.stderr);
  for (const e of traceErrors(app, r.stdout)) anomalies.push({ app, source: r.files[0], line: e });
  const blocked = def.blockedBy?.(r.stdout + r.stderr);
  if (blocked) return record({ layer: 2, app, check: "app loads AgentLinx headless", status: "BLOCKED", reason: blocked, attempted: `${cmd} ${short(args.join(" "), 80)}`, observed: short(r.stdout + r.stderr), evidence: r.files });
  if (app === "claude") {
    const init = jsonLines(r.stdout).find((e) => e.type === "system" && e.subtype === "init");
    const srv = init?.mcp_servers?.find((s) => s.name === "agentlinx");
    const tools = (init?.tools ?? []).filter((t) => t.startsWith("mcp__agentlinx__")).map((t) => t.slice(16));
    const skills = (init?.skills ?? []).filter((s) => SKILLS.includes(typeof s === "string" ? s : s?.name));
    const problems = [];
    if (srv?.status !== "connected") problems.push(`server status ${srv?.status ?? "absent"}`);
    if (srv?.source !== "user") problems.push(`source ${srv?.source}`);
    const missing = EXPECTED_TOOLS.filter((t) => !tools.includes(t));
    if (missing.length) problems.push(`tools missing: ${missing.join(", ")}`);
    if (skills.length !== SKILLS.length) problems.push(`skills seen: ${JSON.stringify(skills)}`);
    return record({ layer: 2, app, check: "init event: agentlinx connected, 8 tools, 2 skills", status: problems.length ? "FAIL" : "PASS", reason: problems.join("; "), attempted: "claude -p --output-format stream-json (system/init)", observed: `status=${srv?.status} source=${srv?.source} tools=${tools.length} skills=${skills.length}`, evidence: r.files });
  }
  const calls = toolResults(app, r.stdout).filter((t) => t.link === "link_status");
  const good = calls.find((t) => !t.isError && t.text.includes(`attached as ${expectName}`));
  return record({ layer: 2, app, check: `link_status called in-app, returns "attached as ${expectName}"`, status: good ? "PASS" : "FAIL", reason: calls.length ? `results: ${short(calls.map((c) => c.text).join(" | "))}` : `no link_status call in the trace (exit ${r.code}${r.timedOut ? ", timed out" : ""})`, attempted: `${cmd} headless`, observed: good ? short(good.text, 100) : `${calls.length} link_status calls`, evidence: r.files });
}

async function observer() {
  const root = fs.realpathSync(path.join(APP_HOME, "current"));
  const c = mcpClient("observer", process.execPath, [path.join(root, "bin", "agentlinx-mcp.mjs"), "--rooms", "--harness", "verify"], { cwd: freshRepo("observer"), env: minimalEnv });
  await c.init();
  return c;
}

async function rosterHas(obs, name, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await obs.call("link_list", {});
    if (toolText(r).includes(name) || JSON.stringify(r.result?.structuredContent ?? {}).includes(`"${name}"`)) return true;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return false;
}

function journalSince(ts) {
  const dir = path.join(ROOM_DIR, "journal");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("lab.jsonl")).map((f) => path.join(dir, f)) : [];
  return files.flatMap((f) => jsonLines(fs.readFileSync(f, "utf8"))).filter((e) => e.ts >= ts);
}

async function trial(obs, sender, receiver, n) {
  const id = crypto.randomBytes(2).toString("hex");
  const nonce = crypto.randomBytes(4).toString("hex");
  const sRepo = freshRepo(`tx${id}`);
  const rRepo = freshRepo(`rx${id}`);
  const sName = `${sender}-tx${id}`;
  const rName = `${receiver}-rx${id}`;
  const tag = `L3-${sender}-to-${receiver}-${n}`;
  const started = Date.now();
  const rPrompt = "You are verifying AgentLinx. Use only the agentlinx MCP tools; run no other commands and edit no files. "
    + "Call link_wait with timeoutSec 50. If it returns no messages, call it again, at most 5 calls in total. "
    + "When a message starting with PING- arrives, reply to its sender with link_send, text exactly PONG- followed by the same suffix (for PING-12ab reply PONG-12ab). Then stop.";
  const sPrompt = `You are verifying AgentLinx. Use only the agentlinx MCP tools; run no other commands and edit no files. `
    + `1) Call link_send to the agent named ${rName} with exactly the text PING-${nonce}. `
    + `2) Call link_wait with timeoutSec 50, at most 3 calls, until a message from ${rName} arrives. Then stop.`;
  const [rc, ra] = APP_DEFS[receiver].headless(rPrompt, { allowSend: true });
  const rRun = run(`${tag}-receiver-${receiver}`, rc, ra, { cwd: rRepo, timeoutMs: 330_000 });
  const ready = await rosterHas(obs, rName, 90_000);
  let sRes = null;
  if (ready) {
    const [sc, sa] = APP_DEFS[sender].headless(sPrompt, { allowSend: true });
    sRes = await run(`${tag}-sender-${sender}`, sc, sa, { cwd: sRepo, timeoutMs: 300_000 });
  }
  const rRes = await rRun;
  for (const [app, res] of [[receiver, rRes], [sender, sRes]]) {
    if (!res) continue;
    scanStderr(app, res.files[1], res.stderr);
    for (const e of traceErrors(app, res.stdout)) anomalies.push({ app, source: res.files[0], line: e });
    for (const t of toolResults(app, res.stdout)) if (t.isError) anomalies.push({ app, source: res.files[0], line: `tool error ${t.tool}: ${short(t.text || JSON.stringify(t.error), 240)}` });
  }
  const j = journalSince(started);
  const ev = [evidence(`${tag}-journal.json`, JSON.stringify(j, null, 2)), ...rRes.files, ...(sRes?.files ?? [])];
  const oracles = {
    receiverOnline: ready,
    journalPing: j.some((e) => e.from === sName && e.to === rName && e.text === `PING-${nonce}` && e.outcome === "delivered"),
    receiverGotPing: toolResults(receiver, rRes.stdout).some((t) => t.link === "link_wait" && t.text.includes(`PING-${nonce}`)),
    journalPong: j.some((e) => e.from === rName && e.to === sName && e.text.includes(`PONG-${nonce}`) && e.outcome === "delivered"),
    senderGotPong: !!sRes && toolResults(sender, sRes.stdout).some((t) => t.link === "link_wait" && t.text.includes(`PONG-${nonce}`)),
  };
  const failed = Object.entries(oracles).filter(([, v]) => !v).map(([k]) => k);
  return record({ layer: 3, app: `${sender}→${receiver}`, check: `trial ${n}: PING-${nonce} / PONG-${nonce}`, status: failed.length ? "FAIL" : "PASS", reason: `failed oracles: ${failed.join(", ")}`, attempted: `${sName} → ${rName}`, observed: JSON.stringify(oracles), evidence: ev });
}

// ---------------------------------------------------------------- L4 uninstall (opt-in: destructive)

/** Each app's MCP table with our entry removed, for comparing before and after uninstall. */
function othersSnapshot(app) {
  try {
    if (app === "claude") return readJson(path.join(HOME, ".claude.json")).mcpServers ?? {};
    if (app === "codex") {
      const r = spawnSync("codex", ["mcp", "list", "--json"], { encoding: "utf8", timeout: 30_000 });
      return Object.fromEntries(JSON.parse(r.stdout).map((e) => [e.name, e.transport]));
    }
    if (app === "omp") return readJson(path.join(HOME, ".omp", "agent", "mcp.json")).mcpServers ?? {};
    if (app === "antigravity") return readJson(path.join(HOME, ".gemini", "config", "mcp_config.json")).mcpServers ?? {};
  } catch { return {}; }
  return {};
}
const withoutOurs = (table) => Object.fromEntries(Object.entries(table).filter(([k]) => k !== "agentlinx"));

async function layer4() {
  const before = Object.fromEntries(APPS.map((a) => [a, othersSnapshot(a)]));
  const cli = path.join(fs.realpathSync(path.join(APP_HOME, "current")), "bin", "agentlinx.mjs");
  const r = await run("L4-uninstall", process.execPath, [cli, "uninstall", "--yes", "--json"], { timeoutMs: 120_000 });
  scanStderr("uninstall", r.files[1], r.stderr);
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch {}
  record({ layer: 4, app: "uninstall", check: "uninstall --yes exits 0 with ok:true", status: r.code === 0 && doc?.ok === true ? "PASS" : "FAIL", reason: `exit ${r.code}: ${short(r.stdout || r.stderr)}`, attempted: "agentlinx uninstall --yes --json", observed: short(r.stdout), evidence: r.files });
  for (const app of APPS) {
    const after = othersSnapshot(app);
    const problems = [];
    if ("agentlinx" in after) problems.push("agentlinx entry still present");
    if (JSON.stringify(withoutOurs(before[app])) !== JSON.stringify(withoutOurs(after))) problems.push("another server's entry changed");
    for (const dir of APP_DEFS[app].skillDirs) for (const sk of SKILLS) if (fs.existsSync(path.join(dir, sk))) problems.push(`skill left: ${path.join(dir, sk)}`);
    record({ layer: 4, app, check: "entry and skills removed, other entries untouched", status: problems.length ? "FAIL" : "PASS", reason: problems.join("; "), attempted: "compare MCP tables before/after", observed: `${Object.keys(before[app]).length} → ${Object.keys(after).length} entries`, evidence: [evidence(`L4-${app}.json`, JSON.stringify({ before: before[app], after }, null, 2))] });
  }
  let alive = false;
  try { process.kill(readJson(path.join(ROOM_DIR, "up.json")).pid, 0); alive = true; } catch {}
  record({ layer: 4, app: "uninstall", check: "room stopped and ~/.agentlinx/app removed", status: !alive && !fs.existsSync(APP_HOME) ? "PASS" : "FAIL", reason: `room alive=${alive}, app dir exists=${fs.existsSync(APP_HOME)}`, attempted: "pid check, stat", observed: `alive=${alive}`, evidence: [] });
}

// ---------------------------------------------------------------- lifecycle (opt-in: --lifecycle <tarball>)

/** AgentLinx's own data, which a plain `uninstall` keeps on purpose (only --purge deletes it). */
const KEPT_BY_DESIGN = new Set([".agentlinx", ".agentlinx/identity", ".agentlinx/rooms", ".agentlinx/audit.log", ".config/agentlinx", ".config/agentlinx/rooms.json"]);
function keptSnapshot() {
  const out = new Set();
  for (const top of [".agentlinx", ".config/agentlinx"]) {
    const abs = path.join(HOME, top);
    if (!fs.existsSync(abs)) continue;
    out.add(top);
    for (const e of fs.readdirSync(abs)) out.add(`${top}/${e}`);
  }
  return out;
}

/** Every path AgentLinx may touch, as { relPath: "dir" | sha256 } (Claude's file: its mcpServers only). */
function touchedSnapshot() {
  // Only paths AgentLinx writes. Apps write next to them (Claude Code's skills/synced, Codex's
  // own skills, Antigravity's projects): those are theirs and are left out by name, not allowlisted.
  const roots = [
    [".codex/config.toml"], [".codex/skills", /^agentlinx-/], [".claude/skills", /^agentlinx-/],
    [".agents"], [".gemini/config/mcp_config.json"], [".gemini/config/mcp_config.json.before-agentlinx"], [".gemini/config/skills"],
    [".omp/agent/mcp.json"], [".omp/agent/mcp.json.before-agentlinx"], [".omp/agent/skills"],
    [".config/opencode/opencode.json"], [".config/opencode/opencode.json.before-agentlinx"],
    [".pi"], [".cursor/mcp.json"], [".config/Claude/claude_desktop_config.json"],
    [".agentlinx/app"], [".agentlinx/created.json"],
  ];
  const snap = {};
  const walk = (abs, depth, only) => {
    let st;
    try { st = fs.lstatSync(abs); } catch { return; }
    const rel = path.relative(HOME, abs);
    if (st.isDirectory()) {
      if (!only) snap[rel] = "dir";
      if (depth < 5) for (const e of fs.readdirSync(abs)) if (!only || only.test(e)) walk(path.join(abs, e), depth + 1, null);
    } else if (st.isFile()) snap[rel] = sha(abs);
    else snap[rel] = "other";
  };
  for (const [r, only] of roots) walk(path.join(HOME, r), 0, only ?? null);
  try { snap[".claude.json#mcpServers"] = JSON.stringify(readJson(path.join(HOME, ".claude.json")).mcpServers ?? {}); } catch {}
  return snap;
}

async function installViaTerminal(tarball) {
  // What a person does: `npx -y agentlinx up` in a terminal and answers the one question "y".
  const cmd = `printf 'y\\n' | script -qec ${JSON.stringify(`npx -y --package=${tarball} agentlinx up --detach`)} /dev/null`;
  const r = await run("LC-install", "sh", ["-c", cmd], { timeoutMs: 300_000 });
  const out = r.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const expected = APPS.filter((a) => which(APP_DEFS[a].bin));
  const missing = expected.filter((a) => !new RegExp(`added\\s+${{ claude: "Claude Code", codex: "Codex", omp: "omp", antigravity: "Antigravity" }[a]}`).test(out));
  const up = /room "lab" is up/.test(out);
  // npx caches by package spec: prove the copy that runs is the tarball under test, not a stale one.
  const fromTar = spawnSync("tar", ["-xzOf", tarball, "package/bin/omp-link.mjs"], { maxBuffer: 64 << 20 }).stdout;
  const installedFile = path.join(APP_HOME, "current", "bin", "omp-link.mjs");
  const same = fs.existsSync(installedFile) && fromTar?.length > 0 && crypto.createHash("sha256").update(fromTar).digest("hex") === sha(installedFile);
  record({ layer: 5, app: "install", check: "installed copy is byte-identical to the tarball under test", status: same ? "PASS" : "FAIL", reason: "~/.agentlinx/app/current/bin/omp-link.mjs differs from the tarball (stale npx cache or old version folder)", attempted: "sha256 tar member vs installed file", observed: String(same), evidence: [] });
  record({ layer: 5, app: "install", check: "`npx -y agentlinx up` in a terminal, answer y: every app added, room up", status: !missing.length && up ? "PASS" : "FAIL", reason: `${missing.length ? `not added: ${missing.join(", ")}` : ""}${up ? "" : " room not up"}`, attempted: "script(1) pty, stdin 'y'", observed: short(out.match(/Found:.*$/m)?.[0] ?? out, 200), evidence: r.files });
  return !missing.length && up;
}

// ---------------------------------------------------------------- main

async function main() {
  const versions = {
    node: process.version, openssl: process.versions.openssl,
    agentlinx: fs.existsSync(path.join(APP_HOME, "current", "package.json")) ? readJson(path.join(APP_HOME, "current", "package.json")).version : null,
  };
  process.stdout.write(`AgentLinx real-app verification → ${OUT}\n`);
  let before = null;
  let keptBefore = null;
  if (argv.lifecycle) {
    const tarball = path.resolve(String(argv.lifecycle));
    if (fs.existsSync(APP_HOME) || fs.existsSync(path.join(ROOM_DIR, "up.json"))) {
      record({ layer: 5, app: "install", check: "starts from a computer without AgentLinx installed", status: "BLOCKED", reason: "~/.agentlinx/app or a running room exists: run `agentlinx uninstall` first", attempted: "stat", observed: "installed", evidence: [] });
      return finish(versions);
    }
    before = touchedSnapshot();
    keptBefore = keptSnapshot();
    evidence("LC-before.json", JSON.stringify(before, null, 2));
    if (!(await installViaTerminal(tarball))) return finish(versions);
    LAYERS.add(4);
    versions.agentlinx = readJson(path.join(APP_HOME, "current", "package.json")).version;
  }
  const upFile = path.join(ROOM_DIR, "up.json");
  let pidAlive = false;
  try { process.kill(readJson(upFile).pid, 0); pidAlive = true; } catch {}
  if (!record({ layer: 0, app: "room", check: "room \"lab\" is running", status: pidAlive ? "PASS" : "FAIL", reason: `no live hub (${upFile})`, attempted: "up.json pid alive", observed: String(pidAlive), evidence: [] })) return finish(versions);

  if (LAYERS.has(0)) {
    for (const app of APPS) await layer0(app);
    if (APPS.includes("claude")) await claudeHealth();
  } else for (const app of APPS) { try { APP_DEFS[app].resolved = APP_DEFS[app].entry(); } catch {} }
  if (LAYERS.has(1)) for (const app of APPS) await layer1(app);
  const loaded = [];
  if (LAYERS.has(2)) {
    for (const app of APPS) if (await layer2(app)) loaded.push(app);
  } else loaded.push(...APPS);
  if (LAYERS.has(3)) {
    for (const app of APPS.filter((a) => !loaded.includes(a))) record({ layer: 3, app, check: "message round trips", status: "BLOCKED", reason: "did not load in L2", attempted: "", observed: "", evidence: [] });
    const obs = await observer();
    await rosterHas(obs, "verify-observer", 20_000);
    // The CLI a person runs next to `up`: it must see the room and the agents in it.
    const cli = path.join(fs.realpathSync(path.join(APP_HOME, "current")), "bin", "agentlinx.mjs");
    const peersRun = await run("L3-cli-peers", process.execPath, [cli, "peers", "--json"], { timeoutMs: 60_000 });
    let peersDoc = null;
    try { peersDoc = JSON.parse(peersRun.stdout); } catch {}
    const peerNames = (peersDoc?.peers ?? []).map((t) => t.name);
    record({ layer: 3, app: "cli", check: "`agentlinx peers` after `up` lists a connected agent", status: peersDoc?.connected && peerNames.includes("verify-observer") ? "PASS" : "FAIL", reason: short(peersDoc?.error ?? peersRun.stdout ?? peersRun.stderr), attempted: "agentlinx peers --json", observed: peerNames.join(", "), evidence: peersRun.files });
    const statusRun = await run("L3-cli-status", process.execPath, [cli, "status"], { timeoutMs: 60_000 });
    const statusOk = /^AgentLinx v/m.test(statusRun.stdout) && /Room\s+: "lab"/.test(statusRun.stdout) && /- verify-observer/.test(statusRun.stdout) && !/omp-link/.test(statusRun.stdout);
    record({ layer: 3, app: "cli", check: "`agentlinx status` names the room and its agents, no omp-link text", status: statusOk ? "PASS" : "FAIL", reason: short(statusRun.stdout, 240), attempted: "agentlinx status", observed: short(statusRun.stdout.match(/Agents.*$/m)?.[0]), evidence: statusRun.files });
    scanStderr("cli", peersRun.files[1], peersRun.stderr);
    scanStderr("cli", statusRun.files[1], statusRun.stderr);
    const jobs = [];
    for (const s of loaded) for (const r of loaded) if (s !== r) for (let n = 1; n <= TRIALS; n++) jobs.push([s, r, n]);
    const queue = [...jobs];
    await Promise.all(Array.from({ length: Math.max(1, PARALLEL) }, async () => {
      while (queue.length) { const [s, r, n] = queue.shift(); await trial(obs, s, r, n); }
    }));
    await obs.close();
    scanStderr("observer", "evidence/observer.stderr", obs.stderr);
  }
  if (LAYERS.has(4)) await layer4();
  if (before) {
    const after = touchedSnapshot();
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const diff = keys.filter((k) => before[k] !== after[k]).map((k) => `${k}: ${before[k] === undefined ? "added" : after[k] === undefined ? "removed" : "changed"}`);
    const newKept = [...keptSnapshot()].filter((k) => !keptBefore.has(k));
    const unexpected = newKept.filter((k) => !KEPT_BY_DESIGN.has(k));
    record({ layer: 5, app: "uninstall", check: "what uninstall keeps is only AgentLinx's own data (keys, transcripts, room list)", status: unexpected.length ? "FAIL" : "PASS", reason: `unexpected: ${unexpected.join(", ")}`, attempted: "~/.agentlinx and ~/.config/agentlinx before install vs after uninstall", observed: newKept.length ? `created and kept: ${newKept.join(", ")}` : "nothing new kept", evidence: [] });
    record({ layer: 5, app: "uninstall", check: "every touched path is exactly as before install", status: diff.length ? "FAIL" : "PASS", reason: diff.slice(0, 12).join("; "), attempted: "snapshot before install vs after uninstall", observed: `${keys.length} paths compared, ${diff.length} differ`, evidence: [evidence("LC-after.json", JSON.stringify(after, null, 2)), "evidence/LC-before.json"] });
  }
  return finish(versions);
}

function finish(versions) {
  const counts = receipts.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
  const verdict = !counts.FAIL && !counts.BLOCKED && !anomalies.length ? "PASS" : "FAIL";
  const report = { verdict, counts, anomalies: anomalies.length, versions, apps: APPS, trials: TRIALS, layers: [...LAYERS], out: OUT, receipts, anomalyList: anomalies };
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  const md = [
    `# AgentLinx real-app verification: ${verdict}`, "",
    `${new Date().toISOString()} · node ${versions.node} (OpenSSL ${versions.openssl}) · agentlinx ${versions.agentlinx} · apps ${APPS.join(", ")} · ${TRIALS} trials per pair`, "",
    `PASS ${counts.PASS ?? 0} · FAIL ${counts.FAIL ?? 0} · BLOCKED ${counts.BLOCKED ?? 0} · unexplained anomalies ${anomalies.length}`, "",
    "| L | App | Check | Status | Observed / reason | Evidence |", "|---|---|---|---|---|---|",
    ...receipts.map((r) => `| ${r.layer} | ${r.app} | ${r.check} | ${r.status} | ${short(r.status === "PASS" ? r.observed : r.reason, 200).replace(/\|/g, "\\|")} | ${(r.evidence ?? []).map((e) => e.replace(/^evidence\//, "")).join("<br>")} |`),
    "", "## Anomalies (unexplained output; each one fails the run until explained or fixed)", "",
    ...(anomalies.length ? anomalies.map((a) => `- **${a.app}** (${a.source}): ${a.line.replace(/\|/g, "\\|")}`) : ["None."]),
    "", "## Not covered by this run (a PASS says nothing about these)", "",
    "- Interactive sessions: every L2/L3 session is headless with permission pre-granted (Claude Code `--allowedTools mcp__agentlinx`; Codex `default_tools_approval_mode=\"approve\"`, which a person grants by choosing always-allow). A person's first `link_send` in an interactive session shows the app's approval prompt.",
    "- A second computer (join over the network), macOS, Windows.",
    "- The npm registry package: this run installs from a local tarball.",
    "- Apps not installed here or not signed in (see BLOCKED rows).",
    "", "## Explained noise (not counted)", "", ...KNOWN_NOISE.map((k) => `- ${k.app}: \`${k.re.source}\` — ${k.cause}`),
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "report.md"), `${md}\n`);
  process.stdout.write(`\n${verdict}: PASS ${counts.PASS ?? 0}, FAIL ${counts.FAIL ?? 0}, BLOCKED ${counts.BLOCKED ?? 0}, anomalies ${anomalies.length}\nReport: ${path.join(OUT, "report.md")}\n`);
  process.exitCode = verdict === "PASS" ? 0 : 1;
}

main().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exitCode = 2; });
