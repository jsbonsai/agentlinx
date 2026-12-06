// The "lan" scenario of scripts/vm-lab.mjs: three computers on one private LAN, no internet.
// Every check is judged from what the machines returned (tool results, exit codes, the hub's
// JSON), never from a description of it. Evidence files are written to the run directory.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export async function run({ vms, record, tarball, OUT, REPO, log }) {
  const { hub, laptop, stranger } = vms;
  const all = [hub, laptop, stranger];
  const nonce = crypto.randomBytes(4).toString("hex");
  let n = 0;
  const save = (name, body) => { const f = `${String(++n).padStart(2, "0")}-${name}`; fs.writeFileSync(path.join(OUT, f), typeof body === "string" ? body : JSON.stringify(body, null, 2)); return f; };
  const sh = async (vm, label, cmd, opts = {}) => {
    const r = await vm.sh(cmd, opts);
    const file = save(`${vm.name}-${label}.txt`, `$ ${cmd}\n--- exit ${r.code} (${r.ms} ms)\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n`);
    return { ...r, file };
  };

  // ── provision: the package under test, then the internet goes away ────────────────────────
  log(`provisioning (nonce ${nonce})`);
  await Promise.all(all.map(async (vm) => {
    const apk = await sh(vm, "apk-npm", "apk add --no-cache npm >/dev/null && npm --version", { timeoutMs: 300_000 });
    await vm.write("/root/agentlinx.tgz", fs.readFileSync(tarball));
    for (const f of ["mcp-agent.mjs", "flood.mjs"]) await vm.write(`/root/lab/${f}`, fs.readFileSync(path.join(REPO, "scripts", "vm-lab", f)));
    const inst = await sh(vm, "install", "npm install -g --no-fund --no-audit /root/agentlinx.tgz >/dev/null && agentlinx --version", { timeoutMs: 300_000 });
    record("install", `${vm.name}: npm installs the package under test`, apk.code === 0 && inst.code === 0 && /\d+\.\d+\.\d+/.test(inst.stdout), inst.stdout.trim() || inst.stderr.slice(-300), [inst.file]);
  }));
  const repo = (dir, tag) => `mkdir -p ${dir} && cd ${dir} && git init -q && git config user.email lab@example.invalid && git config user.name lab && printf '${tag}-README-${nonce}\\n' > README.md && printf 'SECRET-${tag}-${nonce}\\n' > .env && git add README.md && git commit -qm init`;
  await sh(hub, "repos", `${repo("/root/web", "WEB")} && ${repo("/root/ops", "OPS")}`);
  await sh(laptop, "repos", `${repo("/root/api", "API")} && ${repo("/root/mobile", "MOBILE")}`);
  await Promise.all(all.map(async (vm) => {
    const r = await sh(vm, "cut-internet", "ip link set eth0 down && ip addr flush dev eth0 && if wget -q -T 4 -O /dev/null http://dl-cdn.alpinelinux.org/; then echo INTERNET-STILL-UP; exit 1; fi; ip -4 -o addr show up | awk '{print $2, $4}'");
    record("network", `${vm.name}: no internet; its only network is the lab LAN`, r.code === 0 && new RegExp(`eth1 ${vm.lanIp.replace(/\./g, "\\.")}/24`).test(r.stdout) && !/eth0/.test(r.stdout), r.stdout.trim().replace(/\n/g, "; "), [r.file]);
  }));
  const ping = await sh(laptop, "ping-hub", "ping -c 2 -W 2 10.77.0.10");
  record("network", "laptop reaches hub over the LAN", ping.code === 0, ping.stdout.split("\n").filter((l) => /packets/.test(l)).join(""), [ping.file]);

  // ── hub: up on the LAN ──────────────────────────────────────────────────────────────────────
  const upAt = Date.now();
  const up = await sh(hub, "up", "agentlinx up --network lan --grant read --detach --no-connect --no-input --json", { timeoutMs: 120_000 });
  let info = null;
  try { info = JSON.parse(up.stdout); } catch {}
  record("hub", "`up --network lan --grant read` starts the room", up.code === 0 && info?.ok === true, up.code === 0 ? "" : up.stderr.slice(-300), [up.file]);
  if (!info) throw new Error("up gave no JSON");
  record("hub", "the hub binds the LAN address, and loopback only besides", info.hub?.endpoint === "10.77.0.10:47900" && JSON.stringify([...(info.hub?.listen ?? [])].sort()) === JSON.stringify(["10.77.0.10", "127.0.0.1"]), `${info.hub?.endpoint}; listen ${JSON.stringify(info.hub?.listen)}`);
  const joinLine = info.invite?.joinLine ?? "";
  record("hub", "the printed join line carries the ticket and --grant read", /^AGENTLINX_TICKET=alx1\.\S+ (npx -y )?agentlinx join\b/.test(joinLine) && /--grant read/.test(joinLine), joinLine.replace(/alx1\.\S+/, "alx1.<ticket>"));
  // Until the package is on npm, `npx -y agentlinx` would fetch nothing, so the VMs run the
  // installed release candidate instead. Nothing else in the line changes.
  const pasted = joinLine.replace(" npx -y agentlinx ", " agentlinx ");

  // ── laptop: paste the line ────────────────────────────────────────────────────────────────
  const join = await sh(laptop, "join", `cd /root/api && ${pasted}`, { timeoutMs: 120_000 });
  record("join", "laptop: the pasted join line joins the room from another computer", join.code === 0, (join.stdout + join.stderr).trim().split("\n").slice(-3).join(" / "), [join.file]);

  // ── phase 1: two agents on two computers ──────────────────────────────────────────────────
  const plan = (server, cwd, steps) => JSON.stringify({ server: ["agentlinx", "mcp", "--rooms", "--harness", server], cwd, steps });
  const at = (lines, i) => lines.filter((l) => l?.step === i && !l.waiting).at(-1) ?? null;
  await hub.write("/root/lab/hubA.json", plan("claude", "/root/web", [
    { call: "link_status" }, { print: "ready" },
    { waitFor: `PING-${nonce}`, timeoutSec: 240 },
    { call: "link_send", args: { to: "$from", message: `PONG-${nonce}` } },
    { call: "link_exec", args: { to: "$from", action: "read_file", filePath: "README.md" } },
    { call: "link_exec", args: { to: "$from", action: "read_file", filePath: ".env" } },
    { print: "phase1" },
    { waitFor: `FLOOD-PING-${nonce}`, timeoutSec: 600 },
    { call: "link_send", args: { to: "$from", message: `FLOOD-PONG-${nonce}` } },
    { waitFor: `LOCAL-PING-${nonce}`, timeoutSec: 600 },
    { call: "link_send", args: { to: "$from", message: `LOCAL-PONG-${nonce}` } },
  ]));
  const hubA = await hub.spawnProc("hubA", "node /root/lab/mcp-agent.mjs /root/lab/hubA.json");
  const ready = await hub.waitLine("hubA", (v) => v?.event === "ready" || v?.event === "fatal", 90_000);
  const hubStatus = at(hubA, 0);
  record("agents", "hub: an agent in /root/web attaches as claude-web", ready?.event === "ready" && /attached as claude-web\b/.test(hubStatus?.text ?? ""), (hubStatus?.text ?? JSON.stringify(ready)).split("\n")[0]);

  await laptop.write("/root/lab/laptopB.json", plan("codex", "/root/api", [
    { call: "link_status" }, { call: "link_list" },
    { call: "link_send", args: { to: "claude-web", message: `PING-${nonce}` } },
    { waitFor: `PONG-${nonce}`, timeoutSec: 120 },
    { call: "link_exec", args: { to: "claude-web", action: "read_file", filePath: "README.md" } },
    { call: "link_exec", args: { to: "claude-web", action: "read_file", filePath: ".env" } },
    { call: "link_exec", args: { to: "claude-web", action: "git_log", count: 1 } },
  ]));
  const lapB = await laptop.spawnProc("lapB", "node /root/lab/mcp-agent.mjs /root/lab/laptopB.json");
  const lapDone = await laptop.waitLine("lapB", (v) => v?.event === "done" || v?.event === "fatal", 300_000);
  const hubPhase1 = await hub.waitLine("hubA", (v) => v?.event === "phase1" || v?.event === "fatal", 60_000) ?? hubA.find((v) => v?.event === "phase1");
  const status = at(lapB, 0)?.text ?? "";
  record("agents", "laptop: an agent in /root/api attaches; the room knows it by the laptop's name (laptop.codex-api)", /attached as codex-api\b/.test(status) && /laptop\.codex-api \(this agent\)/.test(at(lapB, 1)?.text ?? ""), `${status.split("\n")[0]} / ${(at(lapB, 1)?.text ?? "").split("\n").find((l) => /this agent/.test(l)) ?? ""}`);
  const kx = /X25519MLKEM768|X25519\b/.exec(status)?.[0];
  record("crypto", "post-quantum key exchange between the two computers (X25519MLKEM768)", kx === "X25519MLKEM768", status.split("\n").find((l) => /X25519/.test(l)) ?? "no key exchange named in link_status");
  record("agents", "laptop's link_list shows the hub's agent", /claude-web/.test(at(lapB, 1)?.text ?? ""), (at(lapB, 1)?.text ?? "").split("\n").slice(0, 3).join(" / "));
  record("messages", "laptop → hub: the message arrives on the other computer", at(hubA, 2)?.matched === true && at(hubA, 2)?.from === "laptop.codex-api", `hub got it from ${at(hubA, 2)?.from}`);
  record("messages", "hub → laptop: the reply arrives", at(lapB, 3)?.matched === true, (at(lapB, 3)?.text ?? "").split("\n")[0]);
  record("read", "laptop reads a file in the hub's repo with link_exec (--grant read)", (at(lapB, 4)?.text ?? "").includes(`WEB-README-${nonce}`) && !at(lapB, 4)?.isError, (at(lapB, 4)?.text ?? "").slice(0, 160));
  record("read", "laptop cannot read the hub's .env", at(lapB, 5)?.isError === true && /sensitive file/.test(at(lapB, 5)?.text ?? "") && !(at(lapB, 5)?.text ?? "").includes(`SECRET-WEB-${nonce}`), (at(lapB, 5)?.text ?? "").slice(0, 160));
  record("read", "laptop reads the hub's git log", !at(lapB, 6)?.isError && /init/.test(at(lapB, 6)?.text ?? ""), (at(lapB, 6)?.text ?? "").slice(0, 160));
  record("read", "hub reads a file in the laptop's repo (the join line's --grant read)", (at(hubA, 4)?.text ?? "").includes(`API-README-${nonce}`) && !at(hubA, 4)?.isError, (at(hubA, 4)?.text ?? "").slice(0, 160));
  record("read", "hub cannot read the laptop's .env", at(hubA, 5)?.isError === true && /sensitive file/.test(at(hubA, 5)?.text ?? "") && !(at(hubA, 5)?.text ?? "").includes(`SECRET-API-${nonce}`), (at(hubA, 5)?.text ?? "").slice(0, 160));
  record("mcp", "the MCP servers wrote nothing but JSON-RPC frames to stdout", lapDone?.event === "done" && (lapDone.nonJsonStdout ?? []).length === 0, lapDone?.event === "done" ? JSON.stringify(lapDone.nonJsonStdout) : JSON.stringify(lapDone));
  if (!hubPhase1) record("agents", "hub agent finished phase 1", false, JSON.stringify(hubA.slice(-3)));

  // ── a used join line is refused (before the stranger floods, so a refusal is not a rate limit) ──
  // The refusal must be single use, not expiry: the line lives five minutes, so the retry has to
  // come well inside that for the check to mean anything.
  const reuseAfter = Math.round((Date.now() - upAt) / 1000);
  const reuse = await sh(stranger, "reuse-ticket", `${pasted}`, { timeoutMs: 120_000 });
  record("tickets", "stranger: the join line the laptop already used is refused, inside its five minutes", reuseAfter < 240 && reuse.code !== 0 && /did not admit a fresh identity by this invite/.test(reuse.stdout + reuse.stderr), `${reuseAfter} s after up: ${(reuse.stdout + reuse.stderr).trim().split("\n").slice(-2).join(" / ")}`, [reuse.file]);

  // ── phase 2: floods of unknown keys must not keep the owner's agents out (F25) ─────────────
  const flood = async (vm, target, label) => {
    const lines = await vm.spawnProc(label, `node /root/lab/flood.mjs ${target} 47900 45 32`);
    return { lines, done: vm.waitLine(label, (v) => v?.event === "flood", 120_000) };
  };
  const secondAgent = async (vm, name, harness, cwd, ping, pong, expectName) => {
    await vm.write(`/root/lab/${name}.json`, plan(harness, cwd, [
      { call: "link_status" },
      { call: "link_send", args: { to: "claude-web", message: ping } },
      { waitFor: pong, timeoutSec: 120 },
    ]));
    const lines = await vm.spawnProc(name, `node /root/lab/mcp-agent.mjs /root/lab/${name}.json`);
    const end = await vm.waitLine(name, (v) => v?.event === "done" || v?.event === "fatal", 240_000);
    return { status: at(lines, 0), sent: at(lines, 1), got: at(lines, 2), end, expectName };
  };

  const lanFlood = await flood(stranger, "10.77.0.10", "floodLan");
  await new Promise((r) => setTimeout(r, 10_000));
  const mob = await secondAgent(laptop, "lapC", "codex", "/root/mobile", `FLOOD-PING-${nonce}`, `FLOOD-PONG-${nonce}`);
  const lanResult = await lanFlood.done;
  save("stranger-flood-lan.json", lanResult ?? "no result");
  const overBudget = (r) => r?.answers?.["close:4429 Connection rate limit exceeded"] ?? 0;
  record("flood", "control: the stranger's LAN flood ran past its address's connection budget", overBudget(lanResult) > 0, JSON.stringify(lanResult?.answers ?? lanResult));
  record("flood", "during a LAN flood, a new agent on the laptop is admitted", /attached as codex-mobile\b/.test(mob.status?.text ?? ""), (mob.status?.text ?? JSON.stringify(mob.end)).split("\n")[0]);
  record("flood", "during a LAN flood, its message and the reply get through", mob.got?.matched === true, (mob.got?.text ?? "").split("\n")[0]);

  // The hub's own agents reach it on whichever address the room records (loopback or the LAN
  // address), so the flood spends the budget of both.
  const localFloods = [await flood(hub, "127.0.0.1", "floodLoopback"), await flood(hub, "10.77.0.10", "floodSelfLan")];
  await new Promise((r) => setTimeout(r, 10_000));
  const ops = await secondAgent(hub, "hubD", "claude", "/root/ops", `LOCAL-PING-${nonce}`, `LOCAL-PONG-${nonce}`);
  const localResults = await Promise.all(localFloods.map((f) => f.done));
  save("hub-flood-local.json", localResults);
  record("flood", "control: a flood on the hub's own machine ran past the connection budget of loopback and of the LAN address", localResults.every((r) => overBudget(r) > 0), JSON.stringify(localResults.map((r) => r?.answers ?? r)));
  record("flood", "F25: during a flood on the hub's own machine, the owner's new agent there is admitted", /attached as claude-ops\b/.test(ops.status?.text ?? ""), (ops.status?.text ?? JSON.stringify(ops.end)).split("\n")[0]);
  record("flood", "F25: and its message and the reply get through", ops.got?.matched === true, (ops.got?.text ?? "").split("\n")[0]);

  // ── evidence ──────────────────────────────────────────────────────────────────────────────
  save("hub-agent-claude-web.jsonl", hubA.map((l) => JSON.stringify(l)).join("\n"));
  save("laptop-agent-codex-api.jsonl", lapB.map((l) => JSON.stringify(l)).join("\n"));
  const st = await sh(hub, "status", "agentlinx status 2>&1 | head -40; echo; grep -c pairing_rate_limited /root/.agentlinx/audit.log 2>/dev/null || true");
  const errs = await sh(hub, "hub-log", "tail -n 60 /root/.agentlinx/rooms/lab/up.log 2>/dev/null || ls -R /root/.agentlinx | head -40");
  record("evidence", "hub status and log saved", st.code === 0, "", [st.file, errs.file]);
  // F26: the hub's log once told an AgentLinx user to type omp's slash commands.
  record("wording", "the hub's pairing-request notes name AgentLinx commands, not omp's /link", /pairing request #/.test(errs.stdout) && !/\/link (invite|join)/.test(errs.stdout) && /agentlinx invite/.test(errs.stdout), (errs.stdout.split("\n").find((l) => /add a device|\/link/.test(l)) ?? "no pairing request in the log").trim().slice(0, 200), [errs.file]);
}
