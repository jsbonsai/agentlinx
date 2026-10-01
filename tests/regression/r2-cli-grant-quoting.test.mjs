import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import extension from "../../index.js";
import { LinkNode } from "../../src/link-node.js";
import { DEFAULT_PERMISSIONS, loadPairedDevices } from "../../src/identity.js";
import { checkAndConsumeExecGrant, getActiveGrants, revokeAllGrants } from "../../src/authorization.js";
import { closeAuditLog, setCustomAuditLogPath } from "../../src/audit.js";

// Review round 1 (docs-claims/grant-command-unbindable-multiword,
// security-core/f4-command-flag-cannot-bind-real-commands): `/link grant <device> --command <cmd>`
// binds the sha256 of <cmd>, but `/link` arguments were split on whitespace with no quote
// handling. `--command "npm test"` failed with 'Unexpected argument(s) "test""', and
// `--command "ls"` bound the digest of `"ls"` — quotes included — which no exec ever matches.
// The refusal hint printed the failing form. The only grant that could be issued for a real
// command was `--unbound`, which is exactly what F4 set out to make exceptional.
//
// Driven end to end through the `/link` handler: a real hub pairs this extension, the operator
// types the grant, and the grant store is asked the question the exec path asks.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

/** The extension under a fake host that launched it with --unsafe-remote-exec. */
function makeExtensionHarness() {
  const notices = [];
  const tools = new Map();
  const commands = new Map();
  const pi = {
    registerFlag() {},
    getFlag(name) {
      return name === "unsafe-remote-exec" ? true : undefined;
    },
    registerTool(spec) {
      tools.set(spec.name, spec);
    },
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    registerMessageRenderer() {},
    sendMessage() {},
    on() {},
  };
  const ctx = {
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      setStatus() {},
      confirm: async () => false,
      select: async () => null,
    },
  };
  extension(pi);
  assert.ok(commands.has("link"), "extension registered no /link command");
  return {
    async run(args) {
      const before = notices.length;
      await commands.get("link").handler(args, ctx);
      return notices.length > before ? notices[notices.length - 1] : { text: "", level: "none" };
    },
    async tool(name, params = {}) {
      const res = await tools.get(name).execute("r2-cli-grant-quoting", params);
      return { text: res.content[0].text, details: res.details };
    },
  };
}

describe("REGRESSION r2-cli: /link grant --command binds a quoted multi-word command", () => {
  let root;
  let previousOmpDir;
  let hub;
  let h;
  let device;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "r2-cli-grant-"));
    const extDir = path.join(root, "ext");
    const hubDir = path.join(root, "hub");
    const workspace = path.join(root, "workspace");
    for (const dir of [extDir, hubDir, workspace]) fs.mkdirSync(dir, { recursive: true });

    previousOmpDir = process.env.OMP_DIR;
    // The extension resolves its state through OMP_DIR; it must be set before the factory runs.
    process.env.OMP_DIR = extDir;
    setCustomAuditLogPath(path.join(root, "audit.log"));

    hub = new LinkNode({
      port: 0,
      bindHost: "127.0.0.1",
      customOmpDir: hubDir,
      terminalName: "grant-hub",
      workspaceRoot: workspace,
    });
    const requests = [];
    hub.onPairingRequested = (req) => requests.push(req);
    await hub.startHub();

    h = makeExtensionHarness();
    await h.run(`join 127.0.0.1:${hub.port}`);
    assert.ok(await pollUntil(() => requests.length === 1), "test setup: the hub never saw the pairing");
    assert.ok(hub.approvePairing(requests[0].id, DEFAULT_PERMISSIONS, requests[0].sasCode));
    assert.ok(
      await pollUntil(async () => (await h.tool("link_status")).details.state === "connected"),
      "test setup: the extension never became connected",
    );

    // The name this machine stored for the hub it paired with, whatever it is.
    const record = [...loadPairedDevices(extDir).values()].find((d) => d.principalId === hub.identity.principalId);
    assert.ok(record, "test setup: the joined hub must be a paired device on this machine");
    device = record.deviceName;
    assert.ok(!/\s/.test(device), "test setup: a device name without spaces keeps the commands below literal");
    const allowed = await h.run(`devices allow ${device} exec`);
    assert.strictEqual(allowed.level, "info", `test setup: ${allowed.text}`);
  });

  after(async () => {
    revokeAllGrants("r2-cli grant quoting teardown");
    try {
      await h?.run("off");
    } catch {}
    try {
      await hub?.stop();
    } catch {}
    closeAuditLog();
    setCustomAuditLogPath(null);
    if (previousOmpDir === undefined) delete process.env.OMP_DIR;
    else process.env.OMP_DIR = previousOmpDir;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Ask the grant store exactly what the exec path asks, for the hub's agent instance. */
  const execOf = (command) =>
    checkAndConsumeExecGrant(hub.identity.principalId, hub.agentInstanceId, undefined, command);

  test('--command "npm test" binds npm test: that exec is allowed and npm install is refused', async () => {
    revokeAllGrants("case reset");
    const notice = await h.run(`grant ${device} --command "npm test" --uses 2`);
    assert.doesNotMatch(notice.text, /Unexpected argument/, "a quoted command must parse");
    assert.match(notice.text, /Command grant issued/, notice.text);
    assert.match(notice.text, /command "npm test" \(sha256-bound\)/, "the receipt names the command without quotes");

    const grants = getActiveGrants();
    assert.strictEqual(grants.length, 1, "exactly one grant must exist");
    assert.strictEqual(grants[0].commandDigest, sha256("npm test"), "the digest is of npm test itself");

    const other = execOf("npm install");
    assert.strictEqual(other.allowed, false, "a command the operator did not name must be refused");
    assert.match(String(other.reason), /does not match/);
    assert.strictEqual(execOf("npm test").allowed, true, "the command the operator named must be allowed");
  });

  test('--command "ls" binds ls, not the quote characters', async () => {
    revokeAllGrants("case reset");
    const notice = await h.run(`grant ${device} --command "ls"`);
    assert.match(notice.text, /Command grant issued/, notice.text);
    assert.strictEqual(getActiveGrants()[0].commandDigest, sha256("ls"));
    assert.strictEqual(execOf("ls").allowed, true, "an exec of ls must match the grant");
  });

  test("single quotes and --command=\"...\" bind the command they enclose", async () => {
    revokeAllGrants("case reset");
    await h.run(`grant ${device} --command 'git status --short'`);
    assert.strictEqual(getActiveGrants()[0]?.commandDigest, sha256("git status --short"));
    assert.strictEqual(execOf("git status").allowed, false, "a shorter command is a different command");
    assert.strictEqual(execOf("git status --short").allowed, true);

    revokeAllGrants("case reset");
    await h.run(`grant ${device} --command="echo 'it works'"`);
    assert.strictEqual(getActiveGrants()[0]?.commandDigest, sha256("echo 'it works'"));
  });

  test("the refusal hint's own example grants the command it shows", async () => {
    revokeAllGrants("case reset");
    const refusal = await h.run(`grant ${device}`);
    assert.match(refusal.text, /Nothing was granted/);
    assert.strictEqual(getActiveGrants().length, 0);

    const example = refusal.text.split("\n").map((l) => l.trim()).find((l) => l.includes("--command"));
    assert.ok(example && example.startsWith("/link "), `the hint must print a runnable example: ${refusal.text}`);
    const issued = await h.run(example.slice("/link ".length));
    assert.match(issued.text, /Command grant issued/, `the printed example must work: ${issued.text}`);
    assert.strictEqual(execOf("npm test").allowed, true);
  });

  test("an unclosed quote grants nothing, and an unquoted multi-word command is still refused", async () => {
    revokeAllGrants("case reset");
    const unclosed = await h.run(`grant ${device} --command "npm test`);
    assert.strictEqual(unclosed.level, "warning");
    assert.match(unclosed.text, /never closed/);
    assert.strictEqual(getActiveGrants().length, 0, "an unclosed quote must not bind anything");

    const unquoted = await h.run(`grant ${device} --command npm test`);
    assert.match(unquoted.text, /Unexpected argument/);
    assert.match(unquoted.text, /--command "<cmd>"/, "the usage line must show the quotes");
    assert.strictEqual(getActiveGrants().length, 0);
  });

  test("the status card marks a live unbound grant UNBOUND, and a bound one not", async () => {
    revokeAllGrants("case reset");
    await h.run(`grant ${device} --command "npm test"`);
    assert.doesNotMatch((await h.run("status")).text, /UNBOUND/);
    await h.run(`grant ${device} --unbound`);
    const card = (await h.run("status")).text;
    assert.match(card, /Live command grants: .*UNBOUND: any command/, card);
    revokeAllGrants("case reset");
  });

  test("an apostrophe inside a word is still a literal character", async () => {
    const notice = await h.run("grant bob's-laptop --command ls");
    assert.match(notice.text, /No paired device matching "bob's-laptop"/);
  });
});
