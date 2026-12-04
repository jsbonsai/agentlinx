import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review round 4 (docs): security/F3, correctness/double-gate-docs and
// docs/docs-sibling-full-access-unqualified. SECURITY.md, docs/security.md, docs/concepts.md,
// README.md, AGENTS.md and CHANGELOG.md all stated the relayed-origin model wrong in the same
// two ways:
//
// - "not against its record of the hub" / "not by its record of the hub": the client's gate
//   actually checks its own record of the HUB first (`gateInboundApplicationMessage` with
//   `clientContext`), and only then separately checks its record of the origin
//   (`authorizeRelayedRequest`). Both must allow it.
// - The sibling full-access rule was stated unconditionally, when `resolveRelayedCaller`
//   (src/link-node.ts) grants it only when the hub relaying the frame is also this device.
//
// The final review also asked SECURITY.md §2 to say plainly that this whole model trusts the
// hub's own attestation of origin, and that the two remaining "omp-link"-as-a-surface passages
// (SECURITY.md, AGENTS.md) be corrected to name `/link`, since the CLI refuses create/join/on.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

const DOUBLE_GATE_DOCS = ["SECURITY.md", "docs/security.md", "docs/concepts.md", "docs/omp-link-README.md"];

describe("REGRESSION r4-DOCS: the relayed-origin model is documented as a double gate with a qualified sibling rule", () => {
  test("no shipped doc says a relayed request is checked against the origin's record and NOT the hub's", () => {
    for (const file of DOUBLE_GATE_DOCS) {
      const text = read(file);
      assert.doesNotMatch(
        text,
        /not against (its|B's|the receiver's) (own )?record of the hub/,
        `${file} still claims a relayed request is authorized against the origin's record, not the hub's; the client's gate checks the hub's record first`,
      );
      assert.doesNotMatch(
        text,
        /not by its record of the hub/,
        `${file} still claims a relayed request is authorized without checking the receiver's record of the hub`,
      );
    }
  });

  test("each doc states the relayed request must clear both the hub's record and the origin's record", () => {
    const expectations = {
      "SECURITY.md": /Both records must allow it/,
      "docs/security.md": /Both records must allow it/,
      "docs/concepts.md": /Both records must allow it/,
      "docs/omp-link-README.md": /must clear \*\*both\*\*/,
    };
    for (const [file, pattern] of Object.entries(expectations)) {
      assert.match(read(file), pattern, `${file} should state that a relayed request must clear both the hub's and the origin's records`);
    }
  });

  test("SECURITY.md, docs/security.md, docs/concepts.md and README.md qualify sibling full access to the hub also being this device", () => {
    for (const file of DOUBLE_GATE_DOCS) {
      const text = read(file);
      assert.match(
        text,
        /only when the hub relaying (the frame|the request|it) is also (this|that)\s+device/i,
        `${file} should qualify sibling full access to "only when the hub relaying it is also this device"`,
      );
    }
  });

  test("AGENTS.md invariant 1 and CHANGELOG.md's F2 entry qualify sibling full access the same way", () => {
    const agents = read("AGENTS.md");
    assert.match(
      agents,
      /is full only when the hub relaying it is also this device/,
      "AGENTS.md invariant 1 should qualify the sibling principal's full access to the hub relaying it also being this device",
    );

    const changelog = read("CHANGELOG.md");
    assert.match(
      changelog,
      /full access to each other \*\*only through\n\s*their own hub\*\*/,
      "CHANGELOG.md's F2 entry should qualify sibling full access to only through their own hub",
    );
    assert.match(
      changelog,
      /two terminals of one device that both joined a room hosted\n\s*elsewhere/,
      "CHANGELOG.md's F2 'Who is affected' should cover two terminals of one device joined elsewhere, not only rooms of three or more devices",
    );
  });

  test("SECURITY.md §2 states plainly that relayed-origin attribution trusts the hub's own attestation", () => {
    const security = read("SECURITY.md");
    assert.match(
      security,
      /trusts? the hub('s)? (own )?attestation|attribution trusts the hub|trusts the hub to attest origin honestly/i,
      "SECURITY.md §2 should say this model trusts the hub's own claim of a relayed frame's origin",
    );
    assert.match(
      security,
      /malicious (or compromised )?hub/i,
      "SECURITY.md §2 should spell out that a malicious hub can act with the permissions this machine granted any principal on its roster",
    );
  });

  test("SECURITY.md and AGENTS.md no longer name the omp-link CLI as a surface for create/join/accept", () => {
    for (const file of ["SECURITY.md", "AGENTS.md"]) {
      const text = read(file);
      assert.doesNotMatch(
        text,
        /taken with `omp-link`\/`\/link`|done with `omp-link` \/ `\/link`/,
        `${file} still names the omp-link CLI as a surface for creating/joining/accepting a room, which src/command-registry.mjs refuses`,
      );
      assert.match(
        text,
        /omp-link` CLI,? (which )?refuses `create`, `join`, `on`( and `accept`)?/,
        `${file} should say the omp-link CLI refuses create/join/on/accept`,
      );
    }
  });

  test("mcp-server.ts and docs/mcp.md no longer overclaim that nothing was sent on a pin-mismatch refusal", () => {
    const server = read("src/mcp-server.ts");
    const doc = read("docs/mcp.md");
    assert.doesNotMatch(
      server,
      /Nothing was sent to it/,
      "src/mcp-server.ts still says a pin-mismatch refusal sent nothing, but mutual TLS already sent this machine's own certificate",
    );
    assert.doesNotMatch(doc, /Nothing was sent to it/, "docs/mcp.md still quotes the overclaiming wording");
    assert.match(doc, /No application data was sent to it/, "docs/mcp.md should quote the corrected wording");
  });
});
