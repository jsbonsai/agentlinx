// REGRESSION: `--link-wake` exempts devices, never names.
//
// A security review of 3.5.0 (2026-12-07) found that `isWakeExempt` let any sender whose terminal
// name starts with "claude-" wake an agent without spending its wake budget. Every member chooses
// its own name, so one member could wake another member's agent without limit, starting paid turns
// nobody watches. The exemption now goes by the device the hub verified on the sender's TLS
// connection (`originPrincipalId`): this agent's own device (its siblings) and the hub's device.
//
// Driven through a real hub over TLS: a member joins by invite under the name "claude-x" and
// messages the target past its budget. The target feeds each message it receives to WakeBudget
// exactly as index.ts's deliverPeerMessage does. The controls are a sibling terminal on the
// target's own device, and the hub owner, both of which must still wake it past the budget.

import { after, before, describe, test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LinkNode } from "../../src/link-node.js";
import { createInvite } from "../../src/identity.js";
import { WakeBudget, isWakeExempt } from "../../src/wake.js";

const BUDGET = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollUntil(predicate, timeoutMs = 8_000, stepMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

describe("REGRESSION: --link-wake exempts this device and the hub, never a name", () => {
  let root;
  let hub;
  let target;
  let attacker;
  let sibling;
  const received = [];

  // What index.ts does for a message that reaches an idle agent with --link-wake on.
  const decideFor = (budget, msg) => budget.decide(msg.originPrincipalId, { self: target.identity.principalId, hub: target.hubPrincipalId });
  // The name the hub routes the target by, as every member's roster lists it.
  const targetName = () => attacker.getConnectedTerminalsList().find((t) => t.agentInstanceId === target.agentInstanceId)?.name ?? "wake-target";
  const waitFor = async (pred, what) => {
    assert.ok(await pollUntil(() => received.some(pred)), `${what} never arrived: ${JSON.stringify(received.map((m) => [m.from, m.text]))}`);
    return received.find(pred);
  };

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wake-exempt-"));
    hub = new LinkNode({ port: 0, bindHost: "127.0.0.1", customOmpDir: path.join(root, "hub"), terminalName: "wake-hub", workspaceRoot: root });
    await hub.startHub();
    const url = `wss://127.0.0.1:${hub.port}`;

    target = new LinkNode({ port: 0, customOmpDir: path.join(root, "target"), terminalName: "wake-target", workspaceRoot: root });
    target.onMessage = (m) => received.push(m);
    const targetInvite = createInvite(hub.identity);
    assert.strictEqual((await target.connectToHub(url, hub.identity.fingerprint, targetInvite.secret)).state, "authenticated");

    attacker = new LinkNode({ port: 0, customOmpDir: path.join(root, "attacker"), terminalName: "claude-x", workspaceRoot: root });
    const attackerInvite = createInvite(hub.identity);
    assert.strictEqual((await attacker.connectToHub(url, hub.identity.fingerprint, attackerInvite.secret)).state, "authenticated");

    // A sibling: a second terminal on the target's own device (same state directory, so the same
    // certificate), already paired with the hub through the target's invite.
    sibling = new LinkNode({ port: 0, customOmpDir: path.join(root, "target"), terminalName: "wake-supervisor", workspaceRoot: root });
    assert.strictEqual((await sibling.connectToHub(url, hub.identity.fingerprint)).state, "authenticated");
    assert.strictEqual(sibling.identity.principalId, target.identity.principalId, "test setup: one device");
    assert.notStrictEqual(attacker.identity.principalId, target.identity.principalId, "test setup: another device");

    assert.ok(await pollUntil(() => target.hubPrincipalId === hub.identity.principalId), `the target must learn the hub's device from its roster: ${target.hubPrincipalId}`);
  });

  after(async () => {
    for (const n of [sibling, attacker, target, hub]) { try { await n?.stop(); } catch {} }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test("a member that named itself claude-x is rate-limited like any other member", async () => {
    const budget = new WakeBudget(BUDGET);
    const decisions = [];
    for (let i = 0; i <= BUDGET; i++) {
      const text = `attacker wake ${i}`;
      const to = targetName();
      assert.ok(attacker.sendMessage(to, text), `send ${i} to ${to}`);
      const msg = await waitFor((m) => m.text === text, text);
      // The name the hub routes it by is the one it chose: the old rule exempted exactly this.
      assert.match(String(msg.from), /^claude-x/, `the sender's routed name: ${msg.from}`);
      assert.strictEqual(msg.originPrincipalId, attacker.identity.principalId, "the hub binds the sender's own device");
      decisions.push(decideFor(budget, msg));
    }
    assert.deepStrictEqual(decisions.map((d) => [d.wake, d.exempt]), [[true, false], [true, false], [false, false]],
      `the third message must not wake: ${JSON.stringify(decisions)}`);
    assert.match(String(decisions[BUDGET].notice), /Wake budget spent/);
    assert.strictEqual(budget.used(), BUDGET);
  });

  test("control: a sibling on this device and the hub owner still wake past a spent budget", async () => {
    const budget = new WakeBudget(BUDGET);
    for (let i = 0; i < BUDGET; i++) budget.decide("some-other-device", { self: target.identity.principalId, hub: target.hubPrincipalId });
    assert.strictEqual(budget.decide("some-other-device", { self: target.identity.principalId, hub: target.hubPrincipalId }).wake, false, "budget spent");

    const to = targetName();
    assert.ok(sibling.sendMessage(to, "sibling wake"), "sibling send");
    const fromSibling = await waitFor((m) => m.text === "sibling wake", "the sibling's message");
    assert.deepStrictEqual(decideFor(budget, fromSibling), { wake: true, exempt: true, notice: null }, `sibling: ${JSON.stringify(fromSibling)}`);

    assert.ok(hub.sendMessage(to, "owner wake"), "hub owner send");
    const fromHub = await waitFor((m) => m.text === "owner wake", "the hub owner's message");
    assert.strictEqual(fromHub.originPrincipalId, hub.identity.principalId);
    assert.deepStrictEqual(decideFor(budget, fromHub), { wake: true, exempt: true, notice: null }, `hub owner: ${JSON.stringify(fromHub)}`);
  });

  test("the rule: no principal, an empty one, or a name is never exempt", () => {
    const trust = { self: "dev-self", hub: "dev-hub" };
    assert.strictEqual(isWakeExempt("dev-self", trust), true);
    assert.strictEqual(isWakeExempt("dev-hub", trust), true);
    for (const p of [undefined, null, "", "claude-x", "claude-supervisor", "dev-other"]) {
      assert.strictEqual(isWakeExempt(p, trust), false, `${JSON.stringify(p)} must not be exempt`);
    }
    assert.strictEqual(isWakeExempt("", { self: "", hub: "" }), false, "an unknown self and hub exempt nobody");
    assert.strictEqual(isWakeExempt("dev-hub", { self: "dev-self", hub: null }), false, "an unknown hub is not exempt");
  });
});
