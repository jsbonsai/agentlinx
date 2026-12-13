# Handoff to the local AgentLinx manager

State: **3.5.5**, written 2026-12-13. For a local model with no memory of earlier sessions: each
section is short and every command is exact. Read, in order: `CLAUDE.md`, `AGENTS.md` (32
invariants), `SECURITY.md` (outranks both). Fleet-specific facts (hosts, addresses, names) are NOT
in this repo; they are in `PRIVATE-NOTES.md`, which is git-ignored and travels separately.

## 1. Status in five lines

- Repo `jsbonsai/agentlinx` (private). Branch `fix/peer-status-and-receipts`, not merged to `main`.
- Nothing is on npm. Nothing is public. Going public needs the owner's explicit "go" and a GitHub token the owner supplies. The owner publishes to npm himself (npm passkey pending).
- Latest build: **3.5.5**. Certified tarballs and reports: section 7.
- **File relay stays OFF** until the security reviewer re-reviews it (section 6). With `fileSenders` empty (the default) no file can arrive through the hub.
- Do not touch fleet hosts. Do not put real hostnames, IPs or fleet names in the repo.

## 2. Architecture in one page

- **Star topology.** One hub routes mTLS 1.3 frames between paired devices. `PROTOCOL_VERSION` 5. Unknown wire fields are tolerated, so new optional hello fields (`receipts`, `previousAgentInstanceId`, `clientVersion`) work with 3.5.0 peers.
- **Identity.** `principalId` = device. `agentInstanceId` = one process. Names are hub-assigned: `<device>` or `<device>.<label>`; a clash becomes `name@<6 hex of fingerprint>`. `agentlinx devices rename <device> <new>` changes the stored name and carries counters and held messages.
- **Grants.** Each device holds per-peer permissions: `message`, `observe`, `inspectMetadata`, `readContent`, `readDiff`, `fileInbox`, `execRequest`, `compact`. A device joined by invite starts with `message` only (option `inviteDefaultGrants`). `agentlinx devices allow <device> <cap>` raises it. The hub attests `originPrincipalId` on every relayed frame.
- **Key source files:** `src/link-node.ts` (hub and client roles, gates, routing, threads, offline queue, file send), `src/authorization.ts` (action to required grant; denial text names the fix), `src/protocol-schema.ts` (wire types and validation), `src/identity.ts` (device store, invites), `src/transfer-receiver.ts` (file quarantine, hash, read-back), `src/presence.ts` (presence and receipts), `src/ask.ts` (link_ask/link_reply), `src/reconnect.ts` (background rejoin), `src/options.ts` (options registry), `src/multi/` (multi-room MCP server), `src/mcp-server.ts` (one-room MCP child), `index.ts` (pi extension), `bin/omp-link.mjs` (the CLI), `src/command-registry.mjs` (commands and flags).
- **Threads (owner gate).** Counters per seat pair since the owner last spoke: hold every N (`holdEvery`), warn at `threadWarnAt` (45), stop at 50. A held message shows its id to both ends; `link_peer_status` returns `threads`.
- **Receipts and presence.** delivered / read / held / rejected per message; presence is a metadata-only record per seat. `status --all` shows each client's version and why a seat has no presence.
- **Options.** One registry, `src/options.ts`: flag > env > `options` in `link.json` > default. `agentlinx config show --effective` prints value and source. Documented in `docs/options.md` (a test requires every option and env name to appear there).
- **Offline queue** (`offlineQueueMax`, default 0), **supersedes** (`[supersedes <id>]` prefix), **link_ask / link_reply** (`ASK <id>: q [choices: a | b]` and `REPLY <id>: choice`; no wire change; a late reply binds to its id for `askLateAnswerSec`).
- **Rooms.** A rooms file (`~/.config/agentlinx/rooms.json`) lists state dirs. With none, `agentlinx-mcp --rooms` and `connect --apply` use the rooms the device is paired in (`pairedRoomsFallback`).
- **Reconnect.** An MCP seat whose hub went away rejoins in the background (`autoReconnect`, `reconnectMaxSec`); a changed hub identity is never retried.
- **Surfaces.** CLI, MCP server (ten tools), pi extension, multi-room server, web UI (`web/` builds to `ui-dist/`), homepage (`site/`).
- **Constraints that bite:**
  - CLI/runtime sources run under Node type stripping: no enums, no parameter properties (`constructor(private x)`), no namespaces. `npm run typecheck` does NOT catch all of these; `npm run smoke` and the VM lab do.
  - Nothing may write to stdout in an MCP process except JSON-RPC frames.
  - Many tests use exact `deepStrictEqual` shapes: adding a key to a result breaks them.
  - A new MCP tool must update: `tests/regression/mcp.test.mjs` (EXPECTED_TOOLS), `src/multi/pass-through-tools.ts`, `src/multi/server.ts` (PASS_THROUGH), the skills in `skills/*/SKILL.md`, `docs/tools.md`, `docs/mcp.md`.
  - A new option must update `docs/options.md` and `CHANGELOG.md`.
  - `pkill -f` from a shell can kill your own shell; kill by pid.

## 3. Build, test, certify

All commands run from the repo root.

```
npm ci                      # install (Node 22.18+; use 22 for certification)
npm run ci                  # typecheck + unit + integration + fuzz + regression. About 5 to 8 minutes.
npm run smoke               # run it too when you touch the CLI, the MCP servers or src/multi/
node --import tsx --import ./tests/helpers/isolate-env.mjs --test tests/regression/<file>.test.mjs   # one test file
npm run build:web           # only if web/ changed; commit ui-dist/ in the same commit
npm run build:site          # only if the homepage changed; commit site/ too
```

Rules: no new test framework, no linter, no build step for the CLI or runtime. Real TLS nodes in tests, never mocks. Every check needs a negative control. A skipped check counts as a failure.

**Certify one tarball** (identify it by its sha256):

```
R=~/.cache/agentlinx-verify/rc-N && mkdir -p $R/tarball
npm pack --pack-destination $R/tarball
(cd $R/tarball && sha256sum agentlinx-*.tgz | tee SHA256); git rev-parse HEAD > $R/COMMIT
export PATH=~/.cache/agentlinx-verify/tools/node22/node-v22.23.5-linux-x64/bin:$PATH   # Node 22
node scripts/vm-lab.mjs --tarball $R/tarball/agentlinx-X.Y.Z.tgz --out $R/vm-lab          # about 10 min; expect "PASS: 39 checks, 0 failed"
node scripts/verify-real-apps.mjs --apps omp --lifecycle $R/tarball/agentlinx-X.Y.Z.tgz --out $R/real-apps   # expect PASS 22, FAIL 0, anomalies 0 ("partial" is normal: claude, codex, antigravity are not run)
```

The omp default model is Venice. Run the two scripts in the background and wait with a bounded loop; do not chain long sleeps.

## 4. Release steps (the owner runs the public ones)

1. `npm run ci` and `npm run smoke` pass. Version bumped in `package.json` and `package-lock.json` (lines 3 and 9). `CHANGELOG.md` heading says the version. `docs/options.md` upgrade note added.
2. Commit, push the branch. Pack, record the sha256, certify (section 3).
3. Send ONE release report: commit, tgz sha256, test totals, evidence, install command, rollback, known limits.
4. The owner publishes: `~/.cache/agentlinx-verify/rc-6/publish.sh` is the model (rc-6 = 3.5.0). Needs the owner's npm passkey. Never publish for him.
5. Rollback = reinstall the previous tarball; new tools and wire fields are additive.

## 5. Open backlog

From the last sprint (3.5.5) nothing is open except the caveats in section 8. Next:

1. **3.6.0 file relay, finish and re-review (section 6).**
2. **Doctor extension** (`agentlinx doctor`, extend, no new command): clock skew, grants (what each paired device may do), hub reachability of other seats. Options and name collisions are already in doctor.
3. **Auto-recycle** of a pair after an owner message: flag, default off. Only if the fleet asks.
4. **Demo mode** that shows message content only if the room opts in.
5. Declarative room config/apply, Prometheus metrics, hash-chained audit with `audit verify`. Then a feature freeze for the owner's portfolio debrief.
6. CLI flags exist only for `holdEvery` and `wakeBudget`; other options are env or config.
7. Gap 4 root cause not reproduced: a connected agent can be invisible in peers after a name collision (`infra` vs `infra-mgr` in the fleet). 3.5.5 only surfaces collisions (`status --all`, `doctor`); if it recurs, capture the hub's `status --all --json` and `devices` output first.

## 6. File relay: current design and what the reviewer must check

Built in 3.5.4 after the security reviewer rejected `filesViaMessage` (it skipped the origin check and let `message`-only seats send files; that option no longer exists). Now:

- The sender needs `fileInbox` on the hub (never implied by `message`).
- The receiving owner names the sender: option `fileSenders` / `AGENTLINX_FILE_SENDERS` (comma-separated principal ids). Empty = no relayed sender is accepted.
- The receiver quarantines, checks size and sha256, moves the file, then **re-reads it from its own disk** and returns that hash in the ack. The sender returns `readBack: true` only if it matches; an old receiver returns no hash and the result says NOT verified.
- Threat model: `docs/options.md`. Test: `tests/regression/file-relay-between-seats.test.mjs`.

Before anyone enables it: the security reviewer re-reviews it. Known gaps: `fileSenders` is a flat allow-list, not a per-sender `files` grant stored in the paired-device record (the reviewer asked for the latter); a refused offer gives the sender no answer until the 60 s ack timeout.

## 7. Where tarballs and reports live

All under `~/.cache/agentlinx-verify/`. Each `rc-N` holds `tarball/*.tgz`, `SHA256`, `COMMIT`, `vm-lab/report.md`, `real-apps/report.md`.

| Dir | Version | Notes |
|---|---|---|
| `rc-6` | 3.5.0 | `publish.sh` for the owner |
| `rc-8` | 3.5.2 | |
| `rc-9` | 3.5.3 | contains the rejected `filesViaMessage` (off by default) |
| `rc-10` | 3.5.4 | file relay redesigned |
| `rc-11` | 3.5.5 | WO-005 gaps; see `STATUS` in that dir for the sha256 |

`index.jsonl` lists runs. The release bundle (git bundle + tgz + SHA256SUMS) is made by the commands in `PUBLIC-READINESS.md` section 6.

## 8. Known limits

- No real pi in the build environment: the "receiver is never woken" token-count proof must come from a host that has pi. omp rejects the pi extension (`@earendil-works/pi-tui` import), so omp uses the MCP server.
- Claude Code hook coverage is only through the real hook script; one Claude Code session per state dir.
- Hub `/status` is rate limited to 30 per minute per source.
- `devices rename` needs the hub. `tsc --erasableSyntaxOnly` flags `src/wake.ts` lines 78-79 (pre-existing).
- `link_ask` on a pi receiver arrives as an injected message; the agent must call `link_reply`. A peer that answers a `link_ask` in free text (not `link_reply`) cannot be bound to the ask.
- Auto-reconnect is for MCP seats; the pi extension does not rejoin by itself. Clients older than 3.5.5 still need a session restart after a hub restart.
- A client older than 3.5.5 sends no `clientVersion`, so `status --all` says "no presence (pre-3.5.5 client, or presence is off)": it cannot tell those two apart.

## 9. How the fleet hub is run

Not in this repo. See `PRIVATE-NOTES.md` (untracked). Generic form of a hub: `agentlinx serve --json --port 47900 --room <name> --name <hub-name> [--hold-every N]` run under a service manager, state in `OMP_DIR` (or `AGENTLINX_DIR`); `agentlinx invite` mints a join line; `agentlinx devices` lists paired devices; `agentlinx status --all` shows the room; `agentlinx doctor` checks the machine.

## 10. Public readiness

See `PUBLIC-READINESS.md`.
