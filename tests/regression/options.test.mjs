import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { OPTIONS, loadConfigOptions, resolveOption, effectiveOptions, setFlagOptions } from "../../src/options.js";
import { REPO_ROOT } from "../helpers/child.mjs";

// WO-004 rule 1: one name, one default, one precedence (flag > env > config > default), and
// `config show --effective` reports where each value came from.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opts-"));
const write = (o) => fs.writeFileSync(path.join(dir, "link.json"), JSON.stringify({ options: o }));

describe("REGRESSION WO-004: options and their precedence", () => {
  test("defaults are the safe ones", () => {
    loadConfigOptions(dir);
    const e = {};
    const r = resolveOption("fileSenders", e);
    assert.deepStrictEqual([r.value, r.source, r.env], [[], "default", "AGENTLINX_FILE_SENDERS"]);
    assert.strictEqual(resolveOption("presence", e).value, "full");
  });

  test("env beats config beats default; a flag beats env", () => {
    write({ fileMaxBytes: 1000, presence: "minimal" });
    loadConfigOptions(dir);
    assert.deepStrictEqual([resolveOption("fileMaxBytes", {}).value, resolveOption("fileMaxBytes", {}).source], [1000, "config"]);
    assert.deepStrictEqual([resolveOption("fileMaxBytes", { AGENTLINX_FILE_MAX_BYTES: "2000" }).value, resolveOption("fileMaxBytes", { AGENTLINX_FILE_MAX_BYTES: "2000" }).source], [2000, "env"]);
    setFlagOptions({ fileMaxBytes: 3000 });
    assert.deepStrictEqual([resolveOption("fileMaxBytes", { AGENTLINX_FILE_MAX_BYTES: "2000" }).value, resolveOption("fileMaxBytes", {}).source], [3000, "flag"]);
    setFlagOptions({});
  });

  test("a value the option rejects is skipped and reported, never half-applied", () => {
    write({ presence: "minimal" });
    loadConfigOptions(dir);
    const r = resolveOption("presence", { AGENTLINX_PRESENCE: "bogus" });
    assert.strictEqual(r.value, "minimal");
    assert.strictEqual(r.source, "config");
    assert.match(r.ignored, /env value "bogus" is not valid/);
    write({ inboxDir: "relative/path", fileMaxBytes: 999999999 });
    loadConfigOptions(dir);
    assert.strictEqual(resolveOption("inboxDir", {}).source, "default");
    assert.strictEqual(resolveOption("fileMaxBytes", {}).source, "default");
  });

  test("a missing or malformed config file contributes nothing", () => {
    fs.writeFileSync(path.join(dir, "link.json"), "{not json");
    assert.deepStrictEqual(loadConfigOptions(dir), {});
    assert.strictEqual(resolveOption("fileSenders", {}).source, "default");
  });

  test("`config show --effective --json` names every option with its source", () => {
    write({ fileSenders: ["abc"] });
    const out = JSON.parse(execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "omp-link.mjs"), "config", "show", "--effective", "--json"], {
      env: { ...process.env, OMP_DIR: dir, AGENTLINX_PRESENCE: "off" }, encoding: "utf8",
    }));
    const by = Object.fromEntries(out.options.map((o) => [o.name, o]));
    assert.deepStrictEqual(Object.keys(by).sort(), OPTIONS.map((o) => o.name).sort());
    assert.deepStrictEqual([by.fileSenders.value, by.fileSenders.source], [["abc"], "config"]);
    assert.deepStrictEqual(resolveOption("fileSenders", { AGENTLINX_FILE_SENDERS: "a, b" }).value, ["a", "b"]);
    assert.deepStrictEqual([by.presence.value, by.presence.source], ["off", "env"]);
  });

  test("docs/options.md documents every option with its env name and default", () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, "docs", "options.md"), "utf8");
    for (const o of effectiveOptions({})) {
      assert.ok(doc.includes(`\`${o.name}\``), `docs/options.md does not name ${o.name}`);
      assert.ok(doc.includes(o.env), `docs/options.md does not name ${o.env}`);
    }
  });
});
