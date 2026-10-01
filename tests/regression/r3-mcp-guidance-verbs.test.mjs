import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findCommand, parseInvocation } from "../../src/command-registry.mjs";

// Review round 2: the MCP server's guidance told users to run `omp-link create <name>`,
// `omp-link join <ip:port>` and `omp-link on`. Those verbs run inside the agent, and the CLI
// refuses every one of them ("runs inside the agent — type /link create in OMP or Pi"), so the
// one instruction a user with no /link command was given could never work. Every command the
// MCP surface names must be one its surface actually runs.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCES = ["src/mcp-server.ts", "bin/omp-link-mcp.mjs"];

/** Every `omp-link <verb>` and `/link <verb>` the file quotes as a command. */
function namedCommands(file) {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  return [...text.matchAll(/`(omp-link|\/link) ([a-z][a-z-]*)/g)].map((m) => ({ prefix: m[1], verb: m[2] }));
}

describe("REGRESSION r3 M1: the commands the MCP server tells a user to run exist where it says", () => {
  test("no `omp-link <verb>` in MCP guidance names a verb the CLI refuses", () => {
    for (const file of SOURCES) {
      for (const { verb } of namedCommands(file).filter((c) => c.prefix === "omp-link")) {
        const spec = findCommand(verb);
        assert.ok(spec, `${file} names "omp-link ${verb}", which is not a command`);
        // The same surface rule the CLI parser applies before it refuses a verb.
        const refusal = parseInvocation([spec.name, ...Array(spec.minArgs).fill("x")], { surface: "cli" }).error;
        assert.notStrictEqual(
          spec.surface,
          "agent",
          `${file} tells the user to run "omp-link ${verb}", which the CLI refuses: ${refusal}`,
        );
      }
    }
  });

  test("every `/link <verb>` it names is a real agent command", () => {
    let seen = 0;
    for (const file of SOURCES) {
      for (const { verb } of namedCommands(file).filter((c) => c.prefix === "/link")) {
        seen += 1;
        const spec = findCommand(verb);
        assert.ok(spec, `${file} names "/link ${verb}", which is not a command`);
        assert.notStrictEqual(spec.surface, "cli", `"/link ${verb}" is terminal-only`);
      }
    }
    assert.ok(seen > 0, "the MCP guidance must name the /link command that creates or joins a room");
  });

  test("the create and join guidance is reachable from where it is given", () => {
    const text = fs.readFileSync(path.join(ROOT, "src/mcp-server.ts"), "utf8");
    assert.match(text, /\/link create <name>/);
    assert.match(text, /\/link join <ip:port>/);
    assert.match(text, /in an omp or pi terminal/, "the guidance must say where /link runs");
  });
});
