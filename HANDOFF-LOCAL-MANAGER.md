# Handoff to the local AgentLinx manager

Written 2026-12-12 by the AgentLinx dev session. Read `CLAUDE.md`, `AGENTS.md` (32 invariants) and
`SECURITY.md` (outranks both) before changing code. `HANDOFF.md` has the older history.

## Where things stand

- Branch `fix/peer-status-and-receipts`, not merged to `main`, **nothing published to npm, nothing public.** Going public needs the owner's explicit "go"; the owner publishes to npm himself (passkey pending).
- **Two candidate tarballs, read this first.**
  - **3.5.3** (rc-9, commit 7eb8fcf) is what the fleet was told to install. It still contains the **`filesViaMessage` option that Security rejected** (it skips the origin check and lets `message`-only seats send files). Install it only with that option left off, which is the default.
  - **3.5.4** (rc-10, the commit that adds this file's parent change) is 3.5.3 with that option removed and the file relay redesigned (below). It passed CI, smoke, VM lab 39/39 and omp real-apps 22/22. It was built after the freeze order and has not been reported to the CIO's fleet; the owner decides whether to use it.

## Architecture in one page

- **Star topology.** One hub routes mTLS 1.3 frames between paired devices. `PROTOCOL_VERSION` 5. Unknown wire fields are tolerated, so additive fields are compatible with 3.5.0 peers.
- **Identity.** `principalId` = device. `agentInstanceId` = one process. Names are hub-assigned (`<device>` or `<device>.<label>`; a clash becomes `name@fp`). `agentlinx devices rename` changes the stored name and carries counters and held messages.
- **Core:** `src/link-node.ts` (hub and client roles, gates, routing, threads, offline queue, file send), `src/authorization.ts` (action -> required grant), `src/protocol-schema.ts` (wire types and validation), `src/transfer-receiver.ts` (file quarantine, hash, read-back), `src/audit.ts` (audit log types).
- **Grants.** Each device holds per-peer permissions (`message`, `fileInbox`, `exec...`). The hub also holds the sender's grants for relayed frames. The hub attests `originPrincipalId` on every relayed frame.
- **Threads.** Counters per seat pair since the owner last spoke: hold every N (`holdEvery`), warn at `threadWarnAt` (45), stop at 50. Held messages show their id to both ends; `link_peer_status` returns `threads`.
- **Receipts.** delivered (to clients whose hello has `receipts:true`), read, held, rejected; `classifyRefusal` in `src/presence.ts`.
- **Presence.** Metadata-only record per seat (`PresenceStore`, `PresencePublisher`); Claude Code hook bridge is `presence-hook.json`.
- **Restart reclaim.** `instances.json` in the state dir; the hub evicts a stale connection when the client names its dead previous instance.
- **Offline queue** (option `offlineQueueMax`, default 0), **supersedes** (`[supersedes <id>]` prefix, MCP inbox drop), **link_ask / link_reply** (`src/ask.ts`: `ASK <id>: q [choices: a | b]` and `REPLY <id>: choice`; no wire change).
- **Options registry** `src/options.ts`: flag > env > `options` in `link.json` > default; `agentlinx config show --effective`; documented in `docs/options.md` (a test requires every option and env name to appear there).
- **Surfaces.** CLI `bin/omp-link.mjs` (+ `src/command-registry.mjs`), MCP server `src/mcp-server.ts` (ten tools), pi extension `index.ts`, multi-room server `src/multi/` (pass-through tool defs in `src/multi/pass-through-tools.ts`), web UI `web/` -> `ui-dist/`, homepage -> `site/`.
- **Constraints that bite:** CLI sources run under Node type stripping (no enums, no parameter properties). Nothing may write to stdout in an MCP process except JSON-RPC. Many tests use exact `deepStrictEqual` shapes, so adding a result key breaks them. Tool changes must update `tests/regression/mcp.test.mjs` (EXPECTED_TOOLS), the skills (every pi-registered tool named in `skills/*/SKILL.md`, mirrors in sync), `docs/tools.md`, `docs/mcp.md`.

## Build, test, certify

- Before every commit: `npm run ci` (typecheck, unit, integration, fuzz, regression; about 4 minutes). Also `npm run smoke` if you touched the CLI, MCP servers or `src/multi/`.
- No build step, linter or new test framework for the CLI/runtime. Real TLS nodes in tests, never mocks. Tests that spawn processes need `--import ./tests/helpers/isolate-env.mjs`.
- Web UI: `npm run build:web`, commit `ui-dist/` in the same commit; homepage `npm run build:site` (`site/`).
- Docs ship with code: reference page, CHANGELOG entry, upgrade note.
- **Certification of one tarball (identify it by sha256):**
  1. `npm pack --pack-destination <dir>/tarball`; record `sha256sum` and `git rev-parse HEAD` next to it.
  2. Under Node 22 (`~/.cache/agentlinx-verify/tools/node22/node-v22.23.5-linux-x64/bin` on PATH): `node scripts/vm-lab.mjs --tarball <tgz> --out <dir>/vm-lab` (about 10 minutes, expects `PASS: 39 checks, 0 failed`).
  3. `node scripts/verify-real-apps.mjs --apps omp --lifecycle <tgz> --out <dir>/real-apps` (expects PASS 22, 0 anomalies; "partial" is normal because claude, codex and antigravity are not run; the omp default model is Venice).
  4. A negative control for every check; SKIP counts as a failure; never trust your own "it works", only the apparatus' evidence.
- Never touch fleet hosts. No fleet names, IPs or hosts in the product.

## Open work

1. **3.6.0 file relay (partly done in 3.5.4; verify and finish).** Security's three rules: (a) the receiver's owner grants `files` explicitly per sender; (b) the hub checks the origin the way it does for the existing file path; (c) delivery is confirmed by the receiver reading the bytes back from its own disk and returning that sha. 3.5.4 implements: option `fileSenders` / `AGENTLINX_FILE_SENDERS` (principal ids, never implied by `message`), the hub requires the sender's `fileInbox`, the receiver re-hashes from disk and the ack carries `sha256`/`sizeBytes`, and the sender returns `readBack: true` only on a match (an older receiver returns no hash and is reported as NOT verified). Threat model is in `docs/options.md`. **Have Security re-review it before anything installs it.** Gaps: `fileSenders` is a flat allow-list rather than a per-sender `files` grant in the paired-device record, and a refused offer gives the sender no answer until the 60 s ack timeout.
2. **Doctor** (`agentlinx doctor`, extend, no new command): clock skew, grants (what each paired device may do), hub reachability of other seats. Options with sources and fix hints already exist.
3. **Auto-recycle** of a pair after an owner message: flag, default off. Only if the fleet asks.
4. **Demo mode** that shows message content only if the room opts in.
5. The rest of the 3.6.0 list from manager-a and the CIO: declarative room config/apply, Prometheus metrics, hash-chained audit with `audit verify`. Then a feature freeze for the owner's portfolio debrief.
6. CLI flags exist only for `holdEvery` and `wakeBudget`; other options are env or config only (`setFlagOptions` exists but no command wires it).

## Known limits

- No real pi in the build environment: the "receiver is never woken" token-count proof is pending on the fleet's own pi host. omp rejects the pi extension (`@earendil-works/pi-tui` import), so omp uses the MCP server.
- Claude Code hook coverage is only through the real hook script; one Claude Code session per state dir.
- The hub rate-limits `/status` to 30 per minute per source; internal polling goes through the owner RPCs.
- `devices rename` needs the hub (no offline fallback). `tsc --erasableSyntaxOnly` flags `src/wake.ts` lines 78-79 (pre-existing, left alone).
- `link_ask` on a pi receiver arrives as an injected message; the agent must call `link_reply`.

## Fleet notes (kept out of the product)

Hub CT 100, room `team-room`, `--hold-every 40`, 192.168.1.40:47900. manager-a is the acting CTO and installer; the Dev Mac joins as `manager-b`. Rename cutover: `agentlinx devices rename cto manager-b`, then `agentlinx devices rename manager-a cto`; reverse order to roll back.

## Tarballs and reports

All under `~/.cache/agentlinx-verify/` (each dir holds `tarball/*.tgz`, `SHA256`, `COMMIT`, `vm-lab/report.md`, `real-apps/report.md`):

| Dir | Version | Notes |
|---|---|---|
| `rc-6` | 3.5.0 | certified publish target, with `publish.sh` (owner runs it once the npm passkey exists) |
| `rc-8` | 3.5.2 | accepted |
| `rc-9` | 3.5.3 | sha256 `24876f7f5dcb71f4db1ca6561fee6d4659763e2e5b6f4eaa34cdb31a16aacc42`, commit 7eb8fcf; contains `filesViaMessage` |
| `rc-10` | 3.5.4 | sha256 `4a73dbba8b709fe3f6fe3c5e2d11a136a46f386746b661e5fd595a8ad6dc2b92`; file relay redesigned |

`~/.cache/agentlinx-verify/index.jsonl` lists runs; `rc-7` holds an abandoned 3.5.1 attempt.
