// Runs inside a lab VM: the stranger from F25. Opens connections to a hub as a device the hub has
// never seen (a throwaway self-signed key), sends client_hello, and hangs up, as fast as it can,
// for a fixed time. Prints a histogram of how the hub answered.
//
//   node flood.mjs <host> <port> <seconds> <concurrency>
// Needs: the installed agentlinx package (for its `ws`) and the openssl CLI.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [host, port, seconds, concurrency] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4] ?? 30), Number(process.argv[5] ?? 16)];
const pkg = path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "agentlinx");
const { WebSocket } = createRequire(path.join(pkg, "package.json"))("ws");
const version = Number(/export const PROTOCOL_VERSION = (\d+)/.exec(fs.readFileSync(path.join(pkg, "src", "protocol-schema.ts"), "utf8"))[1]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stranger-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1", "-subj", "/CN=stranger", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { stdio: "ignore" });
const cert = fs.readFileSync(path.join(dir, "c.pem"));
const key = fs.readFileSync(path.join(dir, "k.pem"));

const counts = {};
const tally = (k) => { counts[k] = (counts[k] ?? 0) + 1; };
const end = Date.now() + seconds * 1000;
let total = 0;

function once() {
  return new Promise((resolve) => {
    total++;
    const ws = new WebSocket(`wss://${host}:${port}`, { cert, key, rejectUnauthorized: false, handshakeTimeout: 5_000 });
    const finish = (k) => { tally(k); try { ws.terminate(); } catch {} resolve(); };
    const timer = setTimeout(() => finish("timeout"), 6_000);
    ws.on("open", () => ws.send(JSON.stringify({ type: "client_hello", version, clientNonce: crypto.randomBytes(16).toString("hex"), displayName: "stranger", agentInstanceId: crypto.randomUUID() })));
    ws.on("message", (raw) => { clearTimeout(timer); let t = "message"; try { t = `answer:${JSON.parse(String(raw)).type}`; } catch {} finish(t); });
    ws.on("close", (code, reason) => { clearTimeout(timer); finish(`close:${code}${reason?.length ? ` ${reason}` : ""}`); });
    ws.on("error", (err) => { clearTimeout(timer); finish(`error:${err.code ?? err.message}`); });
  });
}
async function worker() { while (Date.now() < end) await once(); }
await Promise.all(Array.from({ length: concurrency }, worker));
process.stdout.write(`${JSON.stringify({ event: "flood", host, port, seconds, concurrency, attempts: total, answers: counts })}\n`);
fs.rmSync(dir, { recursive: true, force: true });
