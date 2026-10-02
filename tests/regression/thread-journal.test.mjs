import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { journalFileName, pairKey, ThreadJournal } from "../../src/journal.js";

describe("REGRESSION: the thread journal is private, one line per message, and never throws", () => {
  test("journalFileName sanitises hostile room labels", () => {
    assert.strictEqual(journalFileName("lab"), "lab.jsonl");
    // `/` and a leading `..` must not be able to leave journal/.
    assert.strictEqual(journalFileName("../../etc/passwd"), "_.._etc_passwd.jsonl");
    assert.ok(!journalFileName("../../etc/passwd").includes("/"));
    assert.ok(!journalFileName("..\\..\\x").includes("\\"));
    assert.ok(!journalFileName("..\\..\\x").startsWith("."));
    assert.strictEqual(journalFileName("a b/c"), "a_b_c.jsonl");
    assert.strictEqual(journalFileName(""), "link.jsonl");
    assert.strictEqual(journalFileName("."), "link.jsonl");
    const long = journalFileName("x".repeat(100));
    assert.strictEqual(long.length, 64 + ".jsonl".length);
    assert.strictEqual(long, `${"x".repeat(64)}.jsonl`);
  });

  test("pairKey orders the two names canonically, `*` an ordinary name", () => {
    assert.deepStrictEqual(pairKey("b", "a"), ["a", "b"]);
    assert.deepStrictEqual(pairKey("a", "*"), ["*", "a"]);
    assert.deepStrictEqual(pairKey("x", "x"), ["x", "x"]);
  });

  test("a ThreadJournal writes one JSON line per append, 0600 file in a 0700 dir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tj-unit-"));
    const file = path.join(dir, "journal", "lab.jsonl");
    const j = new ThreadJournal(file);
    const e1 = {
      ts: 1, pair: ["a", "b"], id: "i1", from: "a", fromPrincipal: "p1", to: "b",
      text: "one\n\"two\"", outcome: "delivered", count: 1, sinceOwner: 1,
    };
    const e2 = {
      ts: 2, pair: ["a", "b"], id: "i2", from: "b", fromPrincipal: null, to: "a",
      text: "three", outcome: "not-delivered", count: 2, sinceOwner: 2, reason: "nobody is not here",
    };
    assert.strictEqual(j.append(e1), true);
    assert.strictEqual(j.append(e2), true);
    const raw = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    assert.strictEqual(raw.length, 2, "two appends, two physical lines");
    assert.deepStrictEqual(JSON.parse(raw[0]), e1);
    assert.deepStrictEqual(JSON.parse(raw[1]), e2);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.deepStrictEqual(j.status(), {
      path: file,
      written: 2,
      error: null,
      size: fs.statSync(file).size,
      capBytes: 20 * 1024 * 1024,
    });
    j.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a ThreadJournal whose parent is a regular file never throws and reports the path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tj-broken-"));
    fs.writeFileSync(path.join(dir, "journal"), "");
    const file = path.join(dir, "journal", "lab.jsonl");
    const j = new ThreadJournal(file);
    assert.strictEqual(
      j.append({ ts: 1, pair: ["a", "b"], id: "i1", from: "a", fromPrincipal: null, to: "b", text: "x", outcome: "delivered", count: 1, sinceOwner: 1 }),
      false,
      "a broken journal must report failure, not throw",
    );
    const st = j.status();
    assert.strictEqual(st.written, 0);
    assert.ok(st.error && st.error.includes(file), `error must name the path: ${st.error}`);
    j.close();
    j.close(); // idempotent
    fs.rmSync(dir, { recursive: true, force: true });
  });
});