// Presence fixture: one omp/Pi member, driven through the extension's own event API.
//
// The host is a recording double: it keeps every handler the extension registers with `pi.on`,
// and a test fires lifecycle events by writing JSON lines to stdin. What the double stands in for
// is pi's event dispatch, not the extension, so every status, receipt and wake below comes from
// the shipped `index.ts`.
//
// stdin, one JSON object per line:
//   {"ev": "<event name>", "payload": {...}}   fire a pi event (agent_start, turn_start, ...)
//   {"send": {"to": "...", "message": "..."}}  call the link_send tool
//   {"tool": {"name": "...", "params": {...}}}  call any registered tool; prints TOOL:<json>
//   {"idle": true|false}                       what ctx.isIdle() answers
// stdout, one token per line:
//   JOINED:<agentInstanceId>
//   SENT:<json of the tool's details>
//   WOKE:<n>        pi.sendMessage was called with triggerTurn (a model turn would have started)
//   INJECTED:<id>   a peer message was put into the session
//   QUIT

import { createInterface } from "node:readline";
import loadLinkExtension from "../../index.js";

if (!process.env.OMP_DIR) {
  console.log("FIXTURE_MISCONFIGURED");
  process.exit(2);
}

const commands = new Map();
const tools = new Map();
const handlers = new Map();
let woke = 0;
let idle = true;

const ctx = {
  model: { id: "fixture-model-1", provider: "fixture" },
  getContextUsage: () => ({ tokens: 1240, contextWindow: 10000, percent: 12.4 }),
  isIdle: () => idle,
  ui: { notify() {}, setStatus() {}, async confirm() { return true; } },
};

async function fire(name, payload = {}) {
  for (const h of handlers.get(name) ?? []) await h(payload, ctx);
}

const pi = {
  registerFlag() {},
  getFlag(flag) {
    return flag === "link-name" ? (process.env.FIXTURE_NAME || "member") : undefined;
  },
  registerCommand(verb, spec) { commands.set(verb, spec.handler); },
  registerTool(spec) { tools.set(spec.name, spec); },
  registerMessageRenderer() {},
  on(name, handler) {
    if (!handlers.has(name)) handlers.set(name, []);
    handlers.get(name).push(handler);
  },
  sendMessage(msg, opts) {
    if (opts?.triggerTurn) { woke += 1; console.log(`WOKE:${woke}`); }
    const id = msg?.details?.id;
    if (msg?.customType === "link" && typeof id === "string") {
      console.log(`INJECTED:${id}`);
      console.log(`TEXT:${JSON.stringify(msg.details.text)}`);
      // What pi emits when a custom message enters the session.
      void fire("message_start", { message: { role: "custom", customType: "link", details: msg.details } });
    }
  },
};

loadLinkExtension(pi);
await fire("session_start", {});
await commands.get("link")("on", ctx);
const status = await tools.get("link_status").execute();
if (!status.details.usable) {
  console.log(`JOIN_FAILED:${status.details.state}`);
  process.exit(5);
}
console.log(`JOINED:${status.details.agentInstanceId}`);

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  let cmd;
  try { cmd = JSON.parse(line); } catch { continue; }
  if (cmd.ev) await fire(cmd.ev, cmd.payload ?? {});
  else if (cmd.send) {
    const r = await tools.get("link_send").execute("t", cmd.send);
    console.log(`SENT:${JSON.stringify(r.details)}`);
  } else if (cmd.tool) {
    const r = await tools.get(cmd.tool.name).execute("t", cmd.tool.params ?? {});
    console.log(`TOOL:${JSON.stringify({ name: cmd.tool.name, text: r.content?.[0]?.text, details: r.details })}`);
  } else if (typeof cmd.idle === "boolean") idle = cmd.idle;
  else if (cmd.quit) break;
}
console.log("QUIT");
process.exit(0);
