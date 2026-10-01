import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findCommand, renderHelp } from "../../src/command-registry.mjs";

// Review round 1 (docs-claims/workspace-confinement-overclaim,
// docs-claims/help-and-other-docs-not-propagated, registry half): `/link help` is the same
// text as the reference, and it still made claims the code does not keep.
//   - grant: "bound to this agent instance, one workspace and one command digest". The
//     workspace defaults to `*` (index.ts), and `*` skips the workspace check entirely
//     (authorization.ts), so without --workspace the peer runs in any workspace it names.
//   - peers: "with agent state and context usage". The mesh carries neither; the handler
//     prints name, workspace and the capabilities this machine granted.
//   - invite (fixed in S5b): the summary and the handler now agree on 5 minutes — both
//     surfaces mint `expiresInMs: 300_000`, and the test derives the number from index.ts.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INDEX = fs.readFileSync(path.join(ROOT, "index.ts"), "utf8");

describe("REGRESSION r2-cli: registry help says what the grant, peers and invite code does", () => {
  test("grant help: workspace confinement is optional and defaults to any", () => {
    const grant = findCommand("grant");
    const details = grant.details.join(" ");
    assert.doesNotMatch(details, /one workspace and one command digest/, "confinement is not unconditional");
    assert.match(details, /optionally confines/);
    assert.match(details, /`\*`, any workspace/);
    const workspace = grant.flags.find((f) => f.name === "--workspace");
    assert.match(workspace.summary, /default \* = any/);
    // The code the help describes: no --workspace means "*".
    assert.match(INDEX, /inv\.flags\.workspace : "\*"/);
  });

  test("grant help: --command binds the exact (quoted) command and --unbound is explicit", () => {
    const text = renderHelp("grant", "agent");
    assert.match(text, /--command names the exact command|`--command` names the exact command/);
    assert.match(text, /--command "npm test"/, "the help must show how to bind a command with a space");
    assert.match(text, /`--unbound` records no digest and therefore authorises ANY/);
    assert.match(text, /must be\s+explicit/);
  });

  test("peers summary claims no agent state or context usage", () => {
    const summary = findCommand("peers").summary;
    assert.doesNotMatch(summary, /agent state|context usage/);
    assert.match(summary, /workspace/);
  });

  test("invite summary states the lifetime the handler actually mints", () => {
    const m = INDEX.match(/createInvite\(.*?expiresInMs:\s*([\d_]+)/s);
    assert.ok(m, "could not find the invite lifetime in index.ts");
    const minutes = Number(m[1].replace(/_/g, "")) / 60_000;
    assert.match(findCommand("invite").summary, new RegExp(`\\b${minutes}-minute\\b`));
  });
});
