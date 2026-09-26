import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MUTATION_GUARD_ADVISORY } from "../../src/authorization.js";

// Review round 2: the advisory `/link grant` prints said "Mutation Guard is advisory and does not
// provide containment". There is no mutation guard of any kind (CLAIMS-CHECK F12 removed the
// claim from the docs): an admitted exec runs verbatim through child_process.exec, so naming a
// guard, even an advisory one, told the operator a filter existed.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("REGRESSION r3 X1: the exec grant advisory names no control that does not exist", () => {
  test("the advisory says the command runs unfiltered and the grant is the only control", () => {
    assert.strictEqual(
      MUTATION_GUARD_ADVISORY,
      "Full shell access granted. The command runs verbatim through the shell as your user: nothing "
      + "filters or checks it, and this grant is the only control. Treat this peer as having "
      + "local-user access.",
    );
    assert.doesNotMatch(MUTATION_GUARD_ADVISORY, /guard/i);
  });

  test("it is what /link grant prints, and exec really is a verbatim shell call", () => {
    const index = fs.readFileSync(path.join(ROOT, "index.ts"), "utf8");
    assert.match(index, /\$\{MUTATION_GUARD_ADVISORY\}/);
    const node = fs.readFileSync(path.join(ROOT, "src", "link-node.ts"), "utf8");
    assert.match(node, /import \{ exec \} from "node:child_process"/, "the claim rests on exec(), a shell call");
  });
});
