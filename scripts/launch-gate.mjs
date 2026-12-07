#!/usr/bin/env node
// The launch gate: every check that decides whether AgentLinx and its homepage can ship, in one
// fixed order, with one report. It replaces running scattered checks by hand, which surfaced
// problems one at a time.
//
//   node scripts/launch-gate.mjs                     everything (code, then site)
//   node scripts/launch-gate.mjs --group code        CI and smoke on each Node, home and build checks
//   node scripts/launch-gate.mjs --group site        homepage build, render and claim checks
//   node scripts/launch-gate.mjs --self-test         the claim checks against a page broken on purpose
//   options: --out <dir>  --nodes <bin dir,bin dir>  --ack-stray <pid,pid>  --no-network-tests
//            --rc-run <verify run dir> --rc-tarball <file>   (adds the release-candidate checks)
//
// Contract: every check is PASS or FAIL, never "skipped"; anything that cannot be checked is a
// FAIL that says why. Each detector that could silently go blind has a negative control in the
// same run. Exit 0 only when every check passed. Report: <out>/gate-report.md and gate.json.
// What it does not cover is listed at the end of the report. Design notes: docs/verification.md.

import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = parseArgs(process.argv.slice(2));
const GROUP = argv.group ?? "all";
if (!["all", "code", "site"].includes(GROUP)) usage(`--group must be code, site or all, not ${GROUP}`);
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = path.resolve(argv.out ?? path.join(os.homedir(), ".cache", "agentlinx-gate", STAMP));
fs.mkdirSync(OUT, { recursive: true });
const NODES = (argv.nodes ?? process.env.GATE_NODES ?? path.dirname(process.execPath)).split(",").map((s) => s.trim()).filter(Boolean);
const ACK = new Set(String(argv["ack-stray"] ?? "").split(",").filter(Boolean).map(Number));
const results = [];

function usage(msg) {
  console.error(`launch-gate: ${msg}\nusage: node scripts/launch-gate.mjs [--group code|site|all] [--out dir] [--nodes dir,dir] [--ack-stray pid,pid] [--rc-run dir --rc-tarball file]`);
  process.exit(2);
}
function parseArgs(list) {
  const o = {};
  for (let i = 0; i < list.length; i++) {
    const m = /^--([a-z-]+)$/.exec(list[i]);
    if (!m) usage(`unexpected argument ${list[i]}`);
    o[m[1]] = list[i + 1] && !list[i + 1].startsWith("--") ? list[++i] : true;
  }
  return o;
}
function record(stage, check, ok, detail = "", evidence = []) {
  const r = { stage, check, status: ok ? "PASS" : "FAIL", detail: String(detail), evidence };
  results.push(r);
  console.log(`${r.status}  ${stage.padEnd(9)} ${check}${detail ? `: ${String(detail).split("\n")[0].slice(0, 200)}` : ""}`);
  return ok;
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
function treeHash(dir) {
  if (!fs.existsSync(dir)) return "missing";
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
  walk(dir);
  return sha(files.sort().map((f) => `${path.relative(dir, f)}\0${sha(fs.readFileSync(f))}`).join("\n"));
}
function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const log = opts.log ? fs.createWriteStream(opts.log) : null;
    // Its own process group, so a timeout kills everything under it. Killing only npm left a test
    // child spinning in a synchronous loop (which no test timeout can interrupt) for 36 hours.
    const child = spawn(cmd, args, { cwd: opts.cwd ?? REPO, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    let timedOut = false;
    const take = (c) => { out += c; log?.write(c); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; killGroup(); }, opts.timeoutMs) : null;
    // Anything of this run still alive once its main process has exited is a leak: give it a
    // moment, then end it. This must start on "exit", not "close": "close" waits for every holder
    // of the pipes, and a leaked child that inherited them would hold it open until it ended.
    const leakCheck = new Promise((resolveLeak) => child.on("exit", async () => {
      if (timer) clearTimeout(timer);
      let leftover = false;
      for (let i = 0; i < 10; i++) {
        try { process.kill(-child.pid, 0); leftover = true; } catch { leftover = false; break; }
        await new Promise((r) => setTimeout(r, 300));
      }
      if (leftover) killGroup();
      resolveLeak(leftover);
    }));
    child.on("close", async (code, signal) => {
      const leftover = await leakCheck;
      log?.end();
      resolve({ code, signal, out, timedOut, leftover });
    });
  });
}
const rel = (p) => path.relative(OUT, p);

// ── preflight ────────────────────────────────────────────────────────────────────────────────
async function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}
/** Processes tied to this repo (working directory in it, or a path in it on the command line). */
function repoProcesses() {
  const found = new Map();
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number)) {
    if (pid === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
      let cwd = "";
      try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch {}
      if (cmd && (cwd === REPO || cwd.startsWith(`${REPO}/`) || cmd.includes(REPO))) found.set(pid, cmd.slice(0, 160));
    } catch {}
  }
  return found;
}
let baselineProcesses = new Map();
async function postflight() {
  for (const port of [47900, 47910, 47980]) record("postflight", `port ${port} is free again`, await portFree(port));
  let stray = [];
  for (let i = 0; i < 10; i++) {
    stray = [...repoProcesses()].filter(([pid]) => !baselineProcesses.has(pid));
    if (stray.length === 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  record("postflight", "no process started during the gate is still running", stray.length === 0, stray.map(([pid, cmd]) => `pid ${pid}: ${cmd}`).join("\n"));
}
function strayRunners() {
  const found = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number)) {
    if (pid === process.pid) continue;
    try {
      if (fs.readlinkSync(`/proc/${pid}/cwd`) !== REPO) continue;
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
      if (/--test\b|scripts\/smoke\.mjs|verify-real-apps/.test(cmd) && !/launch-gate/.test(cmd)) found.push({ pid, cmd: cmd.slice(0, 160) });
    } catch {}
  }
  return found;
}
async function preflight() {
  for (const port of [47900, 47910, 47980]) {
    const free = await portFree(port);
    const owner = free ? "" : spawnSync("ss", ["-ltnp", `sport = :${port}`], { encoding: "utf8" }).stdout.trim().split("\n").slice(1).join("; ");
    record("preflight", `port ${port} is free (tests bind it; a live room there corrupts results)`, free, owner);
  }
  const stray = strayRunners();
  const unacked = stray.filter((s) => !ACK.has(s.pid));
  record("preflight", "no other test, smoke or harness run in this repo", unacked.length === 0,
    stray.map((s) => `pid ${s.pid}${ACK.has(s.pid) ? " (acknowledged)" : ""}: ${s.cmd}`).join("\n"));
  baselineProcesses = repoProcesses();
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
  const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: REPO, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  fs.writeFileSync(path.join(OUT, "git-status.txt"), `${head}\n${dirty.join("\n")}\n`);
  record("preflight", "record the tree under test", true, `HEAD ${head.slice(0, 12)}, ${dirty.length} uncommitted paths`, ["git-status.txt"]);
}

// ── the real home directory must not change while tests run ─────────────────────────────────
const HOME_ROOTS = [".agentlinx", ".omp/audit.log", ".omp/identity", ".omp/paired-devices.json", ".omp/link.json", ".config/agentlinx",
  ".local/state/agentlinx", ".pi", ".agents", ".gemini/config", ".gemini/antigravity-cli/mcp", ".codex/config.toml",
  ".codex/skills", ".claude/skills", ".cursor", ".config/opencode", ".config/Claude/claude_desktop_config.json"];
function homeSnapshot() {
  const home = os.homedir();
  const snap = {};
  const walk = (abs) => {
    let st; try { st = fs.lstatSync(abs); } catch { return; }
    const r = path.relative(home, abs);
    if (st.isDirectory()) { snap[r] = "dir"; for (const e of fs.readdirSync(abs)) walk(path.join(abs, e)); }
    else snap[r] = st.isFile() ? sha(fs.readFileSync(abs)) : "other";
  };
  for (const r of HOME_ROOTS) walk(path.join(home, r));
  // A running Claude Code rewrites the rest of this file constantly; only AgentLinx's key counts.
  try { const d = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")); snap[".claude.json#mcpServers"] = JSON.stringify(d.mcpServers ?? null); } catch { snap[".claude.json#mcpServers"] = "<none>"; }
  return snap;
}

// ── CI and smoke on each Node ────────────────────────────────────────────────────────────────
// A skipped test is not a passed one. The suite skips the tests that listen off loopback unless
// OMP_LINK_TEST_NETWORK=1 (they cover `--network lan`, which the homepage offers), so the gate sets
// it; --no-network-tests turns that off and those skips then fail. Every other skip must be one of
// these platform exceptions, each named in the report; any other skip fails.
const PLATFORM_SKIPS = [
  [/tailnet hub binds the 100\.x address/, "needs a running tailnet on this host (tailscale mode untested here)"],
  [/case-insensitive filesystem/, "needs a case-insensitive filesystem (macOS, Windows); the comparison itself is tested"],
  [/serve refuses lan with no LAN address/, "needs a host without a LAN address; the opposite case runs"],
];
// Node 24+ prints the spec reporter (`﹣ name (1ms) # reason`) even into a pipe; Node 22 falls back
// to TAP there (`ok 3 - name # SKIP reason`). Both are read; the count is checked against the
// runner's own summary, so a third format would fail the gate rather than hide skips.
function skippedTests(log) {
  const plain = log.replace(/\x1b\[[0-9;]*m/g, "");
  const spec = [...plain.matchAll(/^\s*﹣ (.+?) \([\d.]+m?s\)(?: # (.*))?$/gm)].map((m) => ({ name: m[1], reason: m[2] ?? "" }));
  const tap = [...plain.matchAll(/^\s*ok \d+ - (.+?) # SKIP\b ?(.*)$/gm)].map((m) => ({ name: m[1], reason: m[2] ?? "" }));
  return [...spec, ...tap];
}
function nodeVersion(dir) {
  const r = spawnSync(path.join(dir, "node"), ["-p", "process.version + ' OpenSSL ' + process.versions.openssl"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
async function ciOnEachNode() {
  for (const dir of NODES) {
    const ver = nodeVersion(dir);
    if (!record("ci", `Node at ${dir} runs`, !!ver, ver ?? "no node binary there")) continue;
    const env = { ...process.env, PATH: `${dir}:/usr/bin:/bin`, ...(argv["no-network-tests"] ? {} : { OMP_LINK_TEST_NETWORK: "1" }) };
    const tag = ver.split(" ")[0];
    const ciLog = path.join(OUT, `ci-${tag}.log`);
    const ci = await sh("npm", ["run", "ci"], { env, log: ciLog, timeoutMs: 60 * 60_000 });
    const sum = { tests: 0, pass: 0, fail: 0, skipped: 0 };
    for (const m of ci.out.matchAll(/^(?:ℹ|#) (tests|pass|fail|skipped) (\d+)$/gm)) sum[m[1]] += Number(m[2]);
    record("ci", `npm run ci on ${tag}`, ci.code === 0 && sum.fail === 0 && sum.tests > 0 && !ci.timedOut,
      `exit ${ci.code}${ci.timedOut ? " (timed out: killed)" : ""}; tests ${sum.tests}, pass ${sum.pass}, fail ${sum.fail}, skipped ${sum.skipped}${sum.tests === 0 ? " (no test summary found: the log format changed?)" : ""}`, [rel(ciLog)]);
    record("ci", `npm run ci on ${tag} left no process running`, !ci.leftover, ci.leftover ? "processes of the run were still alive after it exited (killed)" : "");
    const skips = skippedTests(ci.out);
    const known = skips.map((t) => ({ ...t, why: PLATFORM_SKIPS.find(([re]) => re.test(t.name))?.[1] }));
    const unknown = known.filter((t) => !t.why);
    record("ci", `every test skipped on ${tag} is a listed platform exception`, unknown.length === 0 && skips.length === sum.skipped,
      [...unknown.map((t) => `NOT ALLOWED: ${t.name} (${t.reason})`), ...known.filter((t) => t.why).map((t) => `allowed: ${t.name}: ${t.why}`),
        skips.length !== sum.skipped ? `parsed ${skips.length} skipped tests but the summary says ${sum.skipped}` : ""].filter(Boolean).join("\n"));
    const smokeLog = path.join(OUT, `smoke-${tag}.log`);
    const smoke = await sh("npm", ["run", "smoke"], { env, log: smokeLog, timeoutMs: 15 * 60_000 });
    record("ci", `npm run smoke on ${tag}`, smoke.code === 0 && !smoke.timedOut, `exit ${smoke.code}${smoke.timedOut ? " (timed out: killed)" : ""}`, [rel(smokeLog)]);
    record("ci", `npm run smoke on ${tag} left no process running`, !smoke.leftover, smoke.leftover ? "processes of the run were still alive after it exited (killed)" : "");
  }
}

// ── committed build outputs are current ──────────────────────────────────────────────────────
async function buildIsCurrent(stage, script, dir) {
  const before = treeHash(path.join(REPO, dir));
  const log = path.join(OUT, `${script.replace(":", "-")}.log`);
  const b = await sh("npm", ["--prefix", "web", "run", script], { log, timeoutMs: 10 * 60_000 });
  const after = treeHash(path.join(REPO, dir));
  record(stage, `npm run ${script} succeeds`, b.code === 0, `exit ${b.code}`, [rel(log)]);
  record(stage, `${dir}/ is exactly what the sources build (rebuilding changes nothing)`, b.code === 0 && before === after,
    before === after ? "" : `${dir}/ changed when rebuilt: commit the rebuilt ${dir}/ with the web/ change`);
}

// ── homepage render: console, requests, third parties ───────────────────────────────────────
function findBrowser() {
  for (const b of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome", "brave", "brave-browser"]) {
    const r = spawnSync("sh", ["-c", `command -v ${b}`], { encoding: "utf8" });
    if (r.status === 0) return r.stdout.trim();
  }
  return null;
}
function staticServer(root) {
  // Serves `root` under /agentlinx/, the path GitHub Pages gives a project site.
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (!u.pathname.startsWith("/agentlinx/")) { res.writeHead(404).end(); return; }
      const file = path.join(root, decodeURIComponent(u.pathname.slice("/agentlinx/".length)) || "index.html");
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
      const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8" }[path.extname(file)] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": type }).end(fs.readFileSync(file));
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}
async function render(browser, url) {
  const port = 19500 + Math.floor(Math.random() * 400);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "gate-browser-"));
  const proc = spawn(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--window-size=1440,1000", "about:blank"], { stdio: "ignore" });
  const problems = [];
  try {
    let page = null;
    for (let i = 0; i < 75 && !page; i++) {
      try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
      if (!page) await new Promise((r) => setTimeout(r, 200));
    }
    if (!page) return { problems: ["the browser's DevTools endpoint never came up"], text: "" };
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", j, { once: true }); });
    let id = 0; const pending = new Map();
    const send = (method, params = {}) => new Promise((resolve) => { const n = ++id; pending.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })); });
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); return; }
      if (m.method === "Runtime.consoleAPICalled" && ["error", "warning", "assert"].includes(m.params.type)) problems.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(" ")}`);
      if (m.method === "Runtime.exceptionThrown") problems.push(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
      if (m.method === "Network.requestWillBeSent") {
        const u = new URL(m.params.request.url);
        if (!["data:", "blob:"].includes(u.protocol) && u.hostname !== "127.0.0.1") problems.push(`third-party request: ${m.params.request.url}`);
      }
      if (m.method === "Network.loadingFailed" && !m.params.canceled) problems.push(`request failed: ${m.params.errorText}`);
      if (m.method === "Network.responseReceived" && m.params.response.status >= 400) problems.push(`HTTP ${m.params.response.status} ${m.params.response.url}`);
    });
    await send("Runtime.enable"); await send("Network.enable"); await send("Page.enable");
    await send("Page.navigate", { url });
    await new Promise((r) => setTimeout(r, 4000));
    for (let i = 0; i < 12; i++) { await send("Runtime.evaluate", { expression: "window.scrollBy(0, 800)" }); await new Promise((r) => setTimeout(r, 250)); }
    await new Promise((r) => setTimeout(r, 1500));
    const text = (await send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true })).result?.value ?? "";
    const overflow = (await send("Runtime.evaluate", { expression: "document.documentElement.scrollWidth > innerWidth + 20", returnByValue: true })).result?.value;
    if (overflow) problems.push("the page is wider than the window (horizontal overflow)");
    ws.close();
    return { problems, text };
  } finally {
    proc.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
async function siteRender() {
  const browser = findBrowser();
  if (!record("render", "a Chromium-based browser is available for the render checks", !!browser, browser ?? "install chromium, chrome or brave")) return null;
  const site = path.join(REPO, "site");
  // Negative control first: a page with every kind of problem the detector must catch.
  const ctl = fs.mkdtempSync(path.join(os.tmpdir(), "gate-control-"));
  fs.writeFileSync(path.join(ctl, "index.html"), `<!doctype html><title>control</title><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Caveat"><img src="./missing.png" alt=""><script>console.error("control error")</script><p>control</p>`);
  const ctlServer = await staticServer(ctl);
  const c = await render(browser, `http://127.0.0.1:${ctlServer.address().port}/agentlinx/index.html`);
  ctlServer.close();
  fs.rmSync(ctl, { recursive: true, force: true });
  const caught = ["third-party request", "console.error", "HTTP 404"].filter((k) => c.problems.some((p) => p.startsWith(k)));
  record("render", "control: the detector catches a third-party request, a console error and a 404", caught.length === 3, `caught ${caught.join(", ") || "nothing"}`);

  const server = await staticServer(site);
  const base = `http://127.0.0.1:${server.address().port}/agentlinx/`;
  const pages = {};
  for (const page of ["index.html", "demo.html"]) {
    const r = await render(browser, base + page);
    fs.writeFileSync(path.join(OUT, `render-${page}.txt`), `PROBLEMS:\n${r.problems.join("\n")}\n\nTEXT:\n${r.text}\n`);
    record("render", `${page}: no console errors, failed or third-party requests, no overflow`, r.problems.length === 0 && r.text.length > 200, r.problems.join("\n") || `${r.text.length} characters of text`, [`render-${page}.txt`]);
    pages[page] = r.text;
  }
  for (const f of ["llms.txt", "favicon.svg"]) {
    const ok = await fetch(base + f).then((res) => res.ok).catch(() => false);
    record("render", `${f} is served`, ok);
  }
  server.close();
  return pages;
}

// ── homepage claims, checked against the code and the run data ──────────────────────────────
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" })[n % 10] ?? "th"}`;
// Phrases that were on the page and were false. Each stays banned with the reason, so a copy edit
// cannot bring one back.
const BANNED = [
  [/five MCP tools/i, "there are eight tools (tools/list)"],
  [/the next one (waits|stops)/i, "the Nth message itself is held, not the one after it (hold-approve.test.mjs)"],
  [/never readable|secrets stay hidden/i, "secret files are blocked by name only; say so"],
  [/out of the box/i, "post-quantum needs a current Node on both computers"],
  [/npx agentlinx /, "the command is `npx -y agentlinx` (no prompt to install)"],
  [/\[stars\]|lorem|TODO/i, "placeholder text"],
  [/About two minutes/i, "no measurement behind it"],
  [/Node 20\b/, "Node 20 cannot run AgentLinx"],
];
async function toolList() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gate-tools-"));
  const repo = path.join(home, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const child = spawn(process.execPath, [path.join(REPO, "bin", "agentlinx-mcp.mjs"), "--rooms"], {
    cwd: repo, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, ".local", "state"), AGENTLINX_DIR: "", AGENTLINX_TICKET: "" },
  });
  let buf = "";
  const reply = new Promise((resolve) => child.stdout.on("data", (c) => {
    buf += c;
    for (const line of buf.split("\n")) { try { const f = JSON.parse(line); if (f.id === 2) resolve(f); } catch {} }
  }));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "launch-gate", version: "1" } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  const f = await Promise.race([reply, new Promise((r) => setTimeout(() => r(null), 20_000))]);
  child.kill();
  fs.rmSync(home, { recursive: true, force: true });
  return f?.result?.tools?.map((t) => t.name) ?? null;
}
/** The gate's own reading of "tested", written independently of web/site/render.ts. */
function testedFromReceipts(r) {
  const apps = new Set(Object.keys(r.pairs ?? {}).flatMap((p) => p.split("→")));
  return [...apps].filter((app) => {
    const mine = Object.entries(r.pairs).filter(([p]) => p.split("→").includes(app));
    const loadOk = (r.loads ?? []).some((c) => c.app === app) && (r.loads ?? []).filter((c) => c.app === app).every((c) => c.status === "PASS");
    const readOk = (r.reads ?? []).some((c) => c.app === app) && (r.reads ?? []).filter((c) => c.app === app).every((c) => c.status === "PASS");
    return mine.every(([, v]) => v.n > 0 && v.k === v.n) && loadOk && readOk;
  }).sort();
}
async function siteClaims(pages, siteDir = path.join(REPO, "site")) {
  const html = fs.readFileSync(path.join(siteDir, "index.html"), "utf8");
  const text = pages?.["index.html"] || html.replace(/<[^>]+>/g, " ");
  const has = (s) => text.includes(s);

  const tools = await toolList();
  if (record("claims", "tools/list answers (agentlinx-mcp --rooms, the entry up writes)", !!tools, tools ? tools.join(" ") : "no answer in 20 s")) {
    const stated = new RegExp(`\\b(${WORDS.join("|")}|\\d+) MCP tools`, "i").exec(text)?.[1]?.toLowerCase();
    const n = stated === undefined ? NaN : WORDS.includes(stated) ? WORDS.indexOf(stated) : Number(stated);
    record("claims", "the page states the number of MCP tools, and it matches tools/list", n === tools.length, `page says ${stated ?? "nothing"}, tools/list has ${tools.length}`);
    const named = [...new Set(text.match(/\blink_[a-z_]+/g) ?? [])];
    const unknown = named.filter((t) => !tools.includes(t));
    const missing = tools.filter((t) => !named.includes(t));
    record("claims", "every tool the page names exists, and every tool is named", unknown.length === 0 && missing.length === 0, [unknown.length && `not tools: ${unknown.join(", ")}`, missing.length && `not on the page: ${missing.join(", ")}`].filter(Boolean).join("; "));
  }
  const upHelp = spawnSync(process.execPath, [path.join(REPO, "bin", "agentlinx.mjs"), "help", "up"], { encoding: "utf8" }).stdout;
  const hold = Number(/--hold-every <n>.*\(default (\d+)/.exec(upHelp)?.[1]);
  record("claims", "owner gate: the page names the held message as `up --help` defines it", Number.isInteger(hold) && has(`Every ${ordinal(hold)} message`), `default ${hold}; page must say "Every ${ordinal(hold)} message"`);
  const stopAt = Number(/const THREAD_STOP_AT = (\d+);/.exec(fs.readFileSync(path.join(REPO, "src", "link-node.ts"), "utf8"))?.[1]);
  record("claims", "owner gate: the page's stop number is THREAD_STOP_AT", has(`At ${stopAt},`), `THREAD_STOP_AT ${stopAt}`);
  const ttl = Number(/expiresInMs \|\| (\d[\d_]*)/.exec(fs.readFileSync(path.join(REPO, "src", "identity.ts"), "utf8"))?.[1]?.replace(/_/g, ""));
  const lifetimes = [...text.matchAll(/expires in (\w+) minutes/g)].map((m) => m[1]);
  record("claims", "join line lifetime: every \"expires in N minutes\" on the page is the invite default", ttl === 300_000 && lifetimes.length > 0 && lifetimes.every((w) => w === "five"), `default ${ttl} ms; page says ${lifetimes.join(", ") || "nothing"}`);
  const engines = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).engines?.node ?? "";
  const min = /^>=(\d+\.\d+)/.exec(engines)?.[1];
  const readme = fs.readFileSync(path.join(REPO, "README.md"), "utf8");
  const floors = [...text.matchAll(/Node (\d+(?:\.\d+)?) or later/g)].map((m) => m[1]);
  record("claims", "Node minimum: package.json engines, every \"Node X or later\" on the page, and the README agree", !!min && floors.length > 0 && floors.every((f) => f === min) && readme.includes(`Node ${min} or later`), `engines "${engines}"; page says ${floors.join(", ") || "nothing"}`);
  const upTs = fs.readFileSync(path.join(REPO, "src", "up.ts"), "utf8");
  const section = (id) => (new RegExp(`<section[^>]*id="${id}"[^>]*>([\\s\\S]*?)</section>`).exec(html)?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const pqFaq = /<dt>What do I need\?<\/dt><dd>([\s\S]*?)<\/dd>/.exec(html)?.[1] ?? "";
  record("claims", "post-quantum Node versions: the post-quantum section, the FAQ and the CLI's own message agree (22.20, 24.5)",
    upTs.includes("22.20+ or 24.5+") && section("quantum").includes("22.20 or 24.5") && /22\.20 or 24\.5/.test(pqFaq), `section: ${/\b2\d\.\d+[^.]*/.exec(section("quantum"))?.[0] ?? "no version"}`);
  for (const [re, why] of BANNED) {
    if (!why) continue;
    const m = re.exec(text);
    record("claims", `no known-false phrase: ${re.source}`, !m, m ? `found "${m[0]}": ${why}` : "");
  }
  const anyApp = /any (?:other )?app that takes an MCP server[^.]*\./i.exec(text)?.[0] ?? "";
  record("claims", "\"any app that takes an MCP server\" only with \"you add\" (up wires 8 known apps)", !anyApp || /you add/i.test(anyApp), anyApp);
  // Every CLI command and flag on the page exists.
  const commands = [...new Set([...html.matchAll(/agentlinx ([a-z]+)((?: --[a-z-]+(?: [a-z]+)?)*)/g)].map((m) => `${m[1]}${m[2]}`))];
  const bad = [];
  for (const c of commands) {
    const [cmd, ...rest] = c.split(" ");
    const help = spawnSync(process.execPath, [path.join(REPO, "bin", "agentlinx.mjs"), "help", cmd], { encoding: "utf8" });
    if (help.status !== 0) { bad.push(`${cmd}: no such command`); continue; }
    for (const flag of rest.filter((x) => x.startsWith("--"))) if (!help.stdout.includes(flag)) bad.push(`${cmd} ${flag}: not in its help`);
  }
  record("claims", "every agentlinx command and flag on the page exists in the CLI", bad.length === 0, bad.join("; ") || commands.join(", "));

  // The evidence sections.
  const receipts = JSON.parse(fs.readFileSync(path.join(REPO, "web", "src", "home", "receipts.json"), "utf8"));
  const replay = JSON.parse(fs.readFileSync(path.join(REPO, "web", "src", "home", "replay-data.json"), "utf8"));
  // The one stated exception to "full and passing": a PARTIAL PASS whose missing apps are exactly
  // the ones carried from an earlier run (web/site/render.ts, scripts/homepage-replay.mjs --carry).
  const carried = receipts.carried ?? {};
  const carriedApps = Object.keys(carried).sort();
  const missingApps = /^partial: apps ([a-z,]+) not run$/.exec(receipts.scope ?? "")?.[1]?.split(",").sort() ?? [];
  const fullRun = receipts.verdict === "PASS" && receipts.scope === "full";
  const carriedRun = receipts.verdict === "PARTIAL PASS" && carriedApps.length > 0 && JSON.stringify(carriedApps) === JSON.stringify(missingApps)
    && Object.values(carried).every((c) => !!c.run && !!c.tarballSha256);
  record("claims", "the receipts come from a release run (verdict PASS, scope full, or PARTIAL PASS missing only carried apps; clean tree, package sha256)",
    (fullRun || carriedRun) && receipts.repoDirty === 0 && !!receipts.tarballSha256,
    `run ${receipts.run}: verdict ${receipts.verdict}, scope ${receipts.scope}, carried [${carriedApps.join(", ")}], uncommitted ${receipts.repoDirty ?? "unknown"}, package sha256 ${receipts.tarballSha256 ?? "missing"}`);
  for (const [app, c] of Object.entries(carried)) {
    const cp = Object.values(c.pairs ?? {});
    const ck = cp.reduce((a, v) => a + v.k, 0);
    const cn = cp.reduce((a, v) => a + v.n, 0);
    const lbl = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", omp: "omp" }[app] ?? app;
    const said = [`${lbl} is not in this run`, `run ${c.run}`, `package sha256 ${String(c.tarballSha256).slice(0, 16)}`, `${ck} of ${cn} round trips delivered`, `differs from that one in ${(c.changedFiles ?? []).length} files`,
      ...(c.quotaBlocked ? [`the other ${c.quotaBlocked} never started, stopped by that quota`] : [])];
    const missing = said.filter((x) => !text.includes(x));
    record("claims", `${lbl}, carried from an earlier run, is explained on the page: run, package, counts and changed files`, missing.length === 0, missing.length ? `page lacks: ${missing.join(" | ")}` : said.join(" · "));
  }
  record("claims", "the replay and the receipts come from the same run", replay.source?.run === receipts.run, `${replay.source?.run} vs ${receipts.run}`);
  record("claims", "no DRAFT banner on the page", !has("DRAFT:"));
  const expected = testedFromReceipts(receipts);
  const ticked = [...html.matchAll(/<li><span class="tick"[^>]*>✓<\/span>([^<]+)<\/li>/g)].map((m) => m[1]);
  const LABEL = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", omp: "omp" };
  const want = expected.map((a) => LABEL[a] ?? a).sort();
  record("claims", "ticked apps are exactly those that passed every check in the run (two independent readings agree)", JSON.stringify(ticked.sort()) === JSON.stringify(want), `page ticks [${ticked.join(", ")}], receipts say [${want.join(", ")}]`);
  const headline = /Let your (.+?) agents talk to each other/.exec(text)?.[1] ?? "";
  const inHeadline = Object.values(LABEL).filter((l) => headline.includes(l));
  const carriedLabels = Object.keys(receipts.carried ?? {}).map((a) => LABEL[a] ?? a);
  const untested = inHeadline.filter((l) => !want.includes(l) && !carriedLabels.includes(l));
  record("claims", "every app named in the headline is ticked as tested, or carried and explained", inHeadline.length > 0 && untested.length === 0, untested.length ? `headline names untested: ${untested.join(", ")}` : `${headline}${carriedLabels.length ? ` (carried: ${carriedLabels.join(", ")})` : ""}`);
  if (argv["rc-tarball"]) {
    const s = sha(fs.readFileSync(path.resolve(String(argv["rc-tarball"]))));
    record("claims", "the receipts are for the release-candidate package", receipts.tarballSha256 === s, `receipts ${receipts.tarballSha256?.slice(0, 16)}…, package ${s.slice(0, 16)}…`);
  }
}

// ── release candidate ────────────────────────────────────────────────────────────────────────
async function releaseCandidate() {
  const run = path.resolve(String(argv["rc-run"]));
  const tarball = argv["rc-tarball"] ? path.resolve(String(argv["rc-tarball"])) : null;
  if (!record("rc", "--rc-tarball given with --rc-run", !!tarball)) return;
  const report = JSON.parse(fs.readFileSync(path.join(run, "report.json"), "utf8"));
  // A carried app (receipts.carried) is the only allowed gap, and each one is checked here against
  // its own run: --rc-carry <app>=<run dir> must name it, and that run's package and counts must be
  // the ones the page shows.
  const homeReceipts = JSON.parse(fs.readFileSync(path.join(REPO, "web", "src", "home", "receipts.json"), "utf8"));
  const carriedApps = Object.keys(homeReceipts.carried ?? {}).sort();
  const missingApps = /^partial: apps ([a-z,]+) not run$/.exec(report.scope ?? "")?.[1]?.split(",").sort() ?? [];
  const okScope = report.verdict === "PASS" && report.scope === "full"
    || report.verdict === "PARTIAL PASS" && carriedApps.length > 0 && JSON.stringify(carriedApps) === JSON.stringify(missingApps);
  record("rc", "real-app run verdict PASS with full scope, or PARTIAL PASS missing only the carried apps", okScope, `${report.verdict}, ${report.scope}, carried [${carriedApps.join(", ")}], counts ${JSON.stringify(report.counts)}`, [path.join(run, "report.md")]);
  const carriedChecked = new Set();
  const carryArgs = new Map((Array.isArray(argv["rc-carry"]) ? argv["rc-carry"] : argv["rc-carry"] ? [argv["rc-carry"]] : []).map((v) => String(v).split("=")).map(([a, ...d]) => [a, path.resolve(d.join("="))]));
  for (const app of carriedApps) {
    const c = homeReceipts.carried[app];
    const dir = carryArgs.get(app);
    if (!record("rc", `carried ${app}: --rc-carry ${app}=<run dir> given`, !!dir && fs.existsSync(path.join(dir, "report.json")), dir ?? "not given")) continue;
    const cr = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
    const pairsMatch = JSON.stringify(Object.fromEntries(Object.entries(cr.pairs ?? {}).filter(([p]) => p.split("→").includes(app)))) === JSON.stringify(c.pairs);
    // Recomputed here from that run's own receipts, not taken from the page's data: the quota
    // explanation, and the floor a carried app must meet (no failure other than its quota, and
    // its load and read checks passed).
    const rec = fs.readFileSync(path.join(dir, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const involves = (r) => String(r.pair ?? r.app ?? "").split("→").includes(app);
    const fails = rec.filter((r) => r.status === "FAIL" && involves(r));
    const quota = fails.filter((r) => r.layer === 3 && r.pair && (r.evidence ?? []).some((f) => /\.stderr$/.test(f) && fs.existsSync(path.join(dir, f)) && /RESOURCE_EXHAUSTED|quota reached/i.test(fs.readFileSync(path.join(dir, f), "utf8"))));
    const loads = rec.filter((r) => r.layer === 2 && r.app === app);
    const reads = rec.filter((r) => r.layer === 3 && /reads a peer's file/.test(r.check) && r.app === app);
    const floor = fails.length === quota.length && loads.length > 0 && loads.every((r) => r.status === "PASS") && reads.length > 0 && reads.every((r) => r.status === "PASS");
    const same = c.quotaBlocked === quota.length && c.otherFailures === fails.length - quota.length;
    const floorOk = record("rc", `carried ${app}: in that run it failed only where its quota stopped it, and its load and read checks passed; the page's quota count is that run's`, floor && same,
      `failures ${fails.length}, of them quota ${quota.length} (page ${c.quotaBlocked}), other ${fails.length - quota.length} (page ${c.otherFailures}); loads ${loads.map((r) => r.status).join(",") || "none"}; reads ${reads.map((r) => r.status).join(",") || "none"}`, [path.join(dir, "receipts.jsonl")]);
    if (record("rc", `carried ${app}: the page's run, package and counts are that run's own`, path.basename(dir) === c.run && cr.identity?.tarball?.sha256 === c.tarballSha256 && cr.identity?.repoDirty === 0 && pairsMatch,
      `run ${path.basename(dir)} vs ${c.run}; package ${cr.identity?.tarball?.sha256?.slice(0, 16)} vs ${String(c.tarballSha256).slice(0, 16)}; pairs ${pairsMatch ? "match" : "differ"}`, [path.join(dir, "report.md")]) && floorOk) carriedChecked.add(app);
  }
  const s = sha(fs.readFileSync(tarball));
  record("rc", "the run tested this exact package (sha256)", report.identity?.tarball?.sha256 === s, `${report.identity?.tarball?.sha256 ?? "not recorded"} vs ${s}`);
  record("rc", "the run started from a clean tree", report.identity?.repoDirty === 0, `uncommitted ${report.identity?.repoDirty}`);
  // The tree under test must pack to exactly the package the run tested. A list of "shipped"
  // paths missed README, CHANGELOG, setup.sh and the plugin manifest, which the package also
  // carries; packing is the definition of what ships. npm pack is byte-reproducible here, so the
  // sha256 must match; on a mismatch the differing files are named.
  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-pack-"));
  const packed = await sh("npm", ["pack", "--silent", "--pack-destination", packDir], { timeoutMs: 5 * 60_000 });
  const fresh = fs.readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  let packDetail = `exit ${packed.code}`;
  let same = false;
  if (fresh) {
    const freshSha = sha(fs.readFileSync(path.join(packDir, fresh)));
    same = freshSha === s;
    packDetail = same ? `${fresh} packs to ${s.slice(0, 16)}…` : `${fresh} packs to ${freshSha.slice(0, 16)}…, not ${s.slice(0, 16)}…`;
    if (!same) {
      const list = (tgz) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-unpack-"));
        spawnSync("tar", ["-xzf", tgz, "-C", dir]);
        const out = new Map();
        const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p2 = path.join(d, e.name); if (e.isDirectory()) walk(p2); else out.set(path.relative(dir, p2), sha(fs.readFileSync(p2))); } };
        walk(dir);
        fs.rmSync(dir, { recursive: true, force: true });
        return out;
      };
      const a = list(path.join(packDir, fresh));
      const b = list(tarball);
      const differ = [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f));
      packDetail += `; files that differ: ${differ.slice(0, 12).join(", ") || "none (metadata only)"}`;
    }
  }
  fs.rmSync(packDir, { recursive: true, force: true });
  record("rc", "the tree under test packs to exactly the package the run tested", same, packDetail);
  const apps = Object.keys(report.identity?.apps ?? {});
  // An app counts here when it ran against this package, or is carried and its carried line was
  // just checked against its own run.
  const covered = new Set([...apps, ...carriedChecked]);
  record("rc", "all four apps took part, or are carried from a checked earlier run", ["claude", "codex", "antigravity", "omp"].every((a) => covered.has(a)),
    `${apps.join(", ")}${carriedChecked.size ? `; carried: ${[...carriedChecked].join(", ")}` : ""}`);
  const selfLog = path.join(OUT, "rc-self-test.log");
  const self = await sh(process.execPath, [path.join(REPO, "scripts", "verify-real-apps.mjs"), "--self-test", run], { log: selfLog, timeoutMs: 10 * 60_000 });
  record("rc", "harness self-test on that run passes (every oracle shown able to fail)", self.code === 0, `exit ${self.code}`, [rel(selfLog)]);
}

// ── self-test: each claim check must catch the false claim it exists for ────────────────────
// Mutations of a copy of the built page, each one a claim that was really on the page (or would
// be an easy regression), paired with the check that must fail on it.
const MUTATIONS = [
  ["Eight MCP tools", "Five MCP tools", "states the number of MCP tools"],
  ["<code>link_discover</code>", "<code>link_teleport</code>", "every tool the page names exists"],
  ["Every 10th message", "After 10 messages, the next one waits", "names the held message"],
  ["At 50,", "At 100,", "stop number is THREAD_STOP_AT"],
  ["expires in five minutes", "expires in ten minutes", "join line lifetime"],
  ["Node 22.18 or later", "Node 22 or later", "Node minimum"],
  ["since 22.20 or 24.5", "since 24", "post-quantum Node versions"],
  ["npx -y agentlinx up --network", "npx agentlinx up --network", "npx agentlinx"],
  ["invite --grant read", "invite --grnt read", "every agentlinx command and flag"],
  ["you add one entry to its settings", "up adds itself", "only with \"you add\""],
  ["</ul><p class=\"fine center\">✓", "<li><span class=\"tick\" aria-hidden=\"true\">✓</span>Pi</li></ul><p class=\"fine center\">✓", "ticked apps are exactly"],
];
async function selfTest() {
  // The process-leak detector and the timeout must work on a known leak and a known hang.
  const leak = await sh("sh", ["-c", "sleep 30 & exit 0"]);
  record("selftest", "a run that leaves a background process behind is flagged", leak.leftover === true, `leftover ${leak.leftover}`);
  const marker = `gate-hang-${process.pid}`;
  const hang = await sh("sh", ["-c", `sh -c 'exec -a ${marker} sleep 60' & wait`], { timeoutMs: 1500 });
  await new Promise((r) => setTimeout(r, 300));
  const survivor = spawnSync("pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
  record("selftest", "a timed-out run is killed with everything under it", hang.timedOut === true && survivor === "", `timedOut ${hang.timedOut}; survivors ${survivor || "none"}`);
  const sample = "\x1b[33m  ﹣ a tailnet hub binds the 100.x address and prints the exposure warning (2.7ms) # no tailnet\x1b[39m\n  ﹣ something new (0.1ms) # SKIP\n  ✔ a passing test (1ms)\n"
    + "    ok 4 - serve refuses lan with no LAN address instead of binding 0.0.0.0 # SKIP this host has a LAN address\n    ok 5 - another new one # SKIP\n    ok 6 - a passing TAP test\n";
  const parsed = skippedTests(sample);
  const allowed = parsed.filter((t) => PLATFORM_SKIPS.some(([re]) => re.test(t.name)));
  record("selftest", "the skip parser finds every skipped test (spec and TAP) and allows only listed platform exceptions", parsed.length === 4 && allowed.length === 2, JSON.stringify(parsed));
  const clean = await sh("sh", ["-c", "exit 0"]);
  record("selftest", "a clean run is not flagged", clean.leftover === false && clean.timedOut === false);
  const src = path.join(REPO, "site");
  const html = fs.readFileSync(path.join(src, "index.html"), "utf8");
  for (const [from, to, checkPart] of MUTATIONS) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-selftest-"));
    try {
      if (!html.includes(from)) { record("selftest", `mutation "${from}" applies to the built page`, false, "the text is not on the page any more: update MUTATIONS"); continue; }
      fs.writeFileSync(path.join(dir, "index.html"), html.replace(from, to));
      const mark = results.length;
      const quiet = console.log;
      console.log = () => {};
      try { await siteClaims(null, dir); } finally { console.log = quiet; }
      const produced = results.splice(mark);
      const hit = produced.filter((r) => r.check.includes(checkPart));
      record("selftest", `"${to}" is caught by the check "${checkPart}"`, hit.length > 0 && hit.every((r) => r.status === "FAIL"),
        hit.length ? hit.map((r) => `${r.status}: ${r.detail}`).join("; ") : "no such check ran");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// ── run ──────────────────────────────────────────────────────────────────────────────────────
const started = Date.now();
if (argv["self-test"]) {
  await selfTest();
  const failed = results.filter((r) => r.status === "FAIL");
  console.log(`\nself-test ${failed.length === 0 ? "PASS" : "FAIL"}: ${results.length} mutations, ${failed.length} not caught`);
  process.exit(failed.length === 0 ? 0 : 1);
}
await preflight();
const preflightOk = results.every((r) => r.status === "PASS");
if (!preflightOk) {
  console.log("preflight failed: not running further checks, their results would not be trustworthy");
} else {
  if (GROUP !== "site") {
    const before = homeSnapshot();
    await ciOnEachNode();
    const after = homeSnapshot();
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().filter((k) => before[k] !== after[k]);
    fs.writeFileSync(path.join(OUT, "home-diff.txt"), keys.map((k) => `${before[k] === undefined ? "added  " : after[k] === undefined ? "removed" : "changed"} ~/${k}`).join("\n") + "\n");
    record("home", "the real home directory did not change while tests ran", keys.length === 0, keys.slice(0, 5).join(", "), ["home-diff.txt"]);
    await buildIsCurrent("build", "build", "ui-dist");
  }
  if (GROUP !== "code") {
    await buildIsCurrent("site", "build:site", "site");
    const pages = await siteRender();
    await siteClaims(pages);
  }
  if (argv["rc-run"]) await releaseCandidate();
  await postflight();
}
const failed = results.filter((r) => r.status === "FAIL");
const verdict = failed.length === 0 ? "PASS" : "FAIL";
const minutes = ((Date.now() - started) / 60_000).toFixed(1);
fs.writeFileSync(path.join(OUT, "gate.json"), `${JSON.stringify({ verdict, group: GROUP, nodes: NODES, minutes: Number(minutes), results }, null, 2)}\n`);
const md = [
  `# AgentLinx launch gate: ${verdict}`, "",
  `Group ${GROUP} · ${new Date().toISOString()} · ${minutes} min · ${results.length} checks, ${failed.length} failed · Nodes: ${NODES.map((d) => nodeVersion(d) ?? d).join(", ")}`, "",
  "| Stage | Check | Status | Detail | Evidence |", "|---|---|---|---|---|",
  ...results.map((r) => `| ${r.stage} | ${r.check} | ${r.status} | ${r.detail.replace(/\n/g, "<br>").replace(/\|/g, "\\|").slice(0, 400)} | ${r.evidence.join("<br>")} |`), "",
  "## Not covered by this gate", "",
  "- Real agent apps: run scripts/verify-real-apps.mjs (--lifecycle on the packed release candidate), then pass it here with --rc-run and --rc-tarball.",
  "- Two physical computers: the cross-computer tests use two homes on one machine over real TLS, not two machines.",
  "- macOS and Windows: everything here runs on Linux.",
  "- Claims about other products (agent teams, Claude Desktop skills, the Grok Build rename) are sourced in docs/verification.md, not checked by code.",
  "",
];
fs.writeFileSync(path.join(OUT, "gate-report.md"), md.join("\n"));
console.log(`\n${verdict}: ${results.length} checks, ${failed.length} failed. Report: ${path.join(OUT, "gate-report.md")}`);
process.exit(verdict === "PASS" ? 0 : 1);
