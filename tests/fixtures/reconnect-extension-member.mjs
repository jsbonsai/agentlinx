// Reconnect fixture: one omp/Pi member, driven through the extension surface, joined to a hub on
// "another machine" (its own state dir, so its own device identity, reached by a name that is not
// 127.0.0.1, so local succession can never apply).
//
// The room record is written to link.json by the parent; `/link on` resumes it exactly as a
// restarted terminal would. The `link_status` tool is the oracle.
//
// stdout protocol (one token per line):
//   JOINED:<agentInstanceId>
//   LOST                       the member stopped being usable
//   RECONNECTING:<attempt>     link_status reported reconnecting with this attempt count (on change)
//   BACK:<role>:<peers>:<agentInstanceId>   usable again
//   RPC:ok | RPC:err:<text>    a list_dir round trip to the hub, right after BACK
//   OFF                        after the parent asked for /link off (touching OMP_LINK_OFF_FILE)
//   FINAL:<state>              printed when the parent's release file appears or the time runs out

import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import loadLinkExtension from "../../index.js";

const holdMs = Number(process.env.OMP_LINK_HOLD_MS || 60_000);
const releaseFile = process.env.OMP_LINK_RELEASE_FILE;
const offFile = process.env.OMP_LINK_OFF_FILE;

if (!process.env.OMP_DIR) {
  console.log("FIXTURE_MISCONFIGURED");
  process.exit(2);
}

const commands = new Map();
const tools = new Map();
const pi = {
  registerFlag() {},
  getFlag(flag) {
    return flag === "link-name" ? "remote-member" : undefined;
  },
  registerCommand(verb, spec) { commands.set(verb, spec.handler); },
  registerTool(spec) { tools.set(spec.name, spec); },
  registerMessageRenderer() {},
  sendMessage(msg) {
    console.log(`# sendMessage ${JSON.stringify(String(msg?.content ?? "")).slice(0, 160)}`);
  },
  on() {},
};
const ctx = {
  ui: {
    notify(message) { console.log(`# notify ${JSON.stringify(String(message).split("\n")[0]).slice(0, 160)}`); },
    setStatus(_key, text) { if (text) console.log(`# status ${text}`); },
    async confirm() { return true; },
  },
};

loadLinkExtension(pi);
const runLink = commands.get("link");
const status = async () => (await tools.get("link_status").execute()).details;

await runLink("on", ctx);
if (!(await status()).usable) {
  const s = await status();
  console.log(`JOIN_FAILED:${s.state}:${s.role}`);
  process.exit(5);
}
console.log(`JOINED:${(await status()).agentInstanceId}`);

const deadline = Date.now() + holdMs;
let usable = true;
let lastAttempt = -1;
let off = false;
while (Date.now() < deadline) {
  const s = await status();
  if (usable && !s.usable) {
    usable = false;
    console.log("LOST");
  } else if (!usable && s.usable) {
    usable = true;
    lastAttempt = -1;
    console.log(`BACK:${s.role}:${s.peers.length}:${s.agentInstanceId}`);
    // Through the hub and back: proof the rejoined link carries traffic, not just a flag.
    const r = await tools.get("link_exec").execute("rt", { to: "liveness-hub", action: "list_dir", filePath: "." });
    // Positive oracle: the hub's own folder holds link.json, so only a real answer from it names it.
    const text = JSON.stringify(r?.content ?? r);
    console.log(text.includes("link.json") ? "RPC:ok" : `RPC:err:${text.slice(0, 200)}`);
  }
  if (s.state === "reconnecting" && s.reconnectAttempt !== lastAttempt) {
    lastAttempt = s.reconnectAttempt;
    console.log(`RECONNECTING:${lastAttempt}`);
  }
  if (!off && offFile && existsSync(offFile)) {
    off = true;
    await runLink("off", ctx);
    console.log("OFF");
  }
  if (releaseFile && existsSync(releaseFile)) break;
  await delay(100);
}
const last = await status();
console.log(`FINAL:${last.state}`);
process.exit(0);
