// REGRESSION: no inspection action returns the contents of a file `read_file` refuses.
//
// `search_text` excluded secret files with git pathspecs only. `**/*.pem` in a plain pathspec
// needs a slash, so a root-level key.pem, server.key or credentials.json, and any `.env` below the
// root, came back line by line through search while `read_file` refused the same files by name.
// Some names (.envrc, prod.env, deploy_key) were in neither list. Every action is driven here
// through a real hub and a real paired client over TLS, against a git repo where each secret file
// holds its own token, committed and then modified so `git_diff` would have something to show.

import { after, before, describe, test } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { FULL_PERMISSIONS } from "../../src/identity.js";

const SECRET_FILES = [
  ".env",
  "config/.env",
  "config/.env.local",
  "deploy/prod.env",
  ".envrc",
  "key.pem",
  "server.key",
  "credentials.json",
  "deploy_key",
  "sub/id_ed25519",
  "sub/key.pem",
  "keys/release.jks",
  "keys/putty.ppk",
  "gcp/service-account-prod.json",
];
const tokenOf = (f) => `TOKEN-SECRET-${f.replace(/[^a-z0-9]/gi, "_")}`;
const CONTROL = "TOKEN-CONTROL-notes";

describe("REGRESSION: inspection never returns what read_file refuses", () => {
  let root;
  let hub;
  let client;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "search-secrets-"));
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    for (const f of [...SECRET_FILES, "notes.txt"]) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), `${f === "notes.txt" ? CONTROL : tokenOf(f)} committed\n`);
    }
    git("add", "-A");
    git("commit", "-qm", "fixture");
    for (const f of [...SECRET_FILES, "notes.txt"]) {
      fs.appendFileSync(path.join(repo, f), `${f === "notes.txt" ? CONTROL : tokenOf(f)} modified\n`);
    }

    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: path.join(root, "hub"), terminalName: "hub-secrets", workspaceRoot: repo });
    client = new LinkNode({ port: 0, customOmpDir: path.join(root, "client"), terminalName: "client-secrets", workspaceRoot: repo });
    let request = null;
    hub.onPairingRequested = (r) => { request = r; };
    await hub.startHub();
    const outcome = await client.connectToHub(`wss://127.0.0.1:${hub.port}`);
    assert.strictEqual(outcome.state, "pairing-required");
    for (let i = 0; i < 40 && !request; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(request, "the hub must see the pairing request");
    assert.ok(hub.approvePairing(request.id, FULL_PERMISSIONS, outcome.sasCode));
    for (let i = 0; i < 40 && !client.isAuthenticated; i++) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(client.isAuthenticated, true);
  });

  after(async () => {
    await client?.stop();
    await hub?.stop();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const rpc = (action, args = {}) => client.executeRemoteRpc("hub-secrets", action, args);
  const leaks = (text) => SECRET_FILES.filter((f) => String(text).includes(tokenOf(f)));

  test("search_text returns the control file and no secret file's contents", async () => {
    const res = await rpc("search_text", { pattern: "TOKEN-" });
    assert.strictEqual(res.ok, true, String(res.error));
    assert.match(String(res.result), new RegExp(`notes\\.txt:\\d+:${CONTROL}`), "the control hit must survive the filter, with its path and line");
    assert.deepStrictEqual(leaks(res.result), [], "search returned the contents of files read_file refuses");
  });

  test("a search whose only hits are secret files reports no matches", async () => {
    const res = await rpc("search_text", { pattern: "TOKEN-SECRET-" });
    assert.strictEqual(res.ok, true, String(res.error));
    assert.deepStrictEqual(leaks(res.result), []);
    assert.match(String(res.result), /No matches found/);
  });

  test("read_file refuses every secret file and reads the control", async () => {
    for (const f of SECRET_FILES) {
      const res = await rpc("read_file", { filePath: f });
      assert.strictEqual(res.ok, false, `read_file returned ${f}`);
    }
    const ok = await rpc("read_file", { filePath: "notes.txt" });
    assert.strictEqual(ok.ok, true, String(ok.error));
    assert.match(String(ok.result), new RegExp(CONTROL));
  });

  test("git_diff, git_status, git_log and list_dir carry no secret contents", async () => {
    const diff = await rpc("git_diff");
    assert.strictEqual(diff.ok, true, String(diff.error));
    assert.match(String(diff.result), new RegExp(`${CONTROL} modified`), "the control file's change must be in the diff");
    assert.deepStrictEqual(leaks(diff.result), []);
    for (const [action, args] of [["git_status", {}], ["git_log", {}], ["list_dir", { filePath: "." }], ["list_dir", { filePath: "config" }]]) {
      const res = await rpc(action, args);
      assert.deepStrictEqual(leaks(JSON.stringify(res)), [], `${action} returned secret contents`);
    }
  });
});
