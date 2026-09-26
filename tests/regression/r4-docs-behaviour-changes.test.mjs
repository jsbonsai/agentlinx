import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review round 4 (docs): the code fixer's four behaviour changes each left shipped docs
// describing the old behaviour. This pins the corrected wording so it cannot silently drift back.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("REGRESSION r4-DOCS: docs match the four round-4 behaviour changes", () => {
  test("a refused chat/direct message/status update is no longer documented as an '[Access Denied]' reply (correctness/denial-loop)", () => {
    const trouble = read("docs/troubleshooting.md");
    const start = trouble.indexOf('## "Access Denied" and permission denials');
    const end = trouble.indexOf("\n## ", start + 1);
    assert.ok(start >= 0 && end > start, "docs/troubleshooting.md lost its Access Denied section");
    const section = trouble.slice(start, end);
    assert.doesNotMatch(
      section,
      /`link_send`, or a `status_update` \| `chat\{text\}`/,
      "the Access Denied table still maps link_send/status_update to a chat{text} reply, which sendDenial no longer sends",
    );
    assert.match(
      section,
      /not.{0,20}answered at all|gets no reply/i,
      "the section should say a refused chat/status update gets no reply at all",
    );
    assert.match(section, /loop/i, "the section should explain why (the denial-loop this refusal shape used to cause)");

    const html = read("docs/index.html");
    assert.doesNotMatch(
      html,
      /\[Access Denied\] Permission denied: "…" is explicitly denied/,
      "docs/index.html's troubleshooting table still shows an '[Access Denied]' chat reply for a generic permission denial",
    );
  });

  test("a pin-mismatch Blocked state is documented as clearing on stand-down or a different room (correctness/blocked-sticky)", () => {
    const trouble = read("docs/troubleshooting.md");
    assert.match(
      trouble,
      /### Getting out of `Blocked`/,
      "docs/troubleshooting.md should explain how to leave the Blocked state",
    );
    const start = trouble.indexOf("### Getting out of `Blocked`");
    const end = trouble.indexOf("\n## ", start + 1);
    const section = trouble.slice(start, end);
    assert.match(section, /\/link off/, "should mention /link off clears the block");
    assert.match(section, /\/link create/, "should mention /link create clears the block");
    assert.match(section, /\/link join/, "should mention /link join (naming/picking an address) clears the block");
    assert.match(section, /same.{0,20}remembered room.{0,40}keeps the block|keeps the block until/i,
      "should say retrying the same remembered room keeps the block until it verifies");
  });

  test("the blocked-card pin-mismatch rule is documented as key-based, not date-based (security/F2)", () => {
    const trouble = read("docs/troubleshooting.md");
    const start = trouble.indexOf("### Note: which wordings reach the blocked card");
    const end = trouble.indexOf("\n## ", start + 1);
    assert.ok(start >= 0 && end > start, "docs/troubleshooting.md lost its blocked-card wordings note");
    const section = trouble.slice(start, end);
    assert.doesNotMatch(
      section,
      /A validity-period failure \(`CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID`\) and a plain\s*transport error are deliberately excluded/,
      "the note should no longer say expired/not-yet-valid certificates are unconditionally excluded from the pin-mismatch wording",
    );
    assert.match(section, /CERT_HAS_EXPIRED/, "should still name CERT_HAS_EXPIRED");
    assert.match(section, /CERT_NOT_YET_VALID/, "should still name CERT_NOT_YET_VALID");
    assert.match(
      section,
      /key decides|about the.{0,10}key,? not the date/i,
      "should say the presented certificate's key decides, not its validity dates",
    );
  });

  test("a third sibling terminal's routing name is documented with the -2 suffix (correctness/sibling-name-collision)", () => {
    const scenarios = read("docs/scenarios.md");
    assert.match(
      scenarios,
      /mac-mini@a1b2c3-2/,
      "docs/scenarios.md should show a third sibling terminal disambiguated to mac-mini@a1b2c3-2",
    );
    assert.match(
      scenarios,
      /hub's own name counts as taken/,
      "docs/scenarios.md should explain that the hub's own name counts as taken (the round-4 fix)",
    );
  });
});
