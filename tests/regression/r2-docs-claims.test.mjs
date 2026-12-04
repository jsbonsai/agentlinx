import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_TIMINGS, loopbackOnlyNotice } from "../../src/config.js";

// Review round 2 (docs): three shipped-doc claims had drifted from the code they describe.
//
// - LOW-HANGING-FRUIT 9 moved compactTimeoutMs, fileAckTimeoutMs and execTimeoutMs into
//   LinkTimings, but README kept saying "Ten `timings` keys" and neither README nor the
//   concepts.md table listed them, so an operator would conclude those waits cannot be tuned.
// - F12 replaced link_status's structured attach.sasCode with attach.sasAvailable, while
//   docs/mcp.md still told MCP integrators the shape was {phase, detail, sasCode}.
// - The loopback-only notice is quoted in README as "the same sentence" every surface prints;
//   a reworded notice would leave the quote describing a string nobody sees.
//
// Each check reads the documents as shipped and compares them with the source of truth.

const repoRoot = path.join(new URL(".", import.meta.url).pathname, "..", "..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");

const NUMBER_WORDS = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

describe("REGRESSION R2-DOCS: shipped docs state what the code does", () => {
  test("README and the concepts.md timings table cover every LinkTimings key", () => {
    const readme = read("docs/omp-link-README.md");
    const concepts = read("docs/concepts.md");
    const start = concepts.indexOf("### `timings`");
    const end = concepts.indexOf("### What validation does");
    assert.ok(start >= 0 && end > start, "docs/concepts.md lost its `timings` section");
    const table = concepts.slice(start, end);

    const keys = Object.keys(DEFAULT_TIMINGS);
    for (const key of keys) {
      assert.ok(readme.includes(`\`${key}\``), `README.md does not name the timings key ${key}`);
      assert.match(
        table,
        new RegExp(`^\\| \`${key}\` \\|`, "m"),
        `docs/concepts.md has no timings row for ${key}`,
      );
    }

    const stated = readme.match(/\b([A-Za-z]+) `timings` keys are read/);
    assert.ok(stated, "README.md no longer states how many timings keys there are");
    assert.strictEqual(
      NUMBER_WORDS[stated[1].toLowerCase()],
      keys.length,
      `README.md says "${stated[1]}" timings keys; LinkTimings has ${keys.length}`,
    );
  });

  test("docs/mcp.md describes the attach field link_status actually emits", () => {
    const server = read("src/mcp-server.ts");
    const doc = read("docs/mcp.md");
    assert.match(server, /sasAvailable:/, "src/mcp-server.ts no longer emits attach.sasAvailable");
    assert.match(doc, /\{phase, detail, sasAvailable\}/, "docs/mcp.md does not document attach.sasAvailable");
    assert.doesNotMatch(
      doc,
      /\{phase, detail, sasCode\}/,
      "docs/mcp.md still documents attach.sasCode, which F12 removed from structured content",
    );
  });

  test("the loopback notice README quotes is the sentence the hub prints", () => {
    const readme = read("docs/omp-link-README.md");
    const notice = loopbackOnlyNotice("127.0.0.1", 9900);
    const block = readme.match(/```\n(Listening on 127\.0\.0\.1:9900 only:[^`]*?)\n```/);
    assert.ok(block, "README.md no longer quotes the loopback-only notice");
    assert.strictEqual(block[1].replace(/\s*\n\s*/g, " "), notice);
  });
});
