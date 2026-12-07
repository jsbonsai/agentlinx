#!/usr/bin/env node
// Turn one real cross-app trial from a verify-real-apps run into the homepage's replay data.
//
//   node scripts/homepage-replay.mjs <run dir> <trial tag> [--draft] [--carry <app>=<run dir>]...
//   node scripts/homepage-replay.mjs ~/.cache/agentlinx-verify/2026-12-06T... L3-claude-to-antigravity-1
//
// It refuses a run that is not release evidence (verdict PASS, scope full, a clean commit, a
// package sha256) unless --draft is given; the page then carries a DRAFT banner (web/site/render.ts),
// and scripts/launch-gate.mjs fails the site until it is regenerated from a release run.
//
// --carry <app>=<run dir> is the one stated exception: an app that could not run against this
// package (its account was out of quota on launch day) is shown with its results from an earlier
// run, on the page, in its own words: which run, which package, its counts, how many of its
// trials were stopped by the quota, and which files differ between that package and this one.
// The run under test must then be PARTIAL PASS with exactly the carried apps missing; each run
// dir must hold its rc-package/*.tgz, checked against the sha256 its report recorded.
//
// The homepage shows what the apps recorded, nothing written by hand: every tool call, its
// arguments and its output come from the trial's own traces, and the file names the run, the
// evidence files and their sha256 so anyone can check them against the run's MANIFEST.sha256.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const draft = args.includes("--draft");
const carry = new Map();
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--draft") continue;
  if (args[i] === "--carry") {
    const m = /^([a-z]+)=(.+)$/.exec(args[++i] ?? "");
    if (!m) { console.error("--carry takes <app>=<run dir>"); process.exit(2); }
    carry.set(m[1], path.resolve(m[2]));
    continue;
  }
  positional.push(args[i]);
}
const [runDir, tag] = positional;
if (!runDir || !tag) {
  console.error("usage: node scripts/homepage-replay.mjs <run dir> <trial tag> [--draft] [--carry <app>=<run dir>]...");
  process.exit(2);
}
const ev = path.join(runDir, "evidence");
const meta = JSON.parse(fs.readFileSync(path.join(ev, `${tag}-meta.json`), "utf8"));
const lines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** AgentLinx tool calls in order: { tool, args, output, isError }. */
function calls(app, file) {
  const ev = lines(file);
  const out = [];
  if (app === "claude") {
    const byId = new Map();
    for (const e of ev) for (const c of e.message?.content ?? []) {
      if (c.type === "tool_use" && /^mcp__agentlinx__link_/.test(c.name)) { const r = { tool: c.name.slice(16), args: c.input ?? {}, output: null, isError: false }; byId.set(c.id, r); out.push(r); }
      if (c.type === "tool_result" && byId.has(c.tool_use_id)) {
        const r = byId.get(c.tool_use_id);
        r.output = typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n");
        r.isError = c.is_error === true;
      }
    }
  } else if (app === "codex") {
    for (const e of ev) {
      const it = e.item;
      if (e.type === "item.completed" && it?.type === "mcp_tool_call" && it.server === "agentlinx") {
        out.push({ tool: it.tool, args: it.arguments ?? {}, output: (it.result?.content ?? []).map((x) => x.text ?? "").join("\n"), isError: it.status !== "completed" || it.error != null });
      }
    }
  } else if (app === "antigravity") {
    for (const e of ev) {
      const st = e.event === "step_update" ? e.step_update : null;
      if (!st || st.step_type !== "tool" || st.state === "ACTIVE" || st.tool_name !== "call_mcp_tool") continue;
      const p = st.tool_info?.parameters ?? {};
      if (p.ServerName !== "agentlinx") continue;
      out.push({ tool: p.ToolName, args: p.Arguments ?? {}, output: String(st.tool_info?.output ?? st.tool_info?.error?.message ?? ""), isError: st.state !== "DONE" });
    }
  } else if (app === "omp") {
    const argsById = new Map();
    for (const e of ev) {
      if (e.type === "tool_execution_start") argsById.set(e.toolCallId, e.args);
      if (e.type === "tool_execution_end" && e.toolName === "bash") {
        const cmd = String((e.args ?? argsById.get(e.toolCallId) ?? {}).command ?? "");
        const m = /^\s*mcp__agentlinx_(link_[a-z_]+)\s*(?:-j\s+'(.*)')?/s.exec(cmd);
        if (!m) continue;
        let args = {};
        try { args = m[2] ? JSON.parse(m[2]) : {}; } catch { args = { raw: m[2] }; }
        out.push({ tool: m[1], args, output: (e.result?.content ?? []).map((x) => x.text ?? "").join("\n"), isError: e.isError === true });
      }
    }
  } else {
    throw new Error(`no parser for ${app}`);
  }
  // Only the round trip itself: rosters and room lists name the host computer.
  return out.filter((c) => c.tool === "link_send" || c.tool === "link_wait");
}

const files = {
  sender: path.join(ev, `${tag}-sender-${meta.sender}.stdout`),
  receiver: path.join(ev, `${tag}-receiver-${meta.receiver}.stdout`),
  journal: path.join(ev, `${tag}-journal.json`),
};
const journal = JSON.parse(fs.readFileSync(files.journal, "utf8"));
const delivered = journal.filter((e) => e.outcome === "delivered" && [meta.sName, meta.rName].includes(e.from));
if (!delivered.some((e) => e.text === `PING-${meta.nonce}`) || !delivered.some((e) => String(e.text).includes(`PONG-${meta.nonce}`))) {
  console.error(`${tag}: the hub journal does not show both deliveries; refusing to put it on the homepage`);
  process.exit(1);
}
const report = JSON.parse(fs.readFileSync(path.join(runDir, "report.json"), "utf8"));
/** The package a run tested, from its rc-package folder, checked against the sha256 its report recorded. */
function runPackage(dir, rep) {
  const pkgDir = path.join(dir, "rc-package");
  const tgz = fs.existsSync(pkgDir) ? fs.readdirSync(pkgDir).find((f) => f.endsWith(".tgz")) : null;
  if (!tgz) { console.error(`${dir}: no rc-package/*.tgz`); process.exit(1); }
  const file = path.join(pkgDir, tgz);
  if (sha(file) !== rep.identity?.tarball?.sha256) { console.error(`${file} is not the package ${path.basename(dir)} tested`); process.exit(1); }
  return file;
}
/** Files whose bytes differ between two packages (or exist in only one). */
function changedFiles(a, b) {
  const unpack = (file) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-pkg-"));
    execFileSync("tar", ["xzf", file, "-C", dir]);
    const out = new Map();
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.set(path.relative(path.join(dir, "package"), f), sha(f)); } };
    walk(path.join(dir, "package"));
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  };
  const x = unpack(a);
  const y = unpack(b);
  return [...new Set([...x.keys(), ...y.keys()])].filter((f) => x.get(f) !== y.get(f)).sort();
}
const missingApps = /^partial: apps ([a-z,]+) not run$/.exec(report.scope ?? "")?.[1]?.split(",").sort() ?? [];
const carriedOk = carry.size > 0 && report.verdict === "PARTIAL PASS"
  && JSON.stringify(missingApps) === JSON.stringify([...carry.keys()].sort());
if (carry.size > 0 && !carriedOk) {
  console.error(`--carry ${[...carry.keys()].join(",")} needs a PARTIAL PASS run missing exactly those apps; ${path.basename(runDir)} is ${report.verdict}, scope ${report.scope}`);
  process.exit(1);
}
const release = (report.verdict === "PASS" && report.scope === "full" || carriedOk) && report.identity?.repoDirty === 0 && !!report.identity?.tarball?.sha256;
if (!release && !draft) {
  console.error(`${path.basename(runDir)} is not release evidence (verdict ${report.verdict}, scope ${report.scope}, uncommitted files ${report.identity?.repoDirty ?? "?"}, package sha256 ${report.identity?.tarball?.sha256 ? "recorded" : "missing"}). Pass --draft to use it anyway; the page will say DRAFT.`);
  process.exit(1);
}
const data = {
  source: {
    run: path.basename(runDir),
    trial: tag,
    verdict: report.verdict,
    repoCommit: report.identity?.repoCommit ?? null,
    tarballSha256: report.identity?.tarball?.sha256 ?? null,
    apps: Object.fromEntries(Object.entries(report.identity?.apps ?? {}).map(([k, v]) => [k, v.version ?? null])),
    recordedAt: new Date(Math.min(...journal.map((e) => e.ts))).toISOString(),
    evidence: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { file: `evidence/${path.basename(f)}`, sha256: sha(f) }])),
  },
  sender: { app: meta.sender, name: meta.sName, calls: calls(meta.sender, files.sender) },
  receiver: { app: meta.receiver, name: meta.rName, calls: calls(meta.receiver, files.receiver) },
  nonce: meta.nonce,
};
const homeDir = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "web", "src", "home");
const out = path.join(homeDir, "replay-data.json");
fs.writeFileSync(out, `${JSON.stringify(data, null, 2)}\n`);
// The run's summary, for the homepage's receipts: counts per ordered pair and per check, as the
// report states them.
{
  const receipts = fs.readFileSync(path.join(runDir, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const summary = {
    run: path.basename(runDir),
    verdict: report.verdict,
    scope: report.scope,
    counts: report.counts,
    recordedAt: data.source.recordedAt,
    repoCommit: report.identity?.repoCommit ?? null,
    repoDirty: report.identity?.repoDirty ?? null,
    tarballSha256: report.identity?.tarball?.sha256 ?? null,
    apps: data.source.apps,
    pairs: report.pairs,
    reads: receipts.filter((r) => r.layer === 3 && /reads a peer's file/.test(r.check)).map((r) => ({ app: r.app, status: r.status })),
    loads: receipts.filter((r) => r.layer === 2).map((r) => ({ app: r.app, status: r.status })),
    uninstall: receipts.filter((r) => r.layer >= 4).map((r) => ({ check: r.check, status: r.status })),
  };
  if (carry.size > 0) {
    const mine = runPackage(runDir, report);
    summary.carried = {};
    for (const [app, dir] of carry) {
      const rep = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
      if (rep.identity?.repoDirty !== 0 || !rep.identity?.tarball?.sha256) { console.error(`${dir} is not from a clean commit with a recorded package`); process.exit(1); }
      const rec = fs.readFileSync(path.join(dir, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const involves = (r) => String(r.pair ?? r.app ?? "").split("→").includes(app);
      // A trial the app's own service refused for quota never started: its sender's stderr says so.
      const quota = rec.filter((r) => r.layer === 3 && r.pair && involves(r) && r.status === "FAIL"
        && (r.evidence ?? []).some((f) => /\.stderr$/.test(f) && fs.existsSync(path.join(dir, f)) && /RESOURCE_EXHAUSTED|quota reached/i.test(fs.readFileSync(path.join(dir, f), "utf8"))));
      const pairs = Object.fromEntries(Object.entries(rep.pairs ?? {}).filter(([p]) => p.split("→").includes(app)));
      summary.carried[app] = {
        run: path.basename(dir),
        verdict: rep.verdict,
        recordedAt: fs.statSync(path.join(dir, "report.json")).mtime.toISOString(),
        repoCommit: rep.identity?.repoCommit ?? null,
        tarballSha256: rep.identity.tarball.sha256,
        version: rep.identity?.apps?.[app]?.version ?? null,
        pairs,
        quotaBlocked: quota.length,
        otherFailures: rec.filter((r) => r.status === "FAIL" && involves(r)).length - quota.length,
        reads: rec.filter((r) => r.layer === 3 && /reads a peer's file/.test(r.check) && r.app === app).map((r) => ({ app: r.app, status: r.status })),
        loads: rec.filter((r) => r.layer === 2 && r.app === app).map((r) => ({ app: r.app, status: r.status })),
        changedFiles: changedFiles(runPackage(dir, rep), mine),
      };
    }
  }
  fs.writeFileSync(path.join(homeDir, "receipts.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.error(`wrote ${path.join(homeDir, "receipts.json")}: verdict ${summary.verdict}, ${Object.keys(summary.pairs ?? {}).length} pairs`);
}
console.error(`wrote ${out}: ${data.sender.app} ${data.sender.calls.length} calls, ${data.receiver.app} ${data.receiver.calls.length} calls`);
