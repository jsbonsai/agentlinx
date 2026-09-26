import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Review round 1 (docs-claims/receipt-filter-description-stale): the in-agent receipt
// (`/link shared`, RECEIPT_EVENT_TYPES in index.ts) gained `pairing_rate_limited` and
// `hub_claimed_known_identity_unverified`, but `omp-link shared` filtered on its own
// SHARE_TYPES list and dropped both. An operator relying on the CLI receipt never saw that
// their invite was being hammered, or that a host claimed a known identity it could not prove.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "..", "..", "bin", "omp-link.mjs");

const HUB = "ed25519-sha256:R2CLI_CLAIMED_HUB";

function runCliShared(ompDir, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "shared", "--limit", "50", ...extra], {
      env: { ...process.env, OMP_DIR: ompDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("REGRESSION r2-cli: omp-link shared shows invite rate limiting and unverified hub claims", () => {
  let root;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "r2-cli-share-"));
    // The fields src/link-node.ts writes for each event.
    const records = [
      { type: "pairing_rate_limited", timestamp: Date.now(), roomId: "room", remoteAddress: "192.0.2.7", path: "invite" },
      {
        type: "hub_claimed_known_identity_unverified", timestamp: Date.now(), roomId: "room",
        hubPrincipalId: HUB, pinnedFingerprint: "AA", sessionFingerprint: "BB", hadLocalRecord: true,
        endpoint: "wss://192.0.2.8:9900",
      },
    ];
    fs.writeFileSync(path.join(root, "audit.log"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("both events are on the rendered receipt, with who they concern", async () => {
    const res = await runCliShared(root);
    assert.strictEqual(res.code, 0, res.stderr);
    assert.match(res.stdout, /2 of 2 security event/, res.stdout);
    assert.match(res.stdout, /pairing_rate_limited\n\s+peer 192\.0\.2\.7/);
    assert.match(res.stdout, new RegExp(`hub_claimed_known_identity_unverified\\n\\s+peer ${HUB}`));
  });

  test("both events are in the --json receipt", async () => {
    const res = await runCliShared(root, ["--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    const types = JSON.parse(res.stdout).entries.map((e) => e.type);
    assert.deepStrictEqual(types, ["pairing_rate_limited", "hub_claimed_known_identity_unverified"]);
  });
});
