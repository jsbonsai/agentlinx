// Runs inside each lab VM (started by /etc/local.d/lab.start, from the boot overlay that
// scripts/vm-lab.mjs serves). It is the VM's only control channel: JSON lines over the
// virtio-serial port named "lab", which needs no network, so the VM's networking can be cut
// without losing control of it.
//
//   host → guest  {"op":"hello"}
//                 {"id":1,"op":"sh","cmd":"...","env":{},"timeoutMs":60000}
//                 {"id":2,"op":"write","path":"/root/x","b64":"...","mode":420}
//                 {"id":3,"op":"spawn","name":"agent","cmd":"...","env":{},"cwd":"/root"}
//                 {"id":4,"op":"kill","name":"agent"}
//   guest → host  {"hello":"hub","node":"v26...","openssl":"3.5..."}
//                 {"id":1,"done":true,"code":0,"stdout":"...","stderr":"...","ms":12}
//                 {"name":"agent","line":"..."}    one per stdout line of a spawned process
//                 {"name":"agent","exit":0}
//
// Plain Node, no dependencies.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";

// Diagnostics go to stderr, which lab.start sends to the serial console: the host keeps that as
// <vm>.console.log, so a channel that dies still leaves a trace of what the agent last saw.
const diag = (s) => process.stderr.write(`lab-agent ${new Date().toISOString()} ${s}\n`);

function findPort() {
  for (const entry of fs.readdirSync("/sys/class/virtio-ports")) {
    try {
      if (fs.readFileSync(`/sys/class/virtio-ports/${entry}/name`, "utf8").trim() === "lab") return `/dev/${entry}`;
    } catch {}
  }
  throw new Error("no virtio-serial port named lab");
}

// The port is opened once, read-write, and both streams share the descriptor: the kernel's
// virtio console allows one open per port, so a second open fails with EBUSY. Opening it once
// for reading and once for writing made the lab lose a VM at random, whichever open came second.
const dev = findPort();
const fd = fs.openSync(dev, "r+");
const fail = (what) => (err) => { diag(`${what} failed: ${err?.stack ?? err}`); process.exit(1); };
const out = fs.createWriteStream(null, { fd, autoClose: false }).on("error", fail("write"));
const hello = () => ({ hello: os.hostname(), node: process.version, openssl: process.versions.openssl, kernel: os.release() });
const send = (obj) => out.write(`${JSON.stringify(obj)}\n`);
const procs = new Map();
const CAP = 256 * 1024;
const cap = (s) => (s.length > CAP ? `${s.slice(0, CAP)}\n…[truncated ${s.length - CAP} bytes]` : s);

function run(msg) {
  const started = Date.now();
  if (msg.op === "hello") { diag("hello requested"); send(hello()); return; }
  diag(`recv id=${msg.id} op=${msg.op}${msg.name ? ` name=${msg.name}` : ""}`);
  if (msg.op === "write") {
    fs.mkdirSync(msg.path.replace(/\/[^/]+$/, "") || "/", { recursive: true });
    fs.writeFileSync(msg.path, Buffer.from(msg.b64, "base64"), { mode: msg.mode ?? 0o644 });
    send({ id: msg.id, done: true, code: 0, stdout: "", stderr: "", ms: Date.now() - started });
    return;
  }
  if (msg.op === "kill") {
    const p = procs.get(msg.name);
    if (p) { try { process.kill(-p.pid, "SIGTERM"); } catch {} }
    send({ id: msg.id, done: true, code: p ? 0 : 1, stdout: "", stderr: p ? "" : "no such process", ms: 0 });
    return;
  }
  const env = { ...process.env, HOME: "/root", PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", ...(msg.env ?? {}) };
  const child = spawn("sh", ["-c", msg.cmd], { cwd: msg.cwd ?? "/root", env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  if (msg.op === "spawn") {
    procs.set(msg.name, child);
    let buf = "";
    child.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { send({ name: msg.name, line: buf.slice(0, i) }); buf = buf.slice(i + 1); }
    });
    let err = "";
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => { procs.delete(msg.name); send({ name: msg.name, exit: code, stderr: cap(err) }); });
    // A child that exits before reading its stdin turns this write into EPIPE, delivered as an
    // 'error' event; unhandled, it kills the agent and the control channel with it.
    child.stdin.on("error", (e) => diag(`stdin of ${msg.name}: ${e.code || e.message}`));
    if (msg.stdin) { child.stdin.write(msg.stdin); }
    send({ id: msg.id, done: true, code: 0, stdout: `spawned ${child.pid}`, stderr: "", ms: 0 });
    return;
  }
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  // Same race as above: a command that exits before reading stdin (most do) makes this EPIPE.
  // Unhandled, that killed the agent mid-run (rc-4 VM lab, 2026-12-07: the laptop went silent).
  child.stdin.on("error", (e) => diag(`stdin of id=${msg.id}: ${e.code || e.message}`));
  child.stdin.end(msg.stdin ?? "");
  const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, msg.timeoutMs ?? 120_000);
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    diag(`done id=${msg.id} code=${code} signal=${signal ?? ""} ms=${Date.now() - started}`);
    send({ id: msg.id, done: true, code: code ?? (signal ? 128 : -1), signal, stdout: cap(stdout), stderr: cap(stderr), ms: Date.now() - started });
  });
}

// An explicit read loop, not fs.createReadStream: a stream takes a zero-byte read as end of file
// and stops reading for good, and a virtio port returns zero bytes whenever the host side is not
// connected. Here a zero-byte read is logged and retried; nothing else ends the loop.
let pending = "";
const decoder = new StringDecoder("utf8");
const buf = Buffer.alloc(1 << 16);
let emptyReads = 0;
function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { diag(`unparsable line (${line.length} chars)`); return; }
  try { run(msg); } catch (err) { send({ id: msg.id, done: true, code: -1, stdout: "", stderr: String(err?.stack ?? err), ms: 0 }); }
}
function readLoop() {
  fs.read(fd, buf, 0, buf.length, null, (err, n) => {
    if (err) {
      if (err.code === "EAGAIN" || err.code === "EINTR") { setTimeout(readLoop, 50); return; }
      fail("read")(err);
      return;
    }
    if (n === 0) {
      if (emptyReads++ % 50 === 0) diag(`zero-byte read #${emptyReads} (host side not connected?)`);
      setTimeout(readLoop, 200);
      return;
    }
    if (emptyReads) { diag(`reading again after ${emptyReads} zero-byte reads`); emptyReads = 0; }
    pending += decoder.write(buf.subarray(0, n));
    let i;
    while ((i = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, i);
      pending = pending.slice(i + 1);
      onLine(line);
    }
    readLoop();
  });
}
readLoop();
diag(`started on ${dev}`);

// Announce, and answer {"op":"hello"} too: the host asks once when it connects, so the hello
// arrives whichever side came up first.
send(hello());
