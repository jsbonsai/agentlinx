// REGRESSION: a peer granted read cannot inspect an agent started in a home folder.
//
// A security review of rc-2 (2026-12-07) granted read to a device and pointed it at an agent
// whose workspace was $HOME. Path confinement and the name denylist refused ~/.ssh, *.pem and
// /etc, but shell history, ~/.config tokens, keys saved without an extension, .docker/config.json
// and AgentLinx's own paired-devices.json came back. No name list covers a home folder, so every
// inspection action now refuses a workspace that is the home folder, a parent of it, or the
// filesystem root. Driven through a real hub and a device that joined by invite with a read
// grant, over TLS. The control is the same device reading a project folder inside that home.

import { after, before, describe, test } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { createInvite } from "../../src/identity.js";
import { isOverbroadWorkspaceRoot, isSensitivePath } from "../../src/inspection.js";

const READ_GRANT = { inspectMetadata: true, readContent: true, readDiff: true };
const HOME_SECRETS = [
  ".bash_history",
  ".config/gh/hosts.yml",
  ".config/someapp/api_token.txt",
  "keys/signing_key",
  ".docker/config.json",
  ".codex/auth.json",
  ".agentlinx/rooms/lab/paired-devices.json",
];
const tokenOf = (f) => `TOKEN-${f.replace(/[^a-z0-9]/gi, "_")}`;
const CONTROL = "TOKEN-CONTROL-project-notes";
// Every inspection action, with arguments that would succeed in a readable git workspace.
const ACTIONS = [
  ["read_file", { filePath: "notes.txt" }],
  ["list_dir", { filePath: "" }],
  ["search_text", { pattern: "TOKEN-" }],
  ["git_status", {}],
  ["git_log", { count: 1 }],
  ["git_diff", {}],
];

function gitInit(dir) {
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  fs.appendFileSync(path.join(dir, "notes.txt"), "changed\n");
}

// A hub serving `workspace`, and a device that joins it by invite with a read grant. Both get the
// same root: the default workspace is registered per process, by the last node constructed.
async function room(root, tag, workspace) {
  const hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: path.join(root, `${tag}-hub`), terminalName: `${tag}-target`, workspaceRoot: workspace });
  await hub.startHub();
  const reader = new LinkNode({ port: 0, customOmpDir: path.join(root, `${tag}-reader`), terminalName: `${tag}-reader`, workspaceRoot: workspace });
  const invite = createInvite(hub.identity, { grant: READ_GRANT });
  const outcome = await reader.connectToHub(`wss://127.0.0.1:${hub.port}`, hub.identity.fingerprint, invite.secret);
  assert.strictEqual(outcome.state, "authenticated", `the invite must admit the reader: ${JSON.stringify(outcome)}`);
  return { hub, reader, rpc: (action, args) => reader.executeRemoteRpc(`${tag}-target`, action, args) };
}

describe("REGRESSION: inspection refuses a home folder or the filesystem root", () => {
  let root;
  let home;
  let project;
  let savedHome;
  const nodes = [];

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "home-refusal-"));
    home = path.join(root, "home");
    project = path.join(home, "work", "app");
    for (const f of HOME_SECRETS) {
      fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
      fs.writeFileSync(path.join(home, f), `${tokenOf(f)}\n`);
    }
    fs.writeFileSync(path.join(home, "notes.txt"), `${tokenOf("home-notes")}\n`);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "notes.txt"), `${CONTROL}\n`);
    gitInit(project);
    // This file runs in its own process, so pointing HOME here touches no other test.
    savedHome = process.env.HOME;
    process.env.HOME = home;
    assert.strictEqual(os.homedir(), home);
  });

  after(async () => {
    for (const n of nodes) await n?.stop();
    process.env.HOME = savedHome;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test("control: a project folder inside the home answers every inspection action", async () => {
    const r = await room(root, "project", project);
    nodes.push(r.reader, r.hub);
    for (const [action, args] of ACTIONS) {
      const res = await r.rpc(action, args);
      assert.strictEqual(res.ok, true, `${action} must work on a project folder: ${JSON.stringify(res)}`);
    }
    const read = await r.rpc("read_file", { filePath: "notes.txt" });
    assert.ok(String(read.result).includes(CONTROL), `the control file must be readable: ${JSON.stringify(read)}`);
    await r.reader.stop();
    await r.hub.stop();
  });

  test("the home folder itself: every action refused, no secret returned", async () => {
    const r = await room(root, "home", home);
    nodes.push(r.reader, r.hub);
    for (const [action, args] of ACTIONS) {
      const res = await r.rpc(action, args);
      assert.strictEqual(res.ok, false, `${action} must be refused in a home folder: ${JSON.stringify(res)}`);
      assert.match(String(res.error), /home folder or at the filesystem root/, `${action}: ${JSON.stringify(res)}`);
    }
    for (const f of [...HOME_SECRETS, "notes.txt"]) {
      const res = await r.rpc("read_file", { filePath: f });
      assert.strictEqual(res.ok, false, `${f} must be refused: ${JSON.stringify(res)}`);
      assert.ok(!JSON.stringify(res).includes("TOKEN-"), `${f} leaked: ${JSON.stringify(res)}`);
    }
    await r.reader.stop();
    await r.hub.stop();
  });

  test("a parent of the home folder and the filesystem root are refused the same way", async () => {
    for (const [tag, dir] of [["parent", root], ["fsroot", path.parse(root).root]]) {
      const r = await room(root, tag, dir);
      nodes.push(r.reader, r.hub);
      const res = await r.rpc("read_file", { filePath: path.relative(dir, path.join(project, "notes.txt")) });
      assert.strictEqual(res.ok, false, `${tag}: ${JSON.stringify(res)}`);
      assert.match(String(res.error), /home folder or at the filesystem root/, `${tag}: ${JSON.stringify(res)}`);
      await r.reader.stop();
      await r.hub.stop();
    }
  });

  test("the root predicate: home, its parents and / are overbroad; a folder inside home is not", () => {
    assert.strictEqual(isOverbroadWorkspaceRoot(home, home), true);
    assert.strictEqual(isOverbroadWorkspaceRoot(path.dirname(home), home), true);
    assert.strictEqual(isOverbroadWorkspaceRoot(path.parse(home).root, home), true);
    assert.strictEqual(isOverbroadWorkspaceRoot(project, home), false);
    assert.strictEqual(isOverbroadWorkspaceRoot(path.join(root, "home2"), home), false, "a sibling whose name starts with the home's is not a parent");
  });

  test("the name denylist covers histories, token caches and keys without an extension, not their look-alikes", () => {
    for (const p of [".bash_history", "sub/.zsh_history", ".python_history", ".zhistory", ".local/share/fish/fish_history", "token", ".token", "api_token", "token.json", "auth-token.txt", "private_key", "keys/privatekey.txt"]) {
      assert.strictEqual(isSensitivePath(p), true, `${p} must be refused`);
    }
    for (const p of ["src/token.ts", "src/tokenizer.ts", "design/tokens.json", "docs/history.md", "history", "README.md", "notes.txt"]) {
      assert.strictEqual(isSensitivePath(p), false, `${p} must stay readable`);
    }
  });
});
