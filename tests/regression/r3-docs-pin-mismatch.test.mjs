import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review round 3 (docs): src/link-node.ts and src/tls.ts (commit a3f15d6) made a remembered
// host's changed key surface as an ordinary `hub_pin_mismatch` and the `Blocked` card, instead
// of a chain-trust error that left no audit line and fell back to `Off`. docs/troubleshooting.md
// described the old gap in two places: the "Pin mismatch" walkthrough and the "which wordings
// reach the blocked card" note.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("REGRESSION r3-DOCS: the pin-mismatch walkthrough matches the fixed remembered-host behaviour", () => {
  test("docs/troubleshooting.md's pin-mismatch section no longer says a remembered host's key change is invisible to the audit log or the blocked card", () => {
    const doc = read("docs/troubleshooting.md");
    const start = doc.indexOf("## Pin mismatch");
    const end = doc.indexOf("\n## ", start + 1);
    assert.ok(start >= 0 && end > start, "docs/troubleshooting.md lost its Pin mismatch section");
    const section = doc.slice(start, end);
    assert.doesNotMatch(
      section,
      /leaves no `hub_pin_mismatch` line/,
      "docs/troubleshooting.md still claims a remembered host's key change writes no hub_pin_mismatch",
    );
    assert.doesNotMatch(
      section,
      /does \*\*not\*\*: the card falls back to/,
      "docs/troubleshooting.md still claims the remembered-host refusal falls back to the Off card instead of Blocked",
    );
    assert.match(
      section,
      /hub_pin_mismatch/,
      "docs/troubleshooting.md should say the remembered-host refusal is audited hub_pin_mismatch",
    );
  });
});
