#!/usr/bin/env node
// The VM lab: AgentLinx across separate computers, on one machine, with nothing left behind.
//
//   node scripts/vm-lab.mjs --tarball agentlinx-x.y.z.tgz [--scenario lan|boot] [--out DIR]
//
// Each "computer" is an Alpine Linux VM that runs entirely from RAM (netboot, no disk image), with
// its own kernel, hostname, keys and IP address. They share a private virtual LAN (a userspace VDE
// switch, 10.77.0.0/24) and nothing else. Each VM also gets a NAT link to install Node and the
// package under test; the lab then switches that link off, so every check after it runs with no
// internet, the way a LAN-only room would. The host steers each VM over a virtio-serial port, which
// needs no network. When the run ends the VMs are gone; the run directory keeps the evidence.
//
// Scenario "lan" (the default):
//   hub      runs `agentlinx up --network lan --grant read`; one agent (claude-web in /root/web)
//   laptop   pastes the printed join line; one agent (codex-api in /root/api), later a second one
//   stranger never paired; floods the hub with unknown keys (F25), then tries the used join line
// Checks, each PASS or FAIL with evidence: the hub binds the LAN address; the join line works on
// another computer; messages both ways; link_exec reads across machines with --grant read and
// refuses .env; post-quantum key exchange between the two kernels; a LAN flood and a flood on the
// hub's own machine do not keep the owner's agents out; a used join line is refused.
//
// Needs: KVM, QEMU (qemu-system-x86_64, with vde support) and vde_switch, gpg, tar, and internet
// for the first boot. QEMU is taken from $AGENTLINX_QEMU_ROOT (an unpacked qemu tree, see
// CONTRIBUTING.md), else from PATH. Alpine's netboot files are downloaded once into
// ~/.cache/agentlinx-vm and verified against Alpine's release key before use.

import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = {};
for (let i = 2; i < process.argv.length; i++) {
  const m = /^--([a-z-]+)$/.exec(process.argv[i]);
  if (!m) { console.error(`vm-lab: unexpected argument ${process.argv[i]}`); process.exit(2); }
  argv[m[1]] = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : true;
}
const SCENARIO = argv.scenario ?? "lan";
const CACHE = path.join(os.homedir(), ".cache", "agentlinx-vm");
const OUT = path.resolve(argv.out ?? path.join(CACHE, "runs", new Date().toISOString().replace(/[:.]/g, "-")));
fs.mkdirSync(OUT, { recursive: true });
const ALPINE = { branch: "v3.25", version: "3.25.0", keyFpr: "0482D84022F52DF1C4E7CD43293ACD0907D9495A", keyUrl: "https://alpinelinux.org/keys/ncopa.asc" };
const MIRROR = "http://dl-cdn.alpinelinux.org/alpine";
const results = [];
const log = (s) => process.stdout.write(`${s}\n`);

function record(stage, check, ok, detail = "", evidence = []) {
  results.push({ stage, check, status: ok ? "PASS" : "FAIL", detail: String(detail), evidence });
  log(`${ok ? "PASS" : "FAIL"}  ${stage.padEnd(9)} ${check}${detail ? `: ${String(detail).split("\n")[0].slice(0, 220)}` : ""}`);
  return ok;
}
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// ── tools ────────────────────────────────────────────────────────────────────────────────────
function tools() {
  const root = process.env.AGENTLINX_QEMU_ROOT || (fs.existsSync(path.join(CACHE, "qemu", "usr", "bin", "qemu-system-x86_64")) ? path.join(CACHE, "qemu") : null);
  if (root) {
    const env = { ...process.env, LD_LIBRARY_PATH: [path.join(root, "usr", "lib"), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") };
    return { qemu: path.join(root, "usr", "bin", "qemu-system-x86_64"), vde: path.join(root, "usr", "bin", "vde_switch"), share: path.join(root, "usr", "share", "qemu"), env };
  }
  const which = (b) => spawnSync("sh", ["-c", `command -v ${b}`], { encoding: "utf8" }).stdout.trim();
  return { qemu: which("qemu-system-x86_64"), vde: which("vde_switch"), share: null, env: process.env };
}

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

/** Alpine's netboot kernel, initramfs and modloop, verified against Alpine's release key. */
async function alpine() {
  const dir = path.join(CACHE, "alpine");
  const boot = path.join(dir, "netboot", "boot");
  const tarName = `alpine-netboot-${ALPINE.version}-x86_64.tar.gz`;
  const tar = path.join(dir, tarName);
  const marker = path.join(dir, "VERIFIED");
  if (!fs.existsSync(marker) || fs.readFileSync(marker, "utf8").trim() !== `${tarName} ${fs.existsSync(tar) ? sha256(tar) : ""}`) {
    fs.mkdirSync(dir, { recursive: true });
    const base = `${MIRROR.replace("http:", "https:")}/${ALPINE.branch}/releases/x86_64/${tarName}`;
    if (!fs.existsSync(tar)) await download(base, tar);
    await download(`${base}.asc`, `${tar}.asc`);
    await download(ALPINE.keyUrl, path.join(dir, "release-key.asc"));
    const gnupg = fs.mkdtempSync(path.join(os.tmpdir(), "vm-lab-gpg-"));
    const env = { ...process.env, GNUPGHOME: gnupg };
    spawnSync("gpg", ["-q", "--import", path.join(dir, "release-key.asc")], { env });
    const fpr = spawnSync("gpg", ["--with-colons", "--fingerprint"], { env, encoding: "utf8" }).stdout.match(/^fpr:+([0-9A-F]+):/m)?.[1];
    const verify = spawnSync("gpg", ["--status-fd", "1", "--verify", `${tar}.asc`, tar], { env, encoding: "utf8" });
    fs.rmSync(gnupg, { recursive: true, force: true });
    const good = fpr === ALPINE.keyFpr && new RegExp(`VALIDSIG ${ALPINE.keyFpr}`).test(verify.stdout);
    if (!record("setup", `Alpine ${ALPINE.version} netboot is signed by Alpine's release key ${ALPINE.keyFpr.slice(-16)}`, good, good ? "" : `key ${fpr}; ${verify.stdout.slice(0, 200)}`)) throw new Error("unverified Alpine netboot");
    fs.rmSync(path.join(dir, "netboot"), { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, "netboot"), { recursive: true });
    spawnSync("tar", ["-xzf", tar, "-C", path.join(dir, "netboot")]);
    fs.writeFileSync(marker, `${tarName} ${sha256(tar)}\n`);
  } else {
    record("setup", `Alpine ${ALPINE.version} netboot verified earlier (signature checked when it was downloaded)`, true, fs.readFileSync(marker, "utf8").trim());
  }
  return { kernel: path.join(boot, "vmlinuz-virt"), initrd: path.join(boot, "initramfs-virt"), modloop: path.join(boot, "modloop-virt") };
}

// ── the boot overlay each VM fetches (Alpine apkovl) ────────────────────────────────────────
function overlay(name, lanIp) {
  const root = path.join(OUT, "ovl", name);
  const w = (rel, body, mode = 0o644) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body, { mode }); };
  w("etc/hostname", `${name}\n`);
  w("etc/hosts", `127.0.0.1 localhost ${name}\n`);
  w("etc/network/interfaces", `auto lo\niface lo inet loopback\n\nauto eth0\niface eth0 inet dhcp\n\nauto eth1\niface eth1 inet static\n\taddress ${lanIp}\n\tnetmask 255.255.255.0\n`);
  w("etc/apk/repositories", `${MIRROR}/${ALPINE.branch}/main\n${MIRROR}/${ALPINE.branch}/community\n`);
  w("etc/apk/world", "alpine-base\nnodejs\ngit\nopenssl\n");
  w("etc/.default_boot_services", "");
  w("etc/local.d/lab.start", "#!/bin/sh\nnode /etc/agentlinx-lab/guest-agent.mjs >/dev/console 2>&1 &\n", 0o755);
  w("etc/agentlinx-lab/guest-agent.mjs", fs.readFileSync(path.join(REPO, "scripts", "vm-lab", "guest-agent.mjs")));
  for (const [level, svc] of [["boot", "networking"], ["default", "local"]]) {
    const link = path.join(root, "etc", "runlevels", level, svc);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(`/etc/init.d/${svc}`, link);
  }
  const file = path.join(OUT, "ovl", `${name}.tar.gz`);
  const r = spawnSync("tar", ["-czf", file, "--owner=0", "--group=0", "--numeric-owner", "-C", root, "etc"]);
  if (r.status !== 0) throw new Error(`tar for ${name}: ${r.stderr}`);
  return file;
}

// ── one VM and its control channel ──────────────────────────────────────────────────────────
class Vm extends EventEmitter {
  constructor(name, index, lanIp) {
    super();
    Object.assign(this, { name, index, lanIp, nextId: 1, waiting: new Map(), buf: "" });
    this.sock = path.join(OUT, `${name}.sock`);
    this.hello = new Promise((resolve) => this.once("hello", resolve));
  }
  start(t, files, port) {
    const cmdline = ["console=ttyS0", "ip=dhcp", `alpine_repo=${MIRROR}/${ALPINE.branch}/main`, `modloop=http://10.0.2.2:${port}/modloop-virt`, `apkovl=http://10.0.2.2:${port}/ovl/${this.name}.tar.gz`].join(" ");
    const args = [
      ...(t.share ? ["-L", t.share] : []),
      "-machine", "q35,accel=kvm", "-cpu", "host", "-m", "1024", "-smp", "2",
      "-nodefaults", "-no-user-config", "-display", "none",
      // The VM dies with the lab, however the lab ends (even SIGKILL): no orphaned VMs.
      "-run-with", "exit-with-parent=on",
      "-kernel", files.kernel, "-initrd", files.initrd, "-append", cmdline,
      "-serial", `file:${path.join(OUT, `${this.name}.console.log`)}`,
      "-netdev", "user,id=wan", "-device", `virtio-net-pci,netdev=wan,mac=52:54:00:aa:00:${String(this.index).padStart(2, "0")}`,
      "-netdev", `vde,id=lan,sock=${path.join(OUT, "switch")}`, "-device", `virtio-net-pci,netdev=lan,mac=52:54:00:77:00:${String(this.index).padStart(2, "0")}`,
      "-chardev", `socket,id=ctl,path=${this.sock},server=on,wait=off`,
      "-device", "virtio-serial-pci", "-device", "virtserialport,chardev=ctl,name=lab",
    ];
    this.proc = spawn(t.qemu, args, { env: t.env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    this.proc.stderr.on("data", (c) => { err += c; });
    this.proc.on("exit", (code) => { this.exited = { code, err }; this.emit("exit", code); });
  }
  async connect() {
    for (let i = 0; i < 100 && !this.conn; i++) {
      if (this.exited) throw new Error(`${this.name}: qemu exited ${this.exited.code}: ${this.exited.err.slice(0, 400)}`);
      await new Promise((resolve) => {
        const c = net.connect(this.sock);
        c.once("connect", () => { this.conn = c; resolve(); });
        c.once("error", () => setTimeout(resolve, 100));
      });
    }
    if (!this.conn) throw new Error(`${this.name}: control socket never came up`);
    // QEMU holds this until the guest opens the port, so the hello comes back whenever the guest
    // agent starts, even if its own announcement went out before anyone listened.
    this.conn.write(`${JSON.stringify({ op: "hello" })}\n`);
    this.conn.on("data", (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.hello) this.emit("hello", m);
        else if (m.id !== undefined && this.waiting.has(m.id)) { this.waiting.get(m.id)(m); this.waiting.delete(m.id); }
        else if (m.name) this.emit(`proc:${m.name}`, m);
      }
    });
  }
  request(msg, timeoutMs = 300_000) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const t = setTimeout(async () => {
        this.waiting.delete(id);
        // Tell a hung command from a dead channel: does the agent still answer a hello?
        const alive = await Promise.race([new Promise((r) => { this.once("hello", () => r(true)); this.conn.write(`${JSON.stringify({ op: "hello" })}\n`); }), new Promise((r) => setTimeout(() => r(false), 10_000))]);
        resolve({ id, done: true, code: -1, stdout: "", stderr: `no answer from ${this.name} in ${timeoutMs} ms; its agent ${alive ? "still answers hello (the command hung)" : "does not answer hello either (control channel dead; see its console log)"}` });
      }, timeoutMs + 5_000);
      this.waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
      this.conn.write(`${JSON.stringify({ id, timeoutMs, ...msg })}\n`);
    });
  }
  sh(cmd, opts = {}) { return this.request({ op: "sh", cmd, ...opts }, opts.timeoutMs ?? 300_000); }
  write(file, data, mode) { return this.request({ op: "write", path: file, b64: Buffer.from(data).toString("base64"), mode }); }
  /** Start a long-running process; resolves events through `on(proc:name)`; lines are JSON when possible. */
  async spawnProc(name, cmd, opts = {}) {
    const lines = [];
    this.on(`proc:${name}`, (m) => { if (m.line !== undefined) { let v = m.line; try { v = JSON.parse(m.line); } catch {} lines.push(v); this.emit(`line:${name}`, v); } if (m.exit !== undefined) this.emit(`exit:${name}`, m); });
    await this.request({ op: "spawn", name, cmd, ...opts });
    return lines;
  }
  waitLine(name, pred, timeoutMs) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.off(`line:${name}`, on); resolve(null); }, timeoutMs);
      const on = (v) => { if (pred(v)) { clearTimeout(t); this.off(`line:${name}`, on); resolve(v); } };
      this.on(`line:${name}`, on);
    });
  }
  stop() { try { this.conn?.destroy(); } catch {} try { this.proc?.kill("SIGKILL"); } catch {} }
}

// ── run ──────────────────────────────────────────────────────────────────────────────────────
const t = tools();
if (!t.qemu || !fs.existsSync(t.qemu) || !t.vde) {
  console.error("vm-lab: needs qemu-system-x86_64 and vde_switch (see CONTRIBUTING.md, \"The VM lab\")");
  process.exit(2);
}
if (!fs.existsSync("/dev/kvm")) { console.error("vm-lab: needs /dev/kvm"); process.exit(2); }
const tarball = argv.tarball ? path.resolve(String(argv.tarball)) : null;
if (SCENARIO !== "boot" && (!tarball || !fs.existsSync(tarball))) { console.error("vm-lab: --tarball <agentlinx-x.y.z.tgz> is required (npm pack)"); process.exit(2); }

const files = await alpine();
const served = new Map([["/modloop-virt", files.modloop]]);
const server = http.createServer((req, res) => {
  const file = served.get(req.url);
  if (!file) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "Content-Length": fs.statSync(file).size });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const switchProc = spawn(t.vde, ["-s", path.join(OUT, "switch")], { env: t.env, stdio: ["pipe", "ignore", "ignore"] });
for (let i = 0; i < 50 && !fs.existsSync(path.join(OUT, "switch", "ctl")); i++) await new Promise((r) => setTimeout(r, 100));

const roles = SCENARIO === "boot" ? [["hub", "10.77.0.10"]] : [["hub", "10.77.0.10"], ["laptop", "10.77.0.11"], ["stranger", "10.77.0.12"]];
const vms = roles.map(([name, ip], i) => new Vm(name, i + 1, ip));
const cleanup = () => { for (const v of vms) v.stop(); try { switchProc.kill("SIGKILL"); } catch {} server.close(); };
const started = Date.now();
// A run stopped by a signal still writes its report, marked ABORTED, so a timeout leaves evidence.
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => { cleanup(); writeReport(`ABORTED (${sig})`); process.exit(code); });
let fatal = null;
try {
  for (const v of vms) served.set(`/ovl/${v.name}.tar.gz`, overlay(v.name, v.lanIp));
  for (const v of vms) { v.start(t, files, port); await v.connect(); }
  const hellos = await Promise.all(vms.map((v) => Promise.race([v.hello, new Promise((r) => setTimeout(() => r(null), 240_000))])));
  for (const [i, h] of hellos.entries()) {
    const [maj, min] = (h?.node ?? "v0.0").slice(1).split(".").map(Number);
    record("boot", `${vms[i].name} booted from RAM and answers on its control port`, !!h, h ? `${h.hello}, Linux ${h.kernel}, Node ${h.node}, OpenSSL ${h.openssl}` : `no hello in 240 s (see ${vms[i].name}.console.log)`, [`${vms[i].name}.console.log`]);
    if (h) record("boot", `${vms[i].name} runs Node 22.18 or later with OpenSSL 3.5 (post-quantum capable)`, maj > 22 || (maj === 22 && min >= 18) ? /^3\.([5-9]|\d\d)/.test(h.openssl) : false, `${h.node}, OpenSSL ${h.openssl}`);
  }
  if (hellos.some((h) => !h)) throw new Error("a VM did not boot");
  if (SCENARIO === "lan") await (await import("./vm-lab/scenario-lan.mjs")).run({ vms: Object.fromEntries(vms.map((v) => [v.name, v])), record, tarball, OUT, REPO, log });
} catch (err) {
  fatal = String(err?.stack ?? err);
  record("lab", "the lab ran to the end", false, fatal);
} finally {
  cleanup();
}
const verdict = writeReport();
process.exit(verdict === "PASS" ? 0 : 1);

function writeReport(aborted = null) {
const failed = results.filter((r) => r.status === "FAIL");
const verdict = aborted ?? (failed.length === 0 ? "PASS" : "FAIL");
const report = { verdict, scenario: SCENARIO, minutes: Number(((Date.now() - started) / 60_000).toFixed(1)), tarball: tarball ? { file: path.basename(tarball), sha256: sha256(tarball) } : null, alpine: ALPINE.version, results };
fs.writeFileSync(path.join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(path.join(OUT, "report.md"), [
  `# AgentLinx VM lab: ${verdict}`, "",
  `Scenario ${SCENARIO} · ${new Date().toISOString()} · ${report.minutes} min · Alpine ${ALPINE.version} VMs from RAM · ${tarball ? `package ${path.basename(tarball)} sha256 ${report.tarball.sha256}` : "no package"}`, "",
  "| Stage | Check | Status | Detail |", "|---|---|---|---|",
  ...results.map((r) => `| ${r.stage} | ${r.check} | ${r.status} | ${r.detail.replace(/\n/g, "<br>").replace(/\|/g, "\\|").slice(0, 500)} |`), "",
].join("\n"));
log(`\n${verdict}: ${results.length} checks, ${failed.length} failed. Report: ${path.join(OUT, "report.md")}`);
return verdict;
}
