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
// PASS* is a trial that delivered after the model made a wrong tool call and corrected it itself
// (MODEL_MISUSE below: an unknown command, a missing or misnamed argument). Those are reported
// with their rate and cause and do not fail the run (owner decision, 2026-12-06). Any other tool
// error could be AgentLinx's own and is an anomaly. Every stderr line and every trace error that
// is not explained in KNOWN_NOISE below is an anomaly, and any anomaly makes the verdict FAIL.
// The verdict says PASS only for the full scope (layers 0-3, every default app); anything less is
// at best PARTIAL PASS. An interrupted or crashed run still writes its report (ABORTED / ERROR),
// and every receipt is appended to receipts.jsonl the moment it is made.
// Controls run with L3, so the oracles are seen both ways on every run: a scripted round trip
// through the room with no model must pass every journal oracle, and a real sender whose
// receiver does not exist must fail them. `--self-test [run dir]` (no model) replays the oracles
// on a finished run's evidence, then on corrupted copies of it, and requires each corruption to
// flip the oracle it targets.
//
// Usage: node scripts/verify-real-apps.mjs [--apps claude,codex,omp,antigravity] [--trials 3]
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
const DEFAULT_APPS = ["claude", "codex", "omp", "antigravity"];
const APPS = String(argv.apps || DEFAULT_APPS.join(",")).split(",");
const TRIALS = Number(argv.trials || 3);
const REQUIRED_LAYERS = [0, 1, 2, 3];
const PARALLEL = Number(argv.parallel || 2);
const LAYERS = new Set(String(argv.layers || "0,1,2,3").split(",").map(Number));
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
// Evidence lives in a durable folder outside every project: agents started in a test repo read
// instructions (CLAUDE.md, AGENTS.md) from parent folders, so a run inside this repo would feed
// them AgentLinx's own project rules. See projectAbove() below.
const RUNS_DIR = path.join(HOME, ".cache", "agentlinx-verify");
const OUT = path.resolve(String(argv.out || path.join(RUNS_DIR, STAMP)));
const ROOM_DIR = path.join(HOME, ".agentlinx", "rooms", "lab");
const APP_HOME = path.join(HOME, ".agentlinx", "app");
const EXPECTED_TOOLS = ["link_discover", "link_exec", "link_list", "link_rooms", "link_send", "link_send_file", "link_status", "link_wait"];
const SKILLS = ["agentlinx-setup", "agentlinx-coordination"];
fs.mkdirSync(path.join(OUT, "evidence"), { recursive: true });
fs.mkdirSync(path.join(OUT, "repos"), { recursive: true });

/** Stderr lines that are explained, with the explanation. Anything else is an anomaly. */
const KNOWN_NOISE = [
  { app: "codex", re: /^Reading additional input from stdin\.\.\.$/, cause: "codex exec prints this whenever stdin is not a TTY; stdin is /dev/null, so it reads EOF at once", hits: 0 },
  { app: "*", re: /^\[agentlinx-mcp\] serving \d+ room\(s\): [a-z0-9-]+$/, cause: "AgentLinx MCP server's startup line; it logs to stderr because stdout carries only JSON-RPC", hits: 0 },
];
const appsThatRan = new Set();
const notCovered = [];

/** The nearest parent folder of `dir` that holds agent instructions or a repo, or null. */
function projectAbove(dir) {
  for (let d = path.dirname(dir); d !== path.dirname(d); d = path.dirname(d)) {
    if (d === HOME) return null;
    for (const f of ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".git"]) if (fs.existsSync(path.join(d, f))) return path.join(d, f);
  }
  return null;
}

/**
 * Tool errors that are the model calling a tool wrongly, not AgentLinx failing: each pattern
 * names the cause. A trial that still delivers with only these is PASS*; anything else is an
 * anomaly. Matched against the error text the app recorded for the call.
 */
const MODEL_MISUSE = [
  { re: /: command not found/, cause: "ran a tool's short name as a shell command (apps that show MCP tools as commands need the full mcp__agentlinx_… name)" },
  { re: /missing required argument `[a-z_]+`/, cause: "left out a required argument (the app's own schema check)" },
  { re: /"[a-z_]+" is required and must be a non-empty string/, cause: "left out a required argument (AgentLinx's schema check)" },
  { re: /unknown (argument|option|flag)/i, cause: "passed an argument the tool does not take" },
  // The app refused a tool the model made up (omp, rc-6: "bashtool"). Only when the missing tool
  // is the one called and is not AgentLinx's: AgentLinx's own tools missing stays an anomaly.
  { re: /^(?!mcp__agentlinx)([A-Za-z][\w-]*) [\s\S]*\bTool \1 not found\b/, cause: "called a tool the app does not have (not an AgentLinx tool)" },
];
const recoveredLog = [];
function classifyToolError(t) {
  const text = `${t.tool} ${t.text ?? ""} ${t.error ? JSON.stringify(t.error) : ""}`;
  return MODEL_MISUSE.find((m) => m.re.test(text)) ?? null;
}

const receipts = [];
const anomalies = [];
function record(r) {
  r.at = new Date().toISOString();
  receipts.push(r);
  try { fs.appendFileSync(path.join(OUT, "receipts.jsonl"), `${JSON.stringify(r)}\n`); } catch {}
  const star = r.status === "PASS" && r.recovered?.length;
  const mark = star ? "PASS*  " : r.status === "PASS" ? "PASS   " : r.status === "BLOCKED" ? "BLOCKED" : "FAIL   ";
  process.stdout.write(`${mark} L${r.layer} ${r.app.padEnd(12)} ${r.check}${r.status === "PASS" ? (star ? ` (recovered: ${short(r.recovered.join(" | "), 160)})` : "") : `: ${r.reason}`}\n`);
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
    if (known) known.hits++;
    else anomalies.push({ app, source, line: short(line, 300) });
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
/** sha256 over every file in a folder (relative path and content), or null if it is missing. */
function dirSha(dir) {
  if (!fs.existsSync(dir)) return null;
  const h = crypto.createHash("sha256");
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) h.update(`${path.relative(dir, f)}\0`).update(fs.readFileSync(f)).update("\0"); } };
  walk(dir);
  return h.digest("hex");
}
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
  } else if (app === "antigravity") {
    // agy reports each tool step twice under one step_index: ACTIVE, then DONE or ERROR (an MCP
    // tool error is state ERROR with tool_info.error {type: "TOOL_ERROR", message}). MCP tools go
    // through its call_mcp_tool with {ServerName, ToolName, Arguments}. Checked against real agy
    // 1.5.25 traces: one link_status call, and a failed plus a successful link_send.
    for (const e of ev) {
      const st = e.event === "step_update" ? e.step_update : null;
      if (!st || st.step_type !== "tool" || st.state === "ACTIVE") continue;
      const info = st.tool_info ?? {};
      const p = info.parameters ?? {};
      const tool = st.tool_name === "call_mcp_tool" ? `${p.ServerName}/${p.ToolName}` : `${st.tool_name} ${JSON.stringify(p)}`;
      out.push({ tool, text: String(info.output ?? info.error?.message ?? ""), isError: st.state !== "DONE" || info.error != null, error: info.error });
    }
  } else {
    // No parser has been checked against a real trace from this app. Nothing from it can count:
    // see PARSER_VERIFIED.
    return [];
  }
  // Only a call to AgentLinx's own tool counts, named the way this app names it: a shell command
  // that merely mentions link_wait (`link_wait --help`, `echo link_wait`) is not a call.
  const own = { claude: /^mcp__agentlinx__(link_[a-z_]+)$/, codex: /^agentlinx\/(link_[a-z_]+)$/, omp: /^\s*mcp__agentlinx_(link_[a-z_]+)(\s|$)/, antigravity: /^agentlinx\/(link_[a-z_]+)$/ }[app];
  return out.map((r) => ({ ...r, link: (String(r.tool).match(own) ?? [null, null])[1] }));
}
/** Apps whose trace parser has been checked against real traces from that app. */
const PARSER_VERIFIED = new Set(["claude", "codex", "omp", "antigravity"]);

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
    if (app === "antigravity" && (e.event === "error" || (e.event === "result" && e.result?.status !== "SUCCESS"))) errs.push(short(JSON.stringify(e), 300));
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
  def.version = version;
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
  else if (!fs.realpathSync(launcher).startsWith(fs.realpathSync(APP_HOME) + path.sep) && (argv.lifecycle || !fs.realpathSync(launcher).startsWith(REPO_ROOT + path.sep))) problems.push(`launcher outside ~/.agentlinx/app: ${fs.realpathSync(launcher)}`);
  if (JSON.stringify(entry.args?.slice(-3)) !== JSON.stringify(["--rooms", "--harness", app])) problems.push(`args end ${JSON.stringify(entry.args?.slice(-3))}`);
  record({ layer: 0, app, check: "MCP entry: absolute node + launcher that exist", status: problems.length ? "FAIL" : "PASS", reason: problems.join("; "), attempted: "inspect command and args", observed: `${entry.command} ${entry.args?.join(" ")}`, evidence: ev });

  const root = path.dirname(path.dirname(fs.existsSync(launcher ?? "") ? fs.realpathSync(launcher) : path.join(APP_HOME, "current", "bin", "x")));
  const skillProblems = [];
  for (const dir of def.skillDirs) {
    for (const s of SKILLS) {
      const got = path.join(dir, s);
      const want = path.join(root, "skills", s);
      if (!fs.existsSync(path.join(want, "SKILL.md"))) skillProblems.push(`reference copy missing: ${want} (nothing to compare against)`);
      else if (!fs.existsSync(path.join(got, "SKILL.md"))) skillProblems.push(`missing ${got}`);
      else if (dirSha(got) !== dirSha(want)) skillProblems.push(`${got} differs from ${want} (whole folder compared)`);
    }
  }
  for (const dir of def.mustNotHaveSkills ?? []) for (const s of SKILLS) if (fs.existsSync(path.join(dir, s))) skillProblems.push(`duplicate copy at ${path.join(dir, s)} (the app would list it twice)`);
  return record({ layer: 0, app, check: "skills installed, byte-identical, not duplicated", status: skillProblems.length ? "FAIL" : "PASS", reason: skillProblems.join("; "), attempted: `sha256 of each skill folder in ${def.skillDirs.join(", ")}`, observed: skillProblems.length ? skillProblems.join("; ") : "match", evidence: [] });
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
  appsThatRan.add(app);
  def.models = new Set([...(def.models ?? []), ...[...r.stdout.matchAll(/"model":"([^"]+)"/g)].map((m) => m[1])]);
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
  if (!PARSER_VERIFIED.has(app)) return record({ layer: 2, app, check: "app loads AgentLinx headless", status: "BLOCKED", reason: `ran, but no trace parser has been checked against a real ${app} trace yet: read ${r.files[0]} and add one`, attempted: `${cmd} headless`, observed: short(r.stdout), evidence: r.files });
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

/**
 * The L3 oracles, from evidence only: the hub journal and the apps' own traces. Used by every
 * trial, by the controls, and by --self-test on recorded evidence.
 */
function evaluateTrial({ sender, receiver, sName, rName, nonce, journal, rStdout, sStdout }) {
  const delivered = (from, to, pred) => journal.some((e) => e.from === from && e.to === to && pred(String(e.text ?? "")) && e.outcome === "delivered");
  const gotIn = (app, stdout, needle) => stdout != null && toolResults(app, stdout).some((t) => t.link === "link_wait" && !t.isError && t.text.includes(needle));
  return {
    journalPing: delivered(sName, rName, (t) => t === `PING-${nonce}`),
    receiverGotPing: gotIn(receiver, rStdout, `PING-${nonce}`),
    journalPong: delivered(rName, sName, (t) => t.includes(`PONG-${nonce}`)),
    senderGotPong: gotIn(sender, sStdout, `PONG-${nonce}`),
  };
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
    + "When a message starting with PING- arrives, reply to its sender with link_send, message exactly PONG- followed by the same suffix (for PING-12ab reply PONG-12ab). Then stop.";
  const sPrompt = senderPrompt(rName, nonce);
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
    appsThatRan.add(app);
    scanStderr(app, res.files[1], res.stderr);
    for (const e of traceErrors(app, res.stdout)) anomalies.push({ app, source: res.files[0], line: e });
    for (const t of toolResults(app, res.stdout)) {
      if (!t.isError) continue;
      const misuse = classifyToolError(t);
      const line = `tool error ${short(t.tool, 120)}: ${short(t.text || JSON.stringify(t.error), 240)}`;
      if (misuse) recoveredLog.push({ app, source: res.files[0], line, cause: misuse.cause, tag });
      else anomalies.push({ app, source: res.files[0], line });
    }
  }
  const j = journalSince(started);
  const ev = [evidence(`${tag}-journal.json`, JSON.stringify(j, null, 2)), evidence(`${tag}-meta.json`, JSON.stringify({ sender, receiver, sName, rName, nonce }, null, 2)), ...rRes.files, ...(sRes?.files ?? [])];
  if (![sender, receiver].every((a) => PARSER_VERIFIED.has(a))) return record({ layer: 3, app: `${sender}→${receiver}`, check: `trial ${n}`, status: "BLOCKED", reason: "a trace parser for this app has not been checked against a real trace", attempted: `${sName} → ${rName}`, observed: "", evidence: ev });
  const oracles = { receiverOnline: ready, ...evaluateTrial({ sender, receiver, sName, rName, nonce, journal: j, rStdout: rRes.stdout, sStdout: sRes?.stdout ?? null }) };
  const failed = Object.entries(oracles).filter(([, v]) => !v).map(([k]) => k);
  const recovered = recoveredLog.filter((x) => x.tag === tag).map((x) => `${x.app}: ${short(x.line, 90)}`);
  return record({ layer: 3, app: `${sender}→${receiver}`, pair: `${sender}→${receiver}`, check: `trial ${n}: PING-${nonce} / PONG-${nonce}`, status: failed.length ? "FAIL" : "PASS", recovered, reason: `failed oracles: ${failed.join(", ")}`, attempted: `${sName} → ${rName}`, observed: JSON.stringify(oracles), evidence: ev });
}

const senderPrompt = (rName, nonce) => `You are verifying AgentLinx. Use only the agentlinx MCP tools; run no other commands and edit no files. `
  + `1) Call link_send to the agent named ${rName} with message exactly PING-${nonce}. `
  + `2) Call link_wait with timeoutSec 50, at most 3 calls, until a message from ${rName} arrives. Then stop.`;

/**
 * Reading a peer's repo, the claim "read each other's code" rests on: the app's model calls
 * link_exec read_file on a file only the observer's repo holds, and what the model was shown
 * (the tool result in the app's own trace) must contain the file's random content.
 */
async function readCheck(app) {
  const nonce = crypto.randomBytes(4).toString("hex");
  const file = `note-${nonce}.txt`;
  fs.writeFileSync(path.join(OUT, "repos", "observer", file), `READ-${nonce}\n`);
  const prompt = "You are verifying AgentLinx. Use only the agentlinx MCP tools; run no other commands and edit no files. "
    + `Call link_exec with to "verify-observer", action "read_file" and filePath "${file}". Then reply with the file's exact content.`;
  const [c, a] = APP_DEFS[app].headless(prompt, { allowSend: true });
  const r = await run(`L3-read-${app}`, c, a, { cwd: freshRepo(`read${nonce.slice(0, 4)}`), timeoutMs: 240_000 });
  appsThatRan.add(app);
  scanStderr(app, r.files[1], r.stderr);
  for (const e of traceErrors(app, r.stdout)) anomalies.push({ app, source: r.files[0], line: e });
  const calls = toolResults(app, r.stdout).filter((t) => t.link === "link_exec");
  for (const t of calls.filter((x) => x.isError)) {
    const misuse = classifyToolError(t);
    const line = `tool error ${short(t.tool, 120)}: ${short(t.text || JSON.stringify(t.error), 240)}`;
    if (misuse) recoveredLog.push({ app, source: r.files[0], line, cause: misuse.cause, tag: `L3-read-${app}` });
    else anomalies.push({ app, source: r.files[0], line });
  }
  const good = calls.find((t) => !t.isError && t.text.includes(`READ-${nonce}`));
  return record({ layer: 3, app, check: "reads a peer's file with link_exec: the result the model was shown holds the file's content", status: good ? "PASS" : "FAIL", reason: calls.length ? `link_exec results: ${short(calls.map((x) => x.text).join(" | "), 240)}` : `no link_exec call in the trace (exit ${r.code}${r.timedOut ? ", timed out" : ""})`, attempted: `${app} reads ${file} from verify-observer`, observed: good ? short(good.text, 100) : `${calls.length} link_exec calls`, evidence: r.files });
}

/** Control that must FAIL: a real sender, the same prompt, and a receiver that does not exist. */
async function negativeControl(sender) {
  const id = crypto.randomBytes(2).toString("hex");
  const nonce = crypto.randomBytes(4).toString("hex");
  const sName = `${sender}-tx${id}`;
  const rName = `${sender}-ghost${id}`;
  const started = Date.now();
  const [sc, sa] = APP_DEFS[sender].headless(senderPrompt(rName, nonce), { allowSend: true });
  const sRes = await run(`L3-control-noreceiver-${sender}`, sc, sa, { cwd: freshRepo(`tx${id}`), timeoutMs: 300_000 });
  scanStderr(sender, sRes.files[1], sRes.stderr);
  for (const e of traceErrors(sender, sRes.stdout)) anomalies.push({ app: sender, source: sRes.files[0], line: e });
  const j = journalSince(started);
  const o = evaluateTrial({ sender, receiver: sender, sName, rName, nonce, journal: j, rStdout: null, sStdout: sRes.stdout });
  const attempted = toolResults(sender, sRes.stdout).some((t) => t.link === "link_send");
  const ok = attempted && !o.journalPing && !o.senderGotPong;
  return record({ layer: 3, app: "control", check: `oracles reject a trial whose receiver does not exist (${sender} sends to ${rName})`, status: ok ? "PASS" : "FAIL", reason: attempted ? `oracles said ${JSON.stringify(o)}` : "the sender never called link_send, so the control proves nothing", attempted: `${sName} → ${rName}`, observed: JSON.stringify(o), evidence: [evidence("L3-control-noreceiver-journal.json", JSON.stringify(j, null, 2)), ...sRes.files] });
}

/** Control that must PASS: two scripted MCP clients do the round trip through the room, no model. */
async function positiveControl() {
  const id = crypto.randomBytes(2).toString("hex");
  const nonce = crypto.randomBytes(4).toString("hex");
  const root = fs.realpathSync(path.join(APP_HOME, "current"));
  const mk = (repo) => mcpClient(`L3-control-scripted-${repo}`, process.execPath, [path.join(root, "bin", "agentlinx-mcp.mjs"), "--rooms", "--harness", "verify"], { cwd: freshRepo(repo), env: minimalEnv });
  const a = mk(`ctla${id}`);
  const b = mk(`ctlb${id}`);
  const aName = `verify-ctla${id}`;
  const bName = `verify-ctlb${id}`;
  const started = Date.now();
  const steps = {};
  try {
    await a.init();
    await b.init();
    for (const c of [a, b]) for (let i = 0; i < 20; i++) { const s = await c.call("link_status", {}); if (s.result?.structuredContent?.rooms?.[0]?.phase === "attached") break; await new Promise((r) => setTimeout(r, 500)); }
    const bWait = b.call("link_wait", { timeoutSec: 20 }, 30_000);
    steps.ping = toolText(await a.call("link_send", { room: "lab", to: bName, message: `PING-${nonce}` }));
    steps.bGot = toolText(await bWait);
    const aWait = a.call("link_wait", { timeoutSec: 20 }, 30_000);
    steps.pong = toolText(await b.call("link_send", { room: "lab", to: aName, message: `PONG-${nonce}` }));
    steps.aGot = toolText(await aWait);
  } finally {
    await a.close();
    await b.close();
    scanStderr("control", "control", a.stderr + b.stderr);
  }
  const j = journalSince(started);
  const o = {
    journalPing: j.some((e) => e.from === aName && e.to === bName && e.text === `PING-${nonce}` && e.outcome === "delivered"),
    receiverGotPing: String(steps.bGot).includes(`PING-${nonce}`),
    journalPong: j.some((e) => e.from === bName && e.to === aName && String(e.text).includes(`PONG-${nonce}`) && e.outcome === "delivered"),
    senderGotPong: String(steps.aGot).includes(`PONG-${nonce}`),
  };
  const failed = Object.entries(o).filter(([, v]) => !v).map(([k]) => k);
  return record({ layer: 3, app: "control", check: "a scripted round trip through the room (no model) passes every oracle", status: failed.length ? "FAIL" : "PASS", reason: `failed: ${failed.join(", ")}: ${short(JSON.stringify(steps), 240)}`, attempted: `${aName} ⇄ ${bName}`, observed: JSON.stringify(o), evidence: [evidence("L3-control-scripted.json", JSON.stringify({ steps, journal: j }, null, 2))] });
}

// ---------------------------------------------------------------- L4 uninstall (opt-in: destructive)

/** Each app's MCP table with our entry removed, for comparing before and after uninstall. */
function othersSnapshot(app) {
  // A config file that does not exist is an empty table (uninstall deletes a file it created).
  // One that exists but cannot be read or parsed is not: comparing {} with {} would pass blind.
  const table = (file, key = "mcpServers") => {
    if (!fs.existsSync(file)) return {};
    const raw = fs.readFileSync(file, "utf8");
    return raw.trim() === "" ? {} : (JSON.parse(raw)[key] ?? {});
  };
  try {
    if (app === "claude") return table(path.join(HOME, ".claude.json"));
    if (app === "codex") {
      const r = spawnSync("codex", ["mcp", "list", "--json"], { encoding: "utf8", timeout: 30_000 });
      if (r.status !== 0) throw new Error(`codex mcp list exited ${r.status}: ${short(r.stderr)}`);
      return Object.fromEntries(JSON.parse(r.stdout).map((e) => [e.name, e.transport]));
    }
    if (app === "omp") return table(path.join(HOME, ".omp", "agent", "mcp.json"));
    if (app === "antigravity") return table(path.join(HOME, ".gemini", "config", "mcp_config.json"));
    throw new Error(`no snapshot rule for ${app}`);
  } catch (err) { return { __unreadable: String(err.message ?? err) }; }
}
const withoutOurs = (table) => Object.fromEntries(Object.entries(table).filter(([k]) => k !== "agentlinx"));

async function layer4() {
  const before = Object.fromEntries(APPS.map((a) => [a, othersSnapshot(a)]));
  // uninstall deletes up.json: read the hub's pid first, or "stopped" could not fail.
  let hubPid = null;
  try { hubPid = readJson(path.join(ROOM_DIR, "up.json")).pid; } catch {}
  const cli = path.join(fs.realpathSync(path.join(APP_HOME, "current")), "bin", "agentlinx.mjs");
  const r = await run("L4-uninstall", process.execPath, [cli, "uninstall", "--yes", "--json"], { timeoutMs: 120_000 });
  scanStderr("uninstall", r.files[1], r.stderr);
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch {}
  record({ layer: 4, app: "uninstall", check: "uninstall --yes exits 0 with ok:true", status: r.code === 0 && doc?.ok === true ? "PASS" : "FAIL", reason: `exit ${r.code}: ${short(r.stdout || r.stderr)}`, attempted: "agentlinx uninstall --yes --json", observed: short(r.stdout), evidence: r.files });
  for (const app of APPS) {
    const after = othersSnapshot(app);
    const problems = [];
    for (const [when, t] of [["before", before[app]], ["after", after]]) if (t.__unreadable) problems.push(`could not read the table ${when}: ${t.__unreadable}`);
    if ("agentlinx" in after) problems.push("agentlinx entry still present");
    if (JSON.stringify(withoutOurs(before[app])) !== JSON.stringify(withoutOurs(after))) problems.push("another server's entry changed");
    if (Object.keys(withoutOurs(before[app])).length === 0) notCovered.push(`${app}: "other entries untouched" had nothing to compare (only AgentLinx's entry existed); tests/regression/one-command-up.test.mjs covers it in a temp HOME.`);
    for (const dir of APP_DEFS[app].skillDirs) for (const sk of SKILLS) if (fs.existsSync(path.join(dir, sk))) problems.push(`skill left: ${path.join(dir, sk)}`);
    record({ layer: 4, app, check: "entry and skills removed, other entries untouched", status: problems.length ? "FAIL" : "PASS", reason: problems.join("; "), attempted: "compare MCP tables before/after", observed: `${Object.keys(before[app]).length} → ${Object.keys(after).length} entries`, evidence: [evidence(`L4-${app}.json`, JSON.stringify({ before: before[app], after }, null, 2))] });
  }
  let alive = false;
  if (hubPid) { try { process.kill(hubPid, 0); alive = true; } catch {} }
  record({ layer: 4, app: "uninstall", check: "room stopped and ~/.agentlinx/app removed", status: hubPid && !alive && !fs.existsSync(APP_HOME) ? "PASS" : "FAIL", reason: hubPid ? `hub pid ${hubPid} alive=${alive}, app dir exists=${fs.existsSync(APP_HOME)}` : "no hub pid recorded before uninstall: nothing to check", attempted: "hub pid (read before uninstall) and stat", observed: `pid ${hubPid} alive=${alive}`, evidence: [] });
}

// ---------------------------------------------------------------- lifecycle (opt-in: --lifecycle <tarball>)

/** AgentLinx's own data, which a plain `uninstall` keeps on purpose (only --purge deletes it). */
const KEPT_BY_DESIGN = new Set([".agentlinx", ".agentlinx/identity", ".agentlinx/rooms", ".agentlinx/audit.log", ".config/agentlinx", ".config/agentlinx/rooms.json", ".local/state/agentlinx", ".local/state/agentlinx/logs"]);
/** Differences that are not AgentLinx's own writes, each with its cause. Listed, not failed. */
const EXPLAINED_DIFFS = [
  { key: ".claude.json#mcpServers", from: "<no key>", to: "{}", cause: "Claude Code's own `claude mcp add` creates the table and `claude mcp remove` leaves it empty; AgentLinx edits Claude Code only through those commands" },
];
function keptSnapshot() {
  const out = new Set();
  for (const top of [".agentlinx", ".config/agentlinx", ".local/state/agentlinx"]) {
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
    [".pi"], [".cursor/mcp.json"], [".cursor/mcp.json.before-agentlinx"],
    [".config/Claude/claude_desktop_config.json"], [".config/Claude/claude_desktop_config.json.before-agentlinx"],
    [".agentlinx/app"], [".agentlinx/created.json"],
    // What agy caches for each MCP server it starts; uninstall removes AgentLinx's.
    [".gemini/antigravity-cli/mcp", /^agentlinx$/],
    // Legacy state path: nothing AgentLinx runs for a user should write here.
    [".omp/audit.log"], [".omp/identity"],
  ];
  const snap = {};
  const walk = (abs, depth, only) => {
    let st;
    try { st = fs.lstatSync(abs); } catch { return; }
    const rel = path.relative(HOME, abs);
    if (st.isDirectory()) {
      if (!only) snap[rel] = "dir";
      if (depth < 8) for (const e of fs.readdirSync(abs)) if (!only || only.test(e)) walk(path.join(abs, e), depth + 1, null);
    } else if (st.isFile()) snap[rel] = sha(abs);
    else snap[rel] = "other";
  };
  for (const [r, only] of roots) walk(path.join(HOME, r), 0, only ?? null);
  // A missing key and an empty table are different states: compare them as such.
  try { const d = readJson(path.join(HOME, ".claude.json")); snap[".claude.json#mcpServers"] = "mcpServers" in d ? JSON.stringify(d.mcpServers) : "<no key>"; } catch (err) { snap[".claude.json#mcpServers"] = `<unreadable: ${err.message}>`; }
  return snap;
}

const INSTALL_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "agentlinx-install-cwd-"));
async function installViaTerminal(tarball) {
  // What a person does: `npx -y agentlinx up` in a terminal and answers the one question "y".
  const cmd = `printf 'y\\n' | script -qec ${JSON.stringify(`npx -y --package=${tarball} agentlinx up --detach`)} /dev/null`;
  // Outside every project: npx puts the current project's node_modules/.bin on PATH.
  const r = await run("LC-install", "sh", ["-c", cmd], { cwd: INSTALL_CWD, timeoutMs: 300_000 });
  const out = r.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const expected = APPS.filter((a) => which(APP_DEFS[a].bin));
  const missing = expected.filter((a) => !new RegExp(`^\\s*added\\s+${{ claude: "Claude Code", codex: "Codex", omp: "omp", antigravity: "Antigravity" }[a]}\\b`, "m").test(out));
  const up = /room "lab" is up/.test(out);
  // npx caches by package spec: prove the copy that runs is the tarball under test, every file of
  // it, not a stale one.
  const unpacked = path.join(OUT, "tarball");
  fs.mkdirSync(unpacked, { recursive: true });
  spawnSync("tar", ["-xzf", tarball, "-C", unpacked]);
  const pkgRoot = path.join(unpacked, "package");
  const installedRoot = fs.existsSync(path.join(APP_HOME, "current")) ? fs.realpathSync(path.join(APP_HOME, "current")) : null;
  const files = [];
  const walkFiles = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walkFiles(f); else if (e.isFile()) files.push(path.relative(pkgRoot, f)); } };
  if (fs.existsSync(pkgRoot)) walkFiles(pkgRoot);
  const differ = installedRoot ? files.filter((f) => !fs.existsSync(path.join(installedRoot, f)) || sha(path.join(installedRoot, f)) !== sha(path.join(pkgRoot, f))) : files;
  const same = files.length > 0 && installedRoot && differ.length === 0;
  record({ layer: 5, app: "install", check: "installed copy is byte-identical to the tarball under test (every file)", status: same ? "PASS" : "FAIL", reason: files.length ? `${differ.length} of ${files.length} files differ or are missing: ${differ.slice(0, 5).join(", ")}` : "the tarball has no files", attempted: "sha256 of each tarball file vs ~/.agentlinx/app/current", observed: `${files.length} files compared`, evidence: [] });
  record({ layer: 5, app: "install", check: "`npx -y agentlinx up` in a terminal, answer y: every app added, room up", status: !missing.length && up ? "PASS" : "FAIL", reason: `${missing.length ? `not added: ${missing.join(", ")}` : ""}${up ? "" : " room not up"}`, attempted: "script(1) pty, stdin 'y'", observed: short(out.match(/Found:.*$/m)?.[0] ?? out, 200), evidence: r.files });
  return !missing.length && up;
}

// ---------------------------------------------------------------- main

/** What exactly was tested: a version string alone is not unique. */
function identity() {
  const git = (args) => spawnSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8" }).stdout.trim();
  const apps = {};
  for (const app of APPS) {
    const def = APP_DEFS[app];
    const entry = def.resolved;
    let entryNode = null;
    if (entry?.command && path.isAbsolute(entry.command)) entryNode = spawnSync(entry.command, ["-p", "process.version + ' OpenSSL ' + process.versions.openssl"], { encoding: "utf8", timeout: 10_000 }).stdout.trim() || null;
    apps[app] = { binary: which(def.bin), version: def.version ?? null, entry: entry ? `${entry.command} ${(entry.args ?? []).join(" ")}` : null, entryNode, models: [...(def.models ?? [])] };
  }
  let codexConfigModel = null;
  try { codexConfigModel = fs.readFileSync(path.join(HOME, ".codex", "config.toml"), "utf8").match(/^model\s*=\s*"([^"]+)"/m)?.[1] ?? null; } catch {}
  if (apps.codex) apps.codex.configModel = codexConfigModel;
  return {
    repoCommit: git(["rev-parse", "HEAD"]) || null,
    repoDirty: git(["status", "--porcelain"]).split("\n").filter(Boolean).length,
    harnessSha256: sha(fileURLToPath(import.meta.url)),
    // The package under test, when there is one: the link from these results to a release.
    tarball: argv.lifecycle ? { file: path.basename(String(argv.lifecycle)), sha256: sha(path.resolve(String(argv.lifecycle))) } : null,
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    harnessNode: `${process.version} OpenSSL ${process.versions.openssl}`,
    permissions: "headless with AgentLinx tools pre-granted: Claude Code --allowedTools mcp__agentlinx; Codex default_tools_approval_mode=approve; omp and agy run without prompts",
    apps,
  };
}

/** Exact one-sided 95% lower bound on the per-trial success rate, from k of n. */
function lowerBound95(k, n) {
  if (n === 0) return 0;
  if (k === n) return Math.pow(0.05, 1 / n);
  const tail = (p) => { let s = 0; for (let i = k; i <= n; i++) { let c = 1; for (let j = 0; j < i; j++) c = (c * (n - j)) / (j + 1); s += c * p ** i * (1 - p) ** (n - i); } return s; };
  let lo = 0, hi = k / n;
  for (let it = 0; it < 60; it++) { const mid = (lo + hi) / 2; if (tail(mid) < 0.05) lo = mid; else hi = mid; }
  return lo;
}

async function main() {
  const versions = {
    node: process.version, openssl: process.versions.openssl,
    agentlinx: fs.existsSync(path.join(APP_HOME, "current", "package.json")) ? readJson(path.join(APP_HOME, "current", "package.json")).version : null,
  };
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => { finish(versions, "ABORTED"); process.exit(130); });
  process.stdout.write(`AgentLinx real-app verification → ${OUT}\n`);
  const above = projectAbove(path.join(OUT, "repos", "x"));
  if (!record({ layer: 0, app: "harness", check: "test repos sit outside every project (agents load parent CLAUDE.md/AGENTS.md)", status: above ? "FAIL" : "PASS", reason: `${above} is above the test repos: pass --out outside it`, attempted: "walk up from the repos folder", observed: above ?? "none", evidence: [] })) return finish(versions);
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
    // A second `up` changes nothing: no question, no edit, the running room reported.
    const once = touchedSnapshot();
    const again = await run("LC-up-again", "sh", ["-c", `script -qec ${JSON.stringify(`npx -y --package=${tarball} agentlinx up --detach`)} /dev/null < /dev/null`], { cwd: INSTALL_CWD, timeoutMs: 180_000 });
    const twice = touchedSnapshot();
    const changed = Object.keys({ ...once, ...twice }).filter((k) => once[k] !== twice[k]);
    const againOut = again.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    const quiet = changed.length === 0 && /already running/.test(againOut) && !/Add AgentLinx to them\?/.test(againOut);
    record({ layer: 5, app: "install", check: "a second `up` asks nothing, edits nothing, reports the running room", status: quiet ? "PASS" : "FAIL", reason: `${changed.length ? `changed: ${changed.slice(0, 6).join(", ")}; ` : ""}${short(againOut, 200)}`, attempted: "npx -y agentlinx up --detach, again", observed: short(againOut.match(/Room "lab".*$/m)?.[0] ?? againOut, 160), evidence: again.files });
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
    await positiveControl();
    for (const app of loaded.filter((a) => PARSER_VERIFIED.has(a))) await readCheck(app);
    const jobs = [];
    const verifiedLoaded = loaded.filter((a) => PARSER_VERIFIED.has(a));
    if (verifiedLoaded.length) jobs.push(["control", verifiedLoaded[0]]);
    for (const s of loaded) for (const r of loaded) if (s !== r) for (let n = 1; n <= TRIALS; n++) jobs.push([s, r, n]);
    const queue = [...jobs];
    await Promise.all(Array.from({ length: Math.max(1, PARALLEL) }, async () => {
      while (queue.length) {
        const [s, r, n] = queue.shift();
        if (s === "control") await negativeControl(r);
        else await trial(obs, s, r, n);
      }
    }));
    await obs.close();
    scanStderr("observer", "evidence/observer.stderr", obs.stderr);
  }
  if (LAYERS.has(4)) await layer4();
  if (before) {
    const after = touchedSnapshot();
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const changed = keys.filter((k) => before[k] !== after[k]);
    const explained = changed.map((k) => ({ k, e: EXPLAINED_DIFFS.find((x) => x.key === k && x.from === before[k] && x.to === after[k]) })).filter((x) => x.e);
    const diff = changed.filter((k) => !explained.some((x) => x.k === k)).map((k) => `${k}: ${before[k] === undefined ? "added" : after[k] === undefined ? "removed" : `changed (${short(before[k], 40)} → ${short(after[k], 40)})`}`);
    for (const x of explained) notCovered.push(`L5 explained difference ${x.k}: ${before[x.k]} → ${after[x.k]}. ${x.e.cause}.`);
    const newKept = [...keptSnapshot()].filter((k) => !keptBefore.has(k));
    const unexpected = newKept.filter((k) => !KEPT_BY_DESIGN.has(k));
    record({ layer: 5, app: "uninstall", check: "what uninstall keeps is only AgentLinx's own data (keys, transcripts, room list)", status: unexpected.length ? "FAIL" : "PASS", reason: `unexpected: ${unexpected.join(", ")}`, attempted: "~/.agentlinx and ~/.config/agentlinx before install vs after uninstall", observed: newKept.length ? `created and kept: ${newKept.join(", ")}` : "nothing new kept", evidence: [] });
    record({ layer: 5, app: "uninstall", check: "every touched path is exactly as before install", status: diff.length ? "FAIL" : "PASS", reason: diff.slice(0, 12).join("; "), attempted: "snapshot before install vs after uninstall", observed: `${keys.length} paths compared, ${diff.length} differ`, evidence: [evidence("LC-after.json", JSON.stringify(after, null, 2)), "evidence/LC-before.json"] });
  }
  return finish(versions);
}

// ---------------------------------------------------------------- self-test (no model)

/** Rewrite each JSON line of a trace with `fn(event)`; lines that are not JSON are kept. */
function mapTrace(stdout, fn) {
  return String(stdout ?? "").split("\n").map((l) => { try { const e = JSON.parse(l); fn(e); return JSON.stringify(e); } catch { return l; } }).join("\n");
}
/** Every AgentLinx tool result in the trace marked as failed, the way this app marks a failure. */
function markErrors(app, stdout) {
  return mapTrace(stdout, (e) => {
    if (app === "claude") for (const c of e.message?.content ?? []) if (c.type === "tool_result") c.is_error = true;
    if (app === "codex" && e.item?.type === "mcp_tool_call") e.item.status = "failed";
    if (app === "omp" && e.type === "tool_execution_end") e.isError = true;
    if (app === "antigravity" && e.step_update?.step_type === "tool" && e.step_update.state === "DONE") e.step_update.state = "ERROR";
  });
}
/** The same calls, but not to AgentLinx: another server's tool, or a shell line that only mentions it. */
function renameTools(app, stdout) {
  return mapTrace(stdout, (e) => {
    if (app === "claude") for (const c of e.message?.content ?? []) if (c.type === "tool_use") c.name = String(c.name).replace("mcp__agentlinx__", "mcp__other__");
    if (app === "codex" && e.item?.type === "mcp_tool_call") e.item.server = "other";
    if (app === "omp" && e.type === "tool_execution_start" && typeof e.args?.command === "string") e.args.command = `echo ${e.args.command}`;
    // omp 19.4.7 also calls MCP tools natively (toolName mcp__agentlinx_link_wait, not through
    // bash); without this the corruption left those calls alone and the self-test could not show
    // the oracle failing on them (5 of 288 checks on run rc-2).
    if (app === "omp" && (e.type === "tool_execution_start" || e.type === "tool_execution_end") && typeof e.toolName === "string") e.toolName = e.toolName.replace(/^mcp__agentlinx_/, "mcp__other_");
    if (app === "antigravity" && e.step_update?.tool_info?.parameters?.ServerName === "agentlinx") e.step_update.tool_info.parameters.ServerName = "other";
  });
}

function selfTest(dir) {
  let runDir = dir;
  if (!runDir) {
    const idx = path.join(RUNS_DIR, "index.jsonl");
    const runs = fs.existsSync(idx) ? jsonLines(fs.readFileSync(idx, "utf8")).filter((r) => (r.counts?.PASS ?? 0) > 0) : [];
    runDir = runs.at(-1)?.out ?? null;
  }
  if (!runDir || !fs.existsSync(path.join(runDir, "report.json"))) {
    process.stderr.write("self-test needs a finished run with passing L3 trials: --self-test <run dir>\n");
    process.exitCode = 2;
    return;
  }
  process.stdout.write(`AgentLinx oracle self-test on ${runDir} → ${OUT}\n`);
  const rep = readJson(path.join(runDir, "report.json"));
  const trials = rep.receipts.filter((r) => r.layer === 3 && r.status === "PASS" && /^trial \d+: PING-([0-9a-f]+) /.test(r.check));
  const ALL = ["journalPing", "receiverGotPing", "journalPong", "senderGotPong"];
  for (const r of trials) {
    const nonce = r.check.match(/PING-([0-9a-f]+)/)[1];
    const [sName, rName] = r.attempted.split(" → ");
    const [sender, receiver] = r.app.split("→");
    const file = (pred) => r.evidence.map((e) => path.join(runDir, e)).find((f) => pred(path.basename(f)) && fs.existsSync(f));
    const jf = file((b) => b.endsWith("-journal.json"));
    const rf = file((b) => b.includes(`-receiver-${receiver}.stdout`));
    const sf = file((b) => b.includes(`-sender-${sender}.stdout`));
    if (!jf || !rf || !sf) { record({ layer: "S", app: r.app, check: `${r.check}: evidence present`, status: "FAIL", reason: "journal or a trace is missing from the run", attempted: "read evidence", observed: "", evidence: [] }); continue; }
    const base = { sender, receiver, sName, rName, nonce, journal: readJson(jf), rStdout: fs.readFileSync(rf, "utf8"), sStdout: fs.readFileSync(sf, "utf8") };
    const other = nonce.split("").reverse().join("") === nonce ? `${nonce}0` : nonce.split("").reverse().join("");
    const swap = (t) => t.split(nonce).join(other);
    const cases = [
      ["the recorded evidence as it is", base, []],
      ["the nonce changed in both traces", { ...base, rStdout: swap(base.rStdout), sStdout: swap(base.sStdout) }, ["receiverGotPing", "senderGotPong"]],
      ["the ping line removed from the journal", { ...base, journal: base.journal.filter((e) => !(e.from === sName && e.to === rName)) }, ["journalPing"]],
      ["the pong line removed from the journal", { ...base, journal: base.journal.filter((e) => !(e.from === rName && e.to === sName)) }, ["journalPong"]],
      ["the journal lines held instead of delivered", { ...base, journal: base.journal.map((e) => ({ ...e, outcome: "held" })) }, ["journalPing", "journalPong"]],
      ["every link_wait result marked as a failure", { ...base, rStdout: markErrors(receiver, base.rStdout), sStdout: markErrors(sender, base.sStdout) }, ["receiverGotPing", "senderGotPong"]],
      ["the calls made to a tool that is not AgentLinx's", { ...base, rStdout: renameTools(receiver, base.rStdout), sStdout: renameTools(sender, base.sStdout) }, ["receiverGotPing", "senderGotPong"]],
      ["empty traces", { ...base, rStdout: "", sStdout: "" }, ["receiverGotPing", "senderGotPong"]],
    ];
    for (const [label, input, mustFail] of cases) {
      const o = evaluateTrial(input);
      const wrong = ALL.filter((k) => (mustFail.includes(k) ? o[k] : !o[k]));
      record({ layer: "S", app: r.app, check: `${r.check.split(":")[0]} (${nonce}), ${label}: ${mustFail.length ? `${mustFail.join(" + ")} must fail, the rest hold` : "every oracle holds"}`, status: wrong.length ? "FAIL" : "PASS", reason: `wrong: ${wrong.join(", ")} → ${JSON.stringify(o)}`, attempted: label, observed: JSON.stringify(o), evidence: [path.relative(runDir, jf), path.relative(runDir, rf), path.relative(runDir, sf)] });
    }
  }
  // The model-misuse list may excuse a wrong call only when AgentLinx itself did not fail.
  const misuseCases = [
    [{ tool: "bashtool", text: '{"command":"mcp__agentlinx_link_wait --help"}', error: "Tool bashtool not found" }, true],
    [{ tool: "mcp__agentlinx_link_send", text: '{"to":"x"}', error: "Tool mcp__agentlinx_link_send not found" }, false],
    [{ tool: "mcp__agentlinx_link_wait", text: "", error: "Tool bashtool not found" }, false],
    [{ tool: "link_send", text: "", error: "link_send: command not found" }, true],
    [{ tool: "mcp__agentlinx_link_send", text: "", error: "ECONNREFUSED 127.0.0.1:47900" }, false],
  ];
  for (const [t, excused] of misuseCases) {
    const got = !!classifyToolError(t);
    record({ layer: "S", app: "*", check: `tool error "${t.error}" from ${t.tool}: ${excused ? "excused as the model's misuse" : "never excused"}`, status: got === excused ? "PASS" : "FAIL", reason: got ? "classified as model misuse" : "not classified", attempted: "classifyToolError", observed: String(got), evidence: [] });
  }
  const failed = receipts.filter((x) => x.status !== "PASS").length;
  const verdict = trials.length === 0 ? "FAIL" : failed ? "FAIL" : "PASS";
  fs.writeFileSync(path.join(OUT, "selftest.json"), JSON.stringify({ verdict, runDir, harnessSha256: sha(fileURLToPath(import.meta.url)), trials: trials.length, checks: receipts.length, failed, receipts }, null, 2));
  process.stdout.write(`\nself-test ${verdict}: ${trials.length} recorded trials, ${receipts.length} checks, ${failed} failed${trials.length ? "" : " (no passing trial to replay)"}\n`);
  process.exitCode = verdict === "PASS" ? 0 : 1;
}

let finished = false;
function finish(versions, forced = null) {
  if (finished) return;
  finished = true;
  for (const k of KNOWN_NOISE) {
    if (k.hits === 0 && (k.app === "*" ? appsThatRan.size > 0 : appsThatRan.has(k.app))) anomalies.push({ app: k.app, source: "KNOWN_NOISE", line: `allowlist entry never matched although ${k.app} ran: remove or fix it (${k.re.source})` });
  }
  const counts = receipts.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
  const missingLayers = REQUIRED_LAYERS.filter((l) => !LAYERS.has(l));
  const missingApps = DEFAULT_APPS.filter((a) => !APPS.includes(a));
  const clean = !counts.FAIL && !counts.BLOCKED && !anomalies.length;
  const scope = missingLayers.length || missingApps.length ? `partial: ${[missingLayers.length ? `layers ${missingLayers.join(",")} not run` : "", missingApps.length ? `apps ${missingApps.join(",")} not run` : ""].filter(Boolean).join("; ")}` : "full";
  const verdict = forced ?? (clean ? (scope === "full" ? "PASS" : "PARTIAL PASS") : "FAIL");
  // Per ordered pair: k of n, and the exact one-sided 95% lower bound on the per-trial rate.
  const pairs = {};
  for (const r of receipts.filter((x) => x.layer === 3 && x.pair)) {
    const p = (pairs[r.pair] ??= { k: 0, n: 0, recovered: 0 });
    p.n++;
    if (r.status === "PASS") p.k++;
    if (r.status === "PASS" && r.recovered?.length) p.recovered++;
  }
  const allK = Object.values(pairs).reduce((a, p) => a + p.k, 0);
  const allN = Object.values(pairs).reduce((a, p) => a + p.n, 0);
  let id = null;
  try { id = identity(); } catch (err) { id = { error: String(err) }; }
  // Evidence manifest: every file's sha256, so the receipts can be checked later.
  const manifest = [];
  try { for (const f of fs.readdirSync(path.join(OUT, "evidence")).sort()) manifest.push(`${sha(path.join(OUT, "evidence", f))}  evidence/${f}`); } catch {}
  try { fs.writeFileSync(path.join(OUT, "MANIFEST.sha256"), `${manifest.join("\n")}\n`); } catch {}
  const report = { verdict, scope, counts, anomalies: anomalies.length, versions, identity: id, apps: APPS, trials: TRIALS, layers: [...LAYERS], pairs, out: OUT, receipts, anomalyList: anomalies, recovered: recoveredLog };
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  const pct = (x) => `${Math.round(x * 100)}%`;
  const md = [
    `# AgentLinx real-app verification: ${verdict}`, "",
    `Scope: ${scope}. ${new Date().toISOString()} · agentlinx ${versions.agentlinx} · repo ${id?.repoCommit?.slice(0, 12) ?? "?"}${id?.repoDirty ? ` (+${id.repoDirty} uncommitted)` : ""} · harness sha256 ${id?.harnessSha256?.slice(0, 12) ?? "?"} · ${id?.os ?? ""} · apps ${APPS.join(", ")} · ${TRIALS} trials per ordered pair`, "",
    `PASS ${counts.PASS ?? 0} (of them PASS* ${receipts.filter((r) => r.status === "PASS" && r.recovered?.length).length}) · FAIL ${counts.FAIL ?? 0} · BLOCKED ${counts.BLOCKED ?? 0} · unexplained anomalies ${anomalies.length}`, "",
    "## What was tested", "",
    `- Harness node: ${id?.harnessNode ?? ""}. Permissions: ${id?.permissions ?? ""}.`,
    ...Object.entries(id?.apps ?? {}).map(([a, v]) => `- ${a}: ${v.version ?? "not run"} · binary ${v.binary ?? "none"} · entry \`${v.entry ?? "none"}\` · entry node ${v.entryNode ?? "?"} · model ${v.models?.length ? v.models.join(", ") : (v.configModel ? `${v.configModel} (from config.toml; not in the trace)` : "not in the trace")}`),
    "", "## Message round trips per ordered pair", "",
    "| Pair | Passed | Of them PASS* | 95% lower bound per trial |", "|---|---|---|---|",
    ...Object.entries(pairs).map(([k, p]) => `| ${k} | ${p.k}/${p.n} | ${p.recovered} | ${pct(lowerBound95(p.k, p.n))} |`),
    allN ? `| all | ${allK}/${allN} | ${Object.values(pairs).reduce((a, p) => a + p.recovered, 0)} | ${pct(lowerBound95(allK, allN))} |` : "| none run | | | |",
    "", "## Receipts", "",
    "| L | App | Check | Status | Observed / reason | Evidence |", "|---|---|---|---|---|---|",
    ...receipts.map((r) => `| ${r.layer} | ${r.app} | ${r.check} | ${r.status === "PASS" && r.recovered?.length ? "PASS*" : r.status} | ${short(r.status === "PASS" ? (r.recovered?.length ? `${r.observed} · recovered: ${r.recovered.join("; ")}` : r.observed) : r.reason, 220).replace(/\|/g, "\\|")} | ${(r.evidence ?? []).map((e) => e.replace(/^evidence\//, "")).join("<br>")} |`),
    "", "## Recovered model errors (PASS*: delivered anyway; reported, not failing)", "",
    ...(recoveredLog.length ? [
      `${recoveredLog.length} wrong tool calls in ${new Set(recoveredLog.map((x) => x.tag)).size} of ${allN} trials, by cause:`,
      ...Object.entries(recoveredLog.reduce((a, x) => ({ ...a, [`${x.app}: ${x.cause}`]: (a[`${x.app}: ${x.cause}`] ?? 0) + 1 }), {})).map(([k, n]) => `- ${n} × ${k}`),
      "", ...recoveredLog.map((x) => `- ${x.tag} (${x.source}): ${x.line.replace(/\|/g, "\\|")}`),
    ] : ["None."]),
    "", "## Anomalies (unexplained output; each one fails the run until explained or fixed)", "",
    ...(anomalies.length ? anomalies.map((a) => `- **${a.app}** (${a.source}): ${a.line.replace(/\|/g, "\\|")}`) : ["None."]),
    "", "## Not covered by this run (a PASS says nothing about these)", "",
    "- Interactive sessions: every L2/L3 session is headless with permission pre-granted (Claude Code `--allowedTools mcp__agentlinx`; Codex `default_tools_approval_mode=\"approve\"`, which a person grants by choosing always-allow). A person's first `link_send` in an interactive session shows the app's approval prompt.",
    "- Prompts are scripted: they name the tools and the recipient. Natural-language requests, and cases where an agent must not send, are not tested.",
    "- Apps AgentLinx wires that this harness does not drive: OpenCode, Pi, Claude Desktop, Grok Build.",
    "- Tools never called here: link_exec, link_send_file, link_discover, link_rooms.",
    "- A second computer (join over the network), macOS, Windows; an upgrade from an older AgentLinx.",
    "- The npm registry package: this run installs from a local tarball or an existing install.",
    "- Everything runs in this computer's real HOME, one trial after another in the same room.",
    "- Apps not installed here, not signed in, or without a checked trace parser (see BLOCKED rows).",
    ...notCovered.map((n) => `- ${n}`),
    "", "## Explained noise (not counted)", "", ...KNOWN_NOISE.map((k) => `- ${k.app}: \`${k.re.source}\` (${k.hits} lines): ${k.cause}`),
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "report.md"), `${md}\n`);
  try { fs.appendFileSync(path.join(path.dirname(OUT), "index.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), out: OUT, verdict, scope, counts, anomalies: anomalies.length, repoCommit: id?.repoCommit, harnessSha256: id?.harnessSha256 })}\n`); } catch {}
  process.stdout.write(`\n${verdict} (${scope}): PASS ${counts.PASS ?? 0}, FAIL ${counts.FAIL ?? 0}, BLOCKED ${counts.BLOCKED ?? 0}, anomalies ${anomalies.length}\nReport: ${path.join(OUT, "report.md")}\n`);
  process.exitCode = verdict === "PASS" ? 0 : 1;
}

if (argv["self-test"]) selfTest(argv["self-test"] === true ? null : String(argv["self-test"]));
else main().catch((err) => {
  process.stderr.write(`${err.stack}\n`);
  anomalies.push({ app: "harness", source: "main", line: `crashed: ${short(err.stack, 300)}` });
  finish({ node: process.version, openssl: process.versions.openssl, agentlinx: null }, "ERROR");
  process.exitCode = 2;
});
