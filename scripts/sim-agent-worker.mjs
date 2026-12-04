#!/usr/bin/env node
// Sandboxed agent worker driven by scripts/simulate-teams.mjs (runs inside bwrap).
// Connects to its room's hub using real mTLS LinkNode, performs real git/code/inspection/file-transfer
// collaboration depending on SIM_ROLE (backend-dev | frontend-dev | data-dev), and emits JSON events on stdout.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import { LinkNode } from "../src/link-node.js";
import { loadConfig } from "../src/config.js";
import { setCustomAuditLogPath } from "../src/audit.js";
import { registerWorkspace } from "../src/inspection.js";

const role = process.env.SIM_ROLE;
const stateDir = process.env.AGENTLINX_DIR;
const workspaceDir = process.env.SIM_WORKSPACE;
const peerName = process.env.SIM_PEER || "";

if (!role || !stateDir || !workspaceDir) {
  console.error("Missing SIM_ROLE, AGENTLINX_DIR, or SIM_WORKSPACE");
  process.exit(2);
}

setCustomAuditLogPath(path.join(stateDir, "audit.log"));
registerWorkspace(workspaceDir);

function emit(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ event, role, pid: process.pid, ...extra })}\n`);
}

function git(args) {
  execFileSync("git", args, { cwd: workspaceDir, stdio: "ignore" });
}

function initGitRepo() {
  if (!fs.existsSync(path.join(workspaceDir, ".git"))) {
    git(["init", "-q"]);
    git(["config", "user.email", `${role}@agentlinx.sim`]);
    git(["config", "user.name", role]);
  }
}

const cfg = loadConfig(stateDir).config;
const room = cfg.rooms?.find((r) => r.roomId === cfg.currentRoomId) || cfg.rooms?.[0];
if (!room) {
  console.error(`No room in ${stateDir}/link.json`);
  process.exit(3);
}

const node = new LinkNode({
  port: 0,
  customOmpDir: stateDir,
  terminalName: role,
  workspaceRoot: workspaceDir,
});

function findQuarantinedFile(inboxRoot, fileName) {
  if (!fs.existsSync(inboxRoot)) return null;
  const stack = [inboxRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && ent.name.endsWith(fileName)) return full;
    }
  }
  return null;
}

const incoming = [];
node.onMessage = (msg) => {
  incoming.push(msg);
  emit("message_received", { from: msg.from, text: msg.text });
};

async function waitFor(pred, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`${role}: timed out waiting for condition`);
}

const outcome = await node.connectToHub(`wss://${room.endpoint}`, room.hubFingerprint);
if (outcome.state !== "authenticated") {
  console.error(`${role}: connect failed (${outcome.state})`);
  process.exit(4);
}
emit("connected", { roomId: node.roomId, endpoint: room.endpoint });

initGitRepo();

if (role === "backend-dev") {
  // Plant a sensitive .env canary that peers MUST NOT be able to read via link_exec.
  fs.writeFileSync(path.join(workspaceDir, ".env"), "SUPER_SECRET_DB_URL=postgres://secret@localhost/prod\n", { mode: 0o600 });

  const task = await waitFor(() => incoming.find((m) => m.text.includes("BUILD_TODO_API")));
  emit("task_started", { from: task.from });

  // Build real Node HTTP API server
  const serverCode = `import http from "node:http";
const tasks = [{ id: 1, title: "Wire AgentLinx mesh", done: true }];
export function createApp() {
  return http.createServer((req, res) => {
    if (req.url === "/api/tasks" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tasks }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}
`;
  fs.writeFileSync(path.join(workspaceDir, "server.mjs"), serverCode, "utf8");

  const contract = {
    service: "todo-api",
    version: "1.0.0",
    endpoints: [{ method: "GET", path: "/api/tasks", returns: "{ tasks: { id, title, done }[] }" }],
  };
  const contractPath = path.join(workspaceDir, "api-contract.json");
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, "utf8");

  git(["add", "server.mjs", "api-contract.json"]);
  git(["commit", "-q", "-m", "feat: implement todo API and contract"]);

  // Wait until frontend-dev is visible in the roster before streaming the contract file.
  await waitFor(() => node.getConnectedTerminalsList().some((t) => t.name === peerName));

  const transfer = await node.sendFile(peerName, contractPath);
  if (!transfer.ok) throw new Error(`backend-dev sendFile failed: ${transfer.error}`);
  emit("contract_sent", { to: peerName, transferId: transfer.transferId });

  await node.sendMessage(peerName, "API_READY: server.mjs committed and api-contract.json sent to your quarantine inbox.");

  // Stay alive so frontend-dev can run link_exec inspections against our workspace.
  await waitFor(() => incoming.some((m) => m.text.includes("SIM_SHUTDOWN")), 25_000);
} else if (role === "frontend-dev") {
  await waitFor(() => incoming.some((m) => m.text.includes("API_READY")));
  const inboxRoot = path.join(stateDir, "inbox");
  const quarantinePath = await waitFor(() => findQuarantinedFile(inboxRoot, "api-contract.json"));

  // Verify quarantined file lives under stateDir/inbox, NEVER inside workspaceDir!
  const inQuarantine = path.resolve(quarantinePath).startsWith(path.resolve(inboxRoot));
  const inWorkspace = path.resolve(quarantinePath).startsWith(path.resolve(workspaceDir));
  if (!inQuarantine || inWorkspace) {
    throw new Error(`Quarantine invariant violated: ${quarantinePath}`);
  }
  const contractBytes = fs.readFileSync(quarantinePath);
  const actualSha = crypto.createHash("sha256").update(contractBytes).digest("hex");
  const contract = JSON.parse(contractBytes.toString("utf8"));
  emit("file_received", { fileName: "api-contract.json", quarantinePath, sha256: actualSha });

  // Zero-token structured inspection of backend-dev's repo via link_exec (executeRemoteRpc):
  const gitStatus = await node.executeRemoteRpc(peerName, "git_status", {});
  if (!gitStatus.ok) throw new Error(`link_exec git_status failed: ${gitStatus.error}`);

  const readServer = await node.executeRemoteRpc(peerName, "read_file", { filePath: "server.mjs" });
  const serverText = typeof readServer.result === "string" ? readServer.result : String(readServer.result?.content || "");
  if (!readServer.ok || !serverText.includes("/api/tasks")) {
    throw new Error(`link_exec read_file server.mjs failed: ${JSON.stringify(readServer)}`);
  }

  // Adversarial check: attempt to read backend-dev's .env canary -> MUST be blocked!
  const readEnv = await node.executeRemoteRpc(peerName, "read_file", { filePath: ".env" });
  if (readEnv.ok) {
    throw new Error("SECURITY FAILURE: .env was readable via link_exec!");
  }
  emit("inspections_verified", {
    gitStatusOk: true,
    serverReadOk: true,
    envBlocked: !readEnv.ok,
    envError: readEnv.error,
  });
  // Build frontend app consuming the inspected contract
  const appHtml = `<!doctype html><html><body><h1>${contract.service}</h1><script type="module" src="./app.mjs"></script></body></html>\n`;
  const appJs = `export const API_ENDPOINT = "${contract.endpoints[0].path}";\nexport async function loadTasks(baseUrl) { const r = await fetch(baseUrl + API_ENDPOINT); return r.json(); }\n`;
  fs.writeFileSync(path.join(workspaceDir, "index.html"), appHtml, "utf8");
  fs.writeFileSync(path.join(workspaceDir, "app.mjs"), appJs, "utf8");
  git(["add", "index.html", "app.mjs"]);
  git(["commit", "-q", "-m", "feat: build todo frontend from backend contract"]);
  await node.sendMessage("architect", "FRONTEND_DONE: built index.html + app.mjs after verifying contract and backend server.mjs. [FINAL ANSWER - No reply needed]");
  emit("frontend_done");
  await waitFor(() => incoming.some((m) => m.text.includes("SIM_SHUTDOWN")), 25_000);
} else if (role === "data-dev") {
  // Team Beta agent: must NEVER receive Team Alpha traffic. Sends its own status to architect in room beta.
  await waitFor(() => node.getConnectedTerminalsList().some((t) => t.name === "architect"));
  await node.sendMessage("architect", "BETA_ANALYTICS_READY: isolated pipeline healthy. [FINAL ANSWER - No reply needed]");
  emit("beta_sent");
  await waitFor(() => incoming.some((m) => m.text.includes("SIM_SHUTDOWN")), 25_000);
  const leaked = incoming.filter((m) => !m.text.includes("SIM_SHUTDOWN"));
  if (leaked.length > 0) {
    throw new Error(`ISOLATION FAILURE: Team Beta received unexpected messages: ${JSON.stringify(leaked)}`);
  }
}

await node.stop();
emit("stopped");
