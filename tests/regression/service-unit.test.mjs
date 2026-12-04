import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT, findCommand, parseInvocation } from "../../src/command-registry.mjs";

// The shipped systemd unit is the operator-facing contract for `serve`: its ExecStart must be
// a real invocation the registry accepts on the CLI surface with loopback stated, its restart
// policy must match the registry's exit-code meanings (a supervised loop must not spin on a
// permanent refusal), and every flag the registry gives `serve` must be named where a human
// learns the verb's options (docs/commands.md).

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

function unitKey(lines, key) {
  const line = lines.find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1) : null;
}

describe("REGRESSION: contrib/agentlinx-serve.service is a real serve invocation a supervisor can trust", () => {
  const text = read("contrib/agentlinx-serve.service");
  const lines = text.split("\n").map((l) => l.trim());

  test("ExecStart parses on the CLI surface as `serve` with --network loopback", () => {
    const execStart = unitKey(lines, "ExecStart");
    assert.ok(execStart, "ExecStart is missing");
    const tokens = execStart.split(/\s+/);
    assert.match(tokens[0], /\/agentlinx$/, `ExecStart program is not agentlinx: ${tokens[0]}`);
    const invocation = parseInvocation(tokens.slice(1), { surface: "cli" });
    assert.strictEqual(invocation.error, null, invocation.error);
    assert.strictEqual(invocation.command, "serve");
    assert.strictEqual(invocation.flags.network, "loopback");
  });

  test("the restart policy matches the registry's exit-code meanings", () => {
    assert.strictEqual(unitKey(lines, "WantedBy"), "default.target");
    assert.strictEqual(unitKey(lines, "Restart"), "on-failure");
    const prevented = (unitKey(lines, "RestartPreventExitStatus") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .sort((a, b) => a - b);
    assert.deepStrictEqual(
      prevented,
      [EXIT.USAGE, EXIT.UNAVAILABLE, EXIT.REFUSED].sort((a, b) => a - b),
      `RestartPreventExitStatus is not exactly ${EXIT.USAGE}/${EXIT.UNAVAILABLE}/${EXIT.REFUSED}`,
    );
    // serve's own hard-exit timer (HARD_EXIT_MS in src/serve.ts) is 10 s: systemd must let the
    // SIGTERM cleanup finish instead of SIGKILLing it.
    const timeout = Number(unitKey(lines, "TimeoutStopSec"));
    assert.ok(Number.isInteger(timeout) && timeout > 10, `TimeoutStopSec is ${timeout}`);
  });

  test("docs/commands.md names every serve flag the registry has", () => {
    const serve = findCommand("serve");
    assert.ok(serve, "the registry lost the serve verb");
    const doc = read("docs/commands.md");
    const sectionStart = doc.indexOf("### serve");
    const sectionEnd = doc.indexOf("### ", sectionStart + 1);
    assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, "docs/commands.md lost its ### serve section");
    const section = doc.slice(sectionStart, sectionEnd);
    const tableRow = doc.split("\n").find((l) => l.startsWith("| `serve` |"));
    assert.ok(tableRow, "docs/commands.md lost the serve table row");
    for (const flag of serve.flags) {
      assert.ok(section.includes(flag.name), `### serve section does not name ${flag.name}`);
      assert.ok(tableRow.includes(flag.name), `serve table row does not name ${flag.name}`);
    }
  });
});
