import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review round 3 (docs): CHANGELOG.md's "Known limitation" section listed the remembered-host
// TLS-error gap as still open after link-node.ts/tls.ts (a3f15d6) fixed it. A changelog that
// tells an upgrader to "treat that error as a mismatch" for a case the code now audits and
// blocks on its own is worse than silence.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("REGRESSION r3-DOCS: CHANGELOG no longer lists the fixed remembered-host gap as a known limitation", () => {
  test("the Known limitation section only lists the joining-side SAS gap that is still open", () => {
    const changelog = read("CHANGELOG.md");
    const start = changelog.indexOf("#### Known limitation");
    const end = changelog.indexOf("#### Fixed");
    assert.ok(start >= 0 && end > start, "CHANGELOG.md lost its Known limitation section");
    const section = changelog.slice(start, end);
    assert.doesNotMatch(
      section,
      /remembered host is reported as a TLS error/,
      "CHANGELOG.md still lists the remembered-host key change as an unfixed known limitation",
    );
    assert.match(
      section,
      /joining side has no SAS confirmation step/,
      "CHANGELOG.md should still list the joining-side SAS gap, which the maintainer left open",
    );
  });

  test("the fix is recorded under Fixed instead", () => {
    const changelog = read("CHANGELOG.md");
    assert.match(
      changelog,
      /remembered host whose key changed is now a pin mismatch/,
      "CHANGELOG.md should record the remembered-host pin-mismatch fix under Fixed",
    );
  });
});
