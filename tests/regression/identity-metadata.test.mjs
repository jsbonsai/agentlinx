import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getOrCreateDeviceIdentity } from "../../src/identity.js";
import { setCustomAuditLogPath, closeAuditLog } from "../../src/audit.js";

// LHF #7: after loading a valid identity the function unconditionally rewrote `metadata.json`
// with `createdAt: Date.now()`. The field therefore never meant "when this device identity was
// created" — it meant "when something last asked". And asking is not rare: `/link status
// --verbose` and `/link doctor` each trigger a full tmp + chmod + rename through the directory
// that holds the private key.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe("REGRESSION R71: identity metadata is written once, not on every ask (LHF 7)", () => {
  let dir, metaPath;

  before(() => {
    dir = mkTmp("lhf7-identity-");
    metaPath = path.join(dir, "identity", "metadata.json");
    setCustomAuditLogPath(path.join(dir, "audit.log"));
  });

  after(() => {
    closeAuditLog();
    setCustomAuditLogPath(null);
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs = [];
  });

  const readMeta = () => JSON.parse(fs.readFileSync(metaPath, "utf8"));

  test("the first call creates the file with a createdAt", async () => {
    const id = getOrCreateDeviceIdentity(dir);
    assert.ok(fs.existsSync(metaPath), "metadata.json must exist after the first call");
    const meta = readMeta();
    assert.strictEqual(meta.principalId, id.principalId);
    assert.strictEqual(meta.fingerprint, id.fingerprint);
    assert.strictEqual(typeof meta.createdAt, "number");
    assert.ok(meta.createdAt > 0);
  });

  test("a second call leaves the file byte-identical and keeps createdAt", async () => {
    const before = fs.readFileSync(metaPath, "utf8");
    const beforeStat = fs.statSync(metaPath);
    const createdAt = readMeta().createdAt;

    await sleep(30);
    const again = getOrCreateDeviceIdentity(dir);

    assert.strictEqual(again.principalId, readMeta().principalId, "identity must be stable");
    assert.strictEqual(
      fs.readFileSync(metaPath, "utf8"),
      before,
      "an unchanged identity must not rewrite its metadata at all",
    );
    assert.strictEqual(readMeta().createdAt, createdAt, "createdAt must survive the second ask");
    assert.strictEqual(fs.statSync(metaPath).mtimeMs, beforeStat.mtimeMs, "no write, no mtime bump");
  });

  test("many calls in a row never touch the file", async () => {
    const before = fs.statSync(metaPath);
    for (let i = 0; i < 5; i++) getOrCreateDeviceIdentity(dir);
    const after = fs.statSync(metaPath);
    assert.strictEqual(after.mtimeMs, before.mtimeMs, "five asks, zero writes");
  });

  test("a missing metadata file is recreated, preserving nothing (control)", async () => {
    const createdAt = readMeta().createdAt;
    fs.rmSync(metaPath);
    getOrCreateDeviceIdentity(dir);
    assert.ok(fs.existsSync(metaPath), "a missing file must come back");
    assert.notStrictEqual(readMeta().createdAt, createdAt, "a fresh file gets a fresh timestamp");
  });

  test("a corrupt metadata file is replaced without losing the identity", async () => {
    fs.writeFileSync(metaPath, "{not json");
    const id = getOrCreateDeviceIdentity(dir);
    assert.ok(fs.existsSync(metaPath));
    const meta = readMeta();
    assert.strictEqual(meta.principalId, id.principalId, "the identity on disk still wins");
    assert.strictEqual(typeof meta.createdAt, "number");
  });

  test("a renamed device keeps its original createdAt across the rewrite", async () => {
    const originalCreatedAt = readMeta().createdAt;
    const id = getOrCreateDeviceIdentity(dir);
    // Simulate an operator renaming the device in the metadata file.
    fs.writeFileSync(metaPath, JSON.stringify({
      deviceName: "renamed-by-operator",
      createdAt: originalCreatedAt,
      principalId: id.principalId,
      fingerprint: id.fingerprint,
    }, null, 2));

    const next = getOrCreateDeviceIdentity(dir);
    assert.strictEqual(next.deviceName, "renamed-by-operator", "the stored name is honoured");
    assert.strictEqual(
      readMeta().createdAt,
      originalCreatedAt,
      "a rewrite for a name change must not reset the creation time",
    );
  });
});
