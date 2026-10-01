import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review round 3 (docs): a second claims-check pass caught two copies the round-1/round-2 pass
// missed.
//
// - AGENT.md (a near-duplicate of AGENTS.md) still claimed `/link peers` and `link_list` show
//   "agent state and context usage" and that `/link invite` mints a 5-minute invite. The mesh
//   carries neither state nor usage — the handler prints name, workspace and capabilities — and
//   the invite was 2 minutes (`createInvite({ expiresInMs: 120_000 })`) until S5b aligned both
//   surfaces on the 5-minute default. `r2-cli-registry-text.
//   test.mjs` already pinned this for the registry copy `/link help` renders; nothing pinned the
//   hand-written AGENT.md table or its "Context hygiene" paragraph, or docs/tools.md's identical
//   claim in the `link_exec` walkthrough.
// - Both shipped `SKILL.md` files still named a "Mutation Guard" in the grant warning, which
//   `MUTATION_GUARD_ADVISORY` (src/authorization.ts) no longer mentions at all.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("REGRESSION r3-DOCS: AGENT.md and docs/tools.md do not repeat the peers/context-usage claim r2 already retracted", () => {
  test("AGENT.md does not claim peers/link_list show agent state or context usage, and invite is 5 minutes", () => {
    const agent = read("AGENT.md");
    assert.doesNotMatch(
      agent,
      /agent state and context usage/,
      "AGENT.md still claims /link peers shows agent state and context usage; the handler prints name, workspace and capabilities only",
    );
    assert.doesNotMatch(
      agent,
      /link_list.{0,40}context usage/s,
      "AGENT.md still claims link_list reports peer context usage; the mesh does not carry it",
    );
    assert.doesNotMatch(
      agent,
      /2-minute pairing invite/,
      "AGENT.md still says the invite lasts 2 minutes; both surfaces mint a 5-minute one (S5b)",
    );
    assert.match(
      agent,
      /5-minute pairing invite/,
      "AGENT.md should state the real 5-minute invite lifetime",
    );
  });

  test("docs/tools.md does not claim link_list carries peer context usage", () => {
    const tools = read("docs/tools.md");
    assert.doesNotMatch(
      tools,
      /above 75 ?% context/i,
      "docs/tools.md still tells the reader to check a peer's context percentage from link_list, which does not carry it",
    );
  });

  test("both shipped SKILL.md files describe the grant warning without naming a Mutation Guard", () => {
    for (const dir of ["omp-link-coordination", "pi-link-coordination"]) {
      const body = read(`skills/${dir}/SKILL.md`);
      assert.doesNotMatch(
        body,
        /Mutation Guard/,
        `skills/${dir}/SKILL.md still names a "Mutation Guard"; MUTATION_GUARD_ADVISORY no longer does`,
      );
    }
  });
});
