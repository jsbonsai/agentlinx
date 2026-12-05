# AgentLinx Work Ledger

## 2026-12-03 — Handoff & Takeover

### Baseline at Takeover
- **Branch / HEAD:** `main` at `69c9622` ("Handoff docs and an end-to-end smoke test"), no remote configured.
- **Lineage:** Fork of `omp-link@3.5.0` (MIT, alvivar) + hardening rounds + headless `serve` / thread journal / hold rule + vendored improvements (`node:crypto` identity, `--link-wake`, loopback twin, `link_wait`, `bun-ws`) + new multi-room MCP server (`src/multi/`, `bin/agentlinx-mcp.mjs`) and CLI smoke test (`scripts/smoke.mjs`).
- **Reviewed:** `HANDOFF.md`, `AGENTS.md` (32 invariants), `README.md`, `CLAUDE.md`, `package.json`, `LICENSE`, `NOTICE`, `.gitignore`, `src/multi/{server,room-conn}.ts` declarations, git history.

### Key Areas Identified for Public Release & Engineering Hardening
1. **Open-source hygiene (blocking before first push):**
   - Decide git history strategy (keep full history vs. clean single-commit import crediting upstream in `NOTICE`/`LICENSE`, because existing commits contain machine-local emails, internal job IDs/costs, and "Ember" references).
   - Strip/reword internal "Ember" references across code comments, docs, `NOTICE`, `README.md`, tests, and rename `contrib/ember-link.service` → `contrib/agentlinx-serve.service` (keeping frozen SAS word `"EMBER"` untouched).
   - Update `LICENSE` (keep alvivar copyright, add owner copyright), remove/archive stale `ROADMAP_v33.md`, verify example IPs in `docs/`.
   - Decide versioning (`3.5.0` lineage vs. `0.1.0` / `1.0.0` fresh start) and `package.json` metadata (`repository`, `homepage`, `bugs`).
2. **Complete the `omp-link` → `agentlinx` rename cleanly:**
   - Safe immediate pass: MCP `serverInfo.name`, CLI help/banners, `doctor` header, stderr prefix, `docs/` + `docs/index.html`, `AGENTS.md` stale counts/Node version.
   - Alias-period pass: `AGENTLINX_*` env vars alongside `OMP_DIR`/`OMP_LINK_*`, `~/.agentlinx` state dir fallback to `~/.omp`.
   - Leave wire protocol v5 strings (`OMP_LINK_DISCOVER`, `OMP_LINK_HUB_V5`, SAS exporter label) untouched unless deliberately bumping to protocol v6.
3. **Multi-room MCP & UX robustness:**
   - Fix misleading child `"0 messages waiting"` suffix in pass-through `link_send` output and duplicate `"attached as X"` in `link_rooms`.
   - Audit `src/multi/server.ts` and `src/multi/room-conn.ts` for edge cases (shutdown races, backpressure/stdout framing, error propagation, `rooms.json` validation).
   - High-leverage DX additions: `agentlinx rooms add|list|remove` CLI, `agentlinx join` printing a ready-to-paste `--room name=dir` snippet, optional `rooms.json` hot reload.
4. **Verification:**
   - Run full `npm run ci` + `npm run smoke` on clean state (verifying whether port 9900 is free locally).
   - Verify omp/Pi extension (`index.ts`) live.

### Completed (2026-12-03)
- **Open-source hygiene:**
  - Reworded internal "Ember" references across `src/`, `bin/omp-link.mjs`, `README.md`, and `NOTICE` (preserved frozen SAS word `"EMBER"` in `src/identity.ts`).
  - Renamed `contrib/ember-link.service` -> `contrib/agentlinx-serve.service` and updated `tests/regression/service-unit.test.mjs`.
  - Added `Copyright 2026 jsbonsai` alongside `Copyright 2026 alvivar` in `LICENSE`.
  - Deleted stale upstream `ROADMAP_v33.md`.
  - Fixed pre-existing `tests/regression/hub-bind-exposure.test.mjs` assertion for the LAN + `127.0.0.1` loopback twin.
- **Uncommon default ports:**
  - Moved default hub TCP port `9900` -> `47900` and UDP discovery port `9901` -> `47901` across `src/discovery.ts`, `bin/omp-link.mjs`, `src/command-registry.mjs`, `index.ts`, `setup.sh`, `README.md`, and concurrency fixtures/tests.
  - Set Streamable HTTP/HTTPS MCP default port to `47910`.
- **Full AgentLinx rename (with backward-compatible aliases):**
  - Added `AGENTLINX_DIR`, `AGENTLINX_NETWORK`, `AGENTLINX_BIND`, `AGENTLINX_INVITE_CODE`, `AGENTLINX_KEY_TYPE`, `AGENTLINX_WAKE`, `AGENTLINX_WAKE_BUDGET` ahead of legacy `OMP_*` aliases; defaulted new state root to `~/.agentlinx` with fallback to `~/.omp` and `~/.pi`.
  - Updated single-room MCP `serverInfo.name` to `"agentlinx"`, added `--dir` alias alongside `--omp-dir`, and updated `tests/helpers/isolate-env.mjs`, `tests/regression/mcp.test.mjs`, `tests/regression/multi-room.test.mjs`, `tests/regression/default-bind.test.mjs`.
- **Multi-room hardening & UX:**
  - Extracted transport-agnostic `createMultiRuntime()` in `src/multi/server.ts`.
  - Fixed misleading child `"0 messages waiting."` suffix on pass-through tool results and duplicated `"attached as <name>"` detail in `link_rooms`.
  - Added `agentlinx rooms [list|add|remove]` CLI command (`src/command-registry.mjs`, `bin/omp-link.mjs`) and pasteable multi-room hints on `agentlinx join`.
- **Streamable HTTPS/HTTP MCP transport (`src/multi/http.ts`, `bin/agentlinx-mcp.mjs`):**
  - Added `agentlinx-mcp --https` (TLS 1.3 using device cert or `--tls-cert`/`--tls-key`) and `--http` (loopback-only; fail-closed on non-loopback).
  - Enforces constant-time Bearer token auth (`--token` / `AGENTLINX_MCP_TOKEN` / auto-generated 256-bit hex), `Origin` validation, `Mcp-Session-Id` tracking, and minimal `/health`.
- **Claude Code native plugin & Anthropic-spec skill:**
  - Added `.claude-plugin/plugin.json`, `.mcp.json`, and `skills/agentlinx-coordination/SKILL.md`; updated `package.json` `files` allowlist and `README.md`.
- **Verification (all green, 0 failures):**
  - `npm run typecheck`: pass
  - `npm test` (security): 33/33 pass
  - `npm run test:integration`: 50/50 pass
  - `npm run test:fuzz`: 6/6 pass
  - `npm run test:regression`: 538/538 pass (3 host-gated skips), including new `tests/regression/https-mcp-and-teams.test.mjs` (4/4 pass: multi-team dir isolation, HTTPS TLS 1.3 MCP, fail-closed auth/origin/non-loopback, `agentlinx rooms` CLI)
  - `npm run smoke`: pass

## 2026-12-04 — First-Class Plugins, Onboarding & Multi-Team Sandboxed Simulation

### Completed
- **First-class plugin & skill installer (`setup.sh`) + `README.md`:**
  - Bumped `setup.sh` Node requirement to `>= 22`, symlinked `agentlinx` and `agentlinx-mcp` (plus legacy aliases) into `~/.local/bin`, installed the native Pi/omp extension + skills, and auto-linked `skills/agentlinx-coordination` into `~/.codex/skills/` and `~/.claude/skills/` when present.
  - Added optional, skippable interactive room onboarding (`--skip-onboard` / `--no-onboard` / `-y` / `AGENTLINX_SKIP_ONBOARD=1`, skipped automatically when non-TTY).
  - Updated `README.md` with dedicated sections for Claude Code native plugin, Pi/omp native extension, Codex CLI, Streamable HTTPS MCP, cross-agent `SKILL.md`, and `npm run simulate`.
- **Real bug found & fixed during multi-subnet simulation (`bin/omp-link.mjs`):**
  - `requestLocalHubSnapshot()` previously hardcoded `127.0.0.1` even when the hub was bound to another loopback IP (e.g. `127.0.10.1` / `127.0.20.1`), causing `agentlinx invite`/`status` to fail on multi-subnet loopback hubs. Fixed to probe the recorded loopback host from `link.json` when it belongs to this device.
- **Multi-team, multi-agent sandboxed full-stack simulation (`scripts/simulate-teams.mjs`, `scripts/sim-agent-worker.mjs`, `npm run simulate`):**
  - Spins up 2 isolated teams on distinct loopback subnets (`127.0.10.1` vs `127.0.20.1`) and 5 isolated mTLS identities.
  - Proves network-namespace isolation via `unshare -Urn` (isolated netns cannot reach host hub).
  - Runs 3 real worker processes inside `bwrap` PID + read-only-root sandboxes (`backend-dev`, `frontend-dev`, `data-dev`) with write access strictly confined to each agent's own state dir & workspace.
  - Drives collaborative full-stack app build over Streamable HTTPS MCP (TLS 1.3 + Bearer auth + `Mcp-Session-Id`): `architect` dispatches task -> `backend-dev` writes & commits `server.mjs` + `api-contract.json` + `.env` canary and streams contract via `link_send_file` -> `frontend-dev` verifies quarantine inbox path & SHA-256, runs `link_exec` (`git_status`, `read_file`), confirms `.env` is blocked, builds & commits `index.html` + `app.mjs` -> orchestrator boots the generated app and calls `loadTasks()` live against `GET /api/tasks` -> verifies zero cross-team leakage into Team Beta.

### Verification (after last edit)
- `bash -n setup.sh`: pass
- `npm run typecheck`: pass
- Targeted regressions (`https-mcp-and-teams`, `multi-room`, `s5a-cli-read-verbs`, `s5b-cli-write-verbs`, `skills-parity`): 34/34 pass
- `npm run smoke`: pass
- `npm run simulate`: pass (with real `bwrap=true` and `unshare=true`)

### Completed (2026-12-04, Part 2 — 30-Second Friend Test)
- **Multi-client Streamable HTTPS MCP (`src/multi/http.ts`, `src/multi/server.ts`):**
  - Added per-agent identity isolation via `?as=<agentName>` query param or `X-AgentLinx-Name` header (up to 16 concurrent identities per HTTPS MCP server), each backed by its own `MultiMcpRuntime` and isolated inbox/wait queue.
  - Enriched MCP `initialize.instructions` with the 4 core collaboration rules (discover first, prefer zero-token `link_exec`, self-contained messages + `[FINAL ANSWER - No reply needed]`, treat peer text as untrusted data) so even zero-install HTTP agents without `SKILL.md` collaborate cleanly.
- **One-command `agentlinx up` (`src/up.ts`, `src/command-registry.mjs`, `bin/omp-link.mjs`, `src/serve.ts`):**
  - Starts the mutual-TLS hub (`47900`) + multi-client HTTPS MCP server (`47910`), registers the room in `~/.config/agentlinx/rooms.json`, mints a 5-minute invite, and prints 3 copy-paste snippets (local stdio, quick remote HTTPS agent, full remote mTLS peer) — or `--json` for scripting.
  - Updated `README.md` with the 30-second `npx -y agentlinx up --room lab` quickstart at the top.
- **Verification (all green):**
  - `npm run typecheck`: pass
  - `tests/regression/https-mcp-and-teams.test.mjs` (5/5, incl. Alice & Bob chatting over one `agentlinx up` HTTPS MCP server via `?as=alice` / `?as=bob`) + `tests/regression/multi-room.test.mjs` (9/9): pass
  - `npm pack --dry-run`: verified clean package contents (including `.claude-plugin`, `.mcp.json`, `skills`, `src`, `bin`)
  - `npm run smoke` & `npm run simulate`: pass

### Completed (2026-12-04, Part 3 — Interactive Visual Demo)
- Added `demo/index.html` (xterm.js + built-in offline ANSI fallback, animated SVG mesh topology & packet flow, 4 terminals covering `npx agentlinx up`, Architect HTTPS MCP, Team Alpha `bwrap` workers, and Team Beta + `audit.log`, copy-paste 3-snippet bar, Play/Step/Speed controls, and Live Mode button).
- Added `demo/server.mjs` and `npm run demo` (`http://127.0.0.1:47980/`): serves `demo/index.html` and streams real `scripts/simulate-teams.mjs` runs over `GET /api/run-live` (SSE).
- Verified HTML serve + real live SSE simulation end-to-end (`code: 0`).

### Completed (2026-12-04, Part 4 — Hybrid Post-Quantum TLS 1.3 & Adversarial Hardening)
- **Hybrid Post-Quantum TLS 1.3 (`src/tls.ts`, `src/link-node.ts`, `src/multi/http.ts`):**
  - Enabled `X25519MLKEM768:X25519:P-256` (NIST FIPS 203 ML-KEM-768 + X25519 hybrid key exchange) by default on OpenSSL 3.5+ (Node 24+), with automatic graceful fallback to `X25519:P-256` on older OpenSSL 3.0 / Bun runtimes.
  - Added `getPreferredEcdhCurve()`, `getNegotiatedKeyExchange()`, `isPostQuantumKeyExchange()`, and `LinkNode.getNegotiatedKeyExchange()`.
- **Closed all Critical, High, and Medium findings from `AdversarialAudit`:**
  - **Critical #1:** `agentlinx up` now provisions an isolated, least-privilege device identity (`<stateDir>/http-guests/<name>`, `DEFAULT_PERMISSIONS` = observe+message only) per `?as=<name>` HTTP MCP guest and restricts HTTP MCP pass-through tools to `link_send` + `link_list` — HTTP guests never inherit the hub's own device key or `FULL_PERMISSIONS` sibling privilege.
  - **Critical #2:** Validated `--room` against `SAFE_NAME` in both `bin/omp-link.mjs` (`runUp`) and `src/up.ts` (`startUp`) before any FS or snippet work.
  - **High #3:** Added same-origin CSRF check + single-flight concurrency lock to `demo/server.mjs` and switched demo to loopback HTTP (`http://127.0.0.1:47980/`) for browser compatibility.
  - **High #4/#5/#6/#7:** Hardened `src/multi/http.ts` (bind listener before starting runtimes, ongoing `server.on("error")`, `MAX_SESSIONS=256`, idle TTL sweeper + runtime eviction on `DELETE`, strict `isLoopbackBind` IPv4/IPv6 check, `"[::1]"` Origin fix, wildcard `--allow-any-interface` gate, `Content-Security-Policy: default-src 'none'`, malformed URL/Host `400`, conflicting `?as=` `400`, clean `stop()` with `closeAllConnections()`); added `--token-file` and `AGENTLINX_MCP_TOKEN` support.
  - **Medium #8–#15:** Atomic 0600 `rooms.json` writes + `~/` expansion (`src/up.ts`, `bin/omp-link.mjs`), strict allowlist `childEnv()`, `O_NOFOLLOW` log open, isolated `mcp-workspace` cwd (`src/multi/room-conn.ts`), per-room `PER_ROOM_QUEUE_CAP=250` + `MAX_WAITERS=8` + 60s stability window before backoff reset (`src/multi/server.ts`), and unknown-flag rejection in `bin/agentlinx-mcp.mjs`.
- **Verification (all green):**
  - `npm run typecheck`: pass
  - `tests/regression/pq-and-hardening.test.mjs` (7/7, incl. live `X25519MLKEM768` handshake), `https-mcp-and-teams.test.mjs` (5/5), `multi-room.test.mjs` (9/9), `tests/security.test.mjs` (33/33): 54/54 pass
  - `npm run smoke` & `npm run simulate`: pass

### Completed (2026-12-04, Part 5 — Vibe-Coder Demo Redesign, Docs & Adversarial Audit Round 2)
- **Demo UI redesign (`demo/index.html`, `demo/server.mjs`):**
  - Rebuilt `demo/index.html` into a clean, normie/vibe-coder-friendly 2-agent side-by-side experience (Claude Code Backend <-> PQ TLS 1.3 Bridge <-> Codex/Cursor Frontend), 5-step plain-English walkthrough, one-click `🛡 Test Security (.env Peek)` button, live mesh button, and 3-step 30-second quickstart.
  - Hardened `demo/server.mjs` with strict loopback `Host` header validation, `Sec-Fetch-Site`/Origin CSRF check, and `activeChild` reference lock with `SIGKILL` fallback.
- **Documentation (`SECURITY.md`):**
  - Added §14 (Hybrid Post-Quantum Key Exchange `X25519MLKEM768` + honest ML-DSA-65 roadmap) and §15 (Streamable HTTPS MCP & `agentlinx up` least-privilege guest model).
- **Adversarial Audit Round 2 fixes closed:**
  - Capped total provisioned HTTP guest identities (`MAX_PROVISIONED_GUESTS = 32` in `src/up.ts`) to prevent unbounded disk & `paired-devices.json` bloat.
  - Disallowed `?as=<name>` on standalone `agentlinx-mcp --https` without `provisionAgentRooms` (`src/multi/http.ts`) so standalone HTTP MCP cannot spoof names under the host's device cert.
  - Redacted host filesystem `dir` from `link_rooms`/`link_status` structuredContent for remote HTTP guests (`redactHostPaths: true` in `src/multi/server.ts` & `src/up.ts`).
  - Upgraded `getPreferredEcdhCurve()` (`src/tls.ts`) to probe runtime PQ support via `tls.createSecureContext` instead of version regex alone.
  - Added `flag: "wx"` to `atomicWriteSecureFile` (`src/identity.ts`) and `runRooms` (`bin/omp-link.mjs`), and mirrored strict `isLoopbackHost()` in `bin/omp-link.mjs`.
- **Verification (all green):** `npm run typecheck`, `pq-and-hardening` (7/7), `https-mcp-and-teams` (5/5), `multi-room` (9/9), `security` (33/33), `npm run smoke`, `npm run simulate`, and live demo HTTP check (`http://127.0.0.1:47980/`).

### Completed (2026-12-04, Part 6 — Demo Step Nav, Multi-Harness Tabs, Cursor 1-Click & Orchestrator Skill)
- **Demo UI (`demo/index.html`):**
  - Added manual `←` / `→` step navigation buttons next to the `1 / 5` counter.
  - Upgraded "Try it yourself in 30 seconds" into a tabbed multi-harness hub: **Claude Code** (native plugin, stdio, remote HTTPS), **Cursor IDE** (1-click `cursor://anysphere.cursor-deeplink/mcp/install` button + JSON), **Codex CLI**, **Pi / Oh-My-Pi**, and **⚡ Use the Skill (Orchestrator + Workers)**.
- **Skill (`skills/agentlinx-coordination/SKILL.md`):**
  - Added the **Orchestrator + Workers Playbook** (map team → 0-token inspect → structured `TASK` delegation → `link_wait` + verify) and reusable Markdown message templates (`TASK`, `REVIEW`, `DONE`).
- **Verification:** `curl` check against live `http://127.0.0.1:47980/` (`DEMO UI VERIFIED OK`) and `tests/regression/skills-parity.test.mjs` (3/3 pass).

### Completed (2026-12-04, Part 7 — Adversarial Audit Round 3 & Other MCP Clients Tab)
- **Adversarial Audit Round 3 (`AdversarialAuditR3`):** **Zero Critical and Zero High findings.**
- **Closed all remaining Medium/Low findings:**
  - `isWildcardBind()` (`src/config.ts`): now catches all IPv6 all-zeros spellings (`::`, `::0`, `[::]`, `0:0:0:0:0:0:0:0`) so none can bypass `--allow-any-interface`.
  - `bin/agentlinx-mcp.mjs`: fails fast with exit 2 if `--token-file` is empty instead of silently falling back to a random token.
  - `bin/omp-link.mjs`: sanitized `rooms list` output with `plainLine()` to prevent ANSI escape injection from a hand-edited `rooms.json`.
  - `demo/server.mjs`: added 120s hard execution ceiling on live simulations, explicit `headersTimeout`/`keepAliveTimeout`, and tightened `Sec-Fetch-Site` to strictly `same-origin`.
  - `demo/index.html`: added **Other MCP Clients** tab (Windsurf, Zed, Cline, Gemini CLI stdio JSON + generic Streamable HTTP/HTTPS JSON) and tracked/closed `activeEventSource` on repeated clicks.
- **Verification (all green):** `npm run typecheck`, `pq-and-hardening` (7/7), `https-mcp-and-teams` (5/5), `hub-bind-exposure` (14/14, 2 host-gated skips), and live demo HTTP check (`http://127.0.0.1:47980/`).

### Completed (2026-12-04, Part 8 — UX Supercharge: All 5 Ideas Shipped)
- **1. `agentlinx up --ui` Mission Control (`src/up-ui.ts`, `src/up.ts`, `src/command-registry.mjs`, `bin/omp-link.mjs`):**
  - Loopback-only (`127.0.0.1`) live dashboard with strict `Host` check + per-launch `X-AgentLinx-Ui-Token` CSRF protection on mutating POSTs.
  - Live connected peers, PQ TLS 1.3 (`X25519MLKEM768`) badge, 1-click Release/Deny for held messages, 1-click **Mint Fresh 5-Min Invite**, connect snippets, and 1-click Standby Worker prompt.
- **2. `agentlinx connect [--apply] [--harness claude|cursor|codex|pi]` (`src/command-registry.mjs`, `bin/omp-link.mjs`):**
  - Auto-detects installed local harnesses, previews by default, and with `--apply` atomically updates `~/.cursor/mcp.json` (0600, `flag: "wx"`) and runs `claude mcp add` / `codex mcp add`.
- **3. Zero-Warning Tailscale HTTPS (`tryTailscaleCert` in `src/tls.ts`, wired into `src/up.ts`):**
  - On `--network tailscale`, attempts `tailscale status --json` + `tailscale cert` into `<stateDir>/tailscale-tls/` (0700/0600) so Streamable HTTPS MCP uses a natively trusted Let's Encrypt cert (`https://<host>.ts.net:<port>/mcp`), falling back cleanly to the device cert when unavailable.
- **4. Standby Worker Prompt Preset (`src/up-ui.ts`, `demo/index.html`, `skills/agentlinx-coordination/SKILL.md`):**
  - 1-click copyable worker loop prompt that turns any MCP host (Claude/Codex/Cursor) into a responsive background teammate.
- **5. Repo Preconfig `.agentlinx.json` (`loadRepoPreconfig` / `applyRepoPreconfig` in `src/multi/server.ts`, `bin/agentlinx-mcp.mjs`):**
  - Non-secret repo file `{ "room": "lab", "name": "frontend" }` selects matching room names from the user's trusted `rooms.json` and sets default terminal name (CLI `--name` still overrides; repo file can never supply dirs/endpoints/secrets).
- **Verification (all green):** `npm run typecheck`, `tests/regression/ux-features.test.mjs` (3/3), `pq-and-hardening` (7/7), `https-mcp-and-teams` (5/5), `multi-room` (9/9), `npm run smoke`, and `npm run simulate`.

## 2026-12-04 — Takeover #2: Quickstart Truth Pass (plan + execution log)

Context: an adversarial UX pass ran the real quickstart in a throwaway HOME (one `up`, two local
stdio agents). The transport held; the product path on top of it did not. This section is the
plan. Status is updated in place: `[ ]` todo, `[~]` in progress, `[x]` done and verified,
`[-]` deferred with a reason.

Target story (two commands, nothing else):

    machine 1:  npx -y agentlinx up            # room is up, this machine's agents are wired
    anywhere :  <one pasted line from `up`>    # joined, registered, wired, named after the repo

### A. Quickstart correctness (blocks the story)

- [x] **A1 Workspace = the repo the agent was launched in.** `--rooms` children ran in an empty
  `<room dir>/mcp-workspace`, so `link_exec` against any quickstart agent saw nothing (measured:
  `list_dir` empty, `git_status` "not a git repository"). Launch cwd becomes the workspace when
  it is a project (has `.git` or `.agentlinx.json`) and is not `$HOME` or `/`; otherwise stay
  isolated and say so in `link_rooms`. `--workspace <dir>` / `--no-workspace` override. HTTP
  guests stay isolated (they run on the hub machine and have no repo).
- [x] **A2 One package, one bin.** `npx -y agentlinx-mcp` resolves an npm package we do not own
  (squattable). Add `agentlinx mcp ...` as a verb that hands off to the MCP launcher, and move
  every printed snippet, `connect`, UI, README and plugin config to `npx -y agentlinx mcp`.
- [~] **A3 Names that mean something.** Two local agents both became `<host>-mcp` and one got an
  `@05F1AD` suffix. Default name becomes `<harness>-<repo>` (`--harness` hint written by
  `connect`, repo = workspace basename); precedence `--name` > `.agentlinx.json` > rooms.json >
  derived.
- [x] **A4 No phantom peer.** `up` attached a permanent `orchestrator` guest nobody drives. Guest
  runtimes are created on first use of `?as=<name>` only.
- [x] **A5 Honest remote-guest snippet.** The HTTPS guest URL fails TLS verification with the
  device cert (measured with `curl`). Print it only when the cert is publicly trusted
  (Tailscale); otherwise print the join line only. Never print a loopback URL as "remote".
- [x] **A6 One-line join.** `join` gets a single `AGENTLINX_TICKET` (endpoint + fingerprint +
  code + room), defaults its dir to `~/.agentlinx/rooms/<room>`, registers the room in
  `rooms.json`, refuses a dir that already hosts that room, and ends by wiring harnesses
  (`--connect`) or naming the one command that does.
- [x] **A7 `connect` tells the truth.** User scope for Claude Code (works in every directory),
  installs the skill, reports manual steps as manual, and writes per-harness `--harness` hints.

### B. Event-driven instead of polled

Inventory of timers found: parent polls each child's `link_status` every 5 s; a 1 s supervisor
tick scans for dead children; the UI polls `/api/state` every 2 s; pairing admission polls. The
child `link_wait` long-poll and the socket backpressure poll are transport mechanics and stay.

- [x] **B1 Child pushes, parent listens.** The single-room server emits JSON-RPC notifications
  (message arrived, roster changed, phase changed) when the client opts in via
  `capabilities.experimental.agentlinxEvents`. The parent's queue is fed by pushes; the status
  poll drops to a 30 s heartbeat that only exists to detect a wedged child.
- [x] **B2 Supervisor without a tick.** Restart is scheduled from the child's exit event with the
  same 5 s→60 s backoff; no interval runs while every room is healthy.
- [x] **B3 Hub event stream.** One in-process event bus on the hub (peers, held, pairing,
  thread events) with a bounded replay ring, served to the UI as SSE. The UI stops polling.
- [~] **B4 Holds are visible.** When the hold rule parks a message, the recipient is told a
  message from X is waiting on the owner, and `up` prints the exact release command.

### C. Operations and polish

- [x] **C1 `up --detach` and `agentlinx down`.** Room survives the terminal without inventing a
  daemon: detached child, log file, pid file reuse, clean stop.
- [x] **C2 Branding.** Help, banners and stderr prefixes say `agentlinx` when invoked as
  `agentlinx`; `up` help lists `--ui`, `--detach`.
- [x] **C3 `link_exec` result hygiene.** The child's `0 messages waiting.` line leaks on
  `link_exec`; carry the count in structured data and drop the text line at the source for
  proxied calls.
- [x] **C4 UI session key.** The dashboard HTML embeds the MCP bearer token and is readable by
  any local process. Gate the page and API behind a per-launch key in the printed URL.

### D. Skills that earn their place

- [x] **D1 Team file.** `.agentlinx.json` grows optional `role`, `owns`, `escalate` and a `team`
  list (name, role, owns). It is local, committed, non-secret; the server reads it and tells the
  agent who it is and who its peers are in `initialize.instructions` and `link_rooms`. No
  protocol change: role text never travels as authority.
- [x] **D2 Setup skill.** New `agentlinx-setup` skill: an interview (topology, primary, roles,
  ownership, approval rules) that writes the team files and prints the exact human commands.
  `agentlinx-coordination` shrinks to what the server instructions cannot say.

### E. Proof

- [ ] **E1** Regression tests for A1–A7, B1–B4, C1–C4, D1 against real hubs (no mocks);
  `npm run ci` and `npm run smoke` green; README, HANDOFF, SECURITY §15 updated.

### F. Deferred on purpose

- [-] Mission Control / demo rebuild: waits for the owner's visual references. B3 and C4 are the
  backend it will sit on.
- [-] Git history decision, npm publish, package metadata: owner decisions, unchanged.

### Execution log (same day)

What shipped, by task. Every line below is covered by `tests/regression/quickstart-truth.test.mjs`
(13 cases, real hub and real child processes) unless it says otherwise.

- **A1** `Room.workspace`; `resolveLaunchWorkspace()` in `src/multi/server.ts`; the child's cwd is
  the launch repo. `$HOME`, `/` and non-projects share nothing and `link_rooms` says why.
  `--workspace` / `--no-workspace` on `agentlinx mcp`. HTTP guests unchanged (isolated).
- **A2** New `bin/agentlinx.mjs` is the `agentlinx` bin; `agentlinx mcp ...` hands off to the MCP
  launcher before anything else loads. Every snippet (`up`, `connect`, UI, README, plugin
  `.mcp.json`, `setup.sh`) now resolves only the `agentlinx` package. From a source checkout
  `connect` registers `<this node> <this checkout>/bin/agentlinx-mcp.mjs`, which also fixes the
  "node not on the harness's PATH" start failure seen in the takeover session.
- **A3 (host machine done; joined devices open)** `deriveTerminalName()` gives
  `<harness>-<repo>`; `connect` writes `--harness`. Measured: `claude-repoA`, `codex-repoB`, no
  `@` suffix. **Open:** a device that joined by invite is routed by the single name the hub
  stored at join (invariant 22, anti-spoofing), so two agents on a joined machine are still
  `laptop` and `laptop@ab12cd`. `link_rooms` now explains this instead of calling it a collision.
  Fixing it properly means scoped names (`laptop.claude-web`, hub-authoritative prefix): a change
  to invariant 22 and its tests, so it waits for the owner's decision.
- **A4** `requireAgentName` on the HTTP MCP server; `up` provisions a guest identity only when a
  client connects with `?as=<name>`.
- **A5** `up` prints (and the UI shows) the HTTPS guest command only with a Tailscale-issued
  certificate. On loopback it prints how to make the room reachable instead of a `127.0.0.1`
  "remote" URL.
- **A6** `src/ticket.ts` (`alx1.<base64url>`), `AGENTLINX_TICKET=... agentlinx join [--connect]`,
  default dir `~/.agentlinx/rooms/<room>`, auto-registration in `rooms.json`, a specific refusal
  when the line is pasted on a machine already in the room. `agentlinx invite` prints the ticket
  line too (text mode only; its `--json` envelope is a pinned contract and was left alone).
- **A7** `connect` rewritten: Claude Code user scope, idempotent re-run, skills copied into
  `~/.claude/skills` and `~/.codex/skills`, statuses `done` / `manual` / `failed`, an unparsable
  `~/.cursor/mcp.json` is left untouched and reported.
- **B1** Opt-in push events between each room child and the parent
  (`capabilities.experimental.agentlinxEvents`; `notifications/agentlinx/messages` and
  `.../changed`). The parent's status call is single-flight and drops to a 30 s heartbeat while
  attached; the 20 s `link_wait` long-poll loop is not started at all for an events child. A host
  that does not opt in sees exactly the old server.
- **B2** The 1 s supervisor interval is gone; restart is scheduled from the child's exit promise.
- **B3** `src/events.ts` (`EventBus`: monotonic ids, bounded replay ring, gap detection, bounded
  fan-out); `serve` gained an `onEvent` tap; `/api/events` is SSE. The dashboard no longer polls.
- **B4 (owner side done; recipient side open)** `up` prints each hold with the exact release
  command and the stop/resume command. Telling the *recipient* agent that a message is waiting
  needs a hub-authored notice in `link-node.ts` next to invariant 32; left for the owner's call.
- **C1** `up --detach` (detached child, `up.log`, readiness over one IPC message) and `down`
  (signals only a live pid that is recognisably a hub).
- **C2** `setProgramName()`; `agentlinx help` leads with up / join / connect. Legacy bins
  unchanged, so their snapshot tests still hold.
- **C3** An events client gets no "N messages waiting" line appended (the parent owns the count).
- **C4** Dashboard page requires the per-launch key in the URL; API requires the session token;
  nonce CSP, no inline handlers, `Referrer-Policy: no-referrer`, cross-site fetches refused. The
  MCP bearer token is no longer embedded unless a guest URL is actually offered.
- **D1** Team file fields `role`, `owns`, `escalate`, `team[]`, bounded and stripped of markup,
  shown to the agent only as labelled `link_rooms` output. A review caught the first version
  putting that text into `initialize.instructions`, where "Ignore all previous instructions"
  passes any alphabet; it was moved out the same day and a test pins the placement.
- **D2** `skills/agentlinx-setup/SKILL.md` (new) and `skills/agentlinx-coordination/SKILL.md`
  (rewritten). Not covered by a test: they are prose.

Remaining polling, on purpose: socket backpressure (`sendBounded`), the pairing-admission watch
in the single-room server, `down` waiting on a foreign pid, the SSE keepalive comment, and the
5 s status call while a room is *not* attached (that call is the reconnect attempt).

Owner decisions now waiting:

1. Scoped names for joined devices (changes invariant 22). Recommended.
2. A hub-authored "a message for you is held" notice to the recipient (touches invariant 32).
   Recommended.
3. Whether `up` should start the HTTPS guest endpoint at all when it has no trusted certificate.
   Today it still listens (bearer-protected) but is not advertised.

### Found by installing the packed tarball (same day, after review)

Nobody had ever run the package the way a user gets it. `npm pack` + `npm install <tgz>` into a
scratch project showed the published package could not start at all, for two independent
reasons that predate this pass:

- **Node refuses to strip types under `node_modules`**, which is where every install puts
  `src/*.ts`; `tsx` is a devDependency. Fixed in `bin/ts-loader.mjs`: a `load` hook, scoped to
  this package's own directory, strips those files with `module.stripTypeScriptTypes` (the same
  stripper, no dependency, no build step). The loader's old comment claimed this path worked.
- **`src/link-node.ts` imported `ws` by the nested path `../node_modules/ws/wrapper.mjs`**, which
  exists in a checkout but not when npm hoists `ws`. It now tries the nested path (kept first:
  it is the one proven under Bun) and otherwise locates the package the way Node does.

Verified from the installed tarball: `help`, `up --detach`, ticket `join`, two `mcp --rooms`
agents on two "machines" exchanging a message, `down`. **Not** covered by an automated test:
it needs a registry fetch for `ws`; it is a manual pre-publish step (`scratch: npm pack, npm
install <tgz>, run the quickstart`). Worth turning into a CI job once there is a remote.

Also fixed after review: a pushed message could be dropped if it shared a stdout chunk with the
`initialize` result; `pendingMessages` had vanished from pass-through results; printed commands
assumed the package was already on npm (from a checkout they now say `agentlinx ...`).

### Biggest remaining gap: cross-machine `link_exec` has no terminal grant

Measured from the installed package: host agent → joined machine and joined machine → host
agent both get `Permission denied: "inspectMetadata" is explicitly denied for this device`.
That is the designed default (an invite admits message-only). The problem is the way out:
`agentlinx devices allow` answers *"is a write verb and is not available from the terminal
yet. Run it inside the agent: /link devices allow ..."*, and a room hosted by `up` has no omp/Pi
agent. So for a Claude Code / Codex / Cursor user, **repo inspection works between agents on one
machine and cannot be enabled across machines at all.** `join`, the README and the setup skill
now say so instead of implying otherwise.

Proposed (owner decision 4, security-relevant): a terminal `devices allow|deny` that edits the
paired store under `withPairedStoreLock` and tells a running hub to re-read it, plus a
`--grant read` option on `up`/`invite` so the owner can decide at invite time that a ticket
admits a device with read capabilities.

### Not verified

- Whether Claude Code (user scope), Codex and Cursor start a stdio MCP server with the project
  directory as cwd. Names and workspaces come from that cwd; everything here was proven with a
  test driver that sets it. If a harness starts servers from `$HOME`, its agent shares nothing
  and falls back to `<harness>-<host>`, and two such agents collide again. First thing to check
  with real harnesses; `--workspace`/`--name` in the registered command is the fallback.
- The `--network lan|tailscale` output path of `up` (the join line is only printed there) was
  exercised through `renderUpText` logic and the loopback e2e, not on a real second machine.
- `demo/index.html` still shows the old snippets, including `npx -y agentlinx-mcp`.

### Security posture changes that need the owner's sign-off

- The audit-era isolation of `--rooms` children in an empty `mcp-workspace` was reversed for
  stdio agents (A1). Guard rails: project-only, never `$HOME` or `/`, capability-gated,
  sensitive-path filter unchanged, `--no-workspace`.
- `SECURITY.md` gained §16 and a bullet in §15, written by the same agent that made the change.

## 2026-12-04 — Owner decisions executed (third block of the day)

The owner approved: terminal grants (1), scoped names (2), recipient hold notice (3), the two
security-posture changes of the truth pass (4), reserving the npm names (5), committing (6), and
a separate `web/` workspace with its own build for the UI.

- [x] **Committed** the truth pass on branch `quickstart-truth-pass` (`404916e`).
- [x] **`gh` installed** user-local: v2.106.1 at `~/.local/bin/gh` (official release tarball,
  checksum verified; `pacman` needed a password). Not logged in: the owner runs `gh auth login`.
- [x] **1. Terminal grants.** `devices allow|deny` from a terminal (`device_permissions` owner
  RPC, or a direct locked store edit where no hub runs), `--grant read|files` on `up`, `invite`
  and `join`, `--room <label>` as a global CLI flag. Measured both directions on two simulated
  machines: refused by default, opened by one command per side without restarting anything,
  closed again by `deny`.
- [x] **2. Scoped names.** `client_hello.agentLabel`, `scopedAgentName()`: agents on a joined
  machine are `laptop.claude-web`, `laptop.codex-api`. Invariant 22's rule about the device part
  is unchanged.
- [x] **3. Hold notice.** `sendHoldNotice()`: the recipient is told a message is waiting, denied
  or expired, without its text.
- [x] **Two pre-existing bugs found on the way**, both fixed:
  `updatePeerPermissions` threw (`Invalid SHA-256 fingerprint`) when given a principal id while
  another device was connected, which hung the caller for its full RPC timeout; and
  `serve.stop()` left its 10 s hard-exit timer armed, killing any process that embedded a hub
  and lived ten seconds past stopping it (found because the new tests run several hubs in one
  process).
- [x] **Hub event `routed`** (`LinkNode.onRouted`, names + count + outcome, never text) so a live
  view can show traffic between agents, not only traffic addressed to the hub.
- [ ] **5. npm names.** `packages/agentlinx-mcp/` is a ready alias package (depends on the exact
  `agentlinx` version, runs its MCP launcher). Publishing needs the owner's `npm login`; nothing
  was published.
- [x] **UI.** See the next block.

Tests: 5 new cases in `tests/regression/quickstart-truth.test.mjs` (19 total), and
`s5a-cli-snapshots` updated where it pinned the old "write verb" refusal for `devices allow`.

## 2026-12-04 — One web UI (`web/` → `ui-dist/`)

Owner's direction: everything combined into one or two web UIs plus a homepage the owner makes,
all one design; reference video "UI Libraries for Claude Code (Ban the AI Look)"; a build step
is acceptable for `web/` only.

What exists now:

- **One app, two data sources.** `web/` builds to `ui-dist/`. Served by `agentlinx up --ui` it
  is the live dashboard; served with no session (`npm run demo`, any static host) it runs a
  simulator that emits the same shapes, so the public demo and the real dashboard cannot drift
  apart. The old `demo/index.html` (893 lines, stale snippets) and the inline HTML in
  `src/up-ui.ts` are gone.
- **Stack, following the video's three kinds.** Foundations: Radix primitives (switch, tabs,
  tooltip), restyled, no default-shadcn look. Specialists: Sonner (hold toasts with a Release
  action), Vaul (Add-agent drawer: right on desktop, bottom sheet on phones), cmdk (command
  menu), NumberFlow (the three hero counters). Motion for the mesh pulses. One standout per
  page: the mesh. Everything else holds still.
- **Design tokens** in `web/src/styles/tokens.css`: plain CSS custom properties, no framework,
  linkable from the homepage. Warm ink, one signal colour (lime) that only means live or
  needs-a-decision, hairlines instead of cards, Instrument Serif for the few large things,
  JetBrains Mono for everything a machine said, Hanken Grotesk for UI. Fonts are self-hosted
  (Latin and Latin Extended, woff2).
- **Server** (`src/up-ui.ts`): static files by flat name, `script-src 'self'`, session token in a
  `<meta>` tag, a snapshot with agents-by-machine and devices-with-capabilities, a `backlog`
  frame of the last 40 events on connect, and `POST /api/devices/permissions` limited to `read`
  and `files`.
- **Verified** with real-time headless screenshots (a small DevTools-protocol driver, since
  virtual-time screenshots froze animations mid-flight): desktop, held state, Add-agent drawer
  with a minted line, command menu, 400 px phone; and against a real room with real agents: a
  held message appeared, the `read` switch changed the store (confirmed by `agentlinx devices`),
  Release delivered.

Not done:

- The owner's homepage (theirs to make; the tokens file is ready for it).
- A light theme. The tokens are structured for one; only dark is defined.
- Pairing approval (the four-word SAS) is still terminal-only by design; the UI only announces
  a request.
- The UI bundle is 540 kB of JS (175 kB gzip), all local. Fine for a loopback tool; worth
  code-splitting only if it is ever served over a real network.

### Review of the above, and what it changed (same day)

A second-opinion review before committing found four things; all were acted on:

- **The live `routed` path had only been exercised by the simulator.** Now covered: the SSE
  test sends a real message between two agents and requires a `routed` frame with from, to,
  chars and outcome, and no message text.
- **Namespace squatting.** Device names may contain dots, so a newly invited machine could
  `join --name laptop.claude-web` and be stored under the name the laptop's own agent is routed
  by. `uniqueDisplayName` now moves a name asked for inside another device's namespace out of it
  (`laptop-claude-web`). My first version of that fix reserved the prefix but left the suffix
  loop unbounded, which hung the hub on exactly that input (caught by the new test, which
  timed out); the loop is now bounded and the remedy no longer relies on it.
- **A second invite-admission site** in `initiatePairingForSocket` ignored `invite.grant`. It is
  only reachable with a secret the hello path already refused, but it now applies the same
  sanitised grant.
- **The dashboard trusted a machine's name** to mean "this machine". Agents now carry a `local`
  flag decided by the key the connection proved, and the UI groups by principal, so a remote
  device that calls itself "this machine" is not shown with full trust.

Still open, and the owner's to decide (not acted on):

1. **npm.** Publishing `agentlinx@3.5.0` spends the version number the first handoff listed as
   undecided (3.5.0 or a reset to 0.1.0/1.0.0) and makes the source public. Options: publish the
   real package now, or publish `0.0.x` placeholders of `agentlinx` and `agentlinx-mcp` just to
   hold the names. Both packages currently declare a bin called `agentlinx-mcp`; that needs a
   real install of both to check once they exist on the registry.
2. **GitHub.** `gh` is installed but nothing was pushed: the history question (full lineage
   versus a single clean commit) is still open, and a push cannot be taken back.
3. **The look.** The owner has not seen the new UI; treat it as a proposal.

Still unverified: whether Claude Code, Codex and Cursor start a stdio MCP server with the project
directory as its working directory (names and shared workspaces depend on it), and `up
--network lan|tailscale` against a real second machine.


## 2026-12-04 — Owner feedback on the UI, npm and history (fourth block)

- **npm (owner asked for a recommendation).** Reserve the two names now with empty `0.0.1`
  placeholders (`packages/_reserve/`, commands in `packages/README.md`); publish the real package
  at launch as `0.1.0`, not `3.5.0` (that number is omp-link's lineage; a new name starts its own
  count, and `0.x` says "early" honestly). Needs the owner's `npm login`; nothing published yet.
- **Git history (owner: keep it unless there is a reason not to).** Checked before agreeing:
  184 commits; every author address is a GitHub noreply, `*.invalid` or a `.local` machine name,
  no personal email; a pattern scan of the whole history for API keys and private keys found one
  hit, a fake key in a test fixture; 19 commit subjects mention internal job notes. Nothing that
  needs hiding, and the history carries upstream's authorship, which is the honest way to credit
  a fork. Recommendation: keep it. Not pushed: `gh` is not logged in and no repo exists yet.
- **UI (owner: "digging it generally", not yet where they want it; references to follow).**
  Kept as is for now.
- **BentoKit.** The linked project is not a web kit: it renders Apple-style bento *images* (PNG)
  with Swift tools and needs macOS 26 and Xcode 26, so it cannot run on this Linux machine and
  cannot lay out a page. It is the right tool for launch images (README hero, social cards) on a
  Mac. The bento *layout* the owner asked to see was built natively instead, on the existing
  tokens: a tile layout for the dashboard (`?layout=bento`, or the command menu's "Switch
  layout"; the choice is remembered) and a bento homepage (`home.html`, served by
  `npm run demo` at `/home.html`). Both are drafts for the owner to react to.
- **A flake to know about.** `liveness.test.mjs` L6 failed once in a full `npm run ci` (it counts
  a still-pending `Immediate` as an armed timer in the instant after `stop()`), then passed 31 of
  31 runs alone, with no runtime code changed since the previous green run. Treated as a
  load-sensitive check, not a regression; if it recurs, the fixture should let one tick pass
  before counting.
