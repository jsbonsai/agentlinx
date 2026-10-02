import { test, describe, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as audit from "../../src/audit.js";

// CLAIMS-CHECK F11: `docs/security.md` says `AuditEventType` is "a closed union of every event
// this codebase emits. If a type is not in the table below it is not written by omp-link."
// Seven types emitted by `src/identity.ts` were absent from the union, so the sentence was false
// exactly where it mattered: the identity and lock events an operator would audit for a vanished
// device were undeclared, un-typed and undocumented.
//
// This test makes the claim true by construction: every literal event type emitted anywhere in
// `src/` or `index.ts` must be a declared member.

const repoRoot = path.join(new URL(".", import.meta.url).pathname, "..", "..");

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  audit.closeAuditLog();
  audit.setCustomAuditLogPath(null);
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function readSources() {
  const files = [];
  for (const dir of ["src"]) {
    for (const name of fs.readdirSync(path.join(repoRoot, dir))) {
      if (name.endsWith(".ts")) files.push(path.join(dir, name));
    }
  }
  files.push("index.ts");
  return files.map((f) => ({ file: f, text: fs.readFileSync(path.join(repoRoot, f), "utf8") }));
}

/** Extract the object literal argument of each `appendAuditLog({ ... })` call. */
function auditCallArgs(text) {
  const args = [];
  const needle = "appendAuditLog(";
  let i = 0;
  for (;;) {
    const at = text.indexOf(needle, i);
    if (at < 0) break;
    const open = text.indexOf("{", at + needle.length);
    if (open < 0) break;
    let depth = 0;
    for (let j = open; j < text.length; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") {
        depth--;
        if (depth === 0) {
          args.push({ start: at, body: text.slice(open, j + 1) });
          i = j;
          break;
        }
      }
    }
    i = at + needle.length;
  }
  return args;
}

describe("REGRESSION R75: AuditEventType really is the closed union the docs claim (CLAIMS-CHECK F11)", () => {
  const sources = readSources();
  const unionSrc = fs.readFileSync(path.join(repoRoot, "src/audit.ts"), "utf8");
  const declared = new Set(
    [...unionSrc.matchAll(/^\s*\|\s*"([a-z0-9_]+)"/gm)].map((m) => m[1]),
  );

  /**
   * Types emitted through `ensurePrivateDirectory` (src/identity.ts), which dispatches on the
   * caller's option (`type: check.foreignOwnerType`) rather than spelling a literal `type:` at
   * the emit site, so no `type: "<t>"` literal exists in src/, any more than for the composed
   * `${kind}_origin_mismatch` names. The literal `"<t>"` still appears at a call site that
   * selects which event is emitted, which is what the allowlist proves.
   */
  const HELPER_EMITTED_TYPES = new Set([
    "identity_dir_foreign_owner",
    "identity_dir_permissions_tightened",
    "private_dir_foreign_owner",
    "private_dir_permissions_tightened",
  ]);

  test("the union is non-trivial and every member is unique", () => {
    assert.ok(declared.size >= 40, `union has only ${declared.size} members`);
    const raw = [...unionSrc.matchAll(/^\s*\|\s*"([a-z0-9_]+)"/gm)].map((m) => m[1]);
    assert.strictEqual(new Set(raw).size, raw.length, "duplicate union member");
  });

  test("every literal audit event emitted in src/ and index.ts is declared", () => {
    const missing = [];
    for (const { file, text } of sources) {
      if (file === "src/audit.ts") continue;
      for (const call of auditCallArgs(text)) {
        const m = call.body.match(/\btype:\s*"([a-z0-9_]+)"/);
        if (!m) continue;
        if (!declared.has(m[1])) missing.push(`${m[1]} (${file})`);
      }
    }
    assert.deepStrictEqual(
      missing,
      [],
      "emitted but undeclared event types: these break the documented closed-union claim. "
      + "Add them to AuditEventType before the emitter (AGENTS.md invariant 28).",
    );
  });

  test("composed event names are declared for every kind they are built from", () => {
    // `${kind}_origin_mismatch` / `${kind}_unresolvable_responder` are built at runtime, so the
    // literal scan cannot see them. Each `kind` must still be declared.
    const composed = [];
    for (const { file, text } of sources) {
      for (const m of text.matchAll(/`\$\{(\w+)\}_([a-z_]+)`/g)) {
        composed.push(m[0]);
      }
    }
    assert.ok(composed.length > 0, "expected composed audit names to exist");
    for (const kind of ["rpc_response", "compact_response", "file_ack"]) {
      for (const suffix of ["origin_mismatch", "unresolvable_responder"]) {
        assert.ok(
          declared.has(`${kind}_${suffix}`),
          `${kind}_${suffix} is emitted by composition but not declared`,
        );
      }
    }
  });

  test("the identity and lock events CLAIMS-CHECK found undeclared are now declared", () => {
    for (const t of [
      "identity_claim_reclaimed",
      "identity_pair_archived",
      "identity_dir_foreign_owner",
      "identity_dir_permissions_tightened",
      "private_dir_foreign_owner",
      "private_dir_permissions_tightened",
      "paired_store_lock_broken",
      "paired_store_lock_timeout",
      "device_removal_refused",
    ]) {
      assert.ok(declared.has(t), `${t} must be a declared AuditEventType`);
      // The rule: a declared type must be EMITTED, spelled `type: "<t>"` at a call site. The
      // only exceptions are next to it in HELPER_EMITTED_TYPES, which can prove nothing better
      // than their literal name reaching a call site — a new helper-emitted type must earn an
      // allowlist entry, not a weakening of this check.
      const emittedAsLiteral = sources.some(({ text }) => text.includes(`type: "${t}"`));
      // A helper-emitted type must reach a real call site as a `…Type: "<t>"` argument (for
      // example `foreignOwnerType: "private_dir_foreign_owner"` in identity.ts); the union's own
      // `| "<t>"` declaration in audit.ts does not match this shape, so it cannot satisfy it.
      const helperArg = new RegExp(`[A-Za-z]+Type:\\s*"${t}"`);
      const emittedViaHelper = HELPER_EMITTED_TYPES.has(t)
        && sources.some(({ text }) => helperArg.test(text));
      assert.ok(
        emittedAsLiteral || emittedViaHelper,
        `${t} is declared but nothing emits it — the union must not invent events either`,
      );
    }
  });

  test("appendAuditLog still accepts an undeclared string (the union is documentation, not a lock)", () => {
    // Pinned so nobody reads the union as a runtime guard and starts trusting it for security:
    // a type nothing declares is written and read back like any other. A type alias has no
    // runtime presence, so only the round trip can show that no allow-list grew in front of it.
    const dir = mkTmp("f11-undeclared-");
    const file = path.join(dir, "audit.log");
    audit.setCustomAuditLogPath(file);
    const timestamp = Date.now();
    audit.appendAuditLog({ type: "not_a_declared_type", timestamp, marker: "f11" });
    audit.closeAuditLog();

    const written = audit.readAuditLogs(10).filter((r) => r.type === "not_a_declared_type");
    assert.strictEqual(written.length, 1, "an undeclared type must be appended, not dropped");
    assert.strictEqual(written[0].timestamp, timestamp);
    assert.strictEqual(written[0].marker, "f11");
    assert.ok(!declared.has("not_a_declared_type"), "test setup: the type must really be undeclared");
  });
});

describe("REGRESSION R76: the documented event table covers the union (CLAIMS-CHECK F11, docs half)", () => {
  const unionSrc = fs.readFileSync(path.join(repoRoot, "src/audit.ts"), "utf8");
  const declared = [...unionSrc.matchAll(/^\s*\|\s*"([a-z0-9_]+)"/gm)].map((m) => m[1]);
  const doc = fs.readFileSync(path.join(repoRoot, "docs/security.md"), "utf8");

  test("every declared event type appears in the docs/security.md event table", () => {
    const undocumented = declared.filter((t) => !doc.includes(`\`${t}\``));
    assert.deepStrictEqual(
      undocumented,
      [],
      "declared but undocumented event types: the table claims to list every event type, so an "
      + "operator auditing for one would conclude it never happens",
    );
  });

  test("the docs still make the closed-union claim this test enforces", () => {
    assert.match(doc, /closed union of every event this codebase emits/);
  });
});
