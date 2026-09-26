import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review round 4 (docs): the smaller, independent findings from the final review's docs pass.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("REGRESSION r4-DOCS: the status card's UNBOUND marking is documented (docs/docs-status-card-unbound-marking)", () => {
  test("SECURITY.md and docs/security.md say the status card marks a live unbound grant, and only link_status's count does not", () => {
    for (const file of ["SECURITY.md", "docs/security.md"]) {
      const text = read(file);
      assert.doesNotMatch(
        text,
        /status card and (`)?link_status(`)?[^.]*only count live grants[^.]*do not tell the two kinds apart/,
        `${file} still claims the status card cannot tell an unbound grant apart from a bound one`,
      );
      assert.match(
        text,
        /status card marks a live unbound grant `UNBOUND: any command`/,
        `${file} should say the status card marks an unbound grant UNBOUND: any command`,
      );
      assert.match(
        text,
        /activeGrants.{0,20}(is a )?bare count/,
        `${file} should say link_status.details.activeGrants is a bare count that does not distinguish unbound grants`,
      );
    }
  });
});

describe("REGRESSION r4-DOCS: the CLI receipt's peer column documents its hubPrincipalId/remoteAddress fallbacks (docs/docs-cli-receipt-peer-column-incomplete)", () => {
  test("docs/security.md lists hubPrincipalId and remoteAddress in the CLI's peer-column fallback chain", () => {
    const text = read("docs/security.md");
    assert.match(
      text,
      /the CLI tries `principalId`,\s*\n?`peerPrincipalId`, `from`, `device`, `target`, then `hubPrincipalId`/,
      "docs/security.md's peer-column paragraph should add hubPrincipalId and remoteAddress after the original five fields",
    );
    assert.match(text, /`remoteAddress`[\s\S]{0,40}pairing_rate_limited/, "should explain remoteAddress names a pairing_rate_limited record");
  });
});

describe("REGRESSION r4-DOCS: CHANGELOG records the round-2 changes it previously omitted (docs/changelog-omits-r2-routing-and-fail-fast-refusals)", () => {
  test("CHANGELOG mentions the sibling-by-name routing fix, fail-fast relayed refusals, and omp-link shared's two new event types", () => {
    const changelog = read("CHANGELOG.md");
    assert.match(
      changelog,
      /frame addressed by name to a sibling terminal reaches that terminal/i,
      "CHANGELOG should record the cba5c56 sibling-routing-by-name fix",
    );
    assert.match(
      changelog,
      /relayed refusal reaches the requester directly/i,
      "CHANGELOG should record that a client's relayed refusal is addressed to the origin (fail-fast)",
    );
    assert.match(
      changelog,
      /omp-link shared.{0,20}and.{0,20}\/link shared.{0,40}list `pairing_rate_limited` and\s*\n?\s*`hub_claimed_known_identity_unverified`/,
      "CHANGELOG should record that omp-link shared and /link shared list pairing_rate_limited and hub_claimed_known_identity_unverified",
    );
  });
});

describe("REGRESSION r4-DOCS: the feature-request issue template no longer names a Mutation Guard (security/F4)", () => {
  test("the template's SECURITY.md §5 answer matches SECURITY.md's actual wording", () => {
    const template = read(".github/ISSUE_TEMPLATE/feature_request.md");
    assert.doesNotMatch(
      template,
      /Mutation Guard/,
      ".github/ISSUE_TEMPLATE/feature_request.md still names a Mutation Guard, which SECURITY.md says does not exist",
    );
    assert.match(
      template,
      /no command filter and no mutation guard/i,
      "the template should say plainly there is no command filter and no mutation guard",
    );
  });
});
