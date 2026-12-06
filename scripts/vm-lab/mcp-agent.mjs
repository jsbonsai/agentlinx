// Runs inside a lab VM: plays one agent app. It starts the AgentLinx MCP server exactly as an app
// would (the stdio command `up` prints), speaks JSON-RPC to it, runs a plan of tool calls, and
// prints one JSON line per result for the host to judge. No model is involved: this tests
// AgentLinx across real machines, not an agent's judgement (scripts/verify-real-apps.mjs does that).
//
//   node mcp-agent.mjs <plan.json>
//   plan: { "server": ["agentlinx","mcp","--rooms","--harness","claude"], "cwd": "/root/web",
//           "steps": [ {"call":"link_status","args":{}},
//                      {"print":"ready"},
//                      {"waitFor":"PING-1234","timeoutSec":120},
//                      {"call":"link_send","args":{"to":"$from","message":"PONG-1234"}} ] }
//   "$from" is replaced by the sender of the last message waitFor matched.
//   output lines: {"step":0,"call":"link_status","isError":false,"text":"...","ms":12}
//                 {"event":"ready"}   {"event":"done"}   {"event":"fatal","error":"..."}

import { spawn } from "node:child_process";
import fs from "node:fs";

const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const server = spawn(plan.server[0], plan.server.slice(1), { cwd: plan.cwd, env: { ...process.env, ...(plan.env ?? {}) }, stdio: ["pipe", "pipe", "pipe"] });
let stderr = "";
server.stderr.on("data", (c) => { stderr += c; });
let buf = "";
let nextId = 1;
const waiting = new Map();
const nonJson = [];
server.stdout.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let f;
    // CLAUDE.md: nothing but JSON-RPC frames on an MCP server's stdout. Anything else is recorded.
    try { f = JSON.parse(line); } catch { nonJson.push(line.slice(0, 200)); continue; }
    if (f.id !== undefined && waiting.has(f.id)) { waiting.get(f.id)(f); waiting.delete(f.id); }
  }
});
server.on("exit", (code) => { for (const r of waiting.values()) r({ error: { message: `server exited ${code}: ${stderr.slice(-400)}` } }); waiting.clear(); });

function rpc(method, params, timeoutMs = 180_000) {
  const id = nextId++;
  return new Promise((resolve) => {
    const t = setTimeout(() => { waiting.delete(id); resolve({ error: { message: `timeout after ${timeoutMs} ms` } }); }, timeoutMs);
    waiting.set(id, (f) => { clearTimeout(t); resolve(f); });
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}
const textOf = (f) => (f.result?.content ?? []).map((c) => c.text ?? "").join("\n") || f.error?.message || "";

let lastFrom = null;
const subst = (v) => (typeof v === "string" ? v.replace(/\$from/g, lastFrom ?? "$from") : Array.isArray(v) ? v.map(subst) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)])) : v);

async function main() {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vm-lab", version: "1" } }, 60_000);
  if (init.error) { emit({ event: "fatal", error: `initialize: ${init.error.message}`, stderr: stderr.slice(-800) }); process.exit(1); }
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const tools = await rpc("tools/list", {}, 60_000);
  emit({ event: "tools", names: (tools.result?.tools ?? []).map((t) => t.name) });
  for (const [n, step] of plan.steps.entries()) {
    if (step.print) { emit({ event: step.print }); continue; }
    if (step.sleepMs) { await new Promise((r) => setTimeout(r, step.sleepMs)); continue; }
    if (step.waitFor) {
      const deadline = Date.now() + (step.timeoutSec ?? 120) * 1000;
      let matched = null;
      const seen = [];
      while (!matched && Date.now() < deadline) {
        const left = Math.max(1, Math.min(50, Math.round((deadline - Date.now()) / 1000)));
        const started = Date.now();
        const f = await rpc("tools/call", { name: "link_wait", arguments: { timeoutSec: left } }, (left + 30) * 1000);
        const text = textOf(f);
        seen.push(text.slice(0, 300));
        if (text.includes(step.waitFor)) {
          matched = text;
          lastFrom = /from (\S+)/.exec(text)?.[1] ?? null;
        }
        if (!matched) emit({ step: n, call: "link_wait", waiting: step.waitFor, isError: f.result?.isError === true, text: text.slice(0, 300), ms: Date.now() - started });
      }
      emit({ step: n, waitFor: step.waitFor, matched: !!matched, from: lastFrom, text: (matched ?? seen.at(-1) ?? "").slice(0, 2000) });
      continue;
    }
    const started = Date.now();
    const f = await rpc("tools/call", { name: step.call, arguments: subst(step.args ?? {}) }, (step.timeoutSec ?? 120) * 1000);
    emit({ step: n, call: step.call, args: subst(step.args ?? {}), isError: f.result?.isError === true || !!f.error, text: textOf(f).slice(0, 4000), structured: f.result?.structuredContent ?? null, ms: Date.now() - started });
  }
  emit({ event: "done", nonJsonStdout: nonJson });
  if (plan.stayOpen) await new Promise(() => {});
  server.kill();
  process.exit(0);
}
main().catch((err) => { emit({ event: "fatal", error: String(err?.stack ?? err) }); process.exit(1); });
