import { test, describe } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseWireMessage, PROTOCOL_VERSION, sanitizeDisplayName, MAX_PEER_MESSAGE_LENGTH } from "../../src/protocol-schema.js";
import { createConnectionContext, validateMessagePhase, checkMessageDeduplication } from "../../src/connection-state.js";
import { TransferReceiver, MAX_FILE_SIZE } from "../../src/transfer-receiver.js";
import { resolveConfinedPath } from "../../src/inspection.js";
import { ThreadJournal } from "../../src/journal.js";

describe("OMP-LINK v5 Fuzzing & Boundary Hardening", () => {
  test("Protocol parser fuzz: rejects random garbage strings and binary", () => {
    for (let i = 0; i < 50; i++) {
      const garbage = crypto.randomBytes(64 + Math.floor(Math.random() * 512)).toString("binary");
      const res = parseWireMessage(garbage);
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.closeCode, 4400);
    }
  });

  test("Numeric boundary fuzz: NaN, Infinity, fractions, negative sizes", () => {
    const receiver = new TransferReceiver();
    const weirdNumbers = [
      NaN,
      Infinity,
      -Infinity,
      -1,
      0,
      1.5,
      3.14159,
      MAX_FILE_SIZE + 1,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER,
    ];

    for (const n of weirdNumbers) {
      const offer = {
        type: "file_offer",
        version: 5,
        id: "fuzz",
        transferId: `tx-fuzz-${Math.random()}`,
        from: "fuzzer",
        to: "hub",
        filename: "fuzz.bin",
        sizeBytes: n,
        totalChunks: 1,
        sha256: "a".repeat(64),
        ts: Date.now(),
      };
      const res = receiver.handleOffer(offer);
      assert.strictEqual(res.ok, false, `Expected rejection for sizeBytes = ${n}`);
    }
  });

  test("Display name sanitization: fuzzes control characters and ANSI sequences", () => {
    for (let i = 0; i < 32; i++) {
      const ctrlChar = String.fromCharCode(i);
      const input = `node${ctrlChar}peer`;
      const cleaned = sanitizeDisplayName(input);
      assert.strictEqual(cleaned.includes(ctrlChar), false);
    }

    const ansiCases = [
      "\x1B[31mRed\x1B[0m",
      "\x1B[2J\x1B[HClear",
      "\x1B]0;Title\x07",
    ];
    for (const a of ansiCases) {
      const cleaned = sanitizeDisplayName(a);
      assert.strictEqual(cleaned.includes("\x1B"), false);
    }
  });

  test("Path confinement fuzz: null bytes and deep traversal permutations", () => {
    const traversals = [
      "../../../../etc/passwd",
      "..\\..\\..\\windows\\system32",
      "foo/../../../../root",
      "test\0.txt",
      "valid/path/../../../secret",
      "/etc/shadow",
      "C:\\Windows\\System32",
    ];

    for (const t of traversals) {
      const res = resolveConfinedPath(process.cwd(), t);
      assert.strictEqual(res.allowed, false, `Expected path confinement rejection for: ${t}`);
    }
  });

  test("Message deduplication cache stress: 2,000 sequential message IDs", () => {
    const ctx = createConnectionContext({ socket: {} });
    for (let i = 0; i < 2000; i++) {
      const id = `msg-id-${i}`;
      assert.strictEqual(checkMessageDeduplication(ctx, id), true);
      assert.strictEqual(checkMessageDeduplication(ctx, id), false);
    }
    // Set size bounded
    assert.ok(ctx.seenMessageIds.size <= 1000);
  });

  test("Journal line fuzz: hostile text makes exactly one line that round-trips", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tj-fuzz-"));
    const file = path.join(dir, "journal", "fuzz.jsonl");
    const j = new ThreadJournal(file);
    const alphabet = ["\n", "\r", "\"", "\\", "\u2028", "\u2029", "\u0000", "\uD800", "😀", "a", "Z", " "];
    let prevSize = 0;
    for (let i = 0; i < 200; i++) {
      const length = Math.floor(Math.random() * MAX_PEER_MESSAGE_LENGTH);
      let body = "";
      for (let k = 0; k < length; k++) body += alphabet[Math.floor(Math.random() * alphabet.length)];
      const entry = {
        ts: i, pair: ["a", "b"], id: `f-${i}`, from: "a", fromPrincipal: null, to: "b",
        text: body, outcome: "delivered", count: i, sinceOwner: i,
      };
      assert.strictEqual(j.append(entry), true);
      // Count bytes, not characters: the bodies are multi-byte, and only the appended 0x0A
      // terminator may ever divide lines.
      const raw = fs.readFileSync(file);
      const added = raw.subarray(prevSize);
      prevSize = raw.length;
      let newlines = 0;
      for (const b of added) if (b === 0x0A) newlines += 1;
      assert.strictEqual(newlines, 1, `append ${i} must add exactly one 0x0A byte`);
      const text = raw.toString("utf8");
      // The file ends with the terminator of the last entry; drop it, then the last line is
      // everything after the previous 0x0A.
      const withoutEol = text.replace(/\n$/, "");
      const last = JSON.parse(withoutEol.slice(withoutEol.lastIndexOf("\n") + 1));
      // The lone-surrogate escape makes the round trip exact.
      assert.strictEqual(last.text, JSON.parse(JSON.stringify(body)));
    }
    j.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
